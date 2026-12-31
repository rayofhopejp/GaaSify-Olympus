import { exerciseReward } from '@gaasify/contracts/bot';
import { levels } from '@gaasify/contracts/quest';
import type { Draft, QuestRequest } from '@gaasify/contracts/quest';
import type { StoreChange } from '@gaasify/ports/bot';
import { MailBot } from '../../bot/src/core.js';
import { exerciseCalories } from '../../bot/src/exercises.js';
import { validateQuestParent } from '../../bot/src/quests.js';
import { kgValue, measuredWeight } from '../../bot/src/weight.js';
import { mealDay } from '../../bot/src/meals.js';
import { Conflict, validDate } from './history.js';
import type { Records } from './history.js';
import type { Registration } from './model.js';
import { defenseCases } from './muse-cases.js';
import { day, dateTime, invalid, numeric, object, ProposalError, text, uuid } from './muse-validation.js';
import { parseEdit, planEdit, applyEdit } from './muse-edits.js';
import { parseExpense, planExpense, applyExpense, parseExpenseUpdate, planExpenseUpdate, applyExpenseUpdate } from './muse-expense.js';
import type { ExpenseResult } from './muse-expense.js';
import { publicText } from './muse-records.js';
import { registryInput, registryPlan, registryApply } from './registry-muse.js';
import type { RegistryResult } from './registry-muse.js';
import { Registry } from './registry.js';
import { applyDecision, parseDecision, planDecision } from './x-muse.js';
import type { Decision } from '../../bot/src/x-guard.js';
export { ProposalError, uuid };

export function parseProposal(raw: unknown) {
  const { type, clientProposalId, payload } = object(raw, ['type', 'clientProposalId', 'payload']);
  if (typeof clientProposalId !== 'string' || !uuid.test(clientProposalId)) throw new ProposalError('invalid_payload');
  const id = clientProposalId.toLowerCase();
  switch (type) {
    case 'registry_create':
    case 'registry_container_delete':
    case 'registry_delete':
    case 'registry_import':
    case 'registry_pending':
    case 'registry_feedback': return registryInput(type, id, payload);
    case 'expense_record': return { id, type, payload: parseExpense(payload) } as const;
    case 'x_guard_decision': return { id, type, payload: parseDecision(payload) } as const;
    case 'expense_update': return { id, type, payload: parseExpenseUpdate(payload) } as const;
    case 'quest_create': {
      const p = object(payload, ['title', 'kind', 'parentId', 'dueDate', 'xp', 'recurrence']);
      const { kind, parentId = null, dueDate = null, recurrence = 'none' } = p;
      if (!levels.includes(kind as Draft['kind']) || (parentId !== null && (typeof parentId !== 'string' || !/^[a-f0-9]{32}$/.test(parentId))) ||
          (dueDate !== null && !validDate(dueDate)) || !['none', 'daily', 'weekly', 'monthly'].includes(recurrence as string)) invalid();
      return { id, type, payload: { title: text(p.title, 100), kind: kind as Draft['kind'], parentId: parentId as string | null,
        dueDate: dueDate as string | null, xp: p.xp === undefined ? 10 : numeric(p.xp, 1, 1000, true), recurrence: recurrence as Draft['repeat'] } } as const;
    }
    case 'quest_delete':
    case 'quest_complete': {
      const p = object(payload, type === 'quest_delete' ? ['questId'] : ['questId', 'note']);
      const questId = text(p.questId, 32);
      if (!/^[a-f0-9]{32}$/.test(questId)) invalid();
      if (type === 'quest_delete') return { id, type, payload: { questId } } as const;
      return { id, type, payload: { questId, note: p.note === undefined ? '試練を完了した' : text(p.note, 200) } } as const;
    }
    case 'defense': {
      const p = object(payload, ['caseId', 'text']);
      const caseId = text(p.caseId, 64);
      if (!/^[a-zA-Z0-9_-]+$/.test(caseId)) invalid();
      return { id, type, payload: { caseId, text: text(p.text, 1000) } } as const;
    }
    case 'meal_record': {
      const p = object(payload, ['description', 'estimatedKcal', 'recordedAt']);
      return { id, type, payload: { description: text(p.description, 200), estimatedKcal: numeric(p.estimatedKcal, 0, 5000, true),
        recordedAt: p.recordedAt } } as const;
    }
    case 'exercise_record': {
      const p = object(payload, ['activity', 'minutes', 'mets', 'recordedAt']);
      return { id, type, payload: { activity: text(p.activity, 100), minutes: numeric(p.minutes, 1, 1440),
        mets: numeric(p.mets, 1, 25), recordedAt: p.recordedAt } } as const;
    }
    case 'weight_record': {
      const p = object(payload, ['kg', 'recordedAt']);
      const kg = numeric(p.kg, 1, 500);
      if (kgValue(kg) === undefined) invalid();
      return { id, type, payload: { kg, recordedAt: p.recordedAt } } as const;
    }
    default: return parseEdit(type, id, payload);
  }
}

