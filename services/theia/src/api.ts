import { ChronicleApi, chroniclePath } from './chronicle.js';
import { MuseApi, musePrefix } from './muse.js';
import { XSettings } from './x-settings.js';
import { callbackPath, XError } from '../../bot/src/x-client.js';
import type { XClient } from '../../bot/src/x-client.js';
import { hospitalReport, InvalidQuery } from './muse-data.js';
import { InvalidQuest, QuestConflict } from '../../bot/src/quests.js';
import { browserPrefix } from '../../talos/src/protocol.js';
import type { TalosApi } from '../../talos/src/api.js';
import type { Speech } from '../../speech/src/tts.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { BotStore } from '@gaasify/ports/bot';
import { confirmEdit, EditConflict, discard } from './chat-edits.js';
import { Conflict, InvalidEdit, Records, RegistrationError } from './history.js';
import { Registry } from './registry.js';
import { labelPdf } from './registry-label.js';
import { maxPhotoLength } from './registry-data.js';
import { ProposalError } from './muse-validation.js';

const sessionSeconds = 30 * 86400;
export const ownerName = 'theia';
const attemptMs = 15 * 60000;
const cookieName = '__Host-theia';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('hex');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
interface Session {
  csrf: string;
  username: string;
  id: string;
  createdAt: number;
  expiresAt: number;
  device: string;
}

function deviceName(agent: string) {
  const platform = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(agent)?.[0] ?? '端末';
  const browser = /Edg|Firefox|Chrome|Safari/.exec(agent)?.[0] ?? 'ブラウザ';
  return platform + ' / ' + browser;
}
interface Limit { count: number; expires: number }

export interface Authenticator {
  verify(password: string): Promise<'theia' | 'family' | false>;
}

export const headers = {
  'Cache-Control': 'no-store',
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};
function json(status: number, result: unknown, cookie?: string) {
  return new Response(JSON.stringify(result), { status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8',
    ...(cookie ? { 'Set-Cookie': cookie } : {}) } });
}
function cookie(value: string, maxAge: number) {
  return cookieName + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + maxAge;
}

export class TheiaApi {
  constructor(private readonly records: Records, private readonly auth: BotStore,
    private readonly provider: Authenticator, private readonly origin: string, private readonly now = Date.now, private readonly speech?: Speech, private readonly devices?: BotStore,
    private readonly browserTalos?: TalosApi, private readonly muse = new MuseApi(records, auth, now, speech),
    private readonly chronicle = new ChronicleApi(records, now), private readonly xClient?: XClient) {}

  private async talosDevices(body?: unknown) {
    if (!this.devices) return json(200, []);
    const rows = (await this.devices.query<{ digest: string; active: boolean; editEnabled?: boolean }>('DEVICE#'))
      .filter(row => row.value.active);
    const deviceId = (key: string) => digest(key).slice(0, 12);
    if (body === undefined) return json(200, rows.map(row => ({
      id: deviceId(row.key), revision: row.revision, enabled: row.value.editEnabled === true,
    })));
    const input = body as { id?: unknown; revision?: unknown; enabled?: unknown } | null;
    if (!input || typeof input.enabled !== 'boolean' || !Number.isSafeInteger(input.revision)) throw new InvalidEdit();
    const row = rows.find(row => deviceId(row.key) === input.id);
    if (!row || row.revision !== input.revision || !await this.devices.commit([{ key: row.key, revision: row.revision }],
      [{ key: row.key, value: { ...row.value, editEnabled: input.enabled } }])) throw new Conflict();
    return json(200, { ok: true });
  }

  private async login(password: string, agent: string, previous?: string) {
    const key = 'LOGIN';
    const now = this.now();
    const limit = await this.auth.get<Limit>(key);
    const old = limit && limit.value.expires > now ? limit.value : { count: 0, expires: now + attemptMs };
    if (old.count >= 5) return json(429, { error: '試行回数の上限です。15分後に再試行してください。' });
    const claimed = await this.auth.commit([{ key, revision: limit?.revision ?? null }],
      [{ key, value: { ...old, count: old.count + 1 } }]);
    if (!claimed) return json(429, { error: 'しばらく待って再試行してください。' });
    const username = await this.provider.verify(password);
    if (!username) return json(401, { error: 'パスワードを確認してください。' });
    const secret = token();
    const csrf = token();
    const sessionKey = 'SESSION#' + digest(secret);
    const value: Session = { csrf, username, id: randomBytes(16).toString('hex'), device: deviceName(agent),
      createdAt: now, expiresAt: now + sessionSeconds * 1000 };
    const prior = previous ? await this.auth.get('SESSION#' + digest(previous)) : null;
    const conditions = [{ key, revision: (limit?.revision ?? 0) + 1 }];
    if (prior) conditions.push({ key: prior.key, revision: prior.revision });
    if (!await this.auth.commit(conditions,
      [{ key: sessionKey, value, ttl: Math.ceil(value.expiresAt / 1000) }, { key, value: { count: 0, expires: now } }], prior ? [prior.key] : [])) {
      return json(409, { error: '再度ログインしてください。' });
    }
    return json(200, { csrf }, cookie(secret, sessionSeconds));
  }

