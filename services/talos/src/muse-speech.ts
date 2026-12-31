import { createHash, randomUUID } from 'node:crypto';
import type { BotStore, Condition, StoreChange, Write } from '@gaasify/ports/bot';
import type { BotConfig } from '@gaasify/contracts/bot';
import { sensitive, uuid } from '@gaasify/contracts/chronicle';
import type { Pose } from '../../../packages/animation/src/motion.js';
import { commitEvent } from '../../bot/src/muse-events.js';
import type { Speech, Source } from '../../speech/src/tts.js';
import { maxAnnouncements } from '../../speech/src/announcements.js';
import type { Announcements } from '../../speech/src/announcements.js';
import { lines } from '@gaasify/contracts/persona';
import { touchPose } from './protocol.js';
import timing from './polling.json' with { type: 'json' };
import { defaults, parseLine } from './muse-lines.js';
import type { VoiceOptions } from './muse-lines.js';
import { active, entry, live, parseUtterance, external, local, rank, result, settle, waiting } from './utterance.js';
import type { Line, SourceName, Target } from './utterance.js';

type Receipt = { speechId: string; status: 'queued' | 'rejected'; expiresAt: number };
type RequestReceipt = { digest: string; result: ReturnType<typeof result> };
type Queue = { lines: Line[]; recent: string[]; sleeping: boolean; mutedUntil?: number; accepted: number[] };
type Presence = { lastStateAt: number | null; lastTouchAt: number | null; pose: Pose; until: number;
  listeners?: Record<string, { connection: string; until: number }>;
  lastConnections?: Record<string, { connection: string; until: number }> };
const queueKey = 'MUSE#TALOS#QUEUE';
const settingsKey = 'MUSE#TALOS#SETTINGS';
const presenceKey = 'MUSE#TALOS#PRESENCE';
const rateKey = 'MUSE#TALOS#RATE';
const resultKey = (id: string) => 'MUSE#TALOS#RESULT#' + id;
const textKey = (id: string) => 'MUSE#TALOS#TEXT#' + id;
const hour = 3600000;
const hourlyLimit = 60;
const recentRequests = (times: number[] | undefined, at: number) => (times ?? []).filter(time => time > at - hour);
const guard = (key: string, row: { revision: number } | null) => ({ key, revision: row?.revision ?? null });
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const fail = (error: string, status: number) => Response.json({ error }, { status });
const pending = (queue: Queue) => queue.lines.filter(line => live(line) && waiting(line));
const submitted = (line: Line) => line.source === 'manual' || external(line);

function source(line: Line, text: string): Source {
  const pose = line.pose;
  return { text, pose: pose === 'normal' || pose === 'review' || pose === 'encourage' ? pose : 'happy' };
}

function next(queue: Queue, device: string) {
  if (queue.sleeping || queue.lines.some(l => l.targets.some(t => t.device === device && active(t)))) return;
  return pending(queue).reverse().sort((a, b) => rank(b) - rank(a) ||
    (b.publishedAt ?? 0) - (a.publishedAt ?? 0))
    .find(line => !line.targets.length || line.targets.some(t => t.device === device && t.stage === 'waiting'));
}

function targets(presence: Presence | undefined, at: number): Target[] {
  return Object.entries(presence?.listeners ?? {}).filter(([, value]) => value.until > at)
    .map(([device, { connection }]) => ({ device, connection, stage: 'waiting', until: 0 }));
}

type Data = Awaited<ReturnType<MuseSpeech['read']>>;

export class MuseSpeech {
  constructor(private readonly store: BotStore, private readonly ledger: BotStore,
    private readonly now: () => number, private readonly speech?: Speech) {}

  async sleeping() {
    return !!(await this.store.get<Queue>(queueKey))?.value.sleeping;
  }

