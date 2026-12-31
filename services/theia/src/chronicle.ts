import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { parseChronicle, safeChronicle, uuid } from '@gaasify/contracts/chronicle';
import type { BotStore, Condition, StoreChange, Write } from '@gaasify/ports/bot';
import { audit, defaults, display, entryKey, journalNote, listEntries, jobKey, queue, settingsKey } from '../../bot/src/chronicle.js';
import type { Journal, Settings, StoredEntry } from '../../bot/src/chronicle.js';
import { commitEvent } from '../../bot/src/muse-events.js';
import { MailBot } from '../../bot/src/core.js';
import { Conflict, InvalidEdit, Records } from './history.js';
import type { MemoryRow } from './memory.js';
import type { Actor } from './chat-edits.js';

export const chroniclePath = '/api/v1/chronicle/entries';
const hour = 3600000;
const rateKey = 'CHRONICLE#RATE';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const reply = (status: number, body: unknown, wait?: number) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    ...(wait ? { 'Retry-After': String(wait) } : {}) },
});
const failure = (status: number, error: string) => reply(status, { error });
const pickSettings = ({ discord, slack, delayNight, digest }: Settings) => ({ discord, slack, delayNight, hasKey: !!digest });

function input(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InvalidEdit();
  return raw as Record<string, unknown>;
}
function guard(key: string, row: { revision: number } | null): Condition {
  return { key, revision: row?.revision ?? null };
}

export class ChronicleApi {
  private readonly bot: MailBot;
  private readonly store: BotStore;
  constructor(records: Records, private readonly now = Date.now) {
    this.store = records.store;
    this.bot = new MailBot(this.store, { now });
  }

