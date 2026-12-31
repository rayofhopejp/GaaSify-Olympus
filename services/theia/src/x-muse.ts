import type { BotStore, StoreChange } from '@gaasify/ports/bot';
import { XGuard, bodyExpired, expired, postId, undecided, xCase, postLink } from '../../bot/src/x-guard.js';
import type { Approval, Decision, GuardCase } from '../../bot/src/x-guard.js';
import { Conflict } from './history.js';
import { invalid, object, ProposalError, text, uuid } from './muse-validation.js';

export function approval(raw: unknown): Approval {
  const { clientRequestId, source, postId: id, textHash, expiresAt } = object(raw, ['clientRequestId', 'source', 'postId', 'textHash', 'expiresAt']);
  if (typeof clientRequestId !== 'string' || !uuid.test(clientRequestId) || (source !== 'muse' && source !== 'approved_external') ||
    (id === undefined && textHash === undefined) || (id !== undefined && (typeof id !== 'string' || !postId.test(id))) ||
    (textHash !== undefined && (typeof textHash !== 'string' || !/^[a-f0-9]{64}$/.test(textHash))) ||
    (id === undefined && expiresAt === undefined) || (expiresAt !== undefined && (typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt)))) return invalid();
  return { clientRequestId: clientRequestId.toLowerCase(), source, ...(id ? { postId: id } : {}),
    ...(textHash ? { textHash } : {}), ...(typeof expiresAt === 'number' ? { expiresAt } : {}) };
}

export function parseDecision(raw: unknown) {
  const p = object(raw, ['caseId', 'action', 'explanation']);
  const { caseId, action } = p;
  if (typeof caseId !== 'string' || !uuid.test(caseId) || (action !== 'keep' && action !== 'delete_now' && action !== 'defend') ||
    (action !== 'defend' && p.explanation !== undefined)) return invalid();
  return { caseId, action: action as Decision, ...(action === 'defend' ? { explanation: text(p.explanation, 1000) } : {}) };
}

type DecisionInput = ReturnType<typeof parseDecision>;
async function target(guard: XGuard, input: DecisionInput) {
  const index = await guard.store.get<string>('XID#' + input.caseId);
  const row = index && await guard.store.get<GuardCase>(xCase(index.value));
  if (!row || row.value.caseId !== input.caseId) throw new ProposalError('case_not_found', 404);
  const config = await guard.settings();
  const item = row.value;
  if (!config.value.enabled || config.value.auth !== 'ready' || expired(item, config.value) || !undecided(item) || !item.text || bodyExpired(item, guard.now()) ||
    item.risk?.level === 'critical' || (item.deleteAt !== undefined && guard.now() >= item.deleteAt) ||
    (input.action === 'delete_now' && config.value.mode !== 'auto_delete')) throw new Conflict();
  return { row, config };
}

export async function planDecision(store: BotStore, input: DecisionInput, now: number) {
  const { row, config } = await target(new XGuard(store, () => now), input);
  return { type: 'x_guard_decision' as const, input, revision: row.revision, generation: config.value.generation };
}

type Plan = Awaited<ReturnType<typeof planDecision>>;
async function check(guard: XGuard, draft: Plan) {
  const { row, config } = await target(guard, draft.input);
  if (row.revision !== draft.revision || config.value.generation !== draft.generation) throw new Conflict();
  return row;
}

export async function decisionPreview(store: BotStore, draft: Plan, now: number) {
  const { value } = await check(new XGuard(store, () => now), draft);
  const { postId, text, state, deleteAt } = value;
  return { ...draft.input, postId, text, state, link: postLink(postId),
    deleteAt: deleteAt ?? null, stopsTimer: true, deletes: draft.input.action === 'delete_now' };
}

export async function applyDecision(store: BotStore, draft: Plan, now: () => number,
  approve: (result: { caseId: string; action: Decision }) => StoreChange) {
  const guard = new XGuard(store, now);
  const row = await check(guard, draft);
  const { caseId, action, explanation } = draft.input;
  if (!await guard.decide(row, action, explanation, approve({ caseId, action }))) throw new Conflict();
}