  private async read() {
    const [settings, row, config, integration, presence] = await Promise.all([
      this.store.get<VoiceOptions>(settingsKey), this.store.get<Queue>(queueKey),
      this.ledger.get<BotConfig>('CONFIG'), this.store.get<{ enabled: boolean; digest: string | null }>('MUSE#CONFIG'),
      this.store.get<Presence>(presenceKey),
    ]);
    if (!config || config.value.clearing) throw new Error('ledger unavailable');
    const options = settings?.value ?? defaults;
    // The former queue stored raw text and had no per-device claims. Never replay an old claim on upgrade.
    const queue: Queue = row?.value.lines ? row.value : { lines: [], recent: [], sleeping: false, accepted: row?.value.accepted ?? [] };
    const original = structuredClone(queue);
    const at = this.now();
    const writes: Write[] = [];
    const deletes: string[] = [];
    const checks = [guard(settingsKey, settings), guard(queueKey, row), guard('MUSE#CONFIG', integration)];
    const enabled = !!integration?.value.enabled && !!integration.value.digest && options.enabled;
    for (const line of queue.lines) {
      settle(line, at, queue.sleeping, external(line) && (!enabled || !!line.kind && !options[line.kind]));
    }
    return { original, options, settings, queue, checks, writes, deletes, at, config, integration, enabled, presence };
  }

  // A single queue revision serializes claims, cancellation and sleep with the per-ID result.
  private async changes(data: Data) {
    const { checks, writes, queue, at, original } = data;
    for (const line of queue.lines) {
      const before = original.lines.find(l => l.id === line.id);
      if (JSON.stringify(before) === JSON.stringify(line)) continue;
      const key = resultKey(line.id);
      checks.push(guard(key, await this.store.get(key)));
      writes.push({ key, value: entry(line), ttl: Math.ceil((at + 30 * 24 * hour) / 1000) });
      const state = line.targets.some(t => t.stage === 'preparing') ? 'preparing' :
        line.targets.some(t => t.stage === 'ready') ? 'ready' : line.status === 'played' ? 'spoke' : line.status;
      writes.push({ key: 'MUSE#TALOS#AUDIT#' + at + '#' + randomUUID(),
        value: { at, source: line.source, priority: line.priority, length: line.length, state } });
      if (!live(line) || !waiting(line)) {
        const raw = await this.store.get(textKey(line.id));
        if (raw) {
          checks.push(guard(raw.key, raw));
          data.deletes.push(raw.key);
        }
      }
    }
    queue.lines = queue.lines.filter(live);
    writes.push({ key: queueKey, value: queue });
  }

  private async save(data: Data, linked?: StoreChange) {
    const { checks, writes, config } = data;
    await this.changes(data);
    const extra: StoreChange[] = [{ store: this.ledger, conditions: [guard('CONFIG', config)], writes: [] }];
    if (linked) extra.push(linked);
    return this.store.commit(checks, writes, data.deletes, extra);
  }

  private async current() {
    for (let i = 0; i < 5; i++) {
      const data = await this.read();
      if (JSON.stringify(data.queue) === JSON.stringify(data.original) || await this.save(data)) return data;
    }
    throw new Error('conflict');
  }

  async settings() {
    const data = await this.current();
    const { enabled, blessing, quest_completed, overflow } = data.options;
    return { enabled, blessing, quest_completed, overflow, version: data.settings?.revision ?? 0,
      queueSize: pending(data.queue).filter(l => external(l)).length };
  }

  private session(data: Data, session: Condition, auth: BotStore) {
    if (auth !== this.store) return { store: auth, conditions: [session], writes: [] };
    data.checks.push(session);
    return;
  }

  async configure(options: VoiceOptions | null, version: number, session: Condition, auth: BotStore) {
    const data = await this.read();
    if (version !== (data.settings?.revision ?? 0) || (options?.enabled &&
        (!data.integration?.value.enabled || !data.integration.value.digest))) return false;
    const { queue, writes, at } = data;
    for (const line of queue.lines) {
      if (external(line) && (!options?.enabled || line.kind && !options[line.kind])) settle(line, at, false, true);
    }
    writes.push({ key: settingsKey, value: options ?? data.options },
      { key: 'MUSEAUDIT#' + randomUUID(), value: { at, operation: options ? 'Talos発話設定' : 'キュー消去',
        before: data.options, after: options ?? data.options } });
    return this.save(data, this.session(data, session, auth));
  }

  async reset(checks: Condition[], writes: Write[]) {
    const data = await this.read();
    for (const line of data.queue.lines) if (external(line)) settle(line, data.at, false, true);
    await this.changes(data);
    checks.push(...data.checks.filter(c => c.key !== 'MUSE#CONFIG'));
    writes.push(...data.writes, { key: settingsKey, value: { ...data.options, enabled: false } });
    return data.deletes;
  }

