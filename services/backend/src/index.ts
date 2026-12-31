import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseConfig, parseEvent } from '@gaasify/contracts';
import type { Config, Event, MailEvent } from '@gaasify/contracts';
import { checkAction, checkLiveness, evaluate, extractOrderAmount, validateAIProposal } from '@gaasify/domain';
import type { MailInput } from '@gaasify/domain';
import { DeliveryError } from '@gaasify/ports';
import type { AIEvaluator, ActionPort, Clock, Decision, Notification, NotificationGuard, Repository,
  StoreState, MailSource, NotificationPort, StoredAction } from '@gaasify/ports';

export class Rejected extends Error {
  constructor(readonly code: string) { super(`Rejected: ${code}`); }
}
export interface DevicePrincipal { ownerId: string; deviceId: string }
const DAY = 86_400_000;
const MAX_EVENT_AGE = 7 * DAY;
const ACTION_TTL = 300_000;
function fingerprint(parts: unknown[]): string { return createHash('sha256').update(JSON.stringify(parts)).digest('hex'); }
function owner(state: StoreState, ownerId: string): void {
  if (ownerId !== state.config.ownerId) throw new Rejected('owner');
}
function enqueue(state: StoreState, notification: Notification, guard: NotificationGuard, now: number): void {
  if (!state.config.notificationsEnabled) return;
  state.notifications.set(notification.id, { notification, guard, state: 'pending', attempts: 0,
    availableAt: now, leaseUntil: 0, providerRef: null });
}
function semanticKey(event: Event): string {
  if (event.type === 'mail.fact_extracted') return fingerprint([event.type, event.subjectId, event.payload.mailRef, event.payload.mailRuleId]);
  if (event.type === 'app.usage_threshold_reached') return fingerprint([event.type, event.subjectId, event.deviceId,
    event.payload.selectionId, event.payload.intervalId, event.payload.thresholdSeconds]);
  return fingerprint([event.type, event.subjectId, event.eventId]);
}
function canDeliver(state: StoreState, guard: NotificationGuard): boolean {
  if (!state.config.notificationsEnabled) return false;
  if (guard.type === 'audit') return true;
  if (!state.config.monitoringEnabled) return false;
  if (guard.type === 'event') return guard.configVersion === state.config.version;
  return guard.revision === state.liveness.revision && guard.status === state.liveness.status;
}
function createAction(state: StoreState, decision: Decision, now: number): StoredAction {
  if (decision.verdict !== 'match') throw new Rejected('not_matched');
  const checked = checkAction(state.config, decision.severity, decision.expiresAt, decision.configVersion,
    decision.consentVersion, state.actionHistory, now);
  if (!checked.allowed) throw new Rejected(checked.reason);
  if (decision.actionId) throw new Rejected('already_requested');
  const action: StoredAction = { id: randomUUID(), decisionId: decision.id, severity: checked.severity,
    expiresAt: decision.expiresAt, state: 'pending', receipt: null };
  state.actions.set(action.id, action);
  decision.actionId = action.id;
  return action;
}

export class GaaSify {
  constructor(private readonly repository: Repository, private readonly clock: Clock) {}

  // Principal is supplied by a trusted authentication boundary (not implemented in this local PoC).
  ingestDevice(principal: DevicePrincipal, input: unknown): 'processed' | 'duplicate' | 'ignored' {
    const event = parseEvent(input);
    if (event.type === 'mail.fact_extracted' || event.subjectId !== principal.ownerId || event.deviceId !== principal.deviceId) {
      throw new Rejected('source');
    }
    return this.accept(event);
  }

  ingestMail(mail: MailInput): string[] {
    const config = this.repository.read().config;
    if (!config.monitoringEnabled) return ['stopped'];
    const results: string[] = [];
    for (const rule of config.mailRules) {
      const extracted = extractOrderAmount(mail, rule);
      if (extracted.status !== 'extracted') {
        results.push(extracted.status === 'held' ? `held:${extracted.reason}` : 'ignored');
        continue;
      }
      const event: MailEvent = { schemaVersion: '1.0', eventId: randomUUID(), type: 'mail.fact_extracted',
        source: 'gmail.poll', subjectId: config.ownerId, deviceId: 'gmail', occurredAt: mail.receivedAt,
        configVersion: config.version, correlationId: randomUUID(), payload: {
          mailRef: fingerprint([config.ownerId, mail.id]), extractorVersion: 'synthetic-order-v1',
          mailRuleId: rule.id, amountJPY: extracted.amountJPY } };
      results.push(this.accept(parseEvent(event)));
    }
    return results;
  }

  async pollMail(source: MailSource): Promise<string[]> {
    const results: string[] = [];
    for (const mail of await source.list()) results.push(...this.ingestMail(mail));
    return results;
  }

