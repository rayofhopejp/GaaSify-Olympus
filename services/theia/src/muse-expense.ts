import type { BotConfig, MailCategory } from '@gaasify/contracts/bot';
import { parseBotConfig } from '@gaasify/contracts/bot';
import type { Condition, SpendingEvent, StoreChange, Write } from '@gaasify/ports/bot';
import type { DefenseCase } from '../../bot/src/defense.js';
import { MailBot, opaque } from '../../bot/src/core.js';
import { identifyDuplicates, merchantHash } from '../../bot/src/duplicates.js';
import { occurrence } from '../../bot/src/occurrence.js';
import { Conflict, validDate } from './history.js';
import type { Records } from './history.js';
import { localTime, zoneOffset } from './model.js';
import type { Entry } from './model.js';
import { publicExpense, publicText } from './muse-records.js';
import { invalid, numeric, object, ProposalError, text } from './muse-validation.js';

const categories = new Map<string, MailCategory>([
  ['出前', 'delivery'], ['delivery', 'delivery'], ['購入', 'purchase'], ['買い物', 'purchase'], ['purchase', 'purchase'],
  ['カード払い', 'purchase'], ['デビットカード', 'purchase'], ['課金', 'payment'], ['支払い', 'payment'],
  ['課金・支払い', 'payment'], ['payment', 'payment'], ['口座振替', 'payment'], ['振込', 'payment'],
  ['チャージ', 'payment'], ['PayPayチャージ', 'payment'], ['PASMOチャージ', 'payment'],
]);

function safeLabel(value: unknown, limit: number) {
  const label = text(value, limit);
  if (!publicText(label) || /[\p{Cc}\p{Cf}\p{Cs}<>@]/u.test(label)) invalid();
  return label;
}

export function parseExpense(raw: unknown) {
  const p = object(raw, ['date', 'amount', 'currency', 'category', 'description', 'source', 'externalId', 'transactionTime', 'merchant']);
  const { date, currency, source, externalId, transactionTime } = p;
  if (!validDate(date) || currency !== 'JPY' || source !== 'moneyforward' ||
      typeof externalId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(externalId) ||
      (transactionTime !== undefined && (typeof transactionTime !== 'string' ||
        !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(transactionTime)))) throw new ProposalError('invalid_payload');
  const category = categories.get(safeLabel(p.category, 40).normalize('NFKC')) ?? 'custom';
  const description = safeLabel(p.description, 200);
  const merchant = p.merchant === undefined ? description : safeLabel(p.merchant, 100);
  const amount = numeric(p.amount, 1, 100000000000, true);
  return { date, amount, currency, category, description, source, externalId, merchant, transactionTime } as const;
}

type Expense = ReturnType<typeof parseExpense>;
export type ExpenseResult = { recordId: string; duplicate: boolean; caseId?: string };
const duplicate = () => new ProposalError('duplicate_expense', 409);

export async function planExpense(records: Records, payload: Expense, config: BotConfig, revision: number, now: number) {
  if (!config.monitoringEnabled || !config.notificationsEnabled || !config.aiEnabled) throw new ProposalError('recording_disabled');
  const { date, amount, currency, category, description, source, externalId, transactionTime, merchant } = payload;
  const zone = config.defense.timezone;
  const occurredAt = transactionTime ? occurrence(date + ' ' + transactionTime, config.defense, now) :
    Date.parse(date) - zoneOffset(zone);
  if (occurredAt === undefined || occurredAt < 0 || occurredAt > now || localTime(occurredAt, zone).slice(0, 10) !== date) {
    throw new ProposalError('invalid_payload');
  }
  const sourceId = opaque(source + ':' + externalId);
  const externalKey = 'MF#' + sourceId;
  if (await records.store.get(externalKey)) throw duplicate();
  const shop = transactionTime && merchantHash(merchant);
  const event: SpendingEvent = { schemaVersion: '2.0', receivedAt: now, occurredAt, category, count: 1, amountJPY: amount,
    sourceKind: 'moneyforward', ...(shop ? { merchantHash: shop } : {}) };
  // Evaluate the exact same duplicate rules as confirmation. No writes occur during a preview.
  const candidate = { ...event };
  await identifyDuplicates(records.store, [candidate], () => sourceId, [], []);
  const excluded = !!candidate.duplicateOf;
  const preview = { date, amount, currency, category, description, source, ...(transactionTime ? { transactionTime } : {}),
    impact: { countDelta: excluded ? 0 : 1, amountJPYDelta: excluded ? 0 : amount, duplicate: excluded } };
  return { type: 'expense_record' as const, preview, revision, sourceId, externalKey, event };
}

export async function applyExpense(records: Records, draft: Awaited<ReturnType<typeof planExpense>>, now: () => number,
  approve: (result: ExpenseResult) => StoreChange) {
  const bot = new MailBot(records.store, { now });
  const { value: config, revision } = await bot.configRecord();
  const { externalKey, sourceId } = draft;
  if (await records.store.get(externalKey)) throw duplicate();
  if (revision !== draft.revision) throw new Conflict();
  const event = { ...draft.event, receivedAt: now() };
  const key = 'SPEND#' + String(event.receivedAt).padStart(13, '0') + '#' + sourceId + '#' + event.category;
  const recordId = opaque(key);
  const conditions: Condition[] = [{ key: 'CONFIG', revision }, { key: externalKey, revision: null }, { key, revision: null }];
  const writes: Write[] = [{ key: externalKey, value: { recordId } }];
  await identifyDuplicates(records.store, [event], () => key, conditions, writes);
  if (!!event.duplicateOf !== draft.preview.impact.duplicate) throw new Conflict();
  const caseId = bot.stageSpending(event, key, sourceId, config, writes);
  const result = { recordId, duplicate: !!event.duplicateOf, ...(caseId ? { caseId } : {}) };
  if (await records.store.commit(conditions, writes, [], [approve(result)])) return;
  if (await records.store.get(externalKey)) throw duplicate();
  throw new Conflict();
}