  async manual(body: unknown, session: Condition, auth: BotStore) {
    if (body === undefined) {
      const data = await this.current();
      const [entries, rate, voiceQuota] = await Promise.all([
        Promise.all(data.queue.recent.map(id => this.store.get<ReturnType<typeof entry>>(resultKey(id)))),
        this.store.get<number[]>(rateKey),
        this.speech?.monthlyQuota().catch(() => null),
      ]);
      const recent = recentRequests(rate?.value, data.at);
      const sendQuota = { limit: hourlyLimit, remaining: Math.max(0, hourlyLimit - recent.length),
        nextAt: recent.length >= hourlyLimit ? recent[0]! + hour : null };
      return Response.json({ sleeping: data.queue.sleeping, online: (data.presence?.value.until ?? 0) > data.at,
        sendQuota, voiceQuota: voiceQuota ?? null, entries: entries.flatMap(row => row ? [row.value] : []) });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('invalid_speech', 400);
    if ('sleeping' in body || 'cancel' in body) {
      if (Object.keys(body).length !== 1) return fail('invalid_speech', 400);
      for (let i = 0; i < 8; i++) {
        const data = await this.read();
        if ('sleeping' in body && typeof body.sleeping === 'boolean') {
          this.setSleep(data, body.sleeping);
        } else if ('cancel' in body && typeof body.cancel === 'string' && uuid.test(body.cancel)) {
          const line = data.queue.lines.find(l => l.id === body.cancel);
          if (!line || !entry(line).cancellable) return fail('not_waiting', 409);
          settle(line, data.at, false, true);
        } else return fail('invalid_speech', 400);
        if (await this.save(data, this.session(data, session, auth))) return Response.json({ saved: true });
      }
      return fail('unavailable', 503);
    }
    return this.submit(body, 'manual', session, auth);
  }

  private setSleep(data: Data, sleeping: boolean) {
    if (data.queue.sleeping !== sleeping) data.queue.mutedUntil = data.at;
    data.queue.sleeping = sleeping;
    for (const line of data.queue.lines) settle(line, data.at, sleeping);
  }

  async sleepEvent(sleeping: boolean, device: StoreChange) {
    const data = await this.read();
    this.setSleep(data, sleeping);
    return this.save(data, device);
  }

  async propose(request: Request, auth: Condition, legacy = true) {
    if (!(await this.store.get<VoiceOptions>(settingsKey))?.value.enabled) return fail('integration_talos_disabled', 403);
    const text = await request.text();
    if (Buffer.byteLength(text) > 2048 || request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      return fail('invalid_speech', 400);
    }
    let body: unknown;
    try { body = JSON.parse(text); } catch { return fail('invalid_speech', 400); }
    return this.submit(body, legacy ? 'legacy' : 'muse', auth);
  }

  async lookup(id: string) {
    if (!uuid.test(id)) return fail('invalid_request', 400);
    const data = await this.current();
    if (!data.enabled) return fail('integration_talos_disabled', 403);
    const row = await this.store.get<ReturnType<typeof entry>>(resultKey(id.toLowerCase()));
    if (!row || row.value.source !== 'muse') return Response.json({ utteranceId: id, status: 'unknown' });
    const { utteranceId, status, expiresAt } = row.value;
    return Response.json({ utteranceId, status, expiresAt });
  }

  async gadgetSpeech(request: Request, device: StoreChange) {
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return fail('invalid_speech', 400);
    const body = await request.text();
    if (Buffer.byteLength(body) > 2048) return fail('invalid_speech', 400);
    let raw: unknown;
    try { raw = JSON.parse(body); } catch { return fail('invalid_speech', 400); }
    const input = parseUtterance(raw);
    if (!input || sensitive(input.text) || /(?:申し開き|商品名|注文番号|住所|メール本文|非公開|配送先|口座番号|mgst_)/iu.test(input.text.normalize('NFKC'))) {
      return fail('invalid_speech', 400);
    }
    return this.submit(input, 'muse', device.conditions[0]!, undefined, device);
  }

  private async submit(body: unknown, from: SourceName, auth: Condition, owner?: BotStore, device?: StoreChange) {
    const legacy = from === 'legacy' ? parseLine(body) : undefined;
    const input = legacy ? { ...legacy, requestId: legacy.clientSpeechId, priority: 'blessing' as const } :
      from === 'legacy' ? undefined : parseUtterance(body);
    if (!input) return fail('invalid_speech', 400);
    const key = 'MUSE#TALOS#' + (legacy ? 'RECEIPT#' : 'REQUEST#' + from + '#') + hash(input.requestId);
    const digest = hash(JSON.stringify(input));
    for (let attempt = 0; attempt < 8; attempt++) {
      const [data, previous, rate] = await Promise.all([
        this.read(), this.store.get<Receipt | RequestReceipt>(key), this.store.get<number[]>(rateKey),
      ]);
      if (!owner && (!data.enabled || (!device && data.integration?.revision !== auth.revision))) return fail('integration_talos_disabled', 403);
      if (previous && 'digest' in previous.value) {
        return previous.value.digest === digest ? Response.json(previous.value.result) : fail('request_conflict', 409);
      }
      const { at, options, queue, writes, checks } = data;
      const recent = recentRequests(rate?.value, at);
      if (recent.length >= hourlyLimit) return Response.json({ error: 'rate_limited' }, {
        status: 429, headers: { 'Retry-After': String(Math.ceil((recent[0]! + hour - at) / 1000)) },
      });
      checks.push(guard(rateKey, rate), guard(key, previous));
      writes.push({ key: rateKey, value: [...recent, at].sort((a, b) => a - b) });
      if (previous) {
        if (await this.save(data)) return Response.json(previous.value);
        continue;
      }
      const line: Line = { id: randomUUID(), publishedAt: at, pose: input.pose, source: from, priority: input.priority,
        length: Array.from(input.text).length, expiresAt: at + input.expiresInSeconds * 1000,
        status: 'queued', targets: targets(data.presence?.value, at), ...(legacy ? { kind: legacy.kind } : {}) };
      settle(line, at, queue.sleeping);
      queue.accepted = queue.accepted.filter(time => time > at - 300000);
      const rejected = (legacy && (!options[legacy.kind] || queue.accepted.length >= 2 || !live(line))) ||
        (options.overflow === 'reject' && !!this.speech && await this.speech.overBudget(source(line, input.text)));
      if (rejected) line.status = 'failed';
      if (legacy && live(line)) {
        for (const old of queue.lines) if (old.kind === legacy.kind && entry(old).cancellable) settle(old, at, false, true);
        queue.accepted.push(at);
      }
      if (live(line) && pending(queue).filter(submitted).length >= 5) return fail('queue_full', 409);
      if (live(line)) {
        checks.push(guard(presenceKey, data.presence));
      }
      this.append(data, line, input.text);
      queue.recent = [line.id, ...queue.recent].slice(0, 10);
      const receipt: Receipt | ReturnType<typeof result> = legacy ?
        { speechId: line.id, expiresAt: line.expiresAt, status: live(line) ? 'queued' : 'rejected' } : result(line);
      writes.push({ key, value: legacy ? receipt : { digest, result: receipt } });
      if (await this.save(data, owner ? this.session(data, auth, owner) : device)) return Response.json(receipt);
    }
    return fail('unavailable', 503);
  }

  async state() {
    const data = await this.current();
    const status = data.presence?.value;
    const online = !!status && status.until > data.at;
    const playing = data.queue.lines.find(l => l.targets.some(active));
    return { online, sleeping: data.queue.sleeping, lastStateAt: status?.lastStateAt ?? null,
      lastTouchAt: status?.lastTouchAt ?? null, queueSize: pending(data.queue).filter(submitted).length,
      pose: data.queue.sleeping ? 'sleep' : online ? playing?.pose ?? status.pose : 'idle' };
  }

  private append(data: Data, line: Line, text: string) {
    data.queue.lines.push(line);
    if (live(line)) data.writes.push({ key: textKey(line.id), value: text, ttl: Math.ceil(line.expiresAt / 1000) });
  }

  private enqueue(data: Data, source: 'touch' | 'connection', device: string, connection: string,
    cue: { id: string; text: string; pose: Pose; expiresAt: number }) {
    if (data.queue.sleeping || cue.expiresAt <= data.at) return;
    const line: Line = { id: cue.id, publishedAt: data.at, source, priority: source === 'connection' ? 'monologue' : cue.pose === 'happy' ? 'blessing' : 'reminder',
      pose: cue.pose, length: Array.from(cue.text).length, expiresAt: cue.expiresAt, status: 'queued',
      targets: [{ device, connection, stage: 'waiting', until: 0 }] };
    this.append(data, line, cue.text);
  }

  async observe(pose: Pose, device: string, connection: string, available: boolean, announcements?: Announcements, lifecycle = false) {
    const voice = !!connection && connection !== 'off';
    for (let i = 0; i < 5; i++) {
      const data = await this.read();
      const { at, presence, queue } = data;
      const listeners = Object.fromEntries(Object.entries(presence?.value.listeners ?? {}).filter(([, l]) => l.until > at));
      if (voice && !queue.sleeping) listeners[device] = { connection, until: at + timing.leaseMs };
      else delete listeners[device];
      const lastConnections = Object.fromEntries(Object.entries(presence?.value.lastConnections ?? {}).filter(([, l]) => l.until > at));
      if (lifecycle && voice) {
        const previous = lastConnections[device];
        if (previous?.connection !== connection && !queue.sleeping) {
          this.enqueue(data, 'connection', device, connection, { id: randomUUID(), pose: 'happy',
            text: previous ? lines.reconnect : lines.startup, expiresAt: at + timing.announcementMs });
        }
        lastConnections[device] = { connection, until: at + 30 * 24 * hour };
      }
      const value: Presence = { lastConnections, lastStateAt: at, lastTouchAt: presence?.value.lastTouchAt ?? null, listeners,
        pose: queue.sleeping ? 'sleep' : pose, until: at + (voice ? timing.leaseMs : timing.quietMs + 15000) };
      for (const line of queue.lines) {
        const target = line.targets.find(t => t.device === device);
        if (target && (active(target) || local(line) && target.stage === 'waiting') && target.connection !== connection) {
          target.stage = 'interrupted';
          settle(line, at, queue.sleeping);
        }
      }
      const incoming = voice ? await announcements?.incoming() : undefined;
      if (incoming && !queue.sleeping) {
        const count = pending(queue).filter(l => l.source === 'apollo').length;
        const eligible = incoming.lines.filter(cue => cue.publishedAt > (queue.mutedUntil ?? 0) && cue.expiresAt > at);
        for (const cue of eligible.slice(0, Math.max(0, maxAnnouncements - count))) {
          this.append(data, { id: cue.id, publishedAt: cue.publishedAt, source: 'apollo', priority: 'blessing',
            pose: cue.pose, length: Array.from(cue.text).length, expiresAt: cue.expiresAt, status: 'queued',
            targets: targets(value, at) }, cue.text);
        }
      }
      const line = available && voice ? next(queue, device) : undefined;
      if (line && !line.targets.length) line.targets = targets(value, at);
      data.checks.push(guard(presenceKey, presence));
      data.writes.push({ key: presenceKey, value });
      const changed = JSON.stringify(queue) !== JSON.stringify(data.original);
      const saved = changed || incoming ? await this.save(data, incoming?.change) : await this.store.commit(data.checks, data.writes);
      if (!saved) continue;
      if (!line) return;
      const text = await this.store.get<string>(textKey(line.id));
      if (text) {
        let caption = '';
        for (const char of Array.from(text.value).slice(0, 80)) {
          if (Buffer.byteLength(caption + char) > 255) break;
          caption += char;
        }
        return { id: line.id, pose: line.pose, text: caption, expiresAt: Math.min(line.expiresAt, at + timing.announcementMs) };
      }
      return;
    }
    throw new Error('presence conflict');
  }

  async touch(device: StoreChange, id: string, expiresAt: number) {
    const data = await this.read();
    const { presence, integration, at } = data;
    const listener = presence?.value.listeners?.[id];
    if (listener && listener.until > at) {
      this.enqueue(data, 'touch', id, listener.connection, { id: randomUUID(), text: lines.pet, pose: touchPose, expiresAt });
    }
    const value: Presence = { ...presence?.value, lastStateAt: presence?.value.lastStateAt ?? null, lastTouchAt: at,
      pose: touchPose, until: presence?.value.until ?? 0 };
    data.checks.push(guard(presenceKey, presence));
    data.writes.push({ key: presenceKey, value });
    if (!integration?.value.enabled) return this.save(data, device);
    await this.changes(data);
    return commitEvent(this.ledger, this.now, [guard('CONFIG', data.config)], [], { type: 'talos_touch', title: 'Talosに触れた' }, [], [
      device, { store: this.store, conditions: data.checks, writes: data.writes, deletes: data.deletes },
    ]);
  }

  async audio(id: string, device: string, connection: string, guardDevice: StoreChange, retry = false) {
    const expired = () => new Response(null, { status: 410 });
    for (let attempt = 0; attempt < 8; attempt++) {
      const data = await this.read();
      if (retry) {
        const claimed = data.queue.lines.find(l => l.id === id);
        const listener = claimed?.targets.find(t => t.device === device && t.connection === connection);
        if (!claimed?.cacheKey || !live(claimed) || listener?.stage !== 'ready' ||
            !listener.retryUntil || listener.retryUntil <= data.at || !this.speech) return expired();
        // A failed download may be retried once without a second provider call or a new claim.
        delete listener.retryUntil;
        if (!await this.save(data, guardDevice)) continue;
        return this.speech.cachedUtterance(claimed.cacheKey);
      }
      const line = next(data.queue, device);
      const target = line?.targets.find(t => t.device === device);
      if (!line || line.id !== id || !target || !this.speech || local(line) && target.connection !== connection) return expired();
      const text = await this.store.get<string>(textKey(id));
      if (!text) return expired();
      Object.assign(target, { stage: 'preparing', connection, until: data.at + 90000 });
      if (!await this.save(data, guardDevice)) continue;
      const clip = await this.speech.utterance(source(line, text.value))
        .catch(() => ({ response: new Response(null, { status: 503 }), cacheKey: '' }));
      return this.finishAudio(id, device, connection, guardDevice, clip.response, clip.cacheKey);
    }
    return new Response(null, { status: 409 });
  }

  private async finishAudio(id: string, device: string, connection: string, guardDevice: StoreChange, response: Response, cacheKey: string) {
    const expired = () => new Response(null, { status: 410 });
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = await this.read();
      const latest = current.queue.lines.find(l => l.id === id);
      const claim = latest?.targets.find(t => t.device === device && t.connection === connection);
      if (!latest || !live(latest) || claim?.stage !== 'preparing') return expired();
      const display = response.status === 429 && response.headers.get('X-Talos-Monthly-Limit') === '1' &&
        current.options.overflow === 'display';
      claim.stage = current.at >= latest.expiresAt ? 'expired' : response.ok ? 'ready' : 'failed';
      if (claim.stage === 'ready') {
        latest.cacheKey = cacheKey;
        claim.retryUntil = Math.min(latest.expiresAt, current.at + timing.announcementMs);
      }
      settle(latest, current.at, false);
      if (!await this.save(current, guardDevice)) continue;
      if (claim.stage === 'expired') return expired();
      return display ? new Response(null, { status: 204 }) : response;
    }
    return new Response(null, { status: 409 });
  }

  async spoke(id: string, device: string, connection: string, guardDevice: StoreChange, interrupted = false) {
    for (let i = 0; i < 8; i++) {
      const data = await this.read();
      const line = data.queue.lines.find(l => l.id === id);
      const target = line?.targets.find(t => t.device === device && t.connection === connection);
      if (!line || !live(line) || !target || !(interrupted ? active(target) : target.stage === 'ready')) return false;
      target.stage = interrupted ? 'interrupted' : 'played';
      settle(line, data.at, false);
      if (interrupted || !submitted(line) || !data.integration?.value.enabled || line.targets.some(t => t !== target && t.stage === 'played')) {
        if (await this.save(data, guardDevice)) return true;
        continue;
      }
      await this.changes(data);
      if (await commitEvent(this.ledger, this.now, [guard('CONFIG', data.config)], [],
        { type: 'talos_spoke', title: line.kind ? 'Talosが祝福を届けた' : 'Talosが台詞を届けた' }, [], [
          guardDevice, { store: this.store, conditions: data.checks, writes: data.writes, deletes: data.deletes },
        ])) return true;
    }
    return false;
  }
}
