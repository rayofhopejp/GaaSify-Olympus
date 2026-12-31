import type { BotStore, Condition, ChatInput } from '@gaasify/ports/bot';
import { confirmEdit } from '../../theia/src/chat-edits.js';
import type { Records } from '../../theia/src/history.js';
import type { Transcribe } from '../../speech/src/transcription.js';
import type { Speech } from '../../speech/src/tts.js';
import { normalizeImage } from '../../theia/src/chat-images.js';
import { maxPhotoTurnBytes, unpackPhoto } from './photo.js';
import { inspectWav, maxWavBytes } from './wav.js';
import type { ConversationReply } from './protocol.js';

const sessionMs = 15 * 60000;
const monthlySeconds = 3600;
const deviceTurnsPerMinute = 3;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ttl = (time: number) => Math.ceil(time / 1000);
const json = (status: number, body: unknown) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (status: number, error: string) => json(status, { error });

type Session = {
  session: string; epoch: number; expires: number; busyUntil: number;
  recent: ChatInput['recent']; lastTurn?: string; lastChange?: string;
};

export class Conversation {
  constructor(private readonly devices: BotStore, private readonly records: Records,
    private readonly transcribe: Transcribe, private readonly now: () => number, private readonly speech?: Speech,
    private readonly usageStore = devices) {}

  async handle(request: Request, id: string, guard: Condition, audio: boolean, allowEdit: boolean, memoOnly = false) {
    const session = request.headers.get('x-talos-session') ?? '';
    const turn = request.headers.get('x-talos-turn') ?? '';
    if (!uuid.test(session) || !uuid.test(turn)) return fail(400, 'invalid_session');
    const key = 'TALK#' + id;
    const binding = 'talos:' + id + ':' + session + ':' + turn;
    const now = this.now();
    const current = await this.devices.get<Session>(key);
    const { epoch, enabled } = await this.records.voiceSettings();
    const active = current?.value.session === session && current.value.expires > now && current.value.epoch === epoch;
    if (audio) {
      if (!this.speech || !active || current.value.lastTurn !== turn) return fail(410, 'expired');
      if (request.headers.get('content-type') !== 'application/json') return fail(415, 'invalid_type');
      const body = await request.text();
      if (body.length > 4096) return fail(413, 'too_large');
      let ticket: unknown;
      try { ticket = JSON.parse(body)?.ticket; } catch { return fail(400, 'invalid_ticket'); }
      if (typeof ticket !== 'string') return fail(400, 'invalid_ticket');
      return this.speech.chat(binding, ticket);
    }
    const actor = allowEdit ? { store: this.devices, session: 'talos:' + id + ':' + session, guard } : undefined;
    if (request.url.endsWith('/confirm')) {
      if (!actor) return fail(403, 'forbidden');
      if (!active || current.value.lastTurn !== turn || current.value.busyUntil > now) return fail(409, 'expired');
      if (request.headers.get('content-type') !== 'application/json') return fail(415, 'invalid_type');
      const body = await request.text();
      if (body.length > 128) return fail(413, 'too_large');
      let change: unknown;
      try { change = JSON.parse(body)?.id; } catch { return fail(400, 'invalid_change'); }
      if (typeof change !== 'string' || !uuid.test(change)) return fail(400, 'invalid_change');
      if (current.value.lastChange !== change) return fail(409, 'expired');
      try {
        const reply = await confirmEdit(this.records, actor, change, now);
        return json(200, { reply, text: reply, expression: 'happy', question: '確定' });
      } catch { return fail(409, 'expired'); }
    }
    if (!enabled) return fail(503, 'ai_disabled');
    const photo = request.url.endsWith('/photo');
    const limit = photo ? maxPhotoTurnBytes : maxWavBytes;
    if (request.headers.get('content-type') !== (photo ? 'application/octet-stream' : 'audio/wav')) return fail(415, 'invalid_type');
    if (Number(request.headers.get('content-length')) > limit) return fail(413, 'too_large');
    const payload = new Uint8Array(await request.arrayBuffer());
    if (payload.length > limit) return fail(413, 'too_large');
    const parts = photo ? unpackPhoto(payload) : undefined;
    if (photo && !parts) return fail(400, 'invalid_image');
    const bytes = parts?.wav ?? payload;
    const seconds = inspectWav(bytes);
    if (typeof seconds !== 'number') return fail(400, seconds);
    if (current && current.value.busyUntil > now) return fail(409, 'busy');
    const receipt = 'TURN#' + id + '#' + turn;
    const minute = Math.floor(now / 60000);
    const rateKey = 'STTRATE#' + id + '#' + minute;
    const usageKey = 'STT#' + new Date(now).toISOString().slice(0, 7);
    const [prior, rate, usage] = await Promise.all([
      this.devices.get(receipt), this.devices.get<number>(rateKey), this.usageStore.get<number>(usageKey),
    ]);
    if (prior) return fail(409, 'duplicate');
    const count = (rate?.value ?? 0) + 1;
    const total = (usage?.value ?? 0) + seconds;
    if (count > deviceTurnsPerMinute || total > monthlySeconds) return fail(429, 'limit');
    let image: string | undefined;
    if (parts) {
      try { image = await normalizeImage(parts.jpeg, 'jpeg'); }
      catch { return fail(400, 'invalid_image'); }
    }
    const value: Session = { session, epoch, expires: now + sessionMs, busyUntil: now + 35000,
      recent: active ? current.value.recent : [] };
    const usageGuard = { key: usageKey, revision: usage?.revision ?? null };
    const usageWrite = { key: usageKey, value: total, ttl: ttl(now + 62 * 86400000) };
    const shared = this.usageStore !== this.devices;
    const saved = await this.devices.commit([guard, { key, revision: current?.revision ?? null },
      { key: receipt, revision: null }, { key: rateKey, revision: rate?.revision ?? null },
      ...(shared ? [] : [usageGuard])], [
      { key, value, ttl: ttl(value.expires) },
      { key: receipt, value: { at: now }, ttl: ttl(now + 86400000) },
      { key: rateKey, value: count, ttl: ttl((minute + 2) * 60000) },
      ...(shared ? [] : [usageWrite]),
    ]);
    if (!saved) return fail(409, 'busy');

    try {
      // Browser sessions have their own auth partition but share the physical devices' monthly cap.
      if (shared && !await this.usageStore.commit([usageGuard], [usageWrite])) return fail(409, 'busy');
      const confirmation = !photo && active && current.value.lastChange === request.headers.get('x-talos-confirm') ?
        current.value.lastChange : undefined;
      const answer = await this.records.voiceTurn(seconds, () => this.transcribe(bytes), value.recent,
        epoch, actor, confirmation, image, memoOnly);
      if ('error' in answer) return json(answer.error === 'budget' ? 429 : 503, answer);
      if (memoOnly) return json(200, { text: answer.question });
      const result: ConversationReply = { ...answer };
      if (request.headers.get('x-talos-speak') === '1' && this.speech) {
        const ticket = await this.speech.ticket(binding, { text: answer.reply, pose: answer.expression }).catch(() => undefined);
        if (ticket) result.ticket = ticket;
      }
      value.lastTurn = turn;
      if (answer.change) value.lastChange = answer.change.id;
      value.recent = [...value.recent, { question: answer.question, reply: answer.reply }].slice(-3);
      return json(200, result);
    } finally {
      value.busyUntil = 0;
      value.expires = this.now() + sessionMs;
      if (!await this.devices.commit([guard, { key, revision: (current?.revision ?? 0) + 1 }],
        [{ key, value, ttl: ttl(value.expires) }])) throw new Error('Session changed');
    }
  }
}
