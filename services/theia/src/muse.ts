import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { BotStore, Condition, RecordValue, StoreChange, Write } from '@gaasify/ports/bot';
import { MuseSpeech } from '../../talos/src/muse-speech.js';
import { validOptions } from '../../talos/src/muse-lines.js';
import type { Speech } from '../../speech/src/tts.js';
import { MailBot } from '../../bot/src/core.js';
import { retentionMs } from '../../bot/src/muse-events.js';
import { MuseProposals } from './muse-proposals.js';
import { XGuard } from '../../bot/src/x-guard.js';
import { approval } from './x-muse.js';
import { Registry } from './registry.js';
import { labelPdf, labelUrl } from './registry-label.js';
import { stage } from './registry-muse.js';
import { maxPhotoLength } from './registry-data.js';
import { ProposalError } from './muse-plan.js';
import { defenseCases } from './muse-cases.js';
import { InvalidQuest, QuestConflict } from '../../bot/src/quests.js';
import { Conflict, InvalidEdit, RegistrationError } from './history.js';
import type { Records } from './history.js';
import { ExpiredCursor, InvalidQuery, chronicle, events, publicRecords, quests, summary } from './muse-data.js';

export const musePrefix = '/api/v1/muse/';
const configKey = 'MUSE#CONFIG';
const rateKey = 'MUSE#RATE';
const accessPrefix = 'MUSE#ACCESS#';
const accessKey = (at: number) => accessPrefix + String(at).padStart(16, '0');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const minute = 60000;
type Integration = { enabled: boolean; writeEnabled?: boolean; registry?: boolean; registryPhotos?: boolean; xRead?: boolean; xWrite?: boolean; digest: string | null };
type Access = { at: number; endpoint: string; status: number; count: number };
const actions = { issue: '発行', revoke: '失効', enable: '有効化', disable: '停止', enable_write: '書き込み有効化', disable_write: '書き込み停止',
  enable_registry: '登録簿の参照許可', disable_registry: '登録簿の参照停止',
  enable_x_read: 'X投稿ガードの参照許可', disable_x_read: 'X投稿ガードの参照停止',
  enable_x_write: 'X投稿ガードの書き込み許可', disable_x_write: 'X投稿ガードの書き込み停止',
  enable_registry_photos: '登録簿の写真参照許可', disable_registry_photos: '登録簿の写真参照停止' } as const;
const off: Integration = { enabled: false, digest: null };
const guard = (row: RecordValue<Integration> | null) => ({ key: configKey, revision: row?.revision ?? null });

function reply(status: number, body: unknown, retryAfter?: number) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    ...(retryAfter ? { 'Retry-After': String(retryAfter) } : {}) } });
}
function validKey(request: Request, digest: string | null) {
  const key = /^Bearer ([0-9a-f]{64})$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const expected = digest ?? '0'.repeat(64);
  const matches = timingSafeEqual(Buffer.from(hash(key ?? '')), Buffer.from(expected));
  return matches && !!key && !!digest;
}

export class MuseApi {
  readonly talos: MuseSpeech;
  constructor(private readonly records: Records, private readonly store: BotStore, private readonly now = Date.now, speech?: Speech) {
    this.talos = new MuseSpeech(store, records.store, now, speech);
  }

  async settings() {
    const cutoff = this.now() - 86400000;
    const [talos, config, recent] = await Promise.all([
      this.talos.settings(),
      this.store.get<Integration>(configKey),
      this.store.query<Access>(accessPrefix, { from: accessKey(cutoff), descending: true }),
    ]);
    const current = config?.value ?? off;
    const last = recent[0] ?? (await this.store.query<Access>(accessPrefix, { descending: true, limit: 1 }))[0];
    return { talos, enabled: current.enabled, writeEnabled: !!current.writeEnabled, hasKey: !!current.digest, version: config?.revision ?? 0,
      ...(current.registry !== undefined ? { registry: current.registry, registryPhotos: !!current.registryPhotos } : {}),
      ...(current.xRead !== undefined ? { xRead: current.xRead, xWrite: !!current.xWrite } : {}),
      lastAccessAt: last?.value.at ?? null, accessCount24h: recent.length };
  }

