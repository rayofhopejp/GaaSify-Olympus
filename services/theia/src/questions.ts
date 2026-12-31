import { amount, categories, entriesInRange, localDate, localTime, range, totals, yen, group, units, dailyCalories, weightTotals,
  outcomes, scoreSources, scoresInRange, scoreTotals } from './model.js';
import type { Bounds, Category, Entry, History, Period, MetricUnit, ScoreSource } from './model.js';

type Subject = Category | 'spend' | 'all' | 'scores' | 'reward' | 'penalty' | 'neutral';
type ScoreScope = ScoreSource | 'food';
type Intent = 'sum' | 'count' | 'average' | 'maximum' | 'recent' | 'list' | 'compare' | 'defense';
export interface Conversation {
  subject: Subject;
  intent: Intent;
  start: string;
  end: string;
  previous: string;
  previousEnd: string;
  scoreScope?: ScoreScope;
}
export type Topic = Pick<Conversation, 'subject' | 'intent' | 'scoreScope'>;
export interface Answer {
  change?: import('@gaasify/contracts/chat-edit').ChatPreview;
  proposal?: import('@gaasify/contracts/quest').Proposal;
  text: string;
  reply?: string;
  expression?: import('@gaasify/contracts/expressions').SpeechPose;
  ticket?: string;
  speechNotice?: string;
  notice?: string;
  context?: Conversation;
}
const day = 86400000;
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
export const labels = { ...categories, ...outcomes, scores: '見直し点と祝福', spend: '支出', all: '年代記' };
const help: Answer = { text: '「今月の出前はいくら？」「昨日の食事は？」「今週の裁定と祝福は？」など、期間と知りたい内容を教えてください。' };

function dates(query: string, today: string, selected: Bounds, prior?: Conversation) {
  const base = Date.parse(today);
  const exact = query.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/);
  if (exact) {
    const date = [exact[1], exact[2]!.padStart(2, '0'), exact[3]!.padStart(2, '0')].join('-');
    if (!Number.isFinite(Date.parse(date)) || iso(Date.parse(date)) !== date) return;
    return range('day', date);
  }
  const recent = query.match(/(?:過去|直近|最近)(\d{1,3})日/);
  if (recent && Number(recent[1]) > 0) return range('custom', iso(base - (Number(recent[1]) - 1) * day), today);
  const periods: [RegExp, Period, number][] = [
    [/一昨日|おととい/, 'day', -2], [/昨日|きのう/, 'day', -1], [/今日|きょう/, 'day', 0],
    [/先々週/, 'week', -2], [/先週/, 'week', -1], [/今週/, 'week', 0],
    [/先々月/, 'month', -2], [/先月/, 'month', -1], [/今月/, 'month', 0],
  ];
  const first = periods.filter(([pattern]) => pattern.test(query))
    .sort(([left], [right]) => query.search(left) - query.search(right))[0];
  if (first) {
    const [, period, shift] = first;
    if (prior && shift === -1 && /^(昨日|先週|先月)と(?:比べ|比較)/.test(query) &&
      prior.previous === range(period, today).previous) return prior;
    const point = new Date(base);
    if (period === 'month') point.setUTCMonth(point.getUTCMonth() + shift, 1);
    else point.setUTCDate(point.getUTCDate() + shift * (period === 'week' ? 7 : 1));
    return range(period, iso(point.getTime()));
  }
  if (/前期間|前の期間/.test(query) && !/比較|比べ|差/.test(query)) {
    const current = prior ?? selected;
    return range('custom', current.previous, current.previousEnd);
  }
  if (/全期間|これまで|今まで/.test(query)) return range('custom', '1970-01-01', today);
  if (prior && !/この期間|表示中|選択中/.test(query)) return prior;
  return selected;
}

