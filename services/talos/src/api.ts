import type { MuseSpeech } from './muse-speech.js';
import type { Announcements } from '../../speech/src/announcements.js';
import { photoPath } from './photo.js';
import type { Conversation } from './conversation.js';
import type { Speech } from '../../speech/src/tts.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';
import eventSchema from '../../../packages/contracts/schemas/v1/talos-event.schema.json' with { type: 'json' };
import type { BotStore } from '@gaasify/ports/bot';
import { scorePortrait } from '@gaasify/contracts/expressions';
import { defaults } from '../../../packages/animation/src/motion.js';
import type { Records } from '../../theia/src/history.js';
import { browserPrefix, conversationPath, prefix, touchPose } from './protocol.js';
import type { DeviceEvent, DeviceState } from './protocol.js';
import { lines, personaVersion } from '@gaasify/contracts/persona';
import { cheers } from '@gaasify/contracts/workout';

const eventValidator = new Ajv2020({ strict: true }).compile<DeviceEvent>(eventSchema);
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const reply = (status: number, body: unknown) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    ...(status === 429 ? { 'Retry-After': '60' } : {}) },
});
type Device = { digest: string; active: boolean; editEnabled?: boolean; gadget?: boolean };
type Snapshot = Omit<DeviceState, 'serverTime' | 'revision' | 'dashboard'> & { refreshAt: number };
type Rate = { count: number; start: number; lastStateAt?: number };

export function deviceRecord(token: string) {
  return { key: 'DEVICE#' + token.slice(0, 16), value: { digest: digest(token), active: true } };
}

export class TalosApi {
  constructor(private readonly devices: BotStore, private readonly records: Pick<Records, 'read'> & Partial<Pick<Records, 'quests'>>, private readonly now = Date.now, private readonly speech?: Speech, private readonly announcements?: Announcements, private readonly conversation?: Conversation,
    private readonly muse?: MuseSpeech) {}