type Input = ReturnType<typeof parseProposal>;
export type ProposalType = Input['type'];
type Result = RegistryResult | ExpenseResult | { caseId: string; action: Decision } | { questId: string; xp?: number; blessing?: string; deleted?: true } |
  { recordId: string; caseId?: string; kcal?: number; blessing?: number } |
  { caseId: string; accepted: true; mode: 'late' | 'judgment' };
export type ProposalResult = Result;
const onConfirm = '確定時に計算';

export async function plan(records: Records, input: Input, operation: string, now: number, access: Pick<StoreChange, 'store'> & { guard: import('@gaasify/ports/bot').Condition }) {
  if (input.type === 'registry_container_delete' || input.type === 'registry_delete' || input.type === 'registry_create' || input.type === 'registry_import' || input.type === 'registry_feedback' || input.type === 'registry_pending') {
    return registryPlan(new Registry(records.store, () => now), access, input);
  }
  if (input.type === 'x_guard_decision') return planDecision(records.store, input.payload, now);
  if (input.type === 'expense_update') return planExpenseUpdate(records, input.payload);
  const bot = new MailBot(records.store, { now: () => now });
  const { value: config, revision } = await bot.configRecord();
  const epoch = config.clearedAt ?? 0;
  if (input.type === 'expense_record') return planExpense(records, input.payload, config, revision, now);
  if (input.type === 'quest_delete') {
    const { questId } = input.payload;
    const target = await records.quests.publicDeletion(questId);
    if (!target || !publicText(target.node.title) || (target.parent && !publicText(target.parent.title))) {
      throw new ProposalError('quest_not_found', 404);
    }
    if (target.epoch !== epoch) throw new Conflict();
    if (target.hasChildren) throw new ProposalError('quest_has_children');
    if (target.successor) throw new ProposalError('quest_has_successor');
    const { node, parent } = target;
    const request: QuestRequest = { schemaVersion: '2.0', operation: operation.replaceAll('-', ''), epoch,
      revision: target.revision, action: 'delete', id: questId };
    const preview = { questId, title: node.title, kind: node.kind, xp: node.xp, dueDate: node.due, recurrence: node.repeat,
      parentTitle: parent?.title ?? null, stopsRecurrence: node.repeat !== 'none', preservesEarnedXp: true as const };
    return { type: input.type, preview, request };
  }
  if (input.type === 'quest_create' || input.type === 'quest_complete') {
    const board = await records.quests.read(false);
    if (board.epoch !== epoch) throw new Conflict();
    const base = { operation: operation.replaceAll('-', ''), epoch, revision: board.revision, schemaVersion: '2.0' as const };
    if (input.type === 'quest_create') {
      const { title, kind, parentId, dueDate, xp, recurrence } = input.payload;
      const draft: Draft = { title, kind, parentId, due: dueDate, xp, repeat: recurrence, description: '', phase: 'todo', visibility: 'public' };
      validateQuestParent(draft, board.nodes.find(node => node.id === parentId));
      const request: QuestRequest = { ...base, action: 'save', origin: 'manual', draft, id: null };
      return { type: input.type, preview: input.payload, request };
    }
    const { questId, note } = input.payload;
    const quest = board.nodes.find(n => n.id === questId && n.kind === 'quest');
    if (!quest) throw new ProposalError('quest_not_found', 404);
    if (quest.phase === 'done') throw new ProposalError('quest_already_completed');
    if (quest.phase === 'cancelled') throw new ProposalError('quest_cancelled');
    const request: QuestRequest = { ...base, action: 'complete', id: questId, report: note };
    return { type: input.type, preview: { questId, note, xp: quest.xp, blessing: onConfirm }, request };
  }
  if (input.type === 'defense') {
    const { caseId } = input.payload;
    const data = await defenseCases(records, now);
    if (data.revision !== revision) throw new Conflict();
    const row = data.eligible.get(caseId);
    if (!row) throw new ProposalError('case_not_found', 404);
    const late = row.value.deadline <= now;
    return { type: input.type, preview: { ...input.payload, mode: late ? 'late' as const : 'judgment' as const,
      notice: late ? '期限後の追記。元の裁定を維持' : '申し開きを受理し、後で裁定' }, revision, caseRevision: row.revision };
  }

  if (input.type !== 'meal_record' && input.type !== 'exercise_record' && input.type !== 'weight_record') {
    return planEdit(records, input, operation, now, config, revision);
  }
  const occurredAt = dateTime(input.payload.recordedAt, now);
  if (!config.monitoringEnabled || !config.notificationsEnabled || (input.type !== 'weight_record' && !config.aiEnabled)) {
    throw new ProposalError('recording_disabled');
  }
  const base = { schemaVersion: '2.0' as const, operation, epoch, id: '', revision: 0, occurredAt, note: '', excluded: null };
  if (input.type === 'meal_record') {
    const { description, estimatedKcal } = input.payload;
    const day = mealDay(occurredAt, config);
    if (config.meal.kcal === null || occurredAt < config.meal.since || now >= day.wake) throw new ProposalError('meal_unavailable');
    // Keep the full description in the meal record; Theia's title input is limited to 100 characters.
    const registration: Registration = { record: { ...base, category: 'meal', currency: 'kcal', value: estimatedKcal,
      title: Array.from(description).slice(0, 100).join('') }, explanation: '' };
    return { type: input.type, preview: { description, estimatedKcal, recordedAt: occurredAt, date: day.date,
      judgment: onConfirm }, revision, registration };
  }
  if (input.type === 'exercise_record') {
    const { activity, minutes, mets } = input.payload;
    const weightKg = await measuredWeight(records.store, now);
    if (weightKg === undefined) throw new ProposalError('weight_required');
    const kcal = exerciseCalories(minutes, mets, weightKg);
    const registration: Registration = { record: { ...base, category: 'exercise', currency: 'kcal', value: kcal, title: activity },
      explanation: '', exercise: { minutes, mets } };
    return { type: input.type, preview: { activity, minutes, mets, recordedAt: occurredAt, weightKg, kcal,
      blessing: exerciseReward(minutes, mets) }, revision, registration };
  }
  const { kg } = input.payload;
  const registration: Registration = { record: { ...base, category: 'weight', currency: 'kg', value: kgValue(kg)!, title: '' }, explanation: '' };
  return { type: input.type, preview: { kg, recordedAt: occurredAt }, revision, registration };
}

