import { lines } from '@gaasify/contracts/persona';
import { activities, maxCheerLength, walkingIntensity } from '@gaasify/contracts/workout';
import type { Activity, CoachInput, Intensity } from '@gaasify/contracts/workout';
import { coercive } from '@gaasify/contracts/bot';
import { commitEvent } from '../../bot/src/muse-events.js';
import { candidates, propose, confirmEdit, discard, wantsAddition } from './chat-edits.js';
import type { Actor } from './chat-edits.js';
import { immediateSupport } from './support.js';
import { createHash } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';
import schema from '../../../packages/contracts/schemas/v2/theia.schema.json' with { type: 'json' };
import { parseBotConfig, parseChatReply, exerciseReward, parseExerciseEstimate, parseMealEstimate } from '@gaasify/contracts/bot';
import type { Condition, StoreChange, Write, BotStore, SpendingEvent, MailReceipt, ChatAI, ChatInput, ExerciseRecord, WeightRecord } from '@gaasify/ports/bot';
import { activityRevisionKey, markActivity, mealRevisionKey } from '../../bot/src/measurements.js';
import type { WeightDay } from '../../bot/src/weight.js';
import { microsPerSecond } from '../../speech/src/transcription.js';
import { MailBot, opaque } from '../../bot/src/core.js';
import type { DefenseCase, LateExplanation } from '../../bot/src/defense.js';
import { exerciseCalories } from '../../bot/src/exercises.js';
import { latestWeight } from '../../bot/src/weight.js';
import { deadlineAt, deadlineLabel } from '../../bot/src/defense.js';
import { formatAmount } from '../../bot/src/amount.js';
import { categories, range, localTime, scoreSources, group, weightTotals } from './model.js';
import { ask } from './questions.js';
import { isQuestList, questAnswer } from './quest-view.js';
import type { Answer, Topic } from './questions.js';
import { readItems, texts, recall, remember, changeItems, memoryChanges, memoryPrefix } from './memory.js';
import type { MemoryItem, MemoryData, MemoryRow } from './memory.js';
import { chatImages } from './chat-images.js';
import { settingsOf, settingsChanges, ruleChange } from './settings.js';
import type { Registration, History, Entry, Edit, Fields, Explanation, Score, Period, Review, Correction } from './model.js';