  async change(raw: unknown, session: Condition, auth: BotStore) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InvalidEdit();
    const { action, version } = raw as Record<string, unknown>;
    if (action === 'talos' || action === 'clear_talos') {
      const { options } = raw as Record<string, unknown>;
      if (typeof version !== 'number' || !Number.isSafeInteger(version) || (action === 'talos' ? Object.keys(raw).length !== 3 || !validOptions(options) :
          Object.keys(raw).length !== 2)) throw new InvalidEdit();
      if (!await this.talos.configure(validOptions(options) ? options : null, version, session, auth)) throw new Conflict();
      return { saved: true };
    }
    if (Object.keys(raw).length !== 2 || !Number.isSafeInteger(version) ||
        typeof action !== 'string' || !Object.hasOwn(actions, action)) throw new InvalidEdit();
    const row = await this.store.get<Integration>(configKey);
    if ((row?.revision ?? 0) !== version) throw new Conflict();
    const before = row?.value ?? off;
    const next = { ...before };
    const key = action === 'issue' ? randomBytes(32).toString('hex') : undefined;
    if (key) next.digest = hash(key);
    if (action === 'revoke') next.digest = null;
    if (action === 'enable' || action === 'disable') next.enabled = action === 'enable';
    if (action === 'enable_write' && (!next.enabled || !next.digest)) throw new InvalidEdit();
    if (action === 'enable_write' || action === 'disable_write') next.writeEnabled = action === 'enable_write';
    if (action === 'disable' || action === 'issue' || action === 'revoke') next.writeEnabled = false;
    if (action.startsWith('enable_registry') && (!next.enabled || !next.digest)) throw new InvalidEdit();
    if (action === 'enable_registry') next.registry = true;
    if (action === 'enable_registry_photos' && !next.registry) throw new InvalidEdit();
    if (action === 'enable_registry_photos') next.registryPhotos = true;
    if (action === 'disable_registry' || action === 'disable' || action === 'issue' || action === 'revoke') {
      if (before.registry !== undefined) next.registry = false;
      if (before.registryPhotos !== undefined) next.registryPhotos = false;
    }
    if (action === 'disable_registry_photos') next.registryPhotos = false;
    if (action.startsWith('enable_x_') && (!next.enabled || !next.digest)) throw new InvalidEdit();
    if (action === 'enable_x_read') next.xRead = true;
    if (action === 'enable_x_write') {
      if (!next.xRead) throw new InvalidEdit();
      next.xWrite = true;
    }
    if (action === 'disable_x_write') next.xWrite = false;
    if (action === 'disable_x_read' || action === 'disable' || action === 'issue' || action === 'revoke') {
      if (before.xRead !== undefined) next.xRead = false;
      if (before.xWrite !== undefined) next.xWrite = false;
    }
    if (next.digest === before.digest && next.enabled === before.enabled && !!next.writeEnabled === !!before.writeEnabled &&
        !!next.xRead === !!before.xRead && !!next.xWrite === !!before.xWrite &&
        !!next.registry === !!before.registry && !!next.registryPhotos === !!before.registryPhotos) return { saved: false };

