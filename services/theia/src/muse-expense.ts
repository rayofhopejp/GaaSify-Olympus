import type { BotConfig, MailCategory } from '@gaasify/contracts/bot';
import type { Condition, SpendingEvent, StoreChange, Write } from '@gaasify/ports/bot';
import { MailBot, opaque } from '../../bot/src/core.js';
import { identifyDuplicates, merchantHash } from '../../bot/src/duplicates.js';
import { occurrence } from '../../bot/src/occurrence.js';
import { Conflict, validDate } from './history.js';
import type { Records } from './history.js';
import { localTime, zoneOffset } from './model.js';
import { publicText } from './muse-records.js';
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
