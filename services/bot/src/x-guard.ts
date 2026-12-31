import { createHash, randomUUID } from 'node:crypto';
import type { BotStore, Condition, RecordValue, StoreChange, Write } from '@gaasify/ports/bot';
import { commitEvent } from './muse-events.js';
import type { GuardEvent } from './muse-events.js';

export const postLink = (id: string) => 'https://x.com/i/web/status/' + id;
export const xConfig = 'XGUARD';
export const xCase = (id: string) => 'XCASE#' + id;
export const xJob = (id: string) => 'XJOB#' + id;
export const xApproved = (id: string) => 'XAPPROVED#' + id;
export const xHash = (hash: string) => 'XHASH#' + hash;
export const postId = /^[1-9][0-9]{0,19}$/;
export const hashText = (text: string) => createHash('sha256').update(text.normalize('NFC').replace(/\r\n?/g, '\n').trim()).digest('hex');
export const modes = ['shadow', 'notify_only', 'auto_delete'] as const;
export type Mode = typeof modes[number];
export type Settings = {
  enabled: boolean; mode: Mode; threshold: number; generation: number; slackId: string;
  auth: 'unlinked' | 'ready' | 'auth_error' | 'authorizing' | 'refreshing';
  error?: string; retryAt?: number; failures?: number; slackConfigured?: boolean; lastCheck?: number;
  tokenVersion?: string; lockUntil?: number;
};
export const defaults: Settings = { enabled: false, mode: 'shadow', threshold: 0.5, generation: 0, slackId: '', auth: 'unlinked' };
export type Level = 'critical' | 'high' | 'medium' | 'low';
export type Decision = 'keep' | 'delete_now' | 'defend';
export type State = 'open' | 'mentioned' | 'kept' | 'delete_requested' | 'deleted' | 'already_deleted' |
  'approved_exempt' | 'auth_error' | 'expired_disabled' | 'pending_review' | 'recheck' | 'awaiting_decision' |
  'deleting' | 'delete_unknown' | 'low' | 'observed';
export type Delivery = { state: 'waiting' | 'sending' | 'sent' | 'rejected' | 'unknown' | 'stopped'; key: string; at?: number; retryAt?: number };
export type Risk = { level: Level; categories: string[]; confidence: number; reason: string; model: string; promptVersion: string };
export type GuardCase = {
  caseId: string; postId: string; hash: string; postedAt: number; detectedAt: number; generation: number; state: State;
  risk?: Risk; mediaUnchecked: boolean; text?: string; explanation?: string; explained?: boolean;
  mentionAt?: number; deleteAt?: number; discord?: Delivery; slack?: Delivery; decision?: Decision; decidedAt?: number;
  requestedAt?: number; completedAt?: number; error?: string; retryAt?: number; attempts?: number;
};
export type Approval = { clientRequestId: string; source: 'muse' | 'approved_external'; textHash?: string; postId?: string; expiresAt?: number };
export type Claim = { expiresAt: number; registrationId: string };
export function availableClaims(row: RecordValue<Claim[]> | null, now: number) {
  return (row?.value ?? []).filter(c => c.expiresAt > now);
}

export function saveClaims(key: string, claims: Claim[], writes: Write[], deletes: string[]) {
  if (claims.length) writes.push({ key, value: claims });
  else deletes.push(key);
}
export const condition = ({ key, revision }: RecordValue<unknown>): Condition => ({ key, revision });
export const active = (item: Pick<GuardCase, 'state'>) => ['open', 'mentioned', 'recheck', 'awaiting_decision', 'delete_requested',
  'pending_review', 'deleting', 'delete_unknown'].includes(item.state);
export const undecided = (item: GuardCase) => ['open', 'mentioned', 'awaiting_decision'].includes(item.state);
export const expired = (item: GuardCase, settings: Settings) => active(item) && item.generation !== settings.generation;
export const bodyExpired = (item: GuardCase, now: number) => now - item.detectedAt >= 86400000;
export function closed(item: GuardCase, state: State, now: number): GuardCase {
  const next = { ...item, state, completedAt: now };
  delete next.text;
  delete next.explanation;
  delete next.retryAt;
  for (const channel of ['discord', 'slack'] as const) {
    const delivery = next[channel];
    if (delivery?.state === 'waiting' || delivery?.state === 'sending') {
      next[channel] = { ...delivery, state: delivery.state === 'sending' ? 'unknown' : 'stopped' };
    }
  }
  return next;
}

export function eventFor(type: GuardEvent['type'], item: GuardCase, result: string): GuardEvent {
  return { type, caseId: item.caseId, level: item.risk?.level ?? null, deadline: item.deleteAt ?? null, result };
}

export class XGuard {
  constructor(readonly store: BotStore, readonly now: () => number = Date.now) {}

  async settings() {
    return await this.store.get<Settings>(xConfig) ?? { key: xConfig, revision: 0, value: defaults };
  }

