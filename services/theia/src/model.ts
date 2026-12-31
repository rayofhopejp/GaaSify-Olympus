import type { MailCategory } from '@gaasify/contracts/bot';

export type Category = MailCategory | 'meal' | 'exercise' | 'weight';
export const group = (category: Category) => category === 'meal' || category === 'exercise' || category === 'weight' ? category : 'spend';
export type Flag = 'test' | 'duplicate' | 'mistake' | 'other' | null;
export interface Fields {
  category: Category;
  currency: string;
  value: number | null;
  occurredAt: number | null;
  title: string;
  note: string;
  excluded: Flag;
}
export interface Edit extends Fields {
  schemaVersion: '2.0';
  operation: string;
  epoch: number;
  id: string;
  revision: number;
}
export interface Registration {
  record: Edit;
  explanation: string;
  exercise?: { minutes: number; mets: number };
}

export interface Explanation {
  caseId: string;
  cancelled?: boolean;
  cancelledByExclusion?: true;
  openedAt: number;
  subject: string;
  submittedAt: number | null;
  explanation: string;
  late: boolean;
  score: number | null;
  rationale: string;
  decidedAt: number | null;
}
export interface Entry extends Fields {
  visibility?: 'private' | 'public';
  duplicateOf?: string;
  id: string;
  revision: number;
  recordedAt: number;
  origin: 'manual' | 'bot';
  description: string;
  defense: Explanation | null;
  exercise?: { minutes: number; mets: number; weightKg: number; score: number; kcal: number };
}
export interface History {
  epoch: number;
  timezone: string;
  cutoff: string;
  entries: Entry[];
  unlinked: Explanation[];
  scores: Score[];
}
export type Outcome = 'penalty' | 'reward' | 'neutral';
export type ScoreSource = 'weight' | 'spend' | 'meal' | 'exercise' | 'day' | 'week' | 'month';
export interface Review {
  id: string;
  at: number;
  domain?: string;
  reason: string;
  resolution?: { at: number; entryId: string | null };
}
export interface Correction {
  at: number;
  before: { points: number; reason: string };
  after: { points: number; reason: string };
}
export interface Score {
  corrections?: Correction[];
  id: string;
  date: string;
  source: ScoreSource;
  subject: string;
  outcome: Outcome;
  points: number;
  reason: string;
  defense: Explanation | null;
  report: { start: string; end: string; count: number; kcal: number } | null;
  excluded: Flag;
  entryId: string | null;
}
export const outcomes = { penalty: '見直し点', reward: '祝福', neutral: '見直し不要' };
export const scoreSources = { weight: '体重の未報告', spend: '支出の裁定', meal: '食事超過の裁定', exercise: '運動の褒美', day: '食事の日次報告', week: '食事の週間報告', month: '食事の月間報告' };
export const categories = { meal: '食事', exercise: '運動', weight: '体重', delivery: '出前', purchase: '買い物', payment: '課金・支払い', custom: 'その他' };
export const flags = { test: 'テスト', duplicate: '重複', mistake: '誤登録', other: 'その他' };
export const currencies = ['JPY', 'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'HKD', 'SGD', 'CHF', 'CNY', 'TWD', 'THB', 'KRW'];
export const scale = (unit: string) => ['JPY', 'KRW', 'kcal'].includes(unit) ? 1 : 100;
// Illustrative fixed rates in JPY per major unit, shared by both comparison periods.
export const rates: Record<string, number> = {
  JPY: 1, USD: 160, EUR: 175, GBP: 205, CAD: 115, AUD: 105, NZD: 95, HKD: 20,
  SGD: 120, CHF: 180, CNY: 22, TWD: 5, THB: 4.5, KRW: 0.11,
};
// A suggestion is only a shortcut to manual review, including for older records.
export function duplicateCandidates(entries: Entry[]) {
  const latest = new Map<string, Entry>();
  const pairs: [Entry, Entry][] = [];
  for (const entry of entries) {
    if (entry.excluded || entry.duplicateOf || group(entry.category) !== 'spend' || !entry.value) continue;
    const key = entry.currency + ':' + entry.value;
    const next = latest.get(key);
    if (next && Math.abs((next.occurredAt ?? next.recordedAt) - (entry.occurredAt ?? entry.recordedAt)) <= 86400000) {
      pairs.push([next, entry]);
    }
    latest.set(key, entry);
  }
  return pairs;
}

export function yen(e: Entry) {
  if (e.value === null || e.currency === 'kcal' || !Object.hasOwn(rates, e.currency)) return null;
  return Math.round(e.value * rates[e.currency]! / scale(e.currency));
}
export const amount = (value: number | null, unit: string) => value === null ? '—' :
  (value / scale(unit)).toLocaleString('ja-JP', { minimumFractionDigits: unit === 'kg' ? 1 : scale(unit) === 100 ? 2 : 0 }) +
  (unit === 'JPY' ? ' 円' : ' ' + unit);
export function zoneOffset(zone: string): number {
  const sign = zone[3] === '-' ? -1 : 1;
  return sign * (Number(zone.slice(4, 6)) * 60 + Number(zone.slice(7))) * 60000;
}
export function localTime(at: number, zone: string): string {
  return new Date(at + zoneOffset(zone)).toISOString().slice(0, 19);
}
export function localDate(entry: Entry, history: History): string {
  const [h, m] = history.cutoff.split(':').map(Number);
  const shift = entry.category === 'meal' ? (h! * 60 + m!) * 60000 : 0;
  return localTime((entry.occurredAt ?? entry.recordedAt) - shift, history.timezone).slice(0, 10);
}
export type Period = 'day' | 'week' | 'month' | 'custom';
const day = 86400000;
export function range(period: Period, date: string, end?: string) {
  let from = Date.parse(date);
  let to = from + day;
  if (period === 'week') {
    from -= ((new Date(from).getUTCDay() + 6) % 7) * day;
    to = from + day * 7;
  }
  if (period === 'month') {
    const d = new Date(from);
    from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    to = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  if (period === 'custom') to = Date.parse(end ?? date) + day;
  const previous = period === 'month' ? new Date(from).setUTCMonth(new Date(from).getUTCMonth() - 1) : 2 * from - to;
  const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
  return { start: iso(from), end: iso(to - day), previous: iso(previous), previousEnd: iso(from - day), days: (to - from) / day };
}
export type Bounds = ReturnType<typeof range>;
export function recentWeek(now: number, zone: string) {
  const end = localTime(now, zone).slice(0, 10);
  const start = new Date(Date.parse(end) - 6 * day).toISOString().slice(0, 10);
  return range('custom', start, end);
}
export function entriesInRange(history: History, start: string, end: string) {
  return history.entries.filter(entry => {
    const date = localDate(entry, history);
    return date >= start && date <= end;
  });
}
export type MetricUnit = 'JPY' | 'kcal' | 'burn';
export const units = { JPY: 'spend', kcal: 'meal', burn: 'exercise' } as const;
export function totals(entries: Entry[], currency: MetricUnit) {
  const data = entries.filter(e => group(e.category) === units[currency] && !e.excluded);
  const known = data.map(e => currency === 'JPY' ? yen(e) : e.value).filter(v => v !== null);
  return { count: data.length, missing: data.length - known.length,
    value: known.length ? known.reduce((sum, v) => sum + v, 0) : null };
}
export function dailyCalories(entries: Entry[], unit: 'kcal' | 'burn', history: History) {
  const total = totals(entries, unit);
  const recordedDays = new Set(entries.filter(e => !e.excluded && e.value !== null && group(e.category) === units[unit])
    .map(e => localDate(e, history))).size;
  return { ...total, sum: total.value, recordedDays,
    value: total.value === null ? null : Math.round(total.value / recordedDays) };
}
export function latestMeasurement(entries: Entry[]) {
  const weights = entries.filter(e => e.category === 'weight' && !e.excluded && e.value !== null);
  const latest = weights.sort((a, b) => (b.occurredAt ?? b.recordedAt) - (a.occurredAt ?? a.recordedAt) || b.recordedAt - a.recordedAt)[0];
  return { count: weights.length, latest };
}
export function weightTotals(entries: Entry[]) {
  const { count, latest } = latestMeasurement(entries);
  return { count, missing: 0, value: latest?.value ?? null };
}
export function scoresInRange(history: History, start: string, end: string) {
  return history.scores.filter(score => score.date >= start && score.date <= end);
}
export function scoreTotals(items: Score[], outcome: 'penalty' | 'reward') {
  const included = items.filter(score => !score.excluded && score.outcome === outcome);
  return { count: included.length, missing: 0, value: included.length ? included.reduce((sum, score) => sum + score.points, 0) : null };
}
function csvRows(rows: unknown[][]) {
  const cell = (v: unknown) => {
    const text = String(v ?? '');
    const safe = /^[\s\u0000-\u001f]*[=+\-@＝＋－＠]/u.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}
export function scoresCsv(scores: Score[], zone: string) {
  return csvRows([
    ['ID', '集計日', '種類', '結果', '点数', '内容', '理由', '申し開き', '裁定日時', '報告開始日', '報告終了日', '食事回数', '合計kcal', '除外理由'],
    ...scores.map(score => [score.id, score.date, scoreSources[score.source], outcomes[score.outcome], score.points,
      score.subject, score.reason, score.defense?.explanation,
      score.defense?.decidedAt != null ? localTime(score.defense.decidedAt, zone) + zone.slice(3) : '',
      score.report?.start, score.report?.end, score.report?.count, score.report?.kcal, score.excluded && flags[score.excluded]]),
  ]);
}
export function csv(entries: Entry[], zone: string) {
  const timestamp = (v: number | null | undefined) => v == null ? '' : localTime(v, zone) + zone.slice(3);
  return csvRows([
    ['ID', '分類', '内容', '発生日時', '記録日時', '値', '単位', '円換算', '換算レート', '除外理由', 'メモ', '申し開き日時', '申し開き', '期限後', '点数', '裁定理由', '運動時間（分）', 'METs', '計算時の体重（kg）', '推定消費kcal'],
    ...entries.map(e => [e.id, categories[e.category], e.title, timestamp(e.occurredAt), timestamp(e.recordedAt),
      e.value === null ? '' : e.value / scale(e.currency), e.currency, yen(e), rates[e.currency], e.excluded ? flags[e.excluded] : '', e.note,
      timestamp(e.defense?.submittedAt), e.defense?.explanation, e.defense?.late ? '期限後' : '', e.defense?.score ?? e.exercise?.score,
      e.defense?.rationale ?? (e.exercise ? e.description : ''), e.exercise?.minutes, e.exercise?.mets, e.exercise?.weightKg, e.exercise?.kcal]),
  ]);
}
