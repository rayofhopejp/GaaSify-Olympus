import { isDeepStrictEqual } from 'node:util';
import { exerciseReward } from '@gaasify/contracts/bot';
import type { BotConfig } from '@gaasify/contracts/bot';
import type { Draft, QuestRequest } from '@gaasify/contracts/quest';
import type { Condition, StoreChange } from '@gaasify/ports/bot';
import { exerciseCalories } from '../../bot/src/exercises.js';
import { minimumMeals } from '../../bot/src/meals.js';
import { activityRevisionKey, mealRevisionKey } from '../../bot/src/measurements.js';
import { kgValue } from '../../bot/src/weight.js';
import { validateQuestParent } from '../../bot/src/quests.js';
import { Conflict, validDate } from './history.js';
import type { Records } from './history.js';
import { entriesInRange, latestMeasurement, localDate, totals } from './model.js';
import type { Edit, Entry, History } from './model.js';
import { publicRecord, publicText } from './muse-records.js';
import type { RecordType } from './muse-records.js';
import { dateTime, invalid, numeric, object, ProposalError, text } from './muse-validation.js';

const missing = () => { throw new ProposalError('record_not_found', 404); };
function label(value: unknown, max: number) {
  const result = text(value, max);
  if (!publicText(result)) invalid();
  return result;
}

export function parseEdit(type: unknown, id: string, payload: unknown) {
  if (type === 'quest_update') {
    const p = object(payload, ['questId', 'title', 'description', 'dueDate', 'xp', 'recurrence']);
    const questId = text(p.questId, 32);
    if (!/^[a-f0-9]{32}$/.test(questId) || Object.keys(p).length < 2 ||
        (p.dueDate !== undefined && p.dueDate !== null && !validDate(p.dueDate)) ||
        (p.recurrence !== undefined && !['none', 'daily', 'weekly', 'monthly'].includes(p.recurrence as string))) invalid();
    return { type, id, payload: { questId, title: p.title === undefined ? undefined : label(p.title, 100),
      description: p.description === undefined || p.description === '' ? p.description : label(p.description, 1000),
      dueDate: p.dueDate as string | null | undefined, xp: p.xp === undefined ? undefined : numeric(p.xp, 1, 1000, true),
      recurrence: p.recurrence as Draft['repeat'] | undefined } } as const;
  }
  if (type !== 'meal_update' && type !== 'exercise_update' && type !== 'weight_update' && type !== 'record_delete') {
    throw new ProposalError('invalid_payload');
  }
  const fields = type === 'meal_update' ? ['description', 'estimatedKcal'] :
    type === 'exercise_update' ? ['activity', 'minutes', 'mets'] : ['kg'];
  const p = object(payload, type === 'record_delete' ? ['recordId', 'recordType'] : ['recordId', 'recordedAt', ...fields]);
  const recordId = text(p.recordId, 64);
  if (!/^[a-f0-9]{64}$/.test(recordId) || Object.keys(p).length < 2) invalid();
  if (type === 'record_delete') {
    if (p.recordType !== 'meal' && p.recordType !== 'exercise' && p.recordType !== 'weight') invalid();
    return { type, id, payload: { recordId, recordType: p.recordType as RecordType } } as const;
  }
  const base = { recordId, recordedAt: p.recordedAt };
  if (type === 'meal_update') return { type, id, payload: { ...base,
    description: p.description === undefined ? undefined : label(p.description, 200),
    estimatedKcal: p.estimatedKcal === undefined ? undefined : numeric(p.estimatedKcal, 0, 5000, true) } } as const;
  if (type === 'exercise_update') return { type, id, payload: { ...base,
    activity: p.activity === undefined ? undefined : label(p.activity, 100),
    minutes: p.minutes === undefined ? undefined : numeric(p.minutes, 1, 1440),
    mets: p.mets === undefined ? undefined : numeric(p.mets, 1, 25) } } as const;
  const kg = p.kg === undefined ? undefined : numeric(p.kg, 1, 500);
  if (kg !== undefined && kgValue(kg) === undefined) invalid();
  return { type, id, payload: { ...base, kg } } as const;
}

type Input = ReturnType<typeof parseEdit>;

async function questPlan(records: Records, input: Extract<Input, { type: 'quest_update' }>, operation: string, epoch: number) {
  const board = await records.quests.read(false);
  if (board.epoch !== epoch) throw new Conflict();
  const p = input.payload;
  const node = board.nodes.find(n => n.id === p.questId && n.kind === 'quest');
  if (!node) throw new ProposalError('quest_not_found', 404);
  if (node.phase === 'done') throw new ProposalError('quest_already_completed', 409);
  if (node.phase === 'cancelled') throw new ProposalError('quest_cancelled', 409);
  if (!publicText(node.title) || !publicText(node.description)) throw new ProposalError('quest_not_found', 404);
  const before = { title: node.title, description: node.description, dueDate: node.due, xp: node.xp, recurrence: node.repeat };
  const after = { title: p.title ?? node.title, description: p.description ?? node.description,
    dueDate: p.dueDate === undefined ? node.due : p.dueDate, xp: p.xp ?? node.xp, recurrence: p.recurrence ?? node.repeat };
  const draft: Draft = { kind: 'quest', parentId: node.parentId, visibility: 'public', phase: node.phase,
    title: after.title, description: after.description, due: after.dueDate, xp: after.xp, repeat: after.recurrence };
  validateQuestParent(draft, board.nodes.find(n => n.id === node.parentId));
  const request: QuestRequest = { schemaVersion: '2.0', operation: operation.replaceAll('-', ''), epoch,
    revision: board.revision, action: 'save', id: node.id, origin: 'manual', draft };
  return { type: input.type, request, preview: { questId: node.id, before, after } };
}