  private async sessions(current: Session, body?: unknown) {
    const rows = (await this.auth.query<Session>('SESSION#'))
      .filter(row => row.value.username === current.username && row.value.expiresAt > this.now());
    if (body === undefined) return json(200, rows.map(({ value }) => ({
      id: value.id, device: value.device, createdAt: value.createdAt, expiresAt: value.expiresAt,
      current: value.id === current.id,
    })).sort((a, b) => b.createdAt - a.createdAt));
    const id = (body as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new InvalidEdit();
    const target = rows.find(row => row.value.id === id);
    if (!target) return json(404, { error: '対象の端末が見つかりません。' });
    if (!await this.auth.commit([{ key: target.key, revision: target.revision }], [], [target.key])) throw new Conflict();
    return json(200, { revoked: true }, id === current.id ? cookie('', 0) : undefined);
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    if (path === chroniclePath) {
      if (url.protocol === 'https:' && url.origin !== this.origin) return json(403, { error: 'forbidden' });
      return this.chronicle.handle(request);
    }
    if (path.startsWith(musePrefix)) {
      if (url.protocol === 'https:' && url.origin !== this.origin) return json(403, { error: 'forbidden' });
      return this.muse.handle(request);
    }
    const origin = request.headers.get('origin');
    const denied = () => json(403, { error: '操作を確認できません。' });
    if (path === callbackPath) {
      if (method !== 'GET' || url.protocol !== 'https:' || url.origin !== this.origin) return denied();
      return new XSettings(this.records.store, this.auth, this.xClient, this.origin, this.now).callback(request)
        .catch(() => json(503, { error: '認可を確認できません。' }));
    }
    if (url.protocol !== 'https:' || url.origin !== this.origin || (origin && origin !== this.origin) ||
      request.headers.get('sec-fetch-site') === 'cross-site' || request.headers.get('x-theia') !== '1') return denied();
    const talos = path.startsWith(browserPrefix);
    if (method === 'POST' && (origin !== this.origin || !talos && request.headers.get('content-type') !== 'application/json')) return denied();
    try {
      let body: unknown;
      if (method === 'POST' && !talos) {
        const text = await request.text();
        if (Buffer.byteLength(text) > (path === '/api/registry' ? maxPhotoLength + 16000 : path === '/api/chat' ? 1600000 : path === '/api/workout/coach' ? 540000 : 16000)) return json(413, { error: '入力が長すぎます。' });
        try { body = JSON.parse(text); } catch { return json(400, { error: '入力を確認してください。' }); }
      }
      const secret = request.headers.get('cookie')?.split(/;\s*/).find(c => c.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
      if (method === 'POST' && path === '/api/login') {
        const password = (body as { password?: unknown } | null)?.password;
        if (body && Object.keys(body).length !== 1) return denied();
        if (typeof password !== 'string' || !password || password.length > 256) return json(400, { error: 'パスワードを確認してください。' });
        return await this.login(password, request.headers.get('user-agent') ?? '', secret);
      }
      const session = secret && /^[a-f0-9]{64}$/.test(secret) ? await this.auth.get<Session>('SESSION#' + digest(secret)) : null;
      if (!session || !secret || !['theia', 'family'].includes(session.value.username) || !session.value.id ||
          !Number.isSafeInteger(session.value.expiresAt) || session.value.expiresAt <= this.now()) {
        return json(401, { error: 'ログインしてください。' });
      }
      if ((method === 'POST' || talos) && !same(digest(request.headers.get('x-csrf-token') ?? ''), digest(session.value.csrf))) return denied();
      if (method === 'POST' && path === '/api/logout') {
        if (!await this.auth.commit([{ key: session.key, revision: session.revision }], [], [session.key])) throw new Conflict();
        return json(200, {}, cookie('', 0));
      }
      const { username } = session.value;
      const owner = username === ownerName;
      if (path === '/api/registry' || path === '/api/registry/photo' || path === '/api/registry/label') {
        const registry = new Registry(this.records.store, this.now);
        const access = owner ? 'owner' : 'family';
        if (path === '/api/registry/label') {
          if (!owner || method !== 'GET') return denied();
          const box = await registry.box(url.searchParams.get('container'));
          const pdf = await labelPdf(this.origin, box.value);
          return new Response(new Uint8Array(pdf), { headers: { ...headers, 'Content-Type': 'application/pdf',
            'Content-Disposition': 'attachment; filename="' + box.value.code + '.pdf"' } });
        }
        if (method === 'GET' && path === '/api/registry') return json(200, await registry.search(url.searchParams, access));
        if (method === 'GET' && path === '/api/registry/photo') {
          const image = await registry.image(url.searchParams.get('photoId') ?? '', url.searchParams.get('target') ?? '', access,
            url.searchParams.get('size') === 'full');
          return image ? json(200, image) : denied();
        }
        if (!owner || method !== 'POST' || path !== '/api/registry') return denied();
        return json(200, await registry.change(body, { store: this.auth, guard: { key: session.key, revision: session.revision } }));
      }
      const scope = url.searchParams.get('scope') ?? 'personal';
      if (scope !== 'personal' && scope !== 'shared') throw new InvalidEdit();
      if (path === '/api/sessions' && (method === 'GET' || method === 'POST')) {
        return await this.sessions(session.value, body);
      }
      if (method === 'GET' && path === '/api/history') {
        return json(200, { ...await this.records.read(), csrf: session.value.csrf, username, owner });
      }
      if (method === 'GET' && path === '/api/hospital-report') {
        try {
          return json(200, await hospitalReport(this.records, url.searchParams, this.now()));
        } catch (error) {
          if (error instanceof InvalidQuery) throw new InvalidEdit();
          throw error;
        }
      }
      if (method === 'GET' && path === '/api/quests') return json(200, await this.records.quests.read(owner));
      if (method === 'GET' && path === '/api/chronicle') return json(200, await this.chronicle.list(owner));
      if (!owner) {
        if (method === 'GET' && path === '/api/shared-memory') {
          const { profile, summary } = await this.records.sharedMemory();
          return json(200, { profile, summary });
        }
        return denied();
      }
      if (talos) {
        if (!this.browserTalos || request.headers.get('x-talos') !== '1' || request.headers.has('authorization')) return denied();
        return this.browserTalos.handle(request, { key: session.key, revision: session.revision, expiresAt: session.value.expiresAt });
      }
      if (path === '/api/workout/intensity' && method === 'POST') return json(200, await this.records.workoutIntensity(body));
      if (path === '/api/workout/status' && method === 'GET') return json(200, { sleeping: await this.muse.talos.sleeping() });
      if (method === 'POST' && (path === '/api/workout/coach' || path === '/api/workout/speech')) {
        if (await this.muse.talos.sleeping()) return json(410, { error: 'sleeping' });
        if (path === '/api/workout/speech') {
          const ticket = (body as { ticket?: unknown } | null)?.ticket;
          if (!this.speech || typeof ticket !== 'string') return denied();
          return this.speech.chat('workout:' + session.key, ticket);
        }
        const answer = await this.records.coach(body);
        if (!answer) return json(503, { error: 'unavailable' });
        const ticket = this.speech && url.searchParams.get('voice') === 'on' ?
          await this.speech.ticket('workout:' + session.key, { text: answer.reply, pose: answer.expression }).catch(() => undefined) : undefined;
        return json(200, { ...answer, ticket });
      }
      const actor = { store: this.auth, session: session.key, guard: { key: session.key, revision: session.revision } };
      if (path === '/api/x-guard' || path === '/api/x-guard/authorize') {
        const settings = new XSettings(this.records.store, this.auth, this.xClient, this.origin, this.now);
        if (path.endsWith('/authorize') && method === 'POST') {
          const result = await settings.start(actor.guard);
          return json(200, { url: result.url }, result.cookie);
        }
        if (path === '/api/x-guard' && method === 'GET') return json(200, { ...await settings.list(), username: this.xClient?.account.username ?? null });
        if (path === '/api/x-guard' && method === 'POST') return json(200, await settings.change(body, actor.guard));
        return denied();
      }
      if (path === '/api/chronicle-settings') {
        if (method === 'GET') return json(200, await this.chronicle.settings());
        if (method === 'POST') return json(200, await this.chronicle.change(body, actor));
      }
      if (path === '/api/chronicle' && method === 'POST') return json(200, await this.chronicle.update(body, actor));
      if (path === '/api/talos-utterances' && (method === 'GET' || method === 'POST')) {
        const response = await this.muse.talos.manual(body, actor.guard, this.auth);
        response.headers.set('Cache-Control', 'no-store');
        return response;
      }
      if (path === '/api/muse-settings') {
        if (method === 'GET') return json(200, await this.muse.settings());
        if (method === 'POST') return json(200, await this.muse.change(body, actor.guard, this.auth));
      }
      if (path === '/api/talos-devices' && (method === 'GET' || method === 'POST')) return await this.talosDevices(body);
      if (path === '/api/chat/cancel' && method === 'POST') {
        const id = (body as { id?: unknown } | null)?.id;
        if (typeof id !== 'string') throw new InvalidEdit();
        await discard(actor, id);
        return json(200, { reply: '取り消したぞ。' });
      }
      if (path === '/api/chat/confirm' && method === 'POST') {
        const id = (body as { id?: unknown } | null)?.id;
        return json(200, { reply: await confirmEdit(this.records, actor, id, this.now()) });
      }
      if (method === 'POST' && path === '/api/quests') {
        const result = await this.records.quests.change(body);
        if (result.blessing && this.speech && url.searchParams.get('voice') === 'on') {
          const ticket = await this.speech.ticket(session.key, { text: result.blessing, pose: 'happy' }).catch(() => undefined);
          return json(200, { ...result, ticket });
        }
        return json(200, result);
      }
      if (path === '/api/reviews' && method === 'GET') return json(200, await this.records.reviews());
      if (path === '/api/reviews' && method === 'POST') return json(200, { id: await this.records.review(body) });
      if (path === '/api/corrections' && method === 'POST') {
        await this.records.correct(body);
        return json(200, { saved: true });
      }
      if (path === '/api/settings' && (method === 'GET' || method === 'POST')) {
        return json(200, await this.records.settings(body, scope));
      }
      if (path === '/api/memory' && method === 'POST') {
        return json(200, await this.records.editMemory(body, scope));
      }
      if (path === '/api/speech' && method === 'POST' && this.speech) {
        const data = body as { ticket?: unknown } | null;
        if (!data || typeof data.ticket !== 'string' || Object.keys(data).length !== 1) return denied();
        const response = await this.speech.chat(session.key, data.ticket);
        for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
        return response;
      }
      if (path === '/api/chat' && (method === 'GET' || method === 'POST')) {
        if (method === 'POST' && (!body || typeof body !== 'object' || Object.hasOwn(body, 'clear'))) throw new InvalidEdit();
        const { version, answer } = await this.records.chat(body, scope, actor);
        if (answer && (body as { voice?: boolean })?.voice === true) {
          if (!answer.reply) answer.speechNotice = '読み上げる返答がありません。';
          else if (!this.speech) answer.speechNotice = '音声サービスが無効です。';
          else if (Array.from(answer.reply).length > 300) answer.speechNotice = '返答が300文字を超えています。短い返答を頼んでください。';
          else {
            try {
              const ticket = await this.speech.ticket(session.key, { text: answer.reply, pose: answer.expression ?? 'normal' });
              if (ticket) answer.ticket = ticket;
              else answer.speechNotice = '連絡先やURLを含む返答は読み上げません。';
            } catch {
              answer.speechNotice = '音声設定を取得できませんでした。';
            }
          }
        }
        return json(200, { version, answer });
      }
      if (method === 'POST' && path === '/api/records') {
        const update = body && typeof body === 'object' && 'id' in body && body.id;
        return json(200, { id: update ? await this.records.save(body) : await this.records.register(body) });
      }
      return json(404, { error: '見つかりません。' });
    } catch (error) {
      if (path === '/api/registry' && error instanceof ProposalError && error.code === 'registry_container_not_empty') {
        return json(409, { error: '物が残っています。中身を移動してから削除してください。' });
      }
      if (path === '/api/registry' && error instanceof ProposalError && error.code === 'registry_container_not_found') {
        return json(404, { error: 'コンテナが見つかりません。' });
      }
      if (path === '/api/registry' && error instanceof ProposalError && error.code === 'registry_item_not_found') {
        return json(404, { error: '物が見つかりません。' });
      }
      if (path.startsWith('/api/registry') && (error instanceof InvalidEdit || error instanceof ProposalError)) {
        return json(400, { error: '写真の形式・サイズ、入力内容を確認してください。番号や住所などは記入できません。' });
      }
      if (error instanceof XError) return json(400, { error: 'X連携の設定を確認してください。' });
      if (error instanceof RegistrationError) return json(400, { error: error.message });
      if (error instanceof InvalidEdit || error instanceof InvalidQuest) return json(400, { error: '日時や数値を確認してください。' });
      if (error instanceof EditConflict) return json(409, { error: '変更案は期限切れか処理済みです。もう一度依頼してください。' });
      if (error instanceof Conflict || error instanceof QuestConflict) return json(409, { error: '記録が更新されました。再読み込みしてください。' });
      return json(503, { error: '一時的に利用できません。' });
    }
  }
}