  async handle(request: Request) {
    const url = new URL(request.url);
    if (url.protocol !== 'https:' || (request.headers.get('x-forwarded-proto') ?? 'https') !== 'https') {
      return failure(403, 'https_required');
    }
    if (request.method !== 'POST' || url.pathname !== chroniclePath) return failure(400, 'invalid_request');
    try {
      const settings = await this.store.get<Settings>(settingsKey);
      const key = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.get('authorization') ?? '')?.[1];
      const digest = settings?.value.digest;
      if (!timingSafeEqual(Buffer.from(hash(key ?? '')), Buffer.from(digest ?? '0'.repeat(64))) || !key || !digest) {
        return failure(401, 'unauthorized');
      }
      if (url.search) return failure(400, 'invalid_request');
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return failure(400, 'invalid_payload');
      const text = await request.text();
      if (Buffer.byteLength(text) > 16000) return failure(400, 'invalid_payload');
      let raw: unknown;
      try { raw = JSON.parse(text); } catch { return failure(400, 'invalid_payload'); }
      const { clientEntryId, ...fields } = input(raw);
      const data = parseChronicle(fields);
      if (typeof clientEntryId !== 'string' || !uuid.test(clientEntryId) || !data) return failure(400, 'invalid_payload');
      if (!safeChronicle(data)) return failure(400, 'sensitive_content');
      const receipt = 'CHRONICLE#CLIENT#' + hash(clientEntryId.toLowerCase());
      const at = this.now();
      const id = String(at).padStart(13, '0') + '-' + randomUUID();
      for (let attempt = 0; attempt < 12; attempt++) {
        const [previous, rate, config] = await Promise.all([
          this.store.get<{ id: string }>(receipt), this.store.get<number[]>(rateKey), this.bot.configRecord(),
        ]);
        const recent = (rate?.value ?? []).filter(time => time > at - hour);
        if (recent.length >= 10) return reply(429, { error: 'rate_limited' }, Math.ceil((recent[0]! + hour - at) / 1000));
        const checks = [guard(settingsKey, settings), guard(rateKey, rate), guard(receipt, previous), config];
        const writes: Write[] = [{ key: rateKey, value: [...recent, at].sort((a, b) => a - b) }];
        if (previous) {
          const existing = await this.store.get<StoredEntry>(entryKey(previous.value.id));
          if (await this.store.commit(checks, writes)) {
            return reply(200, { id: previous.value.id, status: existing && !('deleted' in existing.value) ? 'accepted' : 'deleted' });
          }
        } else {
          const enabled = config.value.notificationsEnabled;
          const entry: Journal = { ...data, id, createdAt: at, reflection: null, generation: { state: 'pending' },
            discord: { state: enabled && settings.value.discord ? 'pending' : 'skipped' },
            slack: { state: enabled && settings.value.slack ? 'pending' : 'skipped' },
            notificationEpoch: config.value.notificationEpoch };
          writes.push({ key: receipt, value: { id } }, { key: entryKey(id), value: entry },
            queue(entry)!, journalNote(entry, config.value), audit(at, id, 'create', 'accepted'));
          if (await commitEvent(this.store, this.now, checks, writes, { type: 'chronicle', title: '', chronicleId: id })) {
            return reply(202, { id, status: 'accepted' });
          }
        }
        if ((await this.store.get(settingsKey))?.revision !== settings.revision) return failure(401, 'unauthorized');
      }
      return failure(503, 'unavailable');
    } catch (error) {
      return error instanceof InvalidEdit ? failure(400, 'invalid_payload') : failure(503, 'unavailable');
    }
  }

  async list(owner: boolean) {
    const config = await this.bot.configRecord();
    const rows = await listEntries(this.store);
    if ((await this.store.get('CONFIG'))?.revision !== config.revision) throw new Conflict();
    return { entries: rows.map(row => display(row, owner)) };
  }

  async settings() {
    const row = await this.store.get<Settings>(settingsKey);
    return { ...pickSettings(row?.value ?? defaults), version: row?.revision ?? 0 };
  }

  async change(raw: unknown, actor: Actor) {
    const data = input(raw);
    const row = await this.store.get<Settings>(settingsKey);
    if (data.version !== (row?.revision ?? 0)) throw new Conflict();
    const before = row?.value ?? defaults;
    const next: Settings = { ...before };
    let key: string | undefined;
    if (data.action === 'issue' && Object.keys(data).length === 2) {
      key = randomBytes(32).toString('hex');
      next.digest = hash(key);
    } else if (data.action === 'revoke' && Object.keys(data).length === 2) {
      next.digest = null;
    } else if (data.action === 'save' && Object.keys(data).length === 5) {
      for (const field of ['discord', 'slack', 'delayNight'] as const) {
        if (typeof data[field] !== 'boolean') throw new InvalidEdit();
        next[field] = data[field];
      }
    } else throw new InvalidEdit();
    const describe = (value: Settings) => 'Discord ' + (value.discord ? 'ON' : 'OFF') + ' / Slack ' +
      (value.slack ? 'ON' : 'OFF') + ' / 夜間の投稿 ' + (value.delayNight ? '朝まで保留' : '即時') +
      ' / APIキー ' + (value.digest ? '発行済み' : 'なし');
    const config = await this.bot.configRecord();
    const operation = key && before.digest ? '再発行' : key ? '発行' : data.action === 'revoke' ? '失効' : '投稿先・時間';
    const writes = [{ key: settingsKey, value: next }, {
      key: 'CHRONICLE#AUDIT#' + this.now() + '#' + randomUUID(),
      value: { at: this.now(), action: 'settings', result: operation, before: describe(before), after: describe(next) },
    }];
    if (!await this.store.commit([config, guard(settingsKey, row)], writes, [], this.session(actor))) throw new Conflict();
    return { saved: true, ...(key ? { key } : {}) };
  }

  private session(actor: Actor): StoreChange[] {
    return [{ store: actor.store, conditions: [actor.guard], writes: [] }];
  }

  async update(raw: unknown, actor: Actor) {
    const { id, version, action, ...fields } = input(raw);
    if (typeof id !== 'string' || !/^\d{13}-[a-f0-9-]{36}$/.test(id)) throw new InvalidEdit();
    const row = await this.store.get<StoredEntry>(entryKey(id));
    if (!row || 'deleted' in row.value || row.revision !== version) throw new Conflict();
    const value = { ...row.value };
    if ([value.generation, value.discord, value.slack].some(task => task.state === 'running')) throw new Conflict();
    const [job, config, settings] = await Promise.all([
      this.store.get(jobKey(id)), this.bot.configRecord(), this.store.get<Settings>(settingsKey),
    ]);
    const checks = [row, config, guard(jobKey(id), job), guard(settingsKey, settings)];
    const writes: Write[] = [];
    const at = this.now();
    if (action === 'edit') {
      const data = parseChronicle(fields);
      if (!data || !safeChronicle(data)) throw new InvalidEdit();
      if (value.title !== data.title || value.summary !== data.summary) {
        value.reflection = null;
        value.generation = { state: 'pending' };
        const note = journalNote({ ...value, ...data }, config.value);
        const current = await this.store.get<MemoryRow>(note.key);
        if (current && !('deleted' in current.value) && !current.value.manual) {
          checks.push(current);
          writes.push(note);
        }
      }
      Object.assign(value, data);
    } else if (action === 'retry') {
      const channel = fields.channel;
      if (Object.keys(fields).length !== 1 || (channel !== 'discord' && channel !== 'slack') ||
          value[channel].state !== 'failed' || !(settings?.value ?? defaults)[channel] ||
          !config.value.notificationsEnabled || value.notificationEpoch !== config.value.notificationEpoch) throw new InvalidEdit();
      value[channel] = { state: 'pending' };
    } else if (Object.keys(fields).length) throw new InvalidEdit();
    else if (action === 'regenerate' && value.generation.state === 'failed') value.generation = { state: 'pending' };
    else if (action === 'delete') writes.push({ key: row.key, value: { deleted: true } });
    else throw new InvalidEdit();

    writes.push(audit(at, id, action, 'saved'));
    if (action !== 'delete') writes.push({ key: row.key, value });
    const pending = action === 'delete' ? undefined : queue(value);
    if (pending) writes.push(pending);
    // Theia has no DeleteItem permission on the ledger. Apollo removes orphaned jobs.
    if (!await this.store.commit(checks, writes, [], this.session(actor))) throw new Conflict();
    return { saved: true };
  }
}
