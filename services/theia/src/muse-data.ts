import { createHmac, timingSafeEqual } from 'node:crypto';
import { parseBotConfig } from '@gaasify/contracts/bot';
import type { QuestBoard } from '@gaasify/contracts/quest';
import { entryKey, listEntries, publicEntry } from '../../bot/src/chronicle.js';
import type { StoredEntry } from '../../bot/src/chronicle.js';
import { eventKey, eventPrefix, headKey, retentionMs } from '../../bot/src/muse-events.js';
import type { EventHead, EventRow } from '../../bot/src/muse-events.js';
import { publicExpense, publicRecord } from './muse-records.js';
import { Conflict, validDate } from './history.js';
import type { Records } from './history.js';
import { currencies, entriesInRange, group, latestMeasurement, localDate, localTime,
  scale, scoresInRange, scoreTotals, totals } from './model.js';
import { hospitalTarget, mealStatistics, reportPages } from './hospital-report.js';
import type { Entry } from './model.js';

const day = 86400000;
export class InvalidQuery extends Error {}
export class ExpiredCursor extends Error {}

function limitOf(params: URLSearchParams, maximum: number, fallback = maximum) {
  const limit = params.get('limit') ?? String(fallback);
  if (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > maximum) throw new InvalidQuery();
  return Number(limit);
}

function dates(params: URLSearchParams, today: string) {
  const to = params.get('to') ?? today;
  if (!validDate(to)) throw new InvalidQuery();
  const from = params.get('from') ?? new Date(Date.parse(to) - 6 * day).toISOString().slice(0, 10);
  if (!validDate(from) || from > to || Date.parse(to) - Date.parse(from) >= 92 * day) throw new InvalidQuery();
  return { from, to };
}

function spending(entries: Entry[], fields: string[]) {
  const sums = new Map<string, { count: number; unknownAmountCount: number; totals: Record<string, number> }>();
  for (const entry of entries) {
    if (entry.excluded || group(entry.category) !== 'spend') continue;
    const category = fields.includes('category') ? entry.category : 'spend';
    const item = sums.get(category) ?? { count: 0, unknownAmountCount: 0, totals: {} };
    item.count++;
    if (entry.value === null || !currencies.includes(entry.currency)) item.unknownAmountCount++;
    else if (fields.includes('amountJPY')) item.totals[entry.currency] = (item.totals[entry.currency] ?? 0) + entry.value;
    sums.set(category, item);
  }
  return [...sums].sort(([a], [b]) => a.localeCompare(b)).map(([category, item]) => ({
    category, count: item.count, unknownAmountCount: item.unknownAmountCount,
    totals: Object.fromEntries(Object.entries(item.totals).map(([currency, minor]) => [currency, minor / scale(currency)])),
  }));
}

const open = (board: QuestBoard) => board.nodes.filter(n => n.phase === 'todo' || n.phase === 'active' || n.phase === 'postponed');

export async function summary(records: Records, params: URLSearchParams, now: number) {
  const config = await records.store.get('CONFIG');
  if (!config) throw new Conflict();
  const { defense, notificationFields } = parseBotConfig(config.value);
  const { from, to } = dates(params, localTime(now, defense.timezone).slice(0, 10));
  const [history, board] = await Promise.all([records.read(true), records.quests.read(false)]);
  if ((await records.store.get('CONFIG'))?.revision !== config.revision || board.epoch !== history.epoch) throw new Conflict();
  const privateIds = new Set(history.entries.filter(e => e.visibility === 'private').map(e => e.id));
  const entries = entriesInRange(history, from, to).filter(e => !privateIds.has(e.id));
  const scores = scoresInRange(history, from, to).filter(s => !s.excluded && (!s.entryId || !privateIds.has(s.entryId)));
  const target = params.get('targetKcal');
  if (target !== null && target !== String(hospitalTarget)) throw new InvalidQuery();
  const meals = mealStatistics(history, entries, scores);
  const exercise = totals(entries, 'burn');
  const { latest } = latestMeasurement(entries);
  const blessings = scoreTotals(scores, 'reward');
  const judgments = scoreTotals(scores, 'penalty');
  const neutral = scores.filter(s => s.outcome === 'neutral').length;
  return { from, to, timezone: history.timezone, spending: spending(entries, notificationFields),
    meals: { recordedDays: meals.recordedDays, achievedDays: meals.achievedDays, averageKcal: meals.averageKcal,
      ...(target ? { targetKcal: hospitalTarget, targetDays: meals.targetDays } : {}) },
    exercise: { count: exercise.count, totalKcal: exercise.value },
    judgments: { count: judgments.count + neutral, totalPoints: judgments.value ?? (neutral ? 0 : null) },
    blessings: { count: blessings.count, totalPoints: blessings.value },
    weight: latest && latest.value !== null ? { kg: latest.value / 100, date: localDate(latest, history) } : null,
    quests: { openCount: open(board).filter(n => n.kind === 'quest').length, xp: board.xp, level: board.level } };
}

export async function hospitalReport(records: Records, params: URLSearchParams, now: number) {
  const history = await records.read(true);
  const { from, to } = dates(params, localTime(now, history.timezone).slice(0, 10));
  const entries = entriesInRange(history, from, to).filter(e => e.visibility !== 'private' && !e.excluded && group(e.category) !== 'spend');
  const scores = scoresInRange(history, from, to).filter(s => !s.excluded && !s.entryId);
  return { from, to, timezone: history.timezone, cutoff: history.cutoff, target: hospitalTarget,
    meals: mealStatistics(history, entries, scores), pages: reportPages(history, entries, from, to) };
}

