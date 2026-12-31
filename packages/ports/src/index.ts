import type { Config, Event } from '@gaasify/contracts';
import type { ActionHistory, Evaluation, Liveness, MailInput } from '@gaasify/domain';

export interface Clock { now(): number }
export interface Notification {
  id: string; kind: 'purchase' | 'app' | 'config' | 'warning' | 'recovery'; content: string;
  decisionId: string | null;
}
export interface NotificationPort { send(notification: Notification): Promise<{ providerRef: string }> }
export interface ActionRequest { id: string; decisionId: string; severity: number; expiresAt: number }
// dispatch receipt means acceptance only, not device execution/acknowledgement.
export interface ActionPort { dispatch(request: ActionRequest): Promise<{ receipt: string }> }
export interface MailSource { list(): Promise<MailInput[]> }
export interface AIEvaluator { evaluate(facts: Readonly<{ amountJPY: number; evidenceRef: string }>): Promise<unknown> }

export interface Decision extends Evaluation {
  id: string; eventId: string; configVersion: number; consentVersion: number;
  engine: 'deterministic'; createdAt: number; expiresAt: number; actionId: string | null;
}
export interface Audit { id: string; oldVersion: number; newVersion: number; actor: string; categories: string[]; at: number }
export type NotificationGuard = { type: 'audit' } | { type: 'event'; configVersion: number } |
  { type: 'liveness'; revision: number; status: 'stale' | 'healthy' };
export interface NotificationJob {
  notification: Notification; guard: NotificationGuard;
  state: 'pending' | 'sending' | 'sent' | 'dead' | 'cancelled'; attempts: number;
  availableAt: number; leaseUntil: number; providerRef: string | null;
}
export interface StoredAction extends ActionRequest {
  state: 'pending' | 'dispatching' | 'accepted' | 'unknown' | 'cancelled'; receipt: string | null;
}
export interface StoreState {
  config: Config; configHistory: Config[]; audits: Audit[];
  events: Map<string, { event: Event; receivedAt: number }>;
  semanticKeys: Set<string>; decisions: Map<string, Decision>;
  notifications: Map<string, NotificationJob>; actions: Map<string, StoredAction>;
  buttons: Map<string, { decisionId: string; expiresAt: number; used: boolean }>;
  interactions: Map<string, { token: string; actionId: string }>;
  actionHistory: ActionHistory[]; liveness: Liveness;
}
// This synchronous transaction port models atomicity only. Replace with AWS transactions in Phase 2.
// Callbacks must not perform I/O or retain references into the draft.
export interface Repository {
  read(): StoreState;
  transaction<T>(mutate: (draft: StoreState) => T): T;
}
export class DeliveryError extends Error {
  constructor(readonly retryable: boolean, readonly retryAfterMs = 1000, readonly rejected = false) {
    super('Notification delivery failed');
  }
}