  async handle(request: Request, browser?: { key: string; revision: number; expiresAt: number }) {
    try {
      const url = new URL(request.url);
      if (browser) {
        if (!url.pathname.startsWith(browserPrefix)) return reply(403, { error: 'forbidden' });
        url.pathname = prefix + url.pathname.slice(browserPrefix.length);
      }
      if (url.protocol !== 'https:' || (request.headers.get('x-forwarded-proto') ?? 'https') !== 'https') return reply(403, { error: 'https_required' });
      const read = url.pathname === prefix + 'state' && request.method === 'GET';
      const gadgetSpeech = url.pathname === prefix + 'gadget/speak' && request.method === 'POST';
      const write = url.pathname === prefix + 'events' && request.method === 'POST';
      const audio = request.method === 'GET' && url.pathname.startsWith(prefix + 'audio/')
        ? url.pathname.slice((prefix + 'audio/').length) : '';
      const memo = !!browser && url.pathname === conversationPath + '/memo';
      const turn = request.method === 'POST' && (memo || url.pathname === conversationPath || url.pathname === photoPath ||
        url.pathname === conversationPath + '/audio' || url.pathname === conversationPath + '/confirm');
      if (url.search || (!read && !write && !audio && !turn && !gadgetSpeech)) return reply(404, { error: 'not_found' });
      const token = /^Bearer ([a-f0-9]{16}\.[a-f0-9]{64})$/.exec(request.headers.get('authorization') ?? '')?.[1];
      const device = !browser && token ? await this.devices.get<Device>('DEVICE#' + token.slice(0, 16)) : null;
      if (!browser && (!token || !device || !device.value.active ||
          !timingSafeEqual(Buffer.from(device.value.digest), Buffer.from(digest(token))))) {
        return reply(401, { error: 'unauthorized' });
      }
      const id = browser ? 'web-' + digest(browser.key).slice(0, 32) : token!.slice(0, 16);
      const gadget = device?.value.gadget === true;
      if ((gadgetSpeech && !gadget) || (gadget && (turn || request.headers.has('x-talos-prepare')))) {
        return reply(403, { error: 'forbidden' });
      }
      const guard = browser ? { key: browser.key, revision: browser.revision } : { key: device!.key, revision: device!.revision };
      const expiry = browser ? { ttl: Math.ceil(browser.expiresAt / 1000) } : {};
      const now = this.now();
      const rateKey = 'RATE#' + id;
      const rate = await this.devices.get<Rate>(rateKey);
      const current = rate && now - rate.value.start < 60000 ? rate.value : { count: 0, start: now };
      // Reuse the authenticated rate-limit write for liveness, including silent devices.
      if (read) current.lastStateAt = now;
      if (current.count >= 60) return reply(429, { error: 'rate_limit' });
      if (!await this.devices.commit([guard, { key: rateKey, revision: rate?.revision ?? null }],
        [{ key: rateKey, ...expiry, value: { ...current, count: current.count + 1 } }])) return reply(409, { error: 'retry' });

      const sleeping = await this.muse?.sleeping() ?? false;
      if (gadgetSpeech) {
        if (!this.muse) return reply(404, { error: 'unavailable' });
        return await this.muse.gadgetSpeech(request, { store: this.devices, conditions: [guard], writes: [] });
      }
      if (sleeping && (audio || turn)) return reply(410, { error: 'sleeping' });
      if (turn) {
        if (!this.conversation) return reply(404, { error: 'unavailable' });
        return await this.conversation.handle(request, id, guard, url.pathname.endsWith('/audio'), !!browser || !!device && device.value.editEnabled === true, memo);
      }
      let event: DeviceEvent | undefined;
      if (write) {
        const body = await request.text();
        if (request.headers.get('content-type')?.split(';')[0] !== 'application/json' || Buffer.byteLength(body) > 512) {
          return reply(400, { error: 'invalid_event' });
        }
        try { event = JSON.parse(body); } catch { return reply(400, { error: 'invalid_event' }); }
        if (!eventValidator(event)) return reply(400, { error: 'invalid_event' });
      }
      const key = 'STATE#' + id;
      const previous = await this.devices.get<Snapshot>(key);
      const snapshot: Snapshot = previous?.value ?? { pose: 'idle', animation: defaults, speech: null, reaction: null, refreshAt: 0 };
      const connection = request.headers.get('x-talos-voice') ?? '';
      if (connection && connection !== 'off' && !/^[a-f0-9]{32}$/.test(connection)) return reply(400, { error: 'invalid_connection' });
      if (audio) {
        if (!this.speech) return reply(404, { error: 'unavailable' });
        const workout = /^workout-(\d{1,2})$/.exec(audio);
        if (workout && request.headers.get('x-talos-prepare') === '1') {
          const text = cheers[Number(workout[1])];
          if (!text) return reply(404, { error: 'not_found' });
          if (request.headers.get('x-talos-persona') !== personaVersion) return reply(409, { error: 'persona_mismatch' });
          return this.speech.workoutClip(text);
        }
        const fixed = { startup: lines.startup, error: lines.error, reconnect: lines.reconnect };
        if (Object.hasOwn(fixed, audio) && request.headers.get('x-talos-prepare') === '1') {
          const version = request.headers.get('x-talos-persona');
          if (version && version !== personaVersion) return reply(409, { error: 'persona_mismatch' });
          const response = await this.speech.device({ text: fixed[audio as keyof typeof fixed], pose: audio === 'error' ? 'review' : 'happy' });
          response.headers.set('X-Talos-Persona', personaVersion);
          return response;
        }
        if (!connection || !this.announcements || !await this.announcements.connected(id, connection)) {
          return reply(410, { error: 'disconnected' });
        }
        if (!this.muse) return reply(410, { error: 'expired' });
        return await this.muse.audio(audio, id, connection, { store: this.devices, conditions: [guard], writes: [] },
          request.headers.get('x-talos-audio-retry') === '1');
      }
      const conditions = [guard, { key, revision: previous?.revision ?? null }];
      if (event) {
        const receipt = 'EVENT#' + id + '#' + event.eventId;
        const existing = await this.devices.get<{ type: string }>(receipt);
        if (existing) return existing.value.type === event.type ? reply(200, { duplicate: true }) : reply(409, { error: 'event_conflict' });
        const writes: { key: string; value: unknown; ttl?: number }[] = [{ key: receipt, value: { type: event.type, at: now } }];
        if (event.type === 'spoke' || event.type === 'interrupted') {
          if (!this.muse || !connection || connection === 'off') return reply(410, { error: 'expired' });
          const saved = await this.muse.spoke(event.eventId, id, connection, {
            store: this.devices, conditions: [guard, { key: receipt, revision: null }], writes: writes.map(w => ({ ...w, ...expiry })),
          }, event.type === 'interrupted');
          return saved ? reply(202, { duplicate: false }) : reply(410, { error: 'expired' });
        }
        if (event.type === 'sleep' || event.type === 'wake') {
          if (!this.muse) return reply(404, { error: 'unavailable' });
          const saved = await this.muse.sleepEvent(event.type === 'sleep', {
            store: this.devices, conditions: [guard, { key: receipt, revision: null }], writes: writes.map(w => ({ ...w, ...expiry })),
          });
          return saved ? reply(202, { duplicate: false }) : reply(409, { error: 'retry' });
        }
        if (event.type === 'touch' && !sleeping) {
          const instruction = { id: event.eventId, expiresAt: now + 8000 };
          writes.push({ key, value: { ...snapshot, reaction: { ...instruction, pose: touchPose },
            speech: { ...instruction, text: lines.pet } } });
        } else {
          const heartbeat = 'HEARTBEAT#' + id;
          conditions.push({ key: heartbeat, revision: (await this.devices.get(heartbeat))?.revision ?? null });
          writes.push({ key: heartbeat, value: { at: now } });
        }
        const change = { store: this.devices, conditions: [...conditions, { key: receipt, revision: null }],
          writes: writes.map(write => ({ ...write, ...expiry })) };
        const saved = event.type === 'touch' && !sleeping && this.muse ? await this.muse.touch(change, id, now + 8000) :
          await this.devices.commit(change.conditions, change.writes);
        return saved ? reply(202, { duplicate: false }) : reply(409, { error: 'retry' });
      }
      let revision = previous?.revision ?? 0;
      let dashboard: DeviceState['dashboard'];
      if (!gadget && snapshot.refreshAt <= now) {
        const history = await this.records.read();
        const score = history.scores.find(item => !item.excluded);
        if (request.headers.get('x-talos-dashboard') === '1' && this.records.quests) {
          const board = await this.records.quests.read(false);
          const open = board.nodes.filter(n => n.kind === 'quest' && n.phase !== 'done' && n.phase !== 'cancelled')
            .sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999'));
          dashboard = { points: score?.points ?? null, quests: open.length, title: Array.from(open[0]?.title ?? '').slice(0, 30).join('') };
        }
        const name = score ? scorePortrait(score.outcome, score.points) : history.entries.some(e => !e.excluded) ? 'normal' : 'idle';
        snapshot.pose = name === 'angry' ? 'review' : name;
        snapshot.refreshAt = now + 60000;
        if (!await this.devices.commit(conditions, [{ key, value: snapshot, ...expiry }])) return reply(409, { error: 'retry' });
        revision++;
      }
      if (sleeping || connection === 'off') await this.announcements?.disconnect(id);
      if (!sleeping && connection && connection !== 'off') await this.announcements?.listen(id, connection);
      const serverTime = this.now();
      const state: DeviceState = { sleeping, ...(dashboard ? { dashboard } : {}), revision, serverTime, pose: sleeping ? 'sleep' : snapshot.pose, animation: snapshot.animation,
        reaction: !sleeping && snapshot.reaction && snapshot.reaction.expiresAt > serverTime ? snapshot.reaction : null,
        speech: !sleeping && snapshot.speech && snapshot.speech.expiresAt > serverTime ? snapshot.speech : null };
      if (this.muse) {
        const cue = await this.muse.observe(state.reaction?.pose ?? state.pose,
          id, connection, !sleeping && request.headers.get('x-talos-busy') !== '1', this.announcements,
          request.headers.get('x-talos-lifecycle') === '1');
        if (cue) state.museSpeech = gadget ? { ...cue, text: '' } : cue;
        if (connection && connection !== 'off') state.speech = null;
      }
      return reply(200, state);
    } catch { return reply(503, { error: 'unavailable' }); }
  }
}