const validate = new Ajv2020({ strict: true }).compile<Edit>(schema);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export type MemoryScope = 'personal' | 'shared';
function memoryKey(scope: MemoryScope) {
  return scope === 'shared' ? 'THEIACHAT#SHARED' : 'THEIACHAT';
}
interface Memory extends MemoryData { context: Topic | null; busyUntil?: number }
function topic(context?: Topic | null): Topic | null {
  if (!context) return null;
  const { subject, intent, scoreScope } = context;
  return { subject, intent, ...(scoreScope ? { scoreScope } : {}) };
}
function recentTurns(raw: unknown): ChatInput['recent'] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 3) throw new InvalidEdit();
  return raw.map(turn => {
    if (typeof turn?.question !== 'string' || turn.question.length > 500 ||
        typeof turn.reply !== 'string' || turn.reply.length > 800) throw new InvalidEdit();
    return { question: turn.question, reply: turn.reply };
  });
}
export function validDate(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
export class InvalidEdit extends Error {}
export class RegistrationError extends Error {}
export class Conflict extends Error {}
interface Meal { note?: string; submittedAt: number; state: string; kcal: number; message: string; summary?: string; occurredAt?: number }
interface MealReport {
  state: string;
  period: Exclude<Period, 'custom'>;
  start: string;
  end: string;
  count: number;
  kcal: number;
  outcome: 'reward' | 'penalty';
  score: number;
  message: string;
}
interface Overlay extends Fields { exercise?: Entry['exercise']; visibility?: Entry['visibility']; recordedAt: number; manual: boolean; updatedAt: number; schemaVersion: '2.0' }

function explanation(item: DefenseCase, late?: LateExplanation): Explanation {
  const subject = categories[item.category] + ' ' + (item.meal ? item.meal.kcal + ' kcal' : formatAmount(item));
  return { caseId: item.id, openedAt: item.openedAt, subject, submittedAt: item.submittedAt ?? late?.submittedAt ?? null,
    ...(item.state === 'cancelled' ? { cancelled: true, ...(item.cancelledByExclusion ? { cancelledByExclusion: true as const } : {}) } : {}),
    explanation: item.explanation ?? late?.explanation ?? '', late: !item.explanation && !!late,
    score: item.judgment?.score ?? null, rationale: item.judgment?.rationale ?? '', decidedAt: item.decidedAt ?? null };
}

export class Records {
  readonly quests;
  constructor(readonly store: BotStore, private readonly now = Date.now, private readonly ai?: ChatAI) {
    this.quests = new MailBot(store, { now }).quests;
  }

  private async memory(key: string, withItems = false) {
    const [config, row] = await Promise.all([this.store.get('CONFIG'), this.store.get<Memory>(key)]);
    const rows = withItems ? await this.store.query<MemoryRow>(memoryPrefix(key)) : [];
    if (withItems && (await this.store.get(key))?.revision !== row?.revision) throw new Conflict();
    if (!config) throw new Conflict();
    const settings = parseBotConfig(config.value);
    if (settings.clearing) throw new Conflict();
    const epoch = settings.clearedAt ?? 0;
    const revision = row?.revision ?? 0;
    return { ...readItems(key, row?.value, rows), raw: row?.value, context: topic(row?.value.context),
      busyUntil: row?.value.busyUntil ?? 0,
      version: this.memoryVersion(key, epoch, revision), revision, epoch, configRevision: config.revision, settings };
  }

  private memoryVersion(key: string, epoch: number, revision: number) {
    const prefix = key === 'THEIACHAT' ? '' : hash(key).slice(0, 16) + ':';
    return prefix + epoch + ':' + revision;
  }

  async sharedMemory() {
    const { items } = await this.memory(memoryKey('shared'), true);
    return { profile: texts(items, 'profile'), summary: texts(items, 'summary') };
  }

  async settings(raw?: unknown, scope: MemoryScope = 'personal') {
    const memory = await this.memory(memoryKey(scope), raw === undefined);
    const current = memory.settings;
    if (raw === undefined) return { scope, settings: settingsOf(current), rules: current.rules, version: current.version,
      items: memory.items, profile: texts(memory.items, 'profile'), memoryVersion: memory.version,
      hasRecent: !!memory.context || memory.items.some(item => item.kind === 'summary') };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InvalidEdit();
    const input = raw as Record<string, unknown>;
    if (typeof input.operation !== 'string' || !/^[a-f0-9-]{36}$/.test(input.operation) ||
        Object.keys(input).length !== 3) throw new InvalidEdit();
    const key = 'THEIASET#' + input.operation;
    const digest = hash(JSON.stringify(input));
    const applied = await this.store.get<{ digest: string }>(key);
    if (applied) {
      if (applied.value.digest !== digest) throw new Conflict();
      return { saved: true };
    }
    if (input.version !== current.version) throw new Conflict();
    let changes;
    try {
      changes = Object.hasOwn(input, 'rule') ? ruleChange(current, input.rule) : settingsChanges(current, input.settings);
    } catch { throw new InvalidEdit(); }
    if (!changes.length) return { saved: false };
    const bot = new MailBot(this.store, { now: this.now });
    const saved = await bot.updateSettings({ key: 'CONFIG', revision: memory.configRevision, value: current }, changes, 'theia', key, digest);
    if (!saved && (await this.store.get<{ digest: string }>(key))?.value.digest !== digest) throw new Conflict();
    return { saved: true };
  }

  private async saveMemory(key: string, memory: Awaited<ReturnType<Records['memory']>>, revision: number,
    items: MemoryItem[], context: Topic | null) {
    const { conditions, writes, pending } = memoryChanges(key, memory.rows, items);
    if (writes.length > 98) throw new InvalidEdit();
    conditions.push({ key: 'CONFIG', revision: memory.configRevision }, { key, revision: revision || null });
    writes.push({ key, value: { context, ...(pending.length ? { pending } : {}) } });
    if (!await this.store.commit(conditions, writes)) throw new Conflict();
  }

  async editMemory(raw: unknown, scope: MemoryScope = 'personal') {
    const key = memoryKey(scope);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InvalidEdit();
    const input = raw as Record<string, unknown>;
    const memory = await this.memory(key, true);
    if (input.version !== memory.version || memory.busyUntil > this.now()) throw new Conflict();
    let items = changeItems(memory.items, input, this.now());
    let context = memory.context;
    // Older clients still submit a complete profile, plus a separate recent-topic reset.
    if (!items && typeof input.profile === 'string' && Array.from(input.profile).length <= 2400 &&
        typeof input.clearRecent === 'boolean' && Object.keys(input).length === 3) {
      const retained = input.clearRecent ? [] : memory.items.filter(note => note.kind === 'summary');
      const legacy = readItems(key, { profile: input.profile }, []).items;
      items = [...legacy, ...retained];
      if (input.clearRecent) context = null;
    }
    if (!items) throw new InvalidEdit();
    await this.saveMemory(key, memory, memory.revision, items, context);
    return { saved: true };
  }

  async voiceSettings() {
    const config = await this.store.get('CONFIG');
    if (!config) throw new Conflict();
    const settings = parseBotConfig(config.value);
    if (settings.clearing) throw new Conflict();
    return { epoch: settings.clearedAt ?? 0, enabled: !!this.ai && settings.aiEnabled && settings.monitoringEnabled };
  }

  async workoutIntensity(raw: unknown): Promise<Intensity> {
    if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== 4) throw new InvalidEdit();
    const { activity, title, minutes, note } = raw as { activity: Activity; title: string; minutes: number; note: string };
    if (typeof activity !== 'string' || !Object.hasOwn(activities, activity) ||
        typeof title !== 'string' || !title.trim() || title.length > 60 ||
        typeof note !== 'string' || note.length > 1000 || !Number.isFinite(minutes) || minutes < 0.1 || minutes > 1440) throw new InvalidEdit();
    if (activity === '散歩') {
      const estimate = walkingIntensity(note, minutes);
      if (estimate) return estimate;
    }
    const fallback = { mets: activities[activity], basis: '強度の手がかりが不足しているため、種目の目安を使います。' };
    const ai = this.ai?.workoutEstimate;
    if (!note.trim() || !ai) return fallback;
    const bot = new MailBot(this.store, { now: this.now });
    const config = await bot.config();
    if (!config.aiEnabled || !config.monitoringEnabled) return fallback;
    const input = { text: `種目：${title}。実働時間：${minutes}分（タイマー計測済み）。強度だけ推定する。メモ：${note}`,
      images: [], weightKg: config.weightKg };
    const result = await bot.evaluate(config, ai.estimateMicros(input), () => ai.exercise(input), parseExerciseEstimate, 1)
      .catch(() => undefined);
    if (!result || result.mets === null) return { ...fallback, basis: 'AIで推定できなかったため、種目の目安を使います。' };
    return { mets: Math.round(result.mets * 10) / 10, basis: 'メモと実働時間からAIが推定しました。' };
  }

  async coach(raw: unknown) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).some(k => !['activity', 'custom', 'seconds', 'pauses', 'loops', 'previous', 'final', 'image'].includes(k))) throw new InvalidEdit();
    const { activity, custom, seconds, pauses, loops, previous, final, image } = raw as CoachInput;
    if (typeof activity !== 'string' || !Object.hasOwn(activities, activity) || typeof final !== 'boolean' ||
        ![seconds, pauses, loops].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 86400) ||
        (custom !== undefined && (activity !== 'その他' || typeof custom !== 'string' || !custom.trim() || custom.length > 60 || /[\p{Cc}\p{Cf}]/u.test(custom))) ||
        !Array.isArray(previous) || previous.length > 4 || previous.some(s => typeof s !== 'string' || Array.from(s).length > maxCheerLength) ||
        (image !== undefined && (final || typeof image !== 'string'))) throw new InvalidEdit();
    const bot = new MailBot(this.store, { now: this.now });
    const settings = await bot.config();
    const coach = this.ai?.coach;
    if (!coach || !settings.monitoringEnabled || !settings.aiEnabled) return;
    const photo = image === undefined ? undefined : (await chatImages([image]).catch(() => { throw new InvalidEdit(); }))[0];
    const facts = { activity, ...(custom ? { custom: custom.trim() } : {}), seconds, pauses, loops, previous, final };
    const input = { ...facts, ...(photo ? { image: photo } : {}) };
    // Reserve for the persona, prompt, JSON schema and full completion budget, including the low-detail frame.
    const cost = Math.ceil((Buffer.byteLength(JSON.stringify(facts)) + 16000 + (photo ? 308 : 0)) * 0.20 + 2048 * 1.20);
    return bot.evaluate(settings, cost, () => coach.call(this.ai, input), raw => {
      if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== 2) return;
      const { reply, expression } = raw as { reply: string; expression: 'happy' | 'encourage' | 'normal' };
      if (typeof reply !== 'string' || !reply.trim() || Array.from(reply).length > maxCheerLength ||
          /[\p{Cc}\p{Cf}<>\[\]@]|https?:/iu.test(reply) || coercive(reply) || previous.includes(reply.trim()) ||
          !['happy', 'encourage', 'normal'].includes(expression)) return;
      return { reply: reply.trim(), expression };
    }, 1, photo ? 1 : 0).catch(() => undefined);
  }

  // Talos uses the same personal memory, budget, record lookup and chat turn as Theia.
  async voiceTurn(seconds: number, recognize: () => Promise<string>, recent: ChatInput['recent'], epoch: number,
    actor?: Actor, confirmation?: string, image?: string, memoOnly = false) {
    const memory = await this.memory(memoryKey('personal'));
    if (memory.epoch !== epoch) throw new Conflict();
    if (!this.ai || !memory.settings.aiEnabled || !memory.settings.monitoringEnabled) return { error: 'ai_disabled' } as const;
    const bot = new MailBot(this.store, { now: this.now });
    const question = await bot.evaluate(memory.settings, seconds * microsPerSecond, async () => ({
      result: await recognize(), inputTokens: 0, outputTokens: 0,
    }), raw => typeof raw === 'string' && raw.trim() && raw.length <= 500 ? raw.trim() : undefined, 1)
      .catch(() => undefined);
    if (question === null) return { error: 'budget' } as const;
    if (!question) return { error: 'recognition' } as const;
    if (memoOnly) return { question, reply: '', text: question, expression: 'normal' } as const;
    if (!image && actor && confirmation && /^確定[。！!]?$/u.test(question)) {
      const reply = await confirmEdit(this, actor, confirmation, this.now());
      return { question, reply, text: reply, expression: 'happy' } as const;
    }
    const today = localTime(this.now(), memory.settings.defense.timezone).slice(0, 10);
    const { answer } = await this.chat({ version: memory.version, question, recent, period: 'week', start: today, end: today },
      'personal', actor, image);
    if (!answer?.reply) return { error: 'reply', question } as const;
    return { question, ...(answer.change ? { change: answer.change } : {}), reply: answer.reply, text: answer.text, expression: answer.expression ?? 'normal' } as const;
  }

  async chat(raw?: unknown, scope: MemoryScope = 'personal', actor?: Actor, normalizedPhoto?: string): Promise<{ version: string; answer?: Answer }> {
    const key = memoryKey(scope);
    const memory = await this.memory(key, raw !== undefined);
    const { context, version, epoch, configRevision, settings, busyUntil } = memory;
    let revision = memory.revision;
    if (raw === undefined) return { version };
    if (!raw || typeof raw !== 'object') throw new InvalidEdit();
    const input = raw as Record<string, unknown>;
    if (input.version !== version) throw new Conflict();
    const guard = { key: 'CONFIG', revision: configRevision };
    if (Object.hasOwn(input, 'clear')) throw new InvalidEdit();
    let answer: Answer;
    let nextItems = memory.items;
    if (busyUntil > this.now()) throw new Conflict();
    const { question, start, end, period } = input;
    if (typeof question !== 'string' || question.length > 500 ||
      !validDate(start) || !validDate(end) || end < start ||
      (period !== 'day' && period !== 'week' && period !== 'month' && period !== 'custom')) throw new InvalidEdit();
    const recent = recentTurns(input.recent);
    const images = normalizedPhoto ? [normalizedPhoto] : await chatImages(input.images).catch(() => { throw new InvalidEdit(); });
    if (!question.trim() && !images.length) throw new InvalidEdit();
    if (actor) await discard(actor);
    const finish = async (reply: Answer, next: Topic | null) => {
      await this.saveMemory(key, memory, revision, nextItems, next);
      return { version: this.memoryVersion(key, epoch, revision + 1), answer: reply };
    };
    const support = immediateSupport(question);
    if (support) return finish({ text: support, reply: support, expression: 'normal' }, null);
    if (!images.length && isQuestList(question)) {
      const board = await this.quests.read(scope === 'personal');
      if (board.epoch !== epoch) throw new Conflict();
      return finish(questAnswer(board, question), null);
    }
    const history = await this.read();
    if (history.epoch !== epoch) throw new Conflict();
    const selected = range(period, start, end);
    const now = this.now();
    const lookup = (query: string) => ask(history, selected, query, context ? { ...selected, ...context } : undefined, now);
    answer = lookup(question);
    if (this.ai && settings.aiEnabled && settings.monitoringEnabled) {
      const { meal, weightKg, defense, monthlyBudgetUsd, monitoringEnabled, notificationsEnabled, notificationFields } = settings;
      const allowAddition = !!actor && scope === 'personal' && wantsAddition(question);
      const options = actor && scope === 'personal' && !allowAddition ? await candidates(this, history, question) : undefined;
      const shared = scope === 'personal' ? (await this.memory(memoryKey('shared'), true)).items : [];
      const { profile, summary, topics, sharedNotes } = recall(memory.items, question, recent, shared);
      // Only consult the owner's active goals when the question asks for them.
      const aspirations = scope === 'personal' && /大願|願い|長期目標/.test(question)
        ? (await this.quests.read()).nodes.filter(n => n.kind === 'goal' && ['todo', 'active'].includes(n.phase))
          .slice(0, 5).map(n => n.title) : undefined;
      const data: ChatInput = { ...(sharedNotes.length ? { sharedNotes } : {}),
        ...(aspirations ? { aspirations } : {}), ...(allowAddition ? { allowAddition } : {}), ...(options ? { targets: options.targets } : {}), question, images, recent, profile, summary, topic: context ? JSON.stringify(context) : '',
        now: localTime(now, defense.timezone) + defense.timezone.slice(3),
        settings: { meal: { kcal: meal.kcal, cutoff: meal.cutoff }, weightKg: (weightTotals(history.entries).value ?? weightKg * 100) / 100, defense, monthlyBudgetUsd,
          monitoringEnabled, notificationsEnabled, notificationFields,
          rules: settings.rules.filter(rule => rule.enabled).map(({ category, condition }) => ({ category, condition })) },
        facts: answer.context ? answer.text : '' };
      // Claim the turn before charging the shared budget. A concurrent clear invalidates this claim.
      const claimed = await this.store.commit([guard, { key, revision: revision || null }],
        [{ key, value: { ...memory.raw, context, busyUntil: this.now() + 20000 } }]);
      if (!claimed) throw new Conflict();
      revision++;
      const ai = this.ai;
      const bot = new MailBot(this.store, { now: this.now });
      const result = await bot.evaluate(settings, ai.chatMicros(data), () => ai.chat(data), parseChatReply, 1, images.length)
        .catch(() => undefined);
      if (result) {
        if (!/覚えないで|覚えなくていい|記憶しないで|メモリに(?:残さないで|入れないで)|記憶に残さないで/.test(question)) {
          nextItems = remember(memory.items, topics, result, question, data.now, now);
        }
        const direct = !allowAddition && answer.context && (['scores', 'penalty', 'reward', 'neutral'].includes(answer.context.subject) ||
          (['meal', 'exercise'].includes(answer.context.subject) && ['average', 'compare'].includes(answer.context.intent)));
        const facts = direct ? answer : !allowAddition && result.lookup ? lookup(result.lookup) : undefined;
        answer = { ...(facts?.context ? facts : {}), ...(result.proposal ? { proposal: result.proposal } : {}), expression: result.expression ?? 'normal', reply: result.reply,
          text: facts?.context ? facts.text + '\n\n' + result.reply : result.reply };
        const request = allowAddition ? result.addition : options ? result.edit : undefined;
        if (request && actor) {
          const change = await propose(actor, history, options, request, now, { question, weightKg: data.settings.weightKg, configRevision });
          if (change) answer.change = change;
          else answer.notice = allowAddition ? '内容・日時・数値を確認してくれ。支出は金額と申し開きも一緒に頼むぞ。' :
            'むむっ、変更案を作れなかったぞ。対象と変更内容を確認してくれ。';
        }
      } else {
        answer = { ...answer, notice: result === null ? 'AIの利用上限に達しました。記録検索を使えます。' : 'AIの応答を取得できませんでした。記録検索を使えます。' };
      }
    } else if (this.ai) {
      answer = { ...answer, notice: 'AIは停止中です。記録検索を使えます。' };
    }
    return finish(answer, topic(answer.context) ?? context);
  }

  // Read-time migration leaves the bot ledger and the original decisions intact.
  async read(aggregateOnly = false): Promise<History> {
    const configRow = await this.store.get('CONFIG');
    if (!configRow) throw new Conflict();
    const config = parseBotConfig(configRow.value);
    if (config.clearing) throw new Conflict();
    const [spends, meals, cases, late, overrides, mails, reports, exercises, weights, weightDays] = await Promise.all([
      this.store.query<SpendingEvent>('SPEND#'), this.store.query<Meal>('MEAL#'),
      this.store.query<DefenseCase>('CASE#'), aggregateOnly ? [] : this.store.query<LateExplanation>('LATE#'),
      this.store.query<Overlay>('THEIA#'), aggregateOnly ? [] : this.store.query<MailReceipt>('MAIL#'),
      this.store.query<MealReport>('MEALREPORT#'),
      this.store.query<ExerciseRecord>('EXERCISE#'),
      this.store.query<WeightRecord>('WEIGHT#'),
      this.store.query<WeightDay>('WEIGHTDAY#'),
    ]);
    const entries = new Map<string, Entry>();
    const names = new Map(mails.map(r => [r.key.split('#')[1], r.value.matches]));
    const lateById = new Map(late.map(r => [r.key.slice(5), r.value]));
    function add(key: string, recordedAt: number, fields: Fields, description: string) {
      const id = hash(key);
      entries.set(id, { ...fields, id, recordedAt, description, origin: 'bot', revision: 0, defense: null });
    }
    for (const { key, value } of spends) {
      const foreign = value.foreignAmount;
      const name = names.get(key.split('#')[2])?.find(m => m.category === value.category)?.restaurant;
      add(key, value.receivedAt, { category: value.category, currency: foreign?.currency ?? 'JPY',
        value: foreign?.minorUnits ?? value.amountJPY ?? null, title: value.title ?? name ?? '', note: value.note ?? '',
        occurredAt: value.occurredAt ?? null, excluded: value.duplicateOf ? 'duplicate' : null }, '');
      if (value.duplicateOf) entries.get(hash(key))!.duplicateOf = value.duplicateOf;
    }
    for (const { key, value } of meals) {
      if (value.state !== 'done') continue;
      add(key, value.submittedAt, { category: 'meal', currency: 'kcal', value: value.kcal ?? null,
        title: value.summary && value.summary !== '不明' ? value.summary : '', note: value.note ?? '', occurredAt: value.occurredAt ?? null, excluded: null }, value.message);
    }
    for (const { key, value } of weights) {
      if (!Number.isInteger(value.value)) continue;
      add(key, value.submittedAt, { category: 'weight', currency: 'kg', value: value.value,
        title: '', note: value.note ?? '', occurredAt: value.occurredAt, excluded: null }, '');
    }
    const unlinked: Explanation[] = [];
    const scores: Score[] = [];
    for (const { key, value } of weightDays) {
      if (!value.score) continue;
      scores.push({ id: hash(key), date: value.date, source: 'weight', subject: scoreSources.weight,
        outcome: 'penalty', points: value.score, reason: value.message, defense: null, report: null, excluded: null, entryId: null });
    }
    for (const { key, value } of exercises) {
      if (value.state !== 'done') continue;
      const { submittedAt, occurredAt, summary, message, kcal, score, minutes, mets, weightKg } = value;
      add(key, submittedAt, { category: 'exercise', currency: 'kcal', value: kcal,
        title: summary, note: value.note ?? '', occurredAt: occurredAt ?? null, excluded: null }, message);
      const entry = entries.get(hash(key))!;
      entry.exercise = { minutes, mets, weightKg, score, kcal };
      scores.push({ id: hash('REWARD#' + key), date: localTime(occurredAt ?? submittedAt, config.defense.timezone).slice(0, 10),
        source: 'exercise', subject: summary, outcome: 'reward', points: score, reason: message,
        defense: null, report: null, excluded: null, entryId: entry.id });
    }
    for (const { value } of cases) {
      const info = explanation(value, lateById.get(value.id));
      const entry = value.sourceKey ? entries.get(hash(value.sourceKey)) : undefined;
      if (info.score !== null) {
        scores.push({ id: hash('CASE#' + value.id), date: localTime(info.decidedAt ?? info.openedAt, config.defense.timezone).slice(0, 10),
          source: value.category === 'meal' ? 'meal' : 'spend', subject: info.subject, outcome: info.score === 0 ? 'neutral' : 'penalty',
          points: info.score, reason: info.rationale, defense: info, report: null, excluded: null, entryId: entry?.id ?? null });
      }
      if (!entry) {
        unlinked.push(info);
        continue;
      }
      entry.defense = info;
      const summary = value.summary ?? lateById.get(value.id)?.summary;
      if (entry.category !== 'meal' && summary && summary !== '不明') entry.title = summary;
    }
    for (const row of [...meals, ...weights, ...exercises]) {
      const entry = entries.get(hash(row.key));
      if (entry && 'visibility' in row.value && row.value.visibility === 'private') entry.visibility = 'private';
    }
    for (const { key, value, revision } of overrides) {
      const id = key.slice(6);
      const base = entries.get(id);
      if (!base && !value.manual) continue;
      const { category, currency, occurredAt, title, note, excluded } = value;
      entries.set(id, { ...base, id, revision, category, currency, occurredAt,
        ...(value.visibility === 'private' ? { visibility: 'private' as const } : {}),
        ...(value.exercise ? { exercise: value.exercise } : {}), title: title.trim() || base?.title || '', note, excluded,
        value: value.value, recordedAt: base?.recordedAt ?? value.recordedAt, origin: base?.origin ?? 'manual',
        description: base?.description ?? '', defense: base?.defense ?? null });
    }
    for (const { key, value } of reports) {
      const { period, start, end, count, kcal, outcome, score, message } = value;
      if (value.state !== 'done' || (outcome !== 'penalty' && outcome !== 'reward') ||
          !Number.isInteger(score) || score < 0 || score > 100 || !validDate(start) || !validDate(end) ||
          !['day', 'week', 'month'].includes(period)) continue;
      scores.push({ id: hash(key), date: end, source: period, subject: scoreSources[period], outcome,
        points: score, reason: message, defense: null, report: { start, end, count, kcal }, excluded: null, entryId: null });
    }
    const corrections = await this.store.query<Correction>('THEIACORR#');
    const byScore = new Map(scores.map(score => [score.id, score]));
    for (const { key, value } of corrections.sort((a, b) => a.key.localeCompare(b.key))) {
      const score = byScore.get(key.split('#')[1]!);
      if (!score?.defense) continue;
      (score.corrections ??= []).push(value);
      score.points = score.defense.score = value.after.points;
      score.reason = score.defense.rationale = value.after.reason;
      score.outcome = score.points === 0 ? 'neutral' : 'penalty';
    }
    for (const score of scores) {
      const entry = score.entryId && entries.get(score.entryId);
      if (!entry) continue;
      score.excluded = entry.excluded;
      score.subject = entry.title || score.subject;
      if (score.source === 'exercise') {
        score.date = localTime(entry.occurredAt ?? entry.recordedAt, config.defense.timezone).slice(0, 10);
        if (entry.exercise) score.points = entry.exercise.score;
      }
    }
    if ((await this.store.get('CONFIG'))?.revision !== configRow.revision) throw new Conflict();
    return { epoch: config.clearedAt ?? 0, timezone: config.defense.timezone, cutoff: config.meal.cutoff,
      entries: [...entries.values()].sort((a, b) => (b.occurredAt ?? b.recordedAt) - (a.occurredAt ?? a.recordedAt) || b.recordedAt - a.recordedAt), unlinked,
      scores: scores.sort((a, b) => b.date.localeCompare(a.date) || (b.defense?.decidedAt ?? 0) - (a.defense?.decidedAt ?? 0)) };
  }

  async reviews(): Promise<Review[]> {
    const [mails, resolved] = await Promise.all([
      this.store.query<MailReceipt>('MAIL#'), this.store.query<Review['resolution']>('REVIEW#'),
    ]);
    const resolutions = new Map(resolved.map(row => [row.key.slice(7), row.value]));
    return mails.filter(row => row.value.verdict === 'abstain').map(({ key, value }) => ({
      id: key.slice(5), at: value.receivedAt ?? value.at, ...(value.senderDomain ? { domain: value.senderDomain } : {}),
      reason: value.reasonCode, ...(resolutions.has(key.slice(5)) ? { resolution: resolutions.get(key.slice(5))! } : {}),
    })).sort((a, b) => b.at - a.at);
  }

  async review(raw: unknown) {
    if (!raw || typeof raw !== 'object') throw new InvalidEdit();
    const { id, epoch, record } = raw as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || !Number.isSafeInteger(epoch) ||
        Object.keys(raw).length !== 3) throw new InvalidEdit();
    if (record !== null) {
      if (!validate(record) || record.id || record.epoch !== epoch || group(record.category) !== 'spend') throw new InvalidEdit();
      return this.save(record, id);
    }
    const config = await this.store.get('CONFIG');
    if (!config) throw new Conflict();
    const settings = parseBotConfig(config.value);
    if (settings.clearing || epoch !== (settings.clearedAt ?? 0)) throw new Conflict();
    const key = 'REVIEW#' + id;
    const prior = await this.store.get<Review['resolution']>(key);
    if (prior?.value?.entryId === null) return null;
    const mail = await this.store.get<MailReceipt>('MAIL#' + id);
    if (!mail || mail.value.verdict !== 'abstain' || prior) throw new Conflict();
    if (!await this.store.commit([{ key: 'CONFIG', revision: config.revision }, { key: mail.key, revision: mail.revision },
      { key, revision: null }], [{ key, value: { at: this.now(), entryId: null } }])) throw new Conflict();
    return null;
  }

  async correct(raw: unknown) {
    if (!raw || typeof raw !== 'object') throw new InvalidEdit();
    const { id, epoch, revision, points, reason, operation } = raw as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || typeof operation !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(operation) || typeof points !== 'number' || !Number.isInteger(points) ||
        points < 0 || points > 100 || typeof reason !== 'string' || !reason.trim() || reason.length > 180 ||
        Object.keys(raw).length !== 6) throw new InvalidEdit();
    const config = await this.store.get('CONFIG');
    if (!config) throw new Conflict();
    const history = await this.read();
    const score = history.scores.find(item => item.id === id);
    if (!score?.defense || epoch !== history.epoch) throw new Conflict();
    const opKey = 'THEIAOP#' + operation;
    const digest = hash(JSON.stringify(raw));
    const previous = await this.store.get<{ digest: string }>(opKey);
    if (previous?.value.digest === digest) return;
    if (previous || revision !== (score.corrections?.length ?? 0)) throw new Conflict();
    const key = 'THEIACORR#' + id + '#' + String(revision).padStart(12, '0');
    const value: Correction = { at: this.now(), before: { points: score.points, reason: score.reason },
      after: { points, reason: reason.trim() } };
    if (!await this.store.commit([{ key: 'CONFIG', revision: config.revision }, { key, revision: null },
      { key: opKey, revision: null }], [{ key, value }, { key: opKey, value: { digest } }])) throw new Conflict();
  }

  async register(raw: unknown, expectedRevision?: number, approved?: {
    weightKg?: number;
    mealDescription?: string;
    commit: (id: string, caseId?: string) => StoreChange;
  }): Promise<string> {
    if (!raw || typeof raw !== 'object' || Object.keys(raw).some(key => !['record', 'explanation', 'exercise'].includes(key))) throw new InvalidEdit();
    const { record, explanation, exercise } = raw as Registration;
    if (!validate(record) || record.id || record.revision || record.excluded || record.occurredAt === null ||
        record.occurredAt > this.now() || typeof explanation !== 'string' || explanation.length > 1000 ||
        (record.category !== 'exercise' && exercise !== undefined)) throw new InvalidEdit();
    const { operation, epoch, occurredAt, category, currency, note, value } = record;
    const title = record.title.trim();
    const kind = group(category);
    if ((kind !== 'weight' && !title) || (kind === 'spend' && (!explanation.trim() || !value)) ||
        (kind === 'weight' && (currency !== 'kg' || value === null || value < 100 || value > 50000)) ||
        (kind === 'spend' && ['kg', 'kcal'].includes(currency)) ||
        (kind !== 'weight' && kind !== 'spend' && currency !== 'kcal')) throw new InvalidEdit();
    const bot = new MailBot(this.store, { now: this.now });
    const opKey = 'THEIAOP#' + operation;
    const digest = hash(JSON.stringify(raw));
    for (let attempt = 0; attempt < 8; attempt++) {
      const { value: config, revision } = await bot.configRecord();
      if (epoch !== (config.clearedAt ?? 0)) throw new Conflict();
      const previous = await this.store.get<{ digest: string; id: string }>(opKey);
      if (previous) {
        if (previous.value.digest !== digest) throw new Conflict();
        return previous.value.id;
      }
      if (expectedRevision !== undefined && expectedRevision !== revision) throw new Conflict();
      if (!config.monitoringEnabled || !config.notificationsEnabled || (kind !== 'weight' && !config.aiEnabled)) {
        throw new RegistrationError('記録には観測・通知・AI判定を有効にしてください。');
      }
      const now = this.now();
      const key = kind.toUpperCase() + '#' + opaque(operation);
      const id = hash(key);
      const conditions: Condition[] = [{ key: 'CONFIG', revision }, { key: opKey, revision: null }, { key, revision: null }];
      const writes: Write[] = [{ key: opKey, value: { digest, id } }];
      let item: DefenseCase | undefined;
      let event;
      if (category === 'meal') {
        const estimate = { kcal: value, summary: approved?.mealDescription ?? title, message: 'ふふん！ 食事の奉告を受け取ったぞ。' };
        if (value === null || (!approved && !parseMealEstimate(estimate))) throw new InvalidEdit();
        const result = await bot.meals.register(key, config, occurredAt, { ...estimate, kcal: value }, note, conditions, writes, !approved);
        if (!result) throw new RegistrationError('食事記録を有効にし、集計中の食事日時を指定してください。');
        item = result.item;
      } else if (category === 'exercise') {
        if (!exercise || typeof exercise !== 'object' || Object.keys(exercise).some(key => !['minutes', 'mets'].includes(key))) throw new InvalidEdit();
        const { minutes, mets } = exercise;
        const estimate = { minutes, mets, summary: title, score: exerciseReward(minutes, mets), message: lines.happy };
        if ((!approved && !parseExerciseEstimate(estimate)) || !Number.isFinite(minutes) || !Number.isFinite(mets)) throw new InvalidEdit();
        const weightKg = approved?.weightKg ?? await latestWeight(this.store, now, config.weightKg);
        const kcal = exerciseCalories(minutes, mets, weightKg);
        if (!approved && kcal > 100000) throw new InvalidEdit();
        if (value !== null && value !== kcal) throw new Conflict();
        event = bot.exercises.record(key, { ...estimate, occurredAt, submittedAt: now, weightKg, kcal, state: 'done', note }, config, writes);
      } else if (category === 'weight') {
        writes.push({ key, value: { occurredAt, submittedAt: now, value, note } });
        writes.push(bot.recordNotice('体重を記録したぞ。', config));
      } else {
        const amount = currency === 'JPY' ? { amountJPY: value } : { amountJPY: null, foreignAmount: { currency, minorUnits: value! } };
        const event: SpendingEvent = { schemaVersion: '2.0', count: 1, category, receivedAt: now, occurredAt, title, note, ...amount };
        writes.push({ key, value: event });
        const deadline = deadlineAt(now, config.defense);
        item = { schemaVersion: '2.0', id: opaque('chat:' + operation).slice(0, 24), category, ...amount, sourceKey: key, summary: title,
          state: 'queued', openedAt: now, deadline, detectedLocal: deadlineLabel(now, config.defense), deadlineLocal: deadlineLabel(deadline, config.defense),
          notificationEpoch: config.notificationEpoch, monitoringSince: config.monitoringSince };
      }
      if (!approved && item && !explanation.trim()) throw new RegistrationError('目標を超える食事には申し開きが必要です。');
      if (category === 'weight' || category === 'exercise') await markActivity(this.store, now, conditions, writes);
      if (item && !approved) bot.inlineReview(item, explanation.trim(), operation, writes);
      const extra = approved ? [approved.commit(id, item?.id)] : [];
      if (await commitEvent(this.store, this.now, conditions, writes, event, [], extra)) return id;
    }
    throw new Conflict();
  }

  async save(raw: unknown, reviewId?: string, approved?: {
    guards: Condition[];
    exercise?: Entry['exercise'];
    expenseCase?: Condition;
    commit: () => StoreChange;
  }): Promise<string> {
    if (!validate(raw)) throw new InvalidEdit();
    const { operation, id, revision, epoch, ...fields } = raw;
    const kind = group(fields.category);
    const unit = kind === 'spend' ? null : kind === 'weight' ? 'kg' : 'kcal';
    if ((unit ? fields.currency !== unit : fields.currency === 'kg' || fields.currency === 'kcal') ||
      (kind === 'weight' && (fields.value === null || fields.value < 100 || fields.value > 50000 || fields.occurredAt === null)) ||
      (unit === 'kcal' && (fields.value ?? 0) > 100000 && !approved?.exercise && fields.excluded === null) ||
      (!id && fields.category === 'exercise') ||
      (!id && (revision !== 0 || fields.occurredAt === null)) || (fields.occurredAt ?? 0) > this.now()) throw new InvalidEdit();
    const opKey = 'THEIAOP#' + operation;
    const target = id || hash(opKey);
    const digest = hash(JSON.stringify(reviewId ? [raw, reviewId] : raw));
    const configRow = await this.store.get('CONFIG');
    if (!configRow) throw new Conflict();
    const config = parseBotConfig(configRow.value);
    if (config.clearing || epoch !== (config.clearedAt ?? 0)) throw new Conflict();
    const prior = await this.store.get<{ digest: string }>(opKey);
    if (prior) {
      if (prior.value.digest !== digest) throw new Conflict();
      return target;
    }
    const existing = id ? (await this.read(!!approved)).entries.find(e => e.id === id) : undefined;
    if (id && (!existing || existing.revision !== revision || group(existing.category) !== group(fields.category))) throw new Conflict();
    const key = 'THEIA#' + target;
    const exercise = approved?.exercise ?? existing?.exercise;
    const value: Overlay = { ...fields, ...(existing?.visibility ? { visibility: existing.visibility } : {}),
      ...(exercise ? { exercise } : {}), manual: !existing || existing.origin === 'manual',
      recordedAt: existing?.recordedAt ?? this.now(), updatedAt: this.now() };
    const conditions: Condition[] = [{ key: 'CONFIG', revision: configRow.revision },
      { key, revision: revision || null }, { key: opKey, revision: null }];
    const writes: Write[] = [{ key, value }, { key: opKey, value: { digest } }];
    if (approved) {
      for (const guard of approved.guards) {
        const same = conditions.find(c => c.key === guard.key);
        if (same && same.revision !== guard.revision) throw new Conflict();
        if (!same) conditions.push(guard);
      }
    }
    const deletes: string[] = [];
    if (approved?.expenseCase) {
      const guard = approved.expenseCase;
      const row = await this.store.get<DefenseCase>(guard.key);
      if (kind !== 'spend' || !existing || !row || row.revision !== guard.revision ||
          row.value.id !== existing.defense?.caseId || row.value.judgment || row.value.state === 'cancelled') throw new Conflict();
      conditions.push(guard);
      if (fields.excluded) {
        // Cancel the worker's claim before it can publish a judgment, even if it is already reviewing.
        const due = await this.store.get('DUE#' + row.value.id);
        if (due) {
          conditions.push({ key: due.key, revision: due.revision });
          deletes.push(due.key);
        }
        writes.push({ key: row.key, value: { ...row.value, state: 'cancelled', cancelledByExclusion: true, decidedAt: value.updatedAt } });
      } else if (fields.category !== existing.category) {
        writes.push({ key: row.key, value: { ...row.value, category: fields.category } });
      }
    }
    if (fields.category === 'meal') {
      const marker = await this.store.get(mealRevisionKey);
      const guard = conditions.find(c => c.key === mealRevisionKey);
      if (guard && guard.revision !== (marker?.revision ?? null)) throw new Conflict();
      if (!guard) conditions.push({ key: mealRevisionKey, revision: marker?.revision ?? null });
      writes.push({ key: mealRevisionKey, value: { updatedAt: value.updatedAt } });
    }
    if (kind === 'weight' || kind === 'exercise') {
      const guard = conditions.find(c => c.key === activityRevisionKey);
      if (guard) writes.push({ key: activityRevisionKey, value: { updatedAt: value.updatedAt } });
      else await markActivity(this.store, value.updatedAt, conditions, writes);
    }
    if (reviewId) {
      const mail = await this.store.get<MailReceipt>('MAIL#' + reviewId);
      if (!mail || mail.value.verdict !== 'abstain') throw new Conflict();
      const reviewKey = 'REVIEW#' + reviewId;
      conditions.push({ key: mail.key, revision: mail.revision }, { key: reviewKey, revision: null });
      writes.push({ key: reviewKey, value: { at: this.now(), entryId: target } });
    }
    const saved = await this.store.commit(conditions, writes, deletes, approved ? [approved.commit()] : []);
    if (!saved && (await this.store.get<{ digest: string }>(opKey))?.value.digest !== digest) throw new Conflict();
    return target;
  }
}