export async function publicRecords(records: Records, params: URLSearchParams, now: number) {
  const limit = limitOf(params, 100, 50);
  const type = params.get('type');
  if (type !== null && !['meal', 'exercise', 'weight', 'expense'].includes(type)) throw new InvalidQuery();
  const config = type === 'expense' ? await records.store.get('CONFIG') : null;
  const history = await records.read(true);
  const { from, to } = dates(params, localTime(now, history.timezone).slice(0, 10));
  if (type === 'expense') {
    if (!config || (await records.store.get('CONFIG'))?.revision !== config.revision) throw new Conflict();
    const { notificationFields } = parseBotConfig(config.value);
    const expenses = entriesInRange(history, from, to).flatMap(entry => {
      const item = publicExpense(entry, notificationFields, history.timezone);
      return item ? [item] : [];
    });
    return { records: expenses.slice(0, limit) };
  }
  const entries = entriesInRange(history, from, to).filter(e => !type || e.category === type);
  return { records: entries.flatMap(e => {
    const item = publicRecord(e);
    return item ? [item] : [];
  }).slice(0, limit) };
}

export async function quests(records: Records, params: URLSearchParams) {
  if ((params.get('status') ?? 'open') !== 'open') throw new InvalidQuery();
  const limit = limitOf(params, 50);
  const board = await records.quests.read(false);
  return { quests: open(board).sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.id.localeCompare(b.id))
    .slice(0, limit).map(n => ({ id: n.id, title: n.title, kind: n.kind, parentId: n.parentId,
      status: n.phase, dueDate: n.due, xp: n.xp, recurrence: n.repeat })) };
}

// Fixed-width sequence first: lexical order is commit order even within one millisecond.
// Bind the checkpoint to the credential and clear epoch; the client treats it as opaque.
function cursor(sequence: number, time: number, secret: string) {
  const value = sequence.toString(36).padStart(11, '0') + '.' + time.toString(36).padStart(9, '0');
  return value + '.' + createHmac('sha256', secret).update(value).digest('hex').slice(0, 32);
}

function checkpoint(since: string, secret: string, now: number, head: number) {
  if (!/^[0-9a-z]{11}\.[0-9a-z]{9}\.[a-f0-9]{32}$/.test(since)) throw new InvalidQuery();
  const sequence = parseInt(since.slice(0, 11), 36);
  const time = parseInt(since.slice(12, 21), 36);
  if (!Number.isSafeInteger(sequence) || sequence > head || time > now ||
      !timingSafeEqual(Buffer.from(since), Buffer.from(cursor(sequence, time, secret)))) throw new InvalidQuery();
  if (now - time > retentionMs) throw new ExpiredCursor();
  return sequence;
}

export async function chronicle(records: Records, params: URLSearchParams) {
  const limit = limitOf(params, 20, 5);
  const config = await records.store.get('CONFIG');
  if (!config || parseBotConfig(config.value).clearing) throw new Conflict();
  const rows = await listEntries(records.store, limit);
  if ((await records.store.get('CONFIG'))?.revision !== config.revision) throw new Conflict();
  return { entries: rows.map(row => publicEntry(row.value)) };
}

export async function events(records: Records, params: URLSearchParams, now: number, digest: string, xRead = false) {
  const limit = limitOf(params, 100);
  const [config, head] = await Promise.all([records.store.get('CONFIG'), records.store.get<EventHead>(headKey)]);
  if (!config) throw new Conflict();
  const settings = parseBotConfig(config.value);
  if (settings.clearing) throw new Conflict();
  const secret = digest + ':' + (settings.clearedAt ?? 0);
  const last = head?.value.sequence ?? 0;
  const since = params.get('since');
  const start = since === null ? 0 : checkpoint(since, secret, now, last);
  const cutoff = now - (since === null ? day : retentionMs);
  const rows = start < last ? await records.store.query<EventRow>(eventPrefix, {
    from: eventKey(start + 1), to: eventKey(last),
  }) : [];
  const pending = rows.map(row => row.value).filter(row => row.occurredAt >= cutoff);
  const visible = pending.some(e => e.questId) ? await records.quests.publicCompletedIds() : new Set<string>();
  const page = [];
  for (const item of pending) {
    if ('caseId' in item) {
      if (!xRead) continue;
      const { type, caseId, level, deadline, result, occurredAt, sequence } = item;
      page.push({ id: cursor(sequence, occurredAt, secret), occurredAt, type, caseId, level, deadline, result });
      if (page.length === limit) break;
      continue;
    }
    if (item.questId && !visible.has(item.questId)) continue;
    if (item.entryId && (await records.store.get<Entry>('THEIA#' + item.entryId))?.value.excluded) continue;
    const { sequence, occurredAt, type, points, pose } = item;
    const journal = item.chronicleId ? await records.store.get<StoredEntry>(entryKey(item.chronicleId)) : null;
    if (item.chronicleId && (!journal || 'deleted' in journal.value)) continue;
    const title = journal && !('deleted' in journal.value) ? Array.from(journal.value.title).slice(0, 30).join('') : type === 'judgment' && item.title !== '食事の裁定' && !settings.notificationFields.includes('category')
      ? '支出の裁定' : item.title;
    page.push({ id: cursor(sequence, occurredAt, secret), occurredAt, type, title,
      ...(points !== undefined ? { points } : {}), ...(pose ? { pose } : {}) });
    if (page.length === limit) break;
  }
  if ((await records.store.get('CONFIG'))?.revision !== config.revision) throw new Conflict();
  return { events: page, nextCursor: page.length === limit ? page.at(-1)!.id : cursor(last, now, secret) };
}