  private accept(event: Event): 'processed' | 'duplicate' | 'ignored' {
    const now = this.clock.now();
    const occurred = Date.parse(event.occurredAt);
    if (occurred > now + 60_000 || occurred < now - MAX_EVENT_AGE) throw new Rejected('event_age');
    return this.repository.transaction(state => {
      owner(state, event.subjectId);
      const existing = state.events.get(event.eventId);
      if (existing) {
        if (!isDeepStrictEqual(existing.event, event)) throw new Rejected('event_id_conflict');
        return 'duplicate';
      }
      if (!state.config.monitoringEnabled) return 'ignored';
      if (event.configVersion !== state.config.version) throw new Rejected('settings_changed');
      const semantic = semanticKey(event);
      if (state.semanticKeys.has(semantic)) return 'duplicate';
      const result = evaluate(event, state.config);
      if (!result) return 'ignored';
      const decision: Decision = { ...result, id: randomUUID(), eventId: event.eventId,
        configVersion: state.config.version, consentVersion: state.config.actions.consentVersion,
        engine: 'deterministic', createdAt: now, expiresAt: occurred + ACTION_TTL, actionId: null };
      state.events.set(event.eventId, { event, receivedAt: now });
      state.semanticKeys.add(semantic);
      state.decisions.set(decision.id, decision);
      // Only approved, typed facts enter the fixed templates. No mail subject/from/body.
      const content = event.type === 'mail.fact_extracted' ?
        `買い物: ${event.payload.amountJPY.toLocaleString('ja-JP')}円` :
        event.type === 'app.opened' ? '観測対象アプリの起動を検知しました。' : '観測対象アプリの利用時間が閾値に達しました。';
      enqueue(state, { id: randomUUID(), kind: event.type === 'mail.fact_extracted' ? 'purchase' : 'app',
        content, decisionId: decision.id }, { type: 'event', configVersion: state.config.version }, now);
      if (state.config.actions.mode === 'automatic' && decision.verdict === 'match') {
        const check = checkAction(state.config, decision.severity, decision.expiresAt, decision.configVersion,
          decision.consentVersion, state.actionHistory, now);
        if (check.allowed) createAction(state, decision, now);
      }
      return 'processed';
    });
  }

  changeConfig(ownerId: string, expectedVersion: number, input: unknown): Config {
    const next = parseConfig(input);
    return this.repository.transaction(state => {
      owner(state, ownerId);
      if (next.ownerId !== ownerId) throw new Rejected('owner');
      if (state.config.version !== expectedVersion || next.version !== expectedVersion + 1) throw new Rejected('version_conflict');
      const categories = (['monitoringEnabled', 'notificationsEnabled', 'mailRules', 'appRules', 'actions', 'liveness'] as const)
        .filter(key => !isDeepStrictEqual(state.config[key], next[key]));
      if (!categories.length) throw new Rejected('no_change');
      const audit = { id: randomUUID(), oldVersion: expectedVersion, newVersion: next.version,
        actor: ownerId, categories, at: this.clock.now() };
      const previouslyMonitoring = state.config.monitoringEnabled;
      state.config = next;
      state.configHistory.push(next);
      state.audits.push(audit);
      // Once disabled, do not replay queued notifications after a later re-enable.
      if (!next.notificationsEnabled) {
        for (const job of state.notifications.values()) {
          if (job.state === 'pending' || job.state === 'sending') job.state = 'cancelled';
        }
      }
      if (!next.monitoringEnabled) {
        state.liveness = { ...state.liveness, status: 'stopped', challenge: null, revision: state.liveness.revision + 1 };
      } else if (!previouslyMonitoring) {
        state.liveness = { ...state.liveness, status: 'healthy', lastSeenAt: this.clock.now(),
          lastWarningAt: null, challenge: null, revision: state.liveness.revision + 1 };
      }
      enqueue(state, { id: audit.id, kind: 'config', content: `設定を変更しました（v${next.version}）。`, decisionId: null },
        { type: 'audit' }, this.clock.now());
      return next;
    });
  }

  checkLiveness(): void {
    this.repository.transaction(state => {
      const checked = checkLiveness(state.liveness, state.config, this.clock.now());
      state.liveness = checked.state;
      if (checked.notify) enqueue(state, { id: randomUUID(), kind: 'warning',
        content: 'Warning: 端末との最終通信から設定時間が経過しました。原因は不明です。', decisionId: null },
        { type: 'liveness', revision: state.liveness.revision, status: 'stale' }, this.clock.now());
    });
  }

  issueChallenge(ownerId: string): string {
    return this.repository.transaction(state => {
      owner(state, ownerId);
      if (!state.config.monitoringEnabled) throw new Rejected('stopped');
      const id = randomUUID();
      state.liveness.challenge = { id, expiresAt: this.clock.now() + 120_000 };
      return id;
    });
  }
  heartbeat(ownerId: string, challenge: string): void {
    this.repository.transaction(state => {
      owner(state, ownerId);
      const current = state.liveness.challenge;
      if (!state.config.monitoringEnabled || !current || current.id !== challenge || current.expiresAt <= this.clock.now()) {
        throw new Rejected('challenge');
      }
      const wasStale = state.liveness.status === 'stale';
      state.liveness = { status: 'healthy', lastSeenAt: this.clock.now(), lastWarningAt: null,
        challenge: null, revision: state.liveness.revision + (wasStale ? 1 : 0) };
      if (wasStale) enqueue(state, { id: randomUUID(), kind: 'recovery', content: 'OK: 端末との通信が復帰しました。', decisionId: null },
        { type: 'liveness', revision: state.liveness.revision, status: 'healthy' }, this.clock.now());
    });
  }

