import { createHash, randomUUID } from 'node:crypto';
import type { BotStore, Condition, RecordValue, StoreChange } from '@gaasify/ports/bot';
import type { DefenseCase } from '../../bot/src/defense.js';
import { publicRecord } from './muse-records.js';
import { checkExpenseUpdate } from './muse-expense.js';
import { decisionPreview } from './x-muse.js';
import { Conflict } from './history.js';
import type { Records } from './history.js';
import { apply, parseProposal, plan, ProposalError, uuid } from './muse-plan.js';
import type { Plan, ProposalResult, ProposalType } from './muse-plan.js';
import { Registry, finishErasure } from './registry.js';

const lifetime = 120000;
const receiptKey = (id: string) => 'MUSE#PROPOSAL#' + id;
const draftKey = (id: string) => 'MUSE#DRAFT#' + id;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Receipt = {
  proposalId: string;
  type: ProposalType;
  expiresAt: number;
  digest: string;
  version: number;
  status: 'pending' | 'confirmed' | 'rejected';
  result?: ProposalResult;
};
type View = Pick<Receipt, 'proposalId' | 'type' | 'expiresAt'> & {
  status: Receipt['status'] | 'expired';
  preview?: Exclude<Plan, { type: 'registry_delete' | 'registry_container_delete' | 'x_guard_decision' }>['preview'] |
    Awaited<ReturnType<typeof decisionPreview>> |
    Awaited<ReturnType<Registry['deletion'] | Registry['boxDeletion']>>['preview'];
  result?: ProposalResult;
  decision?: { status: string; points?: number };
};
type Action = 'get' | 'confirm' | 'reject';

export class MuseProposals {
  constructor(private readonly records: Records, private readonly store: BotStore,
    private readonly now: () => number, private readonly guard: Condition, private readonly digest: string,
    private readonly registryEnabled = false, private readonly writeEnabled = false, private readonly xEnabled = false) {}

  private audit(receipt: Receipt, result: string) {
    const { proposalId, type } = receipt;
    return { key: 'MUSE#AUDIT#' + randomUUID(), value: { at: this.now(), type, proposalId, result } };
  }

  private async find(id: string) {
    const row = await this.store.get<Receipt>(receiptKey(id));
    if (!row || row.value.digest !== this.digest) throw new ProposalError('proposal_not_found', 404);
    if (row.value.type === 'x_guard_decision' && !this.xEnabled) throw new ProposalError('x_guard_disabled', 403);
    if (row.value.type !== 'x_guard_decision' && !this.writeEnabled) throw new ProposalError('integration_write_disabled', 403);
    if (row.value.type.startsWith('registry_') && !this.registryEnabled) throw new ProposalError('registry_disabled', 403);
    if (row.value.type.startsWith('registry_') && row.value.type.endsWith('_delete') && !this.writeEnabled) throw new ProposalError('integration_write_disabled', 403);
    return row;
  }

  private async view({ value }: RecordValue<Receipt>, includeDecision = false): Promise<View> {
    const { proposalId, type, status, expiresAt, result } = value;
    const common = { proposalId, type, expiresAt };
    if (status === 'pending') {
      if (expiresAt <= this.now() || value.version !== this.guard.revision) return { ...common, status: 'expired' };
      const draft = await this.store.get<Plan>(draftKey(proposalId));
      if (expiresAt <= this.now()) return { ...common, status: 'expired' };
      if (!draft) {
        const latest = await this.find(proposalId);
        if (latest.value.status !== 'pending') return this.view(latest);
        return { ...common, status: 'expired' };
      }
      // The owner can hide a record or a parent after a preview has been issued.
      if (draft.value.type === 'registry_delete' || draft.value.type === 'registry_container_delete') {
        const registry = new Registry(this.records.store, this.now);
        const current = draft.value.type === 'registry_delete' ? await registry.deletion(draft.value.itemId) :
          await registry.boxDeletion(draft.value.container);
        if (current.revision !== draft.value.revision || ('boxRevision' in current && 'boxRevision' in draft.value && current.boxRevision !== draft.value.boxRevision) ||
            ((await registry.config()).value.clearedAt ?? 0) !== draft.value.epoch) throw new Conflict();
        if (expiresAt <= this.now()) return { ...common, status: 'expired' };
        return { ...common, status, preview: current.preview };
      }
      if (draft.value.type === 'x_guard_decision') {
        const preview = await decisionPreview(this.records.store, draft.value, this.now());
        if (expiresAt <= this.now()) return { ...common, status: 'expired' };
        return { ...common, status, preview };
      }
      if (draft.value.type === 'expense_update') {
        await checkExpenseUpdate(this.records, draft.value);
      } else if (draft.value.type === 'quest_delete') {
        const target = await this.records.quests.publicDeletion(draft.value.preview.questId);
        if (!target) throw new ProposalError('quest_not_found', 404);
        if (target.revision !== draft.value.request.revision || target.epoch !== draft.value.request.epoch) throw new Conflict();
      } else if (draft.value.type === 'quest_update') {
        const board = await this.records.quests.read(false);
        const questId = draft.value.preview.questId;
        if (!board.nodes.some(n => n.id === questId)) throw new ProposalError('quest_not_found', 404);
      } else if ('edit' in draft.value) {
        const targetId = draft.value.edit.id;
        const history = await this.records.read(true);
        const entry = history.entries.find(e => e.id === targetId);
        if (!entry || !publicRecord(entry)) throw new ProposalError('record_not_found', 404);
      }
      if (expiresAt <= this.now()) return { ...common, status: 'expired' };
      return { ...common, status, preview: draft.value.preview };
    }
    if (status === 'confirmed' && type === 'registry_delete' && result && 'itemId' in result) {
      await finishErasure(this.records.store, result.itemId);
    }
    if (includeDecision && status === 'confirmed' && result && 'accepted' in result && result.mode === 'judgment') {
      const item = await this.records.store.get<DefenseCase>('CASE#' + result.caseId);
      const judgment = item?.value.judgment;
      const decision = judgment ? { status: 'judged', points: judgment.score } :
        { status: item?.value.state === 'held' ? 'held' : item?.value.state === 'cancelled' ? 'cancelled' : 'pending' };
      return { ...common, status, result, decision };
    }
    return { ...common, status, ...(result ? { result } : {}) };
  }

