import { createHmac, randomBytes } from 'node:crypto';
import type { BotStore, Condition, StoreChange } from '@gaasify/ports/bot';
import { XGuard, hashText, modes, xConfig } from '../../bot/src/x-guard.js';
import type { Settings, Mode } from '../../bot/src/x-guard.js';
import { XClient, XError, authorizeUrl, callbackPath } from '../../bot/src/x-client.js';
import { Conflict, InvalidEdit } from './history.js';
import { object } from './muse-validation.js';

const cookieName = '__Host-x-guard';
const cookie = (nonce: string, age: number) => cookieName + '=' + nonce + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + age;
const verifier = (secret: string, nonce: string) => createHmac('sha256', secret).update('x-guard:' + nonce).digest('base64url');
type Pending = { session: Condition; expiresAt: number; version: number; nonceHash: string };
type Session = { username: string; expiresAt: number };

export class XSettings extends XGuard {
  constructor(store: BotStore, private readonly auth: BotStore, private readonly client: XClient | undefined,
    private readonly origin: string, now = Date.now) { super(store, now); }

  async change(raw: unknown, session: Condition) {
    const data = object(raw, ['version', 'mode', 'enabled', 'threshold', 'slackId']);
    if (typeof data.enabled !== 'boolean' || typeof data.threshold !== 'number' || data.threshold < 0.1 || data.threshold > 1 ||
      !modes.includes(data.mode as Mode) || typeof data.slackId !== 'string' ||
      (data.slackId && !/^[UW][A-Z0-9]{8,20}$/.test(data.slackId))) throw new InvalidEdit();
    const row = await this.settings();
    const before = row.value;
    if (row.revision !== data.version || (data.enabled && (!this.client || before.auth !== 'ready' || !before.tokenVersion))) throw new Conflict();
    const reset = before.enabled !== data.enabled || before.mode !== data.mode;
    const next: Settings = { ...before, mode: data.mode as Mode, threshold: data.threshold, enabled: data.enabled,
      slackId: data.slackId, generation: before.generation + Number(reset) };
    if (!await this.saveSettings(row, next, 'settings', [{ store: this.auth, conditions: [session], writes: [] }])) throw new Conflict();
    return { saved: true };
  }

  async start(session: Condition) {
    if (!this.client) throw new InvalidEdit();
    const config = await this.settings();
    if (config.value.enabled || ['refreshing', 'authorizing'].includes(config.value.auth)) throw new Conflict();
    const client = await this.client.vault.client();
    const state = randomBytes(32).toString('hex');
    const nonce = randomBytes(32).toString('hex');
    const key = 'XPKCE#' + hashText(state);
    const expiresAt = this.now() + 300000;
    const value: Pending = { session, expiresAt, version: config.revision, nonceHash: hashText(nonce) };
    if (!await this.auth.commit([session, { key, revision: null }], [{ key, value, ttl: Math.ceil(expiresAt / 1000) }])) throw new Conflict();
    const url = authorizeUrl(client.clientId, this.origin + callbackPath, state, verifier(client.clientSecret, nonce));
    return { url, cookie: cookie(nonce, 300) };
  }

  async callback(request: Request) {
    const url = new URL(request.url);
    const params = url.searchParams;
    const state = params.get('state') ?? '';
    const code = params.get('code');
    const nonce = request.headers.get('cookie')?.split(/;\s*/).find(c => c.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    const response = (status: string) => new Response(null, { status: 303, headers: { 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', Location: '/#x-guard-' + status, 'Set-Cookie': cookie('', 0) } });
    if (!this.client || !/^[a-f0-9]{64}$/.test(state) || !nonce || !/^[a-f0-9]{64}$/.test(nonce)) return response('invalid');
    const row = await this.auth.get<Pending>('XPKCE#' + hashText(state));
    if (!row || row.value.expiresAt <= this.now() || row.value.nonceHash !== hashText(nonce)) return response('invalid');
    const session = await this.auth.get<Session>(row.value.session.key);
    if (!session || session.value.username !== 'theia' || session.value.expiresAt <= this.now()) return response('invalid');
    const before = await this.settings();
    if (before.revision !== row.value.version || before.value.enabled) return response('invalid');
    const consume: StoreChange = { store: this.auth, conditions: [row.value.session, { key: row.key, revision: row.revision }],
      writes: [], deletes: [row.key] };
    if (!code || params.has('error')) {
      await this.auth.commit(consume.conditions, [], consume.deletes);
      return response('cancelled');
    }
    const lock: Settings = { ...before.value, auth: 'authorizing', lockUntil: this.now() + 60000 };
    if (!await this.saveSettings(before, lock, 'authorizing', [consume])) return response('invalid');
    const current = { key: xConfig, revision: before.revision + 1, value: lock };
    try {
      const client = await this.client.vault.client();
      const tokenVersion = await this.client.exchange({ code, callback: this.origin + callbackPath, verifier: verifier(client.clientSecret, nonce) });
      const next: Settings = { ...before.value, enabled: false, auth: 'ready', tokenVersion, generation: before.value.generation + 1 };
      delete next.error;
      delete next.retryAt;
      delete next.failures;
      if (await this.saveSettings(current, next, 'linked', [{ store: this.auth, conditions: [row.value.session], writes: [] }])) return response('ready');
    } catch (error) {
      const reason = error instanceof XError ? error.code : 'auth_error';
      const next: Settings = { ...before.value, enabled: false, auth: 'auth_error', error: reason };
      await this.saveSettings(current, next, 'auth_error');
      return response(reason);
    }
    return response('invalid');
  }
}
