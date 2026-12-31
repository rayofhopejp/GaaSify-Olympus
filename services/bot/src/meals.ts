import { commitEvent, reportEvent } from './muse-events.js';
import { createHash } from 'node:crypto';
import { scorePortrait } from '@gaasify/contracts/expressions';
import { parseMealEstimate, parseMealReport, mealReward } from '@gaasify/contracts/bot';
import type { BotConfig, BotCommand, MealEstimate, MealReport } from '@gaasify/contracts/bot';
import type { AIDiagnostics, Condition, MealAI, ReportInput, RecordValue, Write } from '@gaasify/ports/bot';
import type { MailBot } from './core.js';
import { deadlineLabel, minutes, offset, quote } from './defense.js';
import { measurements, mealRevisionKey } from './measurements.js';
import { weightDay } from './weight.js';
import { occurrence } from './occurrence.js';
import type { DefenseCase } from './defense.js';

const dayMs = 86400000;
export const minimumMeals = 3;
interface Day {
  date: string;
  start: number;
  wake: number;
  target: number;
  count: number;
  kcal: number;
  pending: number;
  failed: boolean;
  partial: boolean;
  exceeded: boolean;
  editRevision?: number;
  unknownKcal?: boolean;
}
interface Cursor { since: number; next: number }
interface Claim { date: string; submittedAt: number; expires: number; occurredAt?: number }
type Submission = Extract<BotCommand, { action: 'meal' }>;
type Period = ReportInput['period'];

function holdReason(period: Period, issue: string | undefined) {
  if (issue === 'insufficient_records') return '奉告が足りず、実際の食事は分からぬ。記録の負担が大きければ設定を見直そう。';
  if (issue === 'unknown_kcal' || issue === 'failed_estimate') return '食事の推定に不明な点があるぞ。';
  return labels[period] + 'の裁定を生成できなかった。';
}

function active(config: BotConfig): boolean {
  return config.meal.kcal !== null && config.monitoringEnabled && config.aiEnabled && config.notificationsEnabled;
}

export function mealDay(at: number, config: BotConfig): Day {
  const timezone = offset(config.defense);
  const cutoff = minutes(config.meal.cutoff) * 60000;
  const local = Math.floor((at + timezone - cutoff) / dayMs) * dayMs;
  const start = local + cutoff - timezone;
  const delay = (minutes(config.defense.start) * 60000 - cutoff + dayMs) % dayMs;
  return { date: new Date(local).toISOString().slice(0, 10), start, wake: start + dayMs + delay,
    target: config.meal.kcal!, count: 0, kcal: 0, pending: 0, failed: false,
    partial: start < config.meal.since, exceeded: false };
}

function periods(date: string): Period[] {
  const result: Period[] = ['day'];
  const midnight = Date.parse(date);
  if (new Date(midnight).getUTCDay() === 0) result.push('week');
  if (new Date(midnight + dayMs).getUTCDate() === 1) result.push('month');
  return result;
}

function reportStart(period: Period, date: string) {
  if (period === 'week') return new Date(Date.parse(date) - 6 * dayMs).toISOString().slice(0, 10);
  return period === 'month' ? date.slice(0, 8) + '01' : date;
}

function dayKey(date: string) { return 'MEALDAY#' + date; }
function reportKey(period: Period, date: string) { return 'MEALREPORT#' + period + '#' + date; }
const labels = { day: '日次', week: '週間', month: '月間' };

export class Meals {
  constructor(private readonly bot: MailBot) {}

  private async refresh(day: Day, config: BotConfig) {
    const marker = await this.bot.store.get(mealRevisionKey);
    const revision = marker?.revision ?? null;
    if (day.editRevision !== (revision ?? 0)) {
      const [updated] = await this.recount([day], config);
      Object.assign(day, updated, { editRevision: revision ?? 0 });
    }
    return { key: mealRevisionKey, revision };
  }