  async create(raw: unknown) {
    const input = parseProposal(raw);
    if (input.type === 'x_guard_decision' && !this.xEnabled) throw new ProposalError('x_guard_disabled', 403);
    if (input.type !== 'x_guard_decision' && !this.writeEnabled) throw new ProposalError('integration_write_disabled', 403);
    if (input.type.startsWith('registry_') && !this.registryEnabled) throw new ProposalError('registry_disabled', 403);
    if (input.type.startsWith('registry_') && input.type.endsWith('_delete') && !this.writeEnabled) throw new ProposalError('integration_write_disabled', 403);
    const clientKey = 'MUSE#CLIENT#' + hash(this.digest + ':' + input.id);
    const existing = await this.store.get<{ proposalId: string; target?: string }>(clientKey);
    const target = input.type === 'x_guard_decision' || input.type === 'expense_update' ? hash(JSON.stringify(input.payload)) :
      input.type === 'registry_delete' ? hash(input.payload.itemId) :
      input.type === 'registry_container_delete' ? hash(input.payload.container) : undefined;
    if (existing) {
      if (existing.value.target !== target) throw new Conflict();
      return this.view(await this.find(existing.value.proposalId));
    }
    const proposalId = randomUUID();
    const at = this.now();
    const draft = await plan(this.records, input, proposalId, at, { store: this.store, guard: this.guard });
    const expiresAt = at + lifetime;
    const receipt: Receipt = { proposalId, type: input.type, expiresAt, digest: this.digest, version: this.guard.revision!,
      status: 'pending' };
    const saved = await this.store.commit([this.guard, { key: clientKey, revision: null }], [
      { key: clientKey, value: { proposalId, ...(target ? { target } : {}) } }, { key: receiptKey(proposalId), value: receipt },
      { key: draftKey(proposalId), value: draft, ttl: Math.ceil(expiresAt / 1000) }, this.audit(receipt, 'created'),
    ]);
    if (saved) {
      if (draft.type === 'x_guard_decision' || draft.type === 'registry_delete' || draft.type === 'registry_container_delete') return this.view(await this.find(proposalId));
      return { proposalId, type: input.type, expiresAt, status: 'pending', preview: draft.preview };
    }
    const replay = await this.store.get<{ proposalId: string; target?: string }>(clientKey);
    if (!replay || replay.value.target !== target) throw new Conflict();
    return this.view(await this.find(replay.value.proposalId));
  }

  async process(id: string, action: Action) {
    if (!uuid.test(id)) throw new ProposalError('proposal_not_found', 404);
    const row = await this.find(id);
    if (action === 'get' || row.value.status !== 'pending') return this.view(row, action === 'get');
    const { expiresAt, version } = row.value;
    if (this.now() >= expiresAt || version !== this.guard.revision) {
      if (action === 'reject') return this.view(row);
      throw new ProposalError('proposal_expired', 410);
    }
    const draft = await this.store.get<Plan>(draftKey(id));
    if (!draft) {
      const latest = await this.find(id);
      if (action === 'reject' || latest.value.status !== 'pending') return this.view(latest);
      throw new ProposalError('proposal_expired', 410);
    }
    const finish = (result?: ProposalResult): StoreChange => {
      if (this.now() >= expiresAt) throw new ProposalError('proposal_expired', 410);
      const status = result ? 'confirmed' : 'rejected';
      const value: Receipt = { ...row.value, status, ...(result ? { result } : {}) };
      const writes = [{ key: row.key, value }, this.audit(value, status)];
      if (result && 'accepted' in result) writes.push(this.audit(value, 'defense_accepted'));
      return { store: this.store, conditions: [this.guard, { key: row.key, revision: row.revision },
        { key: draft.key, revision: draft.revision }], writes, deletes: [draft.key] };
    };
    try {
      if (action === 'reject') {
        const change = finish();
        if (!await this.store.commit(change.conditions, change.writes, change.deletes)) throw new Conflict();
      } else {
        await apply(this.records, draft.value, id, this.now, finish, { store: this.store, guard: this.guard });
      }
    } catch (error) {
      // A concurrent confirmation or a lost response may already have committed.
      const latest = await this.find(id);
      if (latest.value.status !== 'pending' || action === 'reject' && this.now() >= expiresAt) return this.view(latest);
      throw error;
    }
    return this.view(await this.find(id));
  }
}