function daily(history: History, date: string, kind: 'meal' | 'exercise', target: number | null) {
  const entries = entriesInRange(history, date, date).filter(e => e.visibility !== 'private');
  const { count, value, missing } = totals(entries, kind === 'meal' ? 'kcal' : 'burn');
  if (kind === 'meal') return { date, count, totalKcal: value, target,
    achieved: target === null || missing ? null : count >= minimumMeals && value !== null && value <= target };
  const points = entries.filter(e => e.category === 'exercise' && !e.excluded && e.exercise)
    .map(e => e.exercise!.score);
  return { date, count, totalKcal: value, totalBlessing: points.length ? points.reduce((a, b) => a + b, 0) : null };
}

function previewEntry(entry: Entry) {
  const data = publicRecord({ ...entry, excluded: null })!;
  return { ...data, excluded: !!entry.excluded,
    ...(entry.category === 'exercise' ? { blessing: entry.exercise?.score ?? null } : {}) };
}

function weight(history: History) {
  const entry = latestMeasurement(history.entries.filter(e => e.visibility !== 'private')).latest;
  return entry?.value != null ? entry.value / 100 : null;
}

export async function planEdit(records: Records, input: Input, operation: string, now: number, config: BotConfig, revision: number) {
  const epoch = config.clearedAt ?? 0;
  if (input.type === 'quest_update') return questPlan(records, input, operation, epoch);
  const { store } = records;
  const kind = input.type === 'record_delete' ? input.payload.recordType :
    input.type === 'meal_update' ? 'meal' : input.type === 'exercise_update' ? 'exercise' : 'weight';
  const marker = kind === 'meal' ? mealRevisionKey : activityRevisionKey;
  const guard = await store.get(marker);
  const history = await records.read(true);
  const entry = history.entries.find(e => e.id === input.payload.recordId);
  if (!entry || entry.category !== kind || !publicRecord(entry)) return missing();
  const next: Entry = { ...entry };
  if (input.type === 'record_delete') next.excluded = 'other';
  else if (input.payload.recordedAt !== undefined) next.occurredAt = dateTime(input.payload.recordedAt, now, 0);
  if (input.type === 'meal_update') {
    next.title = input.payload.description ?? entry.title;
    next.value = input.payload.estimatedKcal ?? entry.value;
  } else if (input.type === 'exercise_update') {
    const kg = weight(history);
    if (kg === null) throw new ProposalError('weight_required', 422);
    const minutes = input.payload.minutes ?? entry.exercise?.minutes;
    const mets = input.payload.mets ?? entry.exercise?.mets;
    if (minutes === undefined || mets === undefined) throw new ProposalError('invalid_payload');
    next.title = input.payload.activity ?? entry.title;
    next.value = exerciseCalories(minutes, mets, kg);
    next.exercise = { minutes, mets, weightKg: kg, score: exerciseReward(minutes, mets), kcal: next.value };
  } else if (input.type === 'weight_update' && input.payload.kg !== undefined) {
    next.value = kgValue(input.payload.kg)!;
  }
  const after: History = { ...history, entries: history.entries.map(e => e.id === entry.id ? next : e) };
  const guards: Condition[] = [{ key: 'CONFIG', revision }, { key: marker, revision: guard?.revision ?? null }];
  const dates = [...new Set([localDate(entry, history), localDate(next, history)])];
  const targets = new Map<string, number>();
  if (kind === 'meal') {
    for (const date of dates) {
      const key = 'MEALDAY#' + date;
      const row = await store.get<{ target: number }>(key);
      if (row) targets.set(date, row.value.target);
      guards.push({ key, revision: row?.revision ?? null });
    }
  }
  const impact = kind === 'weight' ? { beforeWeightKg: weight(history), afterWeightKg: weight(after) } :
    { days: dates.map(date => {
      const target = targets.get(date) ?? config.meal.kcal;
      return { before: daily(history, date, kind, target), after: daily(after, date, kind, target) };
    }) };
  if ((await store.get(marker))?.revision !== guard?.revision || history.epoch !== epoch ||
      (await store.get('CONFIG'))?.revision !== revision) throw new Conflict();
  const preview = { before: previewEntry(entry), after: previewEntry(next), impact,
    ...(kind === 'meal' ? { judgment: 'preserved' as const } : {}) };
  // Store a narrow change set only. The private note is read again on confirmation.
  const edit = { operation, epoch, id: entry.id, revision: entry.revision, category: kind, currency: entry.currency,
    title: next.title, occurredAt: next.occurredAt, value: next.value, excluded: next.excluded };
  return { type: input.type, edit, guards, preview, ...(input.type === 'exercise_update' ? { exercise: next.exercise } : {}) };
}

type RecordPlan = Extract<Awaited<ReturnType<typeof planEdit>>, { edit: object }>;
export async function applyEdit(records: Records, draft: RecordPlan, approve: (result: {
  recordId: string; kcal?: number; blessing?: number;
}) => StoreChange) {
  const { edit, guards, preview } = draft;
  const entry = (await records.read(true)).entries.find(e => e.id === edit.id);
  if (!entry || entry.revision !== edit.revision || entry.category !== edit.category || !publicRecord(entry) ||
      !isDeepStrictEqual(previewEntry(entry), preview.before)) throw new Conflict();
  const raw: Edit = { ...edit, schemaVersion: '2.0', note: entry.note };
  const result = { recordId: entry.id, ...(draft.exercise ? { kcal: draft.exercise.kcal, blessing: draft.exercise.score } : {}) };
  await records.save(raw, undefined, { guards, ...(draft.exercise ? { exercise: draft.exercise } : {}), commit: () => approve(result) });
}