  async status(config: BotConfig): Promise<string> {
    if (!active(config)) return '食事記録: 停止中';
    const today = mealDay(this.bot.clock.now(), config);
    const day = (await this.bot.store.get<Day>(dayKey(today.date)))?.value ?? today;
    await this.refresh(day, config);
    return `食事 ${day.date}: ${day.count}回 / 推定${day.kcal} kcal（目標${day.target} kcal）${day.unknownKcal ? '・数値不明あり' : ''}${day.failed ? '・判定失敗あり' : ''}`;
  }

  async submit(command: Submission, ai: MealAI, load: (urls: string[]) => Promise<string[]>): Promise<string> {
    const { store, clock } = this.bot;
    const id = createHash('sha256').update(command.messageId).digest('hex');
    const key = 'MEAL#' + id;
    const pending = 'MEALPENDING#' + id;
    for (let attempt = 0; attempt < 8; attempt++) {
      const { value: config, revision: configRevision } = await this.bot.configRecord();
      if (!active(config) || command.submittedAt < config.meal.since) return '食事記録は停止中だ。設定を確認してね。';
      const day = mealDay(command.submittedAt, config);
      const existing = await store.get(key);
      if (existing) return 'この投稿は既に受け付けた。';
      const current = await store.get<Day>(dayKey(day.date));
      const value = current?.value ?? day;
      if (day.partial) value.partial = true;
      if (clock.now() >= value.wake) return 'この日の集計は終了した。';
      const claim: Claim = { date: day.date, submittedAt: command.submittedAt, expires: clock.now() + 120000 };
      const explicit = /^食事日時[:：]\s*([^\r\n]+)/m.exec(command.text);
      const at = explicit && occurrence(explicit[1]!, config.defense, command.submittedAt);
      if (at != null) claim.occurredAt = at;
      const saved = await store.commit([{ key: 'CONFIG', revision: configRevision },
        { key: dayKey(day.date), revision: current?.revision ?? null }], [
        { key, value: { ...claim, state: 'pending' } }, { key: pending, value: claim },
        { key: dayKey(day.date), value: { ...value, pending: value.pending + 1 } },
      ]);
      if (!saved) continue;
      let estimate: MealEstimate | undefined;
      let issue = 'image_load_error';
      const diagnostics: AIDiagnostics = { attempts: [] };
      try {
        const images = command.images.length ? await load(command.images) : [];
        if (images.length !== command.images.length) throw new Error('missing_image');
        const input = { images, text: command.text };
        issue = 'estimate_error';
        estimate = await this.bot.evaluate(config, ai.estimateMicros(input), () => ai.estimate(input), parseMealEstimate,
          3, 0, diagnostics) ?? undefined;
        issue = estimate ? 'unknown_kcal' : diagnostics.limit ?? diagnostics.attempts.at(-1) ?? 'invalid_estimate';
      } catch { /* Keep only a controlled failure code, never attachments or provider errors. */ }
      const recorded = await this.finish(id, claim, estimate, issue);
      return recorded ? 'ふふん！ 食事の奉告を年代記に残したぞ。' : '食事を推定できなかった。通知を確認してね。';
    }
    throw new Error('meal_conflict');
  }