export function parseExpenseUpdate(raw: unknown): { recordId: string; category?: MailCategory; excluded?: boolean; note?: string } {
  const p = object(raw, ['recordId', 'category', 'excluded', 'note']);
  const recordId = text(p.recordId, 64);
  if (!/^[a-f0-9]{64}$/.test(recordId) || Object.keys(p).length < 2) invalid();
  const category = p.category === 'other' ? 'custom' as const : p.category;
  if (category !== undefined && category !== 'delivery' && category !== 'purchase' &&
      category !== 'payment' && category !== 'custom') return invalid();
  const excluded = p.excluded;
  if (excluded !== undefined && typeof excluded !== 'boolean') return invalid();
  const note = p.note === undefined || p.note === '' ? p.note : safeLabel(p.note, 1000);
  // DynamoDB rejects undefined values in nested maps, including a proposal's patch.
  return { recordId, ...(category !== undefined ? { category } : {}),
    ...(excluded !== undefined ? { excluded } : {}), ...(note !== undefined ? { note } : {}) } as const;
}

type ExpenseUpdate = ReturnType<typeof parseExpenseUpdate>;

async function expenseTarget(records: Records, recordId: string) {
  const settings = await records.store.get('CONFIG');
  if (!settings) throw new Conflict();
  const config = parseBotConfig(settings.value);
  const { revision } = settings;
  const history = await records.read(true);
  const entry = history.entries.find(e => e.id === recordId);
  const before = entry && publicExpense(entry, config.notificationFields, history.timezone);
  if (!entry || !before) throw new ProposalError('record_not_found', 404);
  const row = entry.defense && await records.store.get<DefenseCase>('CASE#' + entry.defense.caseId);
  if (entry.defense && (!row || !!row.value.judgment !== (before.judgment === 'judged') ||
      (row.value.state === 'cancelled') !== !!entry.defense.cancelled)) throw new Conflict();
  if (history.epoch !== (config.clearedAt ?? 0) || (await records.store.get('CONFIG'))?.revision !== revision) throw new Conflict();
  const caseGuard = row ? { key: row.key, revision: row.revision } : null;
  return { entry, before, config, revision, caseGuard, epoch: history.epoch };
}

function updatedExpense(entry: Entry, patch: ExpenseUpdate) {
  const excluded = patch.excluded === undefined ? entry.excluded : patch.excluded ? entry.excluded ?? 'other' : null;
  return { ...entry, category: patch.category ?? entry.category, excluded, note: patch.note ?? entry.note };
}

export async function planExpenseUpdate(records: Records, patch: ExpenseUpdate) {
  const { entry, before, config, revision, caseGuard, epoch } = await expenseTarget(records, patch.recordId);
  const next = updatedExpense(entry, patch);
  const after = publicExpense(next, config.notificationFields, config.defense.timezone)!;
  const closing = before.judgment === 'pending' && after.excluded;
  if (closing) {
    after.judgment = 'none';
    after.closedByExclusion = true;
  }
  const judgment = closing ? 'close_by_exclusion' : before.judgment === 'judged' ? 'preserve_judgment' :
    before.excluded && !after.excluded ? 'restore_without_reopening' : 'unchanged';
  const countDelta = Number(before.excluded) - Number(after.excluded);
  const amountDelta = before.amount === null ? null : countDelta ? countDelta * before.amount : 0;
  const byCategory = [];
  if (before.category !== after.category || countDelta) {
    if (!before.excluded) byCategory.push({ category: before.category, countDelta: -1, amountDelta: before.amount === null ? null : -before.amount });
    if (!after.excluded) byCategory.push({ category: after.category, countDelta: 1, amountDelta: after.amount });
  }
  // A previous note is private. Only echo the new text supplied in this proposal.
  const preview = { before: { ...before, hasNote: !!entry.note },
    after: { ...after, hasNote: !!next.note, ...(patch.note !== undefined ? { note: patch.note } : {}) },
    impact: { countDelta, amountDelta, currency: before.currency, byCategory }, judgment };
  return { type: 'expense_update' as const, preview, patch, revision, epoch, caseGuard, recordRevision: entry.revision };
}

type ExpenseUpdatePlan = Awaited<ReturnType<typeof planExpenseUpdate>>;

export async function checkExpenseUpdate(records: Records, draft: ExpenseUpdatePlan) {
  const target = await expenseTarget(records, draft.patch.recordId);
  if (target.revision !== draft.revision || target.epoch !== draft.epoch || target.entry.revision !== draft.recordRevision ||
      target.caseGuard?.key !== draft.caseGuard?.key || target.caseGuard?.revision !== draft.caseGuard?.revision) throw new Conflict();
  return target;
}

export async function applyExpenseUpdate(records: Records, draft: ExpenseUpdatePlan, operation: string,
  approve: (result: { recordId: string }) => StoreChange) {
  const { entry, before, caseGuard } = await checkExpenseUpdate(records, draft);
  const { id, revision, title, value, currency, occurredAt, category, note, excluded } = updatedExpense(entry, draft.patch);
  await records.save({ schemaVersion: '2.0', operation, epoch: draft.epoch, id, revision, title, value, currency, occurredAt,
    category, note, excluded }, undefined, {
    guards: [{ key: 'CONFIG', revision: draft.revision }],
    ...(caseGuard && before.judgment === 'pending' ? { expenseCase: caseGuard } : {}),
    commit: () => approve({ recordId: id }),
  });
}
