import { createPublicKey, verify } from 'node:crypto';
import type { Clock, Notification, NotificationPort, ActionPort, ActionRequest, Repository, StoreState,
  AIEvaluator, MailSource } from '@gaasify/ports';
import { DeliveryError } from '@gaasify/ports';
import type { Config } from '@gaasify/contracts';
import { parseConfig } from '@gaasify/contracts';
import type { MailInput } from '@gaasify/domain';

export class FakeClock implements Clock {
  constructor(private current: number) {}
  now(): number { return this.current; }
  advance(ms: number): void {
    if (!Number.isSafeInteger(ms) || ms < 0) throw new Error('Invalid clock advance');
    this.current += ms;
  }
}

// Deliberately volatile: no database, files, credentials or network access.
export class InMemoryRepository implements Repository {
  private state: StoreState;
  failNextCommit = false;
  constructor(config: Config, clock: Clock) {
    const valid = parseConfig(config);
    this.state = { config: valid, configHistory: [valid], audits: [], events: new Map(), semanticKeys: new Set(),
      decisions: new Map(), notifications: new Map(), actions: new Map(), buttons: new Map(), interactions: new Map(),
      actionHistory: [], liveness: { status: valid.monitoringEnabled ? 'healthy' : 'stopped', lastSeenAt: clock.now(), lastWarningAt: null,
        revision: 0, challenge: null } };
  }
  read(): StoreState { return structuredClone(this.state); }
  transaction<T>(mutate: (draft: StoreState) => T): T {
    const draft = structuredClone(this.state);
    const result = mutate(draft);
    if (result instanceof Promise) throw new Error('Transactions must be synchronous');
    if (this.failNextCommit) { this.failNextCommit = false; throw new Error('Injected commit failure'); }
    this.state = structuredClone(draft);
    return structuredClone(result);
  }
}

export class MockNotificationAdapter implements NotificationPort {
  readonly deliveries: Notification[] = [];
  readonly failures: DeliveryError[] = [];
  async send(notification: Notification): Promise<{ providerRef: string }> {
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.deliveries.push(structuredClone(notification));
    return { providerRef: `mock-message-${this.deliveries.length}` };
  }
}
export class MockActionAdapter implements ActionPort {
  readonly requests: ActionRequest[] = [];
  failAfterAcceptance = false;
  async dispatch(request: ActionRequest): Promise<{ receipt: string }> {
    this.requests.push(structuredClone(request));
    if (this.failAfterAcceptance) throw new Error('Injected uncertain outcome');
    return { receipt: `mock-receipt-${this.requests.length}` };
  }
}
export class MockMailSource implements MailSource {
  constructor(private readonly messages: MailInput[]) {}
  async list(): Promise<MailInput[]> { return structuredClone(this.messages); }
}
export class MockAI implements AIEvaluator {
  constructor(private readonly output: unknown) {}
  async evaluate(): Promise<unknown> { return structuredClone(this.output); }
}

export interface InteractionIdentity { applicationId: string; userId: string; guildId: string; channelId: string }
export interface InteractionPolicy extends InteractionIdentity { publicKeyHex: string }
export interface VerifiedClick { interactionId: string; token: string }
export class InteractionError extends Error {
  constructor(readonly status: 400 | 401 | 403) { super('Interaction rejected'); }
}

// Uses Node/OpenSSL's established Ed25519 implementation. No custom cryptography.
export function verifyDiscordClick(request: { body: string; signature: string; timestamp: string },
  policy: InteractionPolicy, now: number): VerifiedClick {
  const body = verifyDiscordRequest(request, policy.publicKeyHex, now);
  const member = body.member as { user?: { id?: unknown } } | undefined;
  if (body.application_id !== policy.applicationId || body.guild_id !== policy.guildId ||
      body.channel_id !== policy.channelId || member?.user?.id !== policy.userId) throw new InteractionError(403);
  const data = body.data as Record<string, unknown> | undefined;
  if (body.type !== 3 || data?.component_type !== 2 || typeof body.id !== 'string' ||
      !/^[0-9]{1,24}$/.test(body.id) || typeof data.custom_id !== 'string' ||
      !/^act:[0-9a-f-]{36}$/.test(data.custom_id)) throw new InteractionError(400);
  return { interactionId: body.id, token: data.custom_id.slice(4) };
}

export function verifyDiscordRequest(request: { body: string; signature: string; timestamp: string },
  publicKeyHex: string, now: number): Record<string, unknown> {
  if (Buffer.byteLength(request.body) > 65536) throw new InteractionError(400);
  if (!/^[0-9]{1,12}$/.test(request.timestamp) || Math.abs(now / 1000 - Number(request.timestamp)) > 300 ||
      !/^[a-f0-9]{128}$/i.test(request.signature) || !/^[a-f0-9]{64}$/i.test(publicKeyHex)) {
    throw new InteractionError(401);
  }
  let valid = false;
  try {
    const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(publicKeyHex, 'hex')]), type: 'spki', format: 'der' });
    valid = verify(null, Buffer.from(request.timestamp + request.body), key, Buffer.from(request.signature, 'hex'));
  } catch { /* Treat every verification failure identically. */ }
  if (!valid) throw new InteractionError(401);
  let input: unknown;
  try { input = JSON.parse(request.body); } catch { throw new InteractionError(400); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InteractionError(400);
  const body = input as Record<string, unknown>;
  return body;
}

export function toDiscordPayload(notification: Notification): {
  content: string; allowed_mentions: { parse: never[] };
} {
  return { content: notification.content, allowed_mentions: { parse: [] } };
}