  private async finish(id: string, claim: Claim, estimate?: MealEstimate, issue = 'estimate_timeout'): Promise<boolean> {
    const { store } = this.bot;
    const key = 'MEAL#' + id;
    const pending = 'MEALPENDING#' + id;
    for (let attempt = 0; attempt < 8; attempt++) {
      const marker = await store.get<Claim>(pending);
      if (!marker) return false;
      const row = await store.get<Day>(dayKey(claim.date));
      const entry = await store.get(key);
      if (!row || !entry) return false;
      const { value: config, revision: configRevision } = await this.bot.configRecord();
      const day = { ...row.value, pending: row.value.pending - 1 };
      const writes: Write[] = [{ key: row.key, value: day }];
      const conditions: Condition[] = [{ key: 'CONFIG', revision: configRevision }, { key, revision: entry.revision },
        { key: row.key, revision: row.revision }, { key: pending, revision: marker.revision }];
      const base = { schemaVersion: '2.0', submittedAt: claim.submittedAt, date: day.date,
        ...(claim.occurredAt !== undefined ? { occurredAt: claim.occurredAt } : {}) };
      const eligible = active(config) && claim.submittedAt >= config.meal.since;
      const recorded = eligible ? estimate : undefined;
      if (recorded?.kcal == null) {
        day.failed = true;
        writes.push({ key, value: { ...base, state: 'failed', issue: eligible ? issue : 'settings_changed' } });
        if (active(config)) writes.push(this.bot.mealNotice(`⚠️ ${day.date} 我には食事の量を推定できなかった。この奉告は合計に含められぬぞ。画像・文章やAI予算を確認してくれ。`, config, { actionRequired: true }));
      } else {
        await this.record(key, day, config, base, { ...recorded, kcal: recorded.kcal }, conditions, writes);
      }
      if (await store.commit(conditions, writes, [pending])) return recorded?.kcal != null;
    }
    throw new Error('meal_commit');
  }

  private async record(key: string, day: Day, config: BotConfig, base: object, recorded: MealEstimate & { kcal: number },
    conditions: Condition[], writes: Write[], inline = false) {
    const now = this.bot.clock.now();
    // The pending submission is not part of the snapshot. Add it exactly once after refresh.
    const marker = await this.refresh(day, config);
    conditions.push(marker);
    day.editRevision = (marker.revision ?? 0) + 1;
    writes.push({ key: mealRevisionKey, value: { updatedAt: now } });
    day.count++;
    day.kcal += recorded.kcal;
    writes.push({ key, value: { ...base, state: 'done', kcal: recorded.kcal, summary: recorded.summary.trim(),
      message: recorded.message, totalKcal: day.kcal } });
    let content = `**食事の奉告** ${day.date}・${day.count}回目\n推定 ${recorded.kcal} kcal / 本日合計 ${day.kcal} kcal${day.unknownKcal ? '（数値不明あり）' : ''}（目標 ${day.target} kcal）\n${quote(recorded.message)}`;
    if (inline) content += '\n' + quote(recorded.summary);
    let item: DefenseCase | undefined;
    if (!day.exceeded && day.kcal > day.target) {
      day.exceeded = true;
      const caseId = createHash('sha256').update('meal:' + day.date).digest('hex').slice(0, 24);
      const deadline = now + 3600000;
      item = { schemaVersion: '2.0', id: caseId, category: 'meal', amountJPY: null, sourceKey: key,
        meal: { date: day.date, kcal: day.kcal, target: day.target }, state: 'sending', openedAt: now, deadline,
        detectedLocal: deadlineLabel(now, config.defense), deadlineLocal: deadlineLabel(deadline, config.defense),
        notificationEpoch: config.notificationEpoch, monitoringSince: config.monitoringSince };
      if (!inline) {
        writes.push({ key: 'CASE#' + caseId, value: item });
        content += `\nむむっ、推定では目標を超えたぞ。事情を聞かせてくれ。申し開きの期限 ${item.deadlineLocal}`;
      }
    }
    writes.push(this.bot.mealNotice(content, config, { text: recorded.message, ...(item && !inline ? { caseId: item.id } : {}) }));
    return item;
  }

  async register(key: string, config: BotConfig, occurredAt: number, recorded: MealEstimate & { kcal: number }, note: string,
    conditions: Condition[], writes: Write[], inline = true) {
    const now = this.bot.clock.now();
    const scheduled = mealDay(occurredAt, config);
    if (!active(config) || occurredAt < config.meal.since || now >= scheduled.wake) return;
    const row = await this.bot.store.get<Day>(dayKey(scheduled.date));
    const day = row?.value ?? scheduled;
    conditions.push({ key: dayKey(day.date), revision: row?.revision ?? null });
    writes.push({ key: dayKey(day.date), value: day });
    const item = await this.record(key, day, config, { schemaVersion: '2.0', submittedAt: now, occurredAt, date: day.date, note },
      recorded, conditions, writes, inline);
    return { item };
  }