export type Plan = Awaited<ReturnType<typeof plan>>;
export async function apply(records: Records, draft: Plan, operation: string, now: () => number,
  approve: (result: Result) => StoreChange, access: { store: StoreChange['store']; guard: import('@gaasify/ports/bot').Condition }) {
  if (draft.type === 'registry_container_delete' || draft.type === 'registry_delete' || draft.type === 'registry_create' || draft.type === 'registry_import' || draft.type === 'registry_feedback' || draft.type === 'registry_pending') {
    return registryApply(new Registry(records.store, now), access, draft, approve);
  }
  if (draft.type === 'expense_record') return applyExpense(records, draft, now, approve);
  if (draft.type === 'x_guard_decision') return applyDecision(records.store, draft, now, approve);
  if (draft.type === 'expense_update') return applyExpenseUpdate(records, draft, operation, approve);
  if (draft.type === 'quest_delete') {
    await records.quests.change(draft.request, result => approve({ questId: result.id, deleted: true }));
    return;
  }
  if (draft.type === 'quest_create' || draft.type === 'quest_complete' || draft.type === 'quest_update') {
    await records.quests.change(draft.request, result => approve({ questId: result.id,
      ...(result.xp !== undefined ? { xp: result.xp, blessing: result.blessing! } : {}) }));
    return;
  }
  if (draft.type === 'defense') {
    const { caseId, text, mode } = draft.preview;
    const data = await defenseCases(records, now());
    const row = data.eligible.get(caseId);
    if (!row || row.revision !== draft.caseRevision || data.revision !== draft.revision) throw new Conflict();
    const bot = new MailBot(records.store, { now });
    if (!await bot.queueDefense(row, operation, text, mode === 'late', draft.revision,
      () => approve({ caseId, accepted: true, mode }))) throw new Conflict();
    return;
  }
  if ('edit' in draft) {
    await applyEdit(records, draft, approve);
    return;
  }
  if (now() - draft.preview.recordedAt > day) throw new Conflict();
  await records.register(draft.registration, draft.revision, {
    ...(draft.type === 'exercise_record' ? { weightKg: draft.preview.weightKg } : {}),
    ...(draft.type === 'meal_record' ? { mealDescription: draft.preview.description } : {}),
    commit: (recordId, caseId) => approve({ recordId, ...(caseId ? { caseId } : {}),
      ...(draft.type === 'exercise_record' ? { kcal: draft.preview.kcal, blessing: draft.preview.blessing } : {}) }),
  });
}