  async saveSettings(row: RecordValue<Settings>, next: Settings, operation: string, extra: StoreChange[] = []) {
    const at = this.now();
    const audit = { at, operation, enabled: next.enabled, mode: next.mode, threshold: next.threshold,
      generation: next.generation, auth: next.auth, slackIdSet: !!next.slackId };
    const changes = [{ key: xConfig, value: next }, { key: 'XAUDIT#' + randomUUID(), value: audit }];
    return this.store.commit([{ key: xConfig, revision: row.revision || null }], changes, [], extra);
  }

  async list(openOnly = false) {
    const config = await this.settings();
    const rows = await this.store.query<GuardCase>('XCASE#', { descending: true });
    const cases = rows.filter(r => r.value.state !== 'low').map(({ value, revision }) => {
      const item = expired(value, config.value) ? closed(value, config.value.auth === 'auth_error' ? 'auth_error' : 'expired_disabled', this.now()) : { ...value };
      if (bodyExpired(item, this.now())) delete item.text;
      const { explanation, hash, ...fields } = item;
      return { ...fields, revision, link: postLink(item.postId) };
    }).filter(item => !openOnly || active(item)).slice(0, 100);
    const { tokenVersion, lockUntil, ...settings } = config.value;
    return { settings, version: config.revision, cases };
  }

  async update(row: RecordValue<GuardCase>, item: GuardCase, config: RecordValue<Settings>, event?: GuardEvent,
    extra: StoreChange[] = [], guards: Condition[] = []) {
    const writes: Write[] = [{ key: row.key, value: item }];
    const job = active(item) ? null : await this.store.get(xJob(item.postId));
    if (job) guards.push(condition(job));
    const deletes = job ? [job.key] : [];
    return commitEvent(this.store, this.now, [condition(config), condition(row), ...guards], writes, event, deletes, extra);
  }

  async register(input: Approval, access: StoreChange) {
    const { clientRequestId, textHash, postId, expiresAt } = input;
    const key = 'XREG#' + clientRequestId;
    const signature = hashText(JSON.stringify([input.source, postId, textHash, expiresAt]));
    const prior = await this.store.get<{ signature: string; result: { registrationId: string; closed: boolean } }>(key);
    if (prior) return prior.value.signature === signature ? prior.value.result : null;
    const now = this.now();
    if (expiresAt !== undefined && (expiresAt <= now || expiresAt > now + 86400000)) return null;
    const row = postId ? await this.store.get<GuardCase>(xCase(postId)) : null;
    if (row && ['deleting', 'delete_unknown', 'deleted', 'already_deleted'].includes(row.value.state)) return null;
    const guards: Condition[] = [{ key, revision: null }];
    const writes: Write[] = [];
    const deletes: string[] = [];
    const result = { registrationId: clientRequestId, closed: !!row && active(row.value) };
    if (postId) {
      const approved = await this.store.get(xApproved(postId));
      guards.push({ key: xCase(postId), revision: row?.revision ?? null }, { key: xApproved(postId), revision: approved?.revision ?? null });
      writes.push({ key: xApproved(postId), value: { registrationId: clientRequestId, source: input.source, at: now,
        ...(textHash ? { hashPaired: true } : {}) } });
      if (row && active(row.value)) {
        writes.push({ key: row.key, value: closed(row.value, 'approved_exempt', now) });
        const job = await this.store.get(xJob(postId));
        if (job) {
          guards.push(condition(job));
          deletes.push(job.key);
        }
      }
    }
    if (textHash) {
      const hashKey = xHash(textHash);
      const stored = await this.store.get<Claim[]>(hashKey);
      const claims = availableClaims(stored, now);
      if (!postId && expiresAt) claims.push({ expiresAt, registrationId: clientRequestId });
      else if (!row && claims.length) claims.shift();
      if (stored || claims.length) {
        guards.push({ key: hashKey, revision: stored?.revision ?? null });
        saveClaims(hashKey, claims, writes, deletes);
      }
    }
    writes.push({ key, value: { signature, result } });
    return await this.store.commit(guards, writes, deletes, [access]) ? result : null;
  }

  async decide(row: RecordValue<GuardCase>, action: Decision, explanation: string | undefined, access: StoreChange) {
    const config = await this.settings();
    const now = this.now();
    const item = row.value;
    if (!config.value.enabled || config.value.auth !== 'ready' || expired(item, config.value) || !undecided(item) || !item.text || bodyExpired(item, now) ||
      item.risk?.level === 'critical' || (item.deleteAt !== undefined && now >= item.deleteAt) ||
      (action === 'delete_now' && config.value.mode !== 'auto_delete')) return false;
    const next: GuardCase = { ...item, decision: action, decidedAt: now };
    delete next.deleteAt;
    if (action === 'keep') return this.update(row, closed(next, 'kept', now), config, eventFor('x_guard_kept', next, 'kept'), [access]);
    if (action === 'defend') {
      next.explained = true;
      next.explanation = explanation!;
      next.state = 'recheck';
    } else {
      next.state = 'delete_requested';
    }
    return this.update(row, next, config, undefined, [access]);
  }
}