  async tick(ai: MealAI): Promise<void> {
    const { store, clock } = this.bot;
    for (const row of await store.query<Claim>('MEALPENDING#')) {
      if (row.value.expires <= clock.now()) await this.finish(row.key.slice('MEALPENDING#'.length), row.value);
    }
    const { value: config, revision: configRevision } = await this.bot.configRecord();
    if (!active(config)) return;
    const cursor = await store.get<Cursor>('MEALCLOCK');
    const since = config.meal.since;
    const next = cursor?.value.since === since ? cursor.value.next : mealDay(since, config).start;
    const scheduled = mealDay(next, config);
    if (scheduled.wake > clock.now()) return;
    const key = dayKey(scheduled.date);
    let row = await store.get<Day>(key);
    if (!row) {
      if (!await store.commit([{ key: 'CONFIG', revision: configRevision }], [{ key, value: scheduled }])) return;
      row = await store.get<Day>(key);
    }
    if (!row || row.value.pending) return;
    const due = periods(row.value.date);
    const days = await this.reportDays(row.value, due, config);
    for (const period of due) {
      if (!await this.report(row, period, days, ai, config, configRevision)) return;
    }
    await store.commit([{ key: 'CONFIG', revision: configRevision }, { key: 'MEALCLOCK', revision: cursor?.revision ?? null }],
      [{ key: 'MEALCLOCK', value: { since, next: scheduled.start + dayMs } }]);
  }

  private async reportDays(day: Day, due: Period[], config: BotConfig) {
    const { store } = this.bot;
    const first = due.map(period => reportStart(period, day.date)).sort()[0]!;
    const records = first === day.date ? [day] : (await store.query<Day>('MEALDAY#')).map(r => r.value);
    const days = await this.recount(records.filter(d => d.date >= first && d.date <= day.date), config);
    // Only reports reassess the target. The live flag tracks an already opened case.
    for (const current of days) current.exceeded = current.kcal > current.target;
    return days.sort((a, b) => a.date.localeCompare(b.date));
  }

  private async recount(records: Day[], config: BotConfig) {
    const meals = await measurements(this.bot.store, 'meal', this.bot.clock.now());
    const days = new Map(records.map(d => [d.date, { ...d, count: 0, kcal: 0, unknownKcal: false }]));
    for (const meal of meals) {
      const date = mealDay(meal.occurredAt ?? meal.recordedAt, config).date;
      const current = days.get(date);
      if (!current) continue;
      current.count++;
      if (meal.value === null) current.unknownKcal = true;
      else current.kcal += meal.value;
    }
    return [...days.values()];
  }