function topic(query: string): Subject | undefined {
  const reward = /祝福|褒美|ごほうび|報酬|ボーナス/.test(query);
  const penalty = /見直し点|罰|ペナルティ/.test(query);
  if (reward && (penalty || /裁定/.test(query))) return 'scores';
  if (reward) return 'reward';
  if (/見直し不要|罰なし|罰を免れ|罰ゼロ/.test(query)) return 'neutral';
  if (penalty) return 'penalty';
  if (/裁定|報告の点数|スコア|点数/.test(query) && !/申し開き|告解/.test(query)) return 'scores';
  if (/支出|出費|買い物/.test(query) && /食事|カロリー|kcal/i.test(query)) return 'all';
  if (/出前|デリバリー|ウーバー|uber eats/i.test(query)) return 'delivery';
  if (/課金|支払い|サブスク/.test(query)) return 'payment';
  if (/買い物|購入|買った/.test(query)) return 'purchase';
  if (/体重|何キロ|何kg/i.test(query)) return 'weight';
  if (/運動|消費カロリー|消費kcal|ランニング|ウォーキング|筋トレ/i.test(query)) return 'exercise';
  if (/食事|食べ|ご飯|朝食|昼食|夕食|カロリー|kcal|何食/i.test(query)) return 'meal';
  if (/支出|使った|出費|お金|使い|支払った/.test(query)) return 'spend';
  if (/年代記|全て|すべて|全部|全件/.test(query)) return 'all';
  return undefined;
}

function operation(query: string): Intent | undefined {
  if (/申し開き|告解/.test(query)) return 'defense';
  if (/比較|比べ|差額|増え|減った|より|前期間との差/.test(query)) return 'compare';
  if (/一番|いちばん|最大|最高|最も|高い|高かった|多かった/.test(query)) return 'maximum';
  if (/平均|あたり/.test(query)) return 'average';
  if (/何回|何食|何件|件数|回数|何度/.test(query)) return 'count';
  if (/最後|直近の|最新|最近の/.test(query)) return 'recent';
  if (/一覧|履歴|内訳|どんな|何を|何食べ|食べたもの|どこ|店|教えて.*内容/.test(query)) return 'list';
  if (/合計|総額|いくら|何円|何kcal|何カロリー|使った|金額|カロリー|摂取/i.test(query)) return 'sum';
  return undefined;
}

function scoreScope(query: string): ScoreScope | undefined {
  if (/体重/.test(query)) return 'weight';
  if (/運動|散歩|歩行|筋トレ|ランニング/.test(query)) return 'exercise';
  if (/支出|出前|買い物|課金|浪費/.test(query)) return 'spend';
  if (/日次|日報/.test(query)) return 'day';
  if (/週次|週間報告|週報/.test(query)) return 'week';
  if (/月次|月間報告|月報/.test(query)) return 'month';
  if (/食事|カロリー/.test(query)) return 'food';
  return undefined;
}

function describeScores(history: History, context: Conversation, query: string, label: string): Answer {
  const { subject, intent, start, end, previous, previousEnd, scoreScope: scope } = context;
  const select = (from: string, to: string) => scoresInRange(history, from, to).filter(s =>
    !s.excluded && (!scope || (scope === 'food' ? s.source !== 'spend' && s.source !== 'exercise' && s.source !== 'weight' : s.source === scope)));
  const scores = select(start, end);
  const before = select(previous, previousEnd);
  const lines: string[] = [];
  for (const kind of ['penalty', 'reward'] as const) {
    if (subject !== 'scores' && subject !== kind) continue;
    const items = scores.filter(s => s.outcome === kind);
    const total = scoreTotals(scores, kind);
    const prior = scoreTotals(before, kind);
    const name = outcomes[kind];
    if (intent === 'compare') {
      const format = (n: number | null) => n === null ? '記録なし' : n + '点';
      const delta = total.value !== null && prior.value !== null ? total.value - prior.value : null;
      lines.push(name + 'は' + format(total.value) + '、前期間（' + previous + '〜' + previousEnd + '）は' + format(prior.value) +
        (delta === null ? '' : '（差 ' + (delta > 0 ? '+' : '') + delta + '点）') + '。');
    } else if (!items.length) {
      lines.push(name + 'の記録はありません。');
    } else if (intent === 'recent' || intent === 'maximum') {
      const item = intent === 'recent' ? items[0]! : items.reduce((a, b) => a.points >= b.points ? a : b);
      lines.push(name + 'の' + (intent === 'recent' ? '直近' : '最高') + 'は' + item.points + '点（' + scoreSources[item.source] + '）。');
    } else if (intent === 'count') {
      lines.push(name + 'は' + total.count + '件です。');
    } else if (total.value !== null) {
      const average = Math.round(total.value / total.count * 10) / 10;
      const bySource = new Map<ScoreSource, number>();
      for (const item of items) bySource.set(item.source, (bySource.get(item.source) ?? 0) + 1);
      const breakdown = [...bySource].map(([source, count]) => scoreSources[source] + count + '件').join('・');
      lines.push(name + 'は' + total.count + '件、合計' + total.value + '点、平均' + average + '点。' +
        (!scope && bySource.size > 1 ? '内訳は' + breakdown + '。' : ''));
    }
  }
  const neutral = scores.filter(s => s.outcome === 'neutral').length;
  if (subject === 'neutral' || (subject === 'scores' && neutral)) lines.push('見直し不要の裁定は' + neutral + '件です。');
  if (subject === 'scores' && intent !== 'compare' && /差|収支|どちら|どっち/.test(query)) {
    const rewards = scoreTotals(scores, 'reward').value;
    const penalties = scoreTotals(scores, 'penalty').value;
    if (rewards !== null && penalties !== null) lines.push('祝福と見直し点は別々の目安だぞ。点数の差は' + (rewards - penalties) + '点だ。');
  }
  return { text: label + (scope && scope !== 'exercise' ? '（' + (scope === 'food' ? '食事' : scoreSources[scope]) + '）' : '') +
    '。' + lines.join('\n'), context };
}