  issueButton(ownerId: string, decisionId: string): string {
    return this.repository.transaction(state => {
      owner(state, ownerId);
      const decision = state.decisions.get(decisionId);
      if (!decision || decision.verdict !== 'match' || decision.expiresAt <= this.clock.now()) throw new Rejected('decision');
      const token = randomUUID();
      state.buttons.set(token, { decisionId, expiresAt: decision.expiresAt, used: false });
      return token;
    });
  }

  // Call only with the owner identity and click returned by the verified Discord boundary.
  click(ownerId: string, interactionId: string, token: string): string {
    return this.repository.transaction(state => {
      owner(state, ownerId);
      const previous = state.interactions.get(interactionId);
      if (previous) {
        if (previous.token !== token) throw new Rejected('interaction_conflict');
        return previous.actionId;
      }
      const button = state.buttons.get(token);
      if (!button || button.used || button.expiresAt <= this.clock.now()) throw new Rejected('button');
      const decision = state.decisions.get(button.decisionId);
      if (!decision) throw new Rejected('decision');
      const action = createAction(state, decision, this.clock.now());
      button.used = true;
      state.interactions.set(interactionId, { token, actionId: action.id });
      return action.id;
    });
  }

  async dispatchActions(adapter: ActionPort): Promise<void> {
    for (const id of this.repository.read().actions.keys()) {
      const action = this.repository.transaction(state => {
        const item = state.actions.get(id)!;
        if (item.state !== 'pending') return null;
        const decision = state.decisions.get(item.decisionId)!;
        const checked = checkAction(state.config, item.severity, item.expiresAt, decision.configVersion,
          decision.consentVersion, state.actionHistory, this.clock.now());
        if (!checked.allowed) { item.state = 'cancelled'; return null; }
        item.severity = checked.severity;
        item.state = 'dispatching';
        state.actionHistory.push({ dispatchedAt: this.clock.now(), severity: item.severity });
        return item;
      });
      if (!action) continue;
      if (action.severity === 0) {
        this.finishAction(id, 'accepted', 'record-only');
        continue;
      }
      try {
        const receipt = await adapter.dispatch({ id: action.id, decisionId: action.decisionId,
          severity: action.severity, expiresAt: action.expiresAt });
        this.finishAction(id, 'accepted', receipt.receipt);
      } catch {
        // Never automatically retry a possibly accepted action.
        this.finishAction(id, 'unknown', null);
      }
    }
  }
  private finishAction(id: string, status: 'accepted' | 'unknown', receipt: string | null): void {
    this.repository.transaction(state => {
      const action = state.actions.get(id)!;
      action.state = status; action.receipt = receipt;
    });
  }

  async flushNotifications(adapter: NotificationPort): Promise<void> {
    for (const id of this.repository.read().notifications.keys()) {
      const notification = this.repository.transaction(state => {
        const job = state.notifications.get(id)!;
        const now = this.clock.now();
        if ((job.state !== 'pending' && !(job.state === 'sending' && job.leaseUntil <= now)) || job.availableAt > now) return null;
        if (!canDeliver(state, job.guard)) { job.state = 'cancelled'; return null; }
        job.state = 'sending'; job.leaseUntil = now + 30_000; job.attempts += 1;
        return job.notification;
      });
      if (!notification) continue;
      try {
        const result = await adapter.send(notification);
        this.repository.transaction(state => {
          const job = state.notifications.get(id)!;
          job.state = 'sent'; job.providerRef = result.providerRef;
        });
      } catch (error) {
        this.repository.transaction(state => {
          const job = state.notifications.get(id)!;
          const retryable = !(error instanceof DeliveryError) || error.retryable;
          job.state = retryable && job.attempts < 5 ? 'pending' : 'dead';
          const retryAfter = error instanceof DeliveryError ? Math.max(0, error.retryAfterMs) : 1000;
          job.availableAt = this.clock.now() + Math.max(retryAfter, 1000 * 2 ** (job.attempts - 1));
          job.leaseUntil = 0;
        });
      }
    }
  }
}

// Shadow-only: no repository, notification or action capability is supplied to the AI.
export async function evaluateAIShadow(adapter: AIEvaluator, facts: { amountJPY: number; evidenceRef: string }) {
  if (!Number.isSafeInteger(facts.amountJPY) || facts.amountJPY < 0 || facts.amountJPY > 1_000_000_000 ||
      !facts.evidenceRef || facts.evidenceRef.length > 80) throw new Rejected('facts');
  try {
    // Reconstruct instead of forwarding caller-supplied extra fields.
    return validateAIProposal(await adapter.evaluate({ amountJPY: facts.amountJPY, evidenceRef: facts.evidenceRef }), [facts.evidenceRef]);
  } catch { return validateAIProposal(null, []); }
}