  private async report(row: RecordValue<Day>, period: Period, snapshot: Day[], ai: MealAI, config: BotConfig, configRevision: number): Promise<boolean> {
    const { store, clock } = this.bot;
    const day = row.value;
    const key = reportKey(period, day.date);
    const saved = await store.get<{ expires?: number }>(key);
    if (saved && !saved.value.expires) return true;
    if (saved?.value.expires && saved.value.expires > clock.now()) return false;
    const lock = { key: 'CONFIG', revision: configRevision };
    if (!await store.commit([lock, { key, revision: saved?.revision ?? null }, { key: row.key, revision: row.revision }],
      [{ key, value: { expires: clock.now() + 120000 } }])) return false;
    const revision = (saved?.revision ?? 0) + 1;
    const start = reportStart(period, day.date);
    const days = snapshot.filter(d => d.date >= start);
    const count = days.reduce((sum, d) => sum + d.count, 0);
    const kcal = days.reduce((sum, d) => sum + d.kcal, 0);
    const header = `**${labels[period]}食事報告** ${start}${start === day.date ? '' : '〜' + day.date}\n${days.length}日・${count}回・${count ? `推定合計 ${kcal} kcal` : '摂取量は不明'}` +
      (period === 'day' ? `（目標 ${day.target} kcal・3回以上）` : '');
    const incomplete = days.some(d => !d.partial && d.count < minimumMeals && !d.exceeded);
    const penalty = days.some(d => d.exceeded);
    const outcome = penalty ? 'penalty' : 'reward';
    const writes: Write[] = [];
    let report: MealReport | undefined;
    let state = 'done';
    let issue: string | undefined;
    const hasExcessCase = period === 'day' && day.exceeded && row.value.exceeded;
    const missing = days.some(d => d.unknownKcal) ? 'unknown_kcal' : days.some(d => d.failed) ? 'failed_estimate' : undefined;
    if (hasExcessCase) {
      // The excess already has its own defense. Missing estimates affect the total, not that case.
      state = 'skipped';
      issue = missing;
    } else if (incomplete || missing) {
      state = 'held';
      issue = missing ?? 'insufficient_records';
    } else if (days.every(d => d.partial && d.count < minimumMeals && !d.exceeded)) {
      state = 'skipped';
    } else {
      const completed = days.filter(d => d.count >= minimumMeals && !d.exceeded).length;
      const input: ReportInput = { period, outcome, days: days.map(({ date, count, kcal, target }) => ({ date, count, kcal, target })),
        ...(penalty ? {} : { rewardScore: mealReward(period, day.date, completed) }) };
      const diagnostics: AIDiagnostics = { attempts: [] };
      if (saved) {
        // A previous worker timed out. Do not repeat a potentially billable request.
        issue = 'report_timeout';
      } else {
        try {
          report = await this.bot.evaluate(config, ai.estimateMicros(input), () => ai.report(input), raw => {
            const result = parseMealReport(raw);
            if (penalty && result?.score === 0) return undefined;
            return result && input.rewardScore !== undefined ? { ...result, score: input.rewardScore } : result;
          }, 3, 0, diagnostics) ?? undefined;
          if (!report) issue = diagnostics.limit ?? diagnostics.attempts.at(-1) ?? 'invalid_report';
        } catch { issue = 'report_error'; }
      }
      if (!report) state = 'held';
    }
    const weight = period === 'day' ? await weightDay(store, config, day.date, clock.now()) : undefined;
    if (weight) writes.push({ key: 'WEIGHTDAY#' + day.date, value: weight });
    const title = penalty ? '裁定 · 見直し点' : '✨ 神の祝福';
    const result = report ? `${header}\n${title} ${report.score}/100\n${quote(report.message)}` :
      state === 'held' ? `${header}\n⚠️ ${holdReason(period, issue)}判定を保留する。` :
      hasExcessCase ? `${header}${missing ? '\n⚠️ 推定できなかった記録があるぞ。合計は判明分のみだ。' : ''}\n超過の申し開きで裁定するため、日次の採点は省略する。` : '';
    if (result || weight?.remind || weight?.score) {
      const content = [result, weight?.message].filter(Boolean).join('\n');
      const portrait = report ? scorePortrait(outcome, report.score) : state === 'held' ? 'encourage' :
        weight?.score ? scorePortrait('penalty', weight.score) : undefined;
      writes.push(this.bot.mealNotice(content, config, {
        actionRequired: weight?.remind ?? false,
        ...(report ? { text: report.message } : {}),
        ...(portrait ? { portrait } : {}),
      }));
    }
    writes.push({ key, value: { schemaVersion: '2.0', period, start, end: day.date, count, kcal, state,
      ...(issue ? { issue } : {}), ...(report ? { ...report, outcome } : {}) } });
    const event = result ? reportEvent(period, outcome, report?.score) : undefined;
    return commitEvent(store, () => clock.now(), [lock, { key, revision }], writes, event);
  }
}