// The caller supplies an authenticated snapshot and conversation context. No I/O or device dependencies.
export function ask(history: History, selected: Bounds, question: string, prior?: Conversation, now = Date.now()): Answer {
  const query = question.normalize('NFKC').trim();
  const explicit = topic(query);
  const action = operation(query);
  const subject = explicit ?? prior?.subject ?? (action === 'defense' || action === 'count' || action === 'list' ? 'all' : 'spend');
  const [hour, minute] = history.cutoff.split(':').map(Number);
  const shift = subject === 'meal' ? (hour! * 60 + minute!) * 60000 : 0;
  const today = localTime(now - shift, history.timezone).slice(0, 10);
  const time = dates(query, today, selected, explicit && explicit !== prior?.subject ? undefined : prior);
  const keyword = query.match(/「([^」]{1,40})」/)?.[1] ?? '';
  if (!time || (!explicit && !action && !keyword && !(prior && /先々?週|先々?月|今週|今月|今日|昨日|前期間|この期間|直近|過去|\d{4}[-/年]/.test(query)))) return help;
  const calories = subject === 'meal' || subject === 'exercise';
  const explicitTotal = /合計|総(?:摂取|消費|カロリー)|トータル/.test(query);
  const advice = calories && !explicitTotal && (!action || action === 'sum' || action === 'list') &&
    /どう|評価|アドバイス|神託|助言|振り返|改善|調子|傾向|感想|見直し|目標(?:に対して|と比べ|達成)/.test(query);
  const intent = advice ? 'average' : action ??
    (explicit === 'meal' && /食べた|食事は/.test(query) ? 'list' : explicit ? 'sum' : prior?.intent ?? 'sum');
  const context = { subject, intent, start: time.start, end: time.end, previous: time.previous, previousEnd: time.previousEnd };
  const label = (time.start === time.end ? time.start : time.start + '〜' + time.end) + 'の' + labels[subject];
  if (subject === 'scores' || subject === 'reward' || subject === 'penalty' || subject === 'neutral') {
    const scope = scoreScope(query) ?? (!explicit ? prior?.scoreScope : undefined);
    return describeScores(history, scope ? { ...context, scoreScope: scope } : context, query,
      scope === 'exercise' ? label.replace('の祝福', 'の運動の祝福') : label);
  }
  const select = (start: string, end: string) => entriesInRange(history, start, end).filter(e =>
    !e.excluded && (subject === 'all' || (subject === 'spend' ? group(e.category) === 'spend' : e.category === subject)) &&
    (!keyword || [e.title, e.note, e.description].some(s => s.normalize('NFKC').includes(keyword))));
  const entries = select(time.start, time.end);
  const reply = (text: string) => ({ text: label + (keyword ? '「' + keyword + '」' : '') + '。' + text, context });
  if (!entries.length && intent !== 'compare') return reply('該当する記録はありません。');
  if (intent === 'count') return reply(entries.length + (subject === 'meal' ? '食です。' : '件です。'));
  if (intent === 'defense') {
    const cases = entries.filter(e => e.defense && (!/未提出|未回答|まだ/.test(query) || e.defense.submittedAt === null));
    if (!cases.length) return reply('該当する申し開きの案件はありません。');
    const submitted = cases.filter(e => e.defense?.submittedAt != null).length;
    return reply('申し開きの対象は' + cases.length + '件。提出済み' + submitted + '件、未提出' + (cases.length - submitted) + '件です。');
  }
  if (subject === 'weight') {
    const latest = weightTotals(entries).value;
    const priorWeight = weightTotals(select(time.previous, time.previousEnd)).value;
    const details = intent === 'average' && entries.length
      ? '平均 ' + amount(Math.round(entries.reduce((sum, e) => sum + (e.value ?? 0), 0) / entries.length), 'kg')
      : '最新 ' + amount(latest, 'kg');
    return reply(details + '（' + entries.length + '件）。' + (intent === 'compare' ? '前期間の最新 ' + amount(priorWeight, 'kg') + '。' : ''));
  }
  const metrics: MetricUnit[] = subject === 'all' ? ['JPY', 'kcal', 'burn'] : [subject === 'exercise' ? 'burn' : subject === 'meal' ? 'kcal' : 'JPY'];
  const previous = select(time.previous, time.previousEnd);
  const lines: string[] = [];
  for (const unit of metrics) {
    const display = unit === 'burn' ? 'kcal' : unit;
    const byDay = unit !== 'JPY' && !/1食|一食|1回|一回|1件|一件/.test(query) &&
      (intent === 'average' || (intent === 'compare' && !explicitTotal));
    const daily = byDay ? dailyCalories(entries, unit, history) : undefined;
    const total = daily ?? totals(entries, unit);
    const relevant = entries.filter(e => group(e.category) === units[unit]);
    const value = (e: Entry) => unit === 'JPY' ? yen(e) : e.value;
    const known = relevant.filter(e => value(e) !== null);
    const suffix = total.missing ? '（数値不明' + total.missing + '件）' : '';
    const name = unit === 'JPY' ? '支出' : unit === 'burn' ? '運動の消費' : '食事';
    const summary = total.value === null ? (total.count ? '数値不明' : '記録なし') : amount(total.value, display);
    const days = daily?.recordedDays ? '（集計対象' + daily.recordedDays + '日）' : '';
    if (intent === 'compare' || advice) {
      const priorDaily = byDay ? dailyCalories(previous, unit, history) : undefined;
      const before = priorDaily ?? totals(previous, unit);
      const old = before.value === null ? (before.count ? '数値不明' : '記録なし') : amount(before.value, display);
      const delta = before.value === null || total.value === null ? '' :
        '、差は' + (total.value > before.value ? '+' : '') + amount(total.value - before.value, display);
      const priorDays = priorDaily?.recordedDays ? '（集計対象' + priorDaily.recordedDays + '日）' : '';
      const metric = daily ? '記録のある日あたり平均' : name;
      lines.push(metric + 'は' + summary + days + suffix + '。前期間（' + time.previous + '〜' + time.previousEnd + '）は' + old +
        priorDays + (before.missing ? '（数値不明' + before.missing + '件）' : '') + delta + '。');
    } else if (intent === 'maximum' && known.length) {
      const max = known.reduce((best, e) => value(e)! > value(best)! ? e : best);
      lines.push(name + 'の最大は' + amount(value(max), display) + suffix + '。');
    } else if (daily) {
      lines.push('記録のある日あたり平均は' + summary + days + suffix + '。');
    } else if (intent === 'average' && total.value !== null) {
      const perDay = /1日|一日|日平均/.test(query);
      const average = Math.round(total.value / (perDay ? new Set(known.map(e => localDate(e, history))).size : known.length));
      lines.push((perDay ? '記録のある日' : '1件') + 'あたり平均' + amount(average, display) + suffix + '。');
    } else {
      lines.push(name + 'は' + summary + suffix + '。' + (total.count ? total.count + (unit === 'kcal' ? '食' : '件') + 'です。' : ''));
    }
  }
  return reply(lines.join('\n'));
}