    const bot = new MailBot(this.records.store, { now: this.now });
    const config = await bot.configRecord();
    const describe = (v: Integration) => (v.enabled ? 'ON' : 'OFF') + ' / 書き込み ' + (v.writeEnabled ? 'ON' : 'OFF') + ' / APIキー ' + (v.digest ? '発行済み' : 'なし') +
      (v.registry !== undefined ? ' / 登録簿 ' + (v.registry ? 'ON' : 'OFF') + ' / 写真 ' + (v.registryPhotos ? 'ON' : 'OFF') : '') +
      (v.xRead !== undefined ? ' / X参照 ' + (v.xRead ? 'ON' : 'OFF') + ' / X書き込み ' + (v.xWrite ? 'ON' : 'OFF') : '');
    const operation = key && before.digest ? '再発行' : actions[action as keyof typeof actions];
    const audit = { key: 'MUSEAUDIT#' + randomUUID(), value: { at: this.now(), operation, before: describe(before), after: describe(next) } };
    const changes: StoreChange[] = [{ store: this.records.store, conditions: [{ key: 'CONFIG', revision: config.revision }],
      writes: [audit] }];
    const checks = [guard(row)];
    if (auth === this.store) checks.push(session);
    else changes.push({ store: auth, conditions: [session], writes: [] });
    const writes: Write[] = [{ key: configKey, value: next }];
    const deletes = action === 'disable' || action === 'issue' || action === 'revoke' ? await this.talos.reset(checks, writes) : [];
    if (!await this.store.commit(checks, writes, deletes, changes)) throw new Conflict();
    return { saved: true, ...(key ? { key } : {}) };
  }

  private async reserve(config: RecordValue<Integration>, at: number, write: boolean) {
    const key = write ? rateKey + '#WRITE' : rateKey;
    const limit = write ? 10 : 60;
    for (let attempt = 0; attempt <= limit; attempt++) {
      const rate = await this.store.get<number[]>(key);
      const recent = (rate?.value ?? []).filter(time => time > at - minute);
      if (recent.length >= limit) return Math.max(1, Math.ceil((recent[0]! + minute - at) / 1000));
      if (await this.store.commit([guard(config), { key, revision: rate?.revision ?? null }],
        [{ key, value: [...recent, at].sort((a, b) => a - b), ttl: Math.ceil((at + 2 * minute) / 1000) }])) return 0;
      if ((await this.store.get(configKey))?.revision !== config.revision) return -1;
      // A concurrent request may have consumed the last slot. Let the next
      // read observe the updated window before retrying the conditional put.
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, Math.random() * 25));
    }
    throw new Conflict();
  }

  private async finish(at: number, endpoint: string, response: Response, count = 0, config?: RecordValue<Integration>) {
    const audit = (status: number, count: number) => ({
      key: accessKey(at) + '#' + randomUUID(), value: { at, endpoint, status, count }, ttl: Math.ceil((at + retentionMs) / 1000),
    });
    // Recheck on the same transaction as the audit. A stopped or rotated credential
    // cannot release a result computed before the change.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.store.commit(config ? [guard(config)] : [], [audit(response.status, count)])) return response;
      const latest = await this.store.get<Integration>(configKey);
      if (latest?.revision !== config?.revision) {
        response = !latest?.value.enabled ? reply(403, { error: 'integration_disabled' }) :
          endpoint === 'proposals' && !latest.value.writeEnabled && latest.value.digest === config?.value.digest
            ? reply(403, { error: 'integration_write_disabled' }) : reply(401, { error: 'unauthorized' });
        count = 0;
        config = undefined;
      }
    }
    throw new Conflict();
  }

  async handle(request: Request) {
    const url = new URL(request.url);
    const name = url.pathname.slice(musePrefix.length);
    const route = /^proposals\/([^/]+)(?:\/(confirm|reject))?$/.exec(name);
    const proposal = name === 'proposals' || name.startsWith('proposals/');
    const registry = ['registry/search', 'registry/photo', 'registry/upload', 'registry/label'].includes(name);
    const xGuard = name === 'x-guard/cases' || name === 'x-guard/approved-posts';
    const write = (proposal || name === 'registry/upload' || name === 'x-guard/approved-posts') && request.method === 'POST';
    const utterance = /^talos-utterances\/([^/]+)$/.exec(name);
    const endpoint = registry || xGuard ? name : name === 'talos-utterances' || utterance ? 'talos-utterances' : proposal ? 'proposals' : ['summary', 'quests', 'records', 'events', 'chronicle', 'defense-cases', 'talos-speech', 'talos-state'].includes(name) ? name : 'unknown';
    const at = this.now();
    try {
      if (url.protocol !== 'https:' || (request.headers.get('x-forwarded-proto') ?? 'https') !== 'https') {
        return await this.finish(at, endpoint, reply(403, { error: 'https_required' }));
      }
      const config = await this.store.get<Integration>(configKey);
      if (!config?.value.enabled) return await this.finish(at, endpoint, reply(403, { error: 'integration_disabled' }));
      if (!validKey(request, config.value.digest)) return await this.finish(at, endpoint, reply(401, { error: 'unauthorized' }));
      const xEnabled = !!config.value.xRead && !!config.value.xWrite;
      if (xGuard && (!config.value.xRead || (name === 'x-guard/approved-posts' && !xEnabled))) {
        return await this.finish(at, endpoint, reply(403, { error: 'x_guard_disabled' }), 0, config);
      }
      if ((proposal && !xEnabled || name === 'registry/upload') && !config.value.writeEnabled) {
        return await this.finish(at, endpoint, reply(403, { error: 'integration_write_disabled' }), 0, config);
      }
      if (endpoint === 'talos-speech' || name === 'talos-utterances') {
        if (request.method !== 'POST') return await this.finish(at, endpoint, reply(400, { error: 'invalid_request' }), 0, config);
        const response = await this.talos.propose(request, guard(config), endpoint === 'talos-speech');
        response.headers.set('Cache-Control', 'no-store');
        return await this.finish(at, endpoint, response, response.ok ? 1 : 0, config);
      }
      const wait = await this.reserve(config, at, write).catch(() => null);
      if (wait === null) return await this.finish(at, endpoint, reply(503, { error: 'unavailable' }), 0, config);
      if (wait === -1) return await this.finish(at, endpoint, reply(401, { error: 'unauthorized' }), 0, config);
      if (wait > 0) return await this.finish(at, endpoint, reply(429, { error: 'rate_limited' }, wait), 0, config);
      if ((!write && request.method !== 'GET') || endpoint === 'unknown') {
        return await this.finish(at, endpoint, reply(400, { error: 'invalid_request' }), 0, config);
      }
      try {
        if (xGuard) {
          const service = new XGuard(this.records.store, this.now);
          if (name === 'x-guard/cases') {
            const status = url.searchParams.get('status') ?? 'open';
            if (!['all', 'open'].includes(status)) throw new InvalidQuery();
            const result = await service.list(status === 'open');
            return await this.finish(at, endpoint, reply(200, result), result.cases.length, config);
          }
          if (!write) throw new InvalidQuery();
          const text = await request.text();
          if (Buffer.byteLength(text) > 2048) throw new ProposalError('invalid_payload');
          let body: unknown;
          try { body = JSON.parse(text); } catch { throw new ProposalError('invalid_payload'); }
          const result = await service.register(approval(body), { store: this.store, conditions: [guard(config)], writes: [] });
          if (!result) throw new Conflict();
          return await this.finish(at, endpoint, reply(200, result), 1, config);
        }
        if (registry) {
          if (!config.value.registry || name === 'registry/photo' && !config.value.registryPhotos) {
            return await this.finish(at, endpoint, reply(403, { error: 'registry_disabled' }), 0, config);
          }
          const service = new Registry(this.records.store, this.now);
          const params = url.searchParams;
          if (name === 'registry/label') {
            const { value } = await service.box(params.get('container'));
            const pdf = await labelPdf(url.origin, value);
            const response = new Response(new Uint8Array(pdf), { headers: { 'Content-Type': 'application/pdf',
              'Content-Disposition': 'attachment; filename="' + value.code + '.pdf"', 'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff' } });
            return await this.finish(at, endpoint, response, 1, config);
          }
          if (name === 'registry/upload') {
            const text = await request.text();
            if (!write || Buffer.byteLength(text) > maxPhotoLength + 1024) throw new InvalidEdit();
            let body: unknown;
            try { body = JSON.parse(text); } catch { throw new InvalidEdit(); }
            const result = await stage(service, { guard: guard(config), store: this.store }, body);
            return await this.finish(at, endpoint, reply(200, result), 1, config);
          }
          if (name === 'registry/photo') {
            const size = params.get('size') ?? 'thumbnail';
            if (!['thumbnail', 'full'].includes(size)) throw new InvalidQuery();
            const result = await service.image(params.get('photoId') ?? '', params.get('itemId') ?? '', 'muse', size === 'full');
            return await this.finish(at, endpoint, result ? reply(200, result) : reply(404, { error: 'photo_not_found' }), result ? 1 : 0, config);
          }
          const result = await service.search(params, 'muse', config.value.registryPhotos);
          return await this.finish(at, endpoint, reply(200, result), result.candidates?.length ?? 0, config);
        }
        if (proposal) {
          const proposals = new MuseProposals(this.records, this.store, this.now, guard(config), config.value.digest!,
            config.value.registry, config.value.writeEnabled, xEnabled);
          const text = write ? await request.text() : '';
          if (Buffer.byteLength(text) > 8192) throw new ProposalError('invalid_payload');
          let body: unknown;
          try { body = text ? JSON.parse(text) : undefined; } catch { throw new ProposalError('invalid_payload'); }
          if (name === 'proposals' && write) {
            return await this.finish(at, endpoint, reply(200, await proposals.create(body)), 1, config);
          }
          if (!route || !!route[2] !== write || (body !== undefined && (!body || typeof body !== 'object' ||
              Array.isArray(body) || Object.keys(body).length))) throw new ProposalError('invalid_payload');
          const action = route[2] === 'confirm' ? 'confirm' : route[2] === 'reject' ? 'reject' : 'get';
          const view = await proposals.process(route[1]!, action);
          if (view.result && 'code' in view.result) {
            const result = { ...view.result, labelUrl: labelUrl(url.origin, view.result.code),
              labelPdf: (await labelPdf(url.origin, view.result)).toString('base64') };
            return await this.finish(at, endpoint, reply(200, { ...view, result }), 1, config);
          }
          return await this.finish(at, endpoint, reply(200, view), 1, config);
        }
        if (utterance) {
          const response = await this.talos.lookup(utterance[1]!);
          response.headers.set('Cache-Control', 'no-store');
          return await this.finish(at, endpoint, response, response.ok ? 1 : 0, config);
        }
        if (endpoint === 'talos-state') return await this.finish(at, endpoint, reply(200, await this.talos.state()), 1, config);
        if (endpoint === 'defense-cases') {
          const { cases } = await defenseCases(this.records, at);
          return await this.finish(at, endpoint, reply(200, { cases }), cases.length, config);
        }
        if (endpoint === 'chronicle') {
          const data = await chronicle(this.records, url.searchParams);
          return await this.finish(at, endpoint, reply(200, data), data.entries.length, config);
        }
        if (endpoint === 'records') {
          const data = await publicRecords(this.records, url.searchParams, at);
          return await this.finish(at, endpoint, reply(200, data), data.records.length, config);
        }
        if (endpoint === 'summary') {
          return await this.finish(at, endpoint, reply(200, await summary(this.records, url.searchParams, at)), 1, config);
        }
        if (endpoint === 'quests') {
          const data = await quests(this.records, url.searchParams);
          return await this.finish(at, endpoint, reply(200, data), data.quests.length, config);
        }
        const data = await events(this.records, url.searchParams, at, config.value.digest!, config.value.xRead);
        return await this.finish(at, endpoint, reply(200, data), data.events.length, config);
      } catch (error) {
        const failure = error instanceof ProposalError ? reply(error.status, { error: error.code }) :
          error instanceof InvalidQuest || error instanceof InvalidEdit || error instanceof RegistrationError ? reply(400, { error: 'invalid_payload' }) :
          (proposal || registry || xGuard) && (error instanceof Conflict || error instanceof QuestConflict) ? reply(409, { error: 'proposal_conflict' }) :
          error instanceof InvalidQuery ? reply(400, { error: 'invalid_query' }) :
          error instanceof ExpiredCursor ? reply(410, { error: 'cursor_expired' }) : reply(503, { error: 'unavailable' });
        return await this.finish(at, endpoint, failure, 0, config);
      }
    } catch {
      return reply(503, { error: 'unavailable' });
    }
  }
}
