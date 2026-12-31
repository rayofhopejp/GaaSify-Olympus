import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { BotStore, Write } from '@gaasify/ports/bot';
import type { SpeechPose } from '@gaasify/contracts/expressions';

export const maxAudio = 16000 * 2 * 60;
const chunkSize = 256 * 1024;
const cacheMs = 86400000;
const maxCharacters = 300;
const synthesisPerMinute = 12;
const cacheDeliveriesPerMinute = 120;
const sensitive = /(?:https?:\/\/|\S+@\S+|(?:\d[\s()-]*){10,})/iu;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const models = ['eleven_v4', 'eleven_multilingual_v2', 'eleven_flash_v2_5'] as const;
const presets = {
  normal: { stability: 0.5, style: 0.15 },
  happy: { stability: 0.35, style: 0.35 },
  review: { stability: 0.6, style: 0.25 },
  encourage: { stability: 0.55, style: 0.1 },
};
export type Settings = {
  apiKey: string; ticketKey: string; voiceId: string; model: typeof models[number]; monthlyChars: number;
  stability?: number; style?: number; similarityBoost?: number; speed?: number; speakerBoost?: boolean;
};
type Cache = { expires: number; chunks: number };
type Counter = { count: number };
const monthKey = (at: number) => 'MONTH#' + new Date(at).toISOString().slice(0, 7);
export type Source = { text: string; pose: SpeechPose };
type Provider = (settings: Settings, text: string, voice: ReturnType<typeof voiceSettings>) => Promise<Uint8Array>;

function spokenText(text: string) {
  return text.replaceAll('GaaSify', 'ガーシファイ');
}

function voiceSettings(config: Settings, pose: SpeechPose) {
  const common = { stability: config.stability ?? presets[pose].stability, similarity_boost: config.similarityBoost ?? 0.75 };
  if (config.model === 'eleven_v4') return common;
  return {
    ...common, style: config.style ?? presets[pose].style, speed: config.speed ?? 1,
    use_speaker_boost: config.speakerBoost ?? true,
  };
}

function validate(config: Settings) {
  if (typeof config.apiKey !== 'string' || !config.apiKey.trim() ||
      !/^[a-f0-9]{64}$/.test(config.ticketKey) || !/^[a-zA-Z0-9_-]{1,64}$/.test(config.voiceId) ||
      !models.includes(config.model) || !Number.isSafeInteger(config.monthlyChars) ||
      config.monthlyChars < 1 || config.monthlyChars > 1000000 ||
      [config.stability, config.style, config.similarityBoost].some(x => x !== undefined && !(Number.isFinite(x) && x >= 0 && x <= 1)) ||
      (config.speed !== undefined && !(Number.isFinite(config.speed) && config.speed >= 0.7 && config.speed <= 1.2)) ||
      (config.speakerBoost !== undefined && typeof config.speakerBoost !== 'boolean')) throw new Error('Invalid voice configuration');
  return config;
}

export async function elevenLabs(config: Settings, text: string, voice: ReturnType<typeof voiceSettings>, request = fetch) {
  const response = await request('https://api.elevenlabs.io/v1/text-to-speech/' + config.voiceId + '?output_format=pcm_16000', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'xi-api-key': config.apiKey, 'Content-Type': 'application/json', Accept: 'audio/pcm' },
    body: JSON.stringify({ text, model_id: config.model, voice_settings: voice }),
  });
  if (!response.ok || !response.body || !/^(?:audio\/(?:pcm|raw)|application\/octet-stream)(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    throw new Error('Speech unavailable');
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.byteLength;
    if (bytes > maxAudio) {
      await reader.cancel();
      throw new Error('Speech too long');
    }
    parts.push(part.value);
  }
  return Buffer.concat(parts);
}

function audio(bytes: Uint8Array) {
  return new Response(Buffer.from(bytes), { headers: { 'Content-Type': 'audio/pcm', 'Content-Length': String(bytes.length),
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
}

function row(key: string, value: unknown, expires: number): Write {
  return { key, value, ttl: Math.ceil(expires / 1000) };
}

export class Speech {
  private displayLimit?: { limit: number; expires: number };

  constructor(private readonly store: BotStore, private readonly settings: () => Promise<Settings>,
    private readonly generate: Provider = elevenLabs, private readonly now = Date.now) {}

  // An authenticated, session-bound capability keeps the reply out of persistent storage.
  async ticket(session: string, source: Source) {
    if (!source.text || Array.from(source.text).length > maxCharacters ||
        sensitive.test(source.text)) return;
    const config = validate(await this.settings());
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(config.ticketKey, 'hex'), iv);
    cipher.setAAD(Buffer.from(session));
    const data = cipher.update(JSON.stringify({ ...source, expires: this.now() + 600000 }), 'utf8');
    return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]).toString('base64url');
  }

  async chat(session: string, ticket: string) {
    if (!/^[A-Za-z0-9_-]{40,4096}$/.test(ticket)) return new Response(null, { status: 403 });
    const config = validate(await this.settings());
    let source: Source & { expires: number };
    try {
      const bytes = Buffer.from(ticket, 'base64url');
      const cipher = createDecipheriv('aes-256-gcm', Buffer.from(config.ticketKey, 'hex'), bytes.subarray(0, 12));
      cipher.setAAD(Buffer.from(session));
      cipher.setAuthTag(bytes.subarray(-16));
      source = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString());
    } catch { return new Response(null, { status: 403 }); }
    if (source.expires <= this.now()) return new Response(null, { status: 410 });
    return this.render(source, config);
  }

  async device(source: Source, shared = false) {
    const config = validate(await this.settings());
    return this.deviceAudio(source, config, shared);
  }

  // Only the server's fixed workout library gets a long-lived cache. Keep it separate from chat.
  async workoutClip(text: string) {
    return this.render({ text, pose: 'happy' }, validate(await this.settings()), true);
  }

  async utterance(source: Source) {
    const config = validate(await this.settings());
    return { response: await this.deviceAudio(source, config, true), cacheKey: this.cacheKey(source, config) };
  }

  async cachedUtterance(key: string) {
    const clip = await this.store.get<Cache>(key);
    if (!clip?.value.chunks || clip.value.expires <= this.now()) return new Response(null, { status: 410 });
    return this.cached(key, clip.value.chunks);
  }

  private async deviceAudio(source: Source, config: Settings, shared: boolean) {
    const response = await this.render(source, config);
    if (!shared || response.status !== 409) return response;
    // Another listener owns the reservation. Only read its cache, never start a second synthesis.
    const key = this.cacheKey(source, config);
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 300));
      const clip = await this.store.get<Cache>(key);
      if (clip?.value.chunks && clip.value.expires > this.now()) return this.cached(key, clip.value.chunks);
    }
    return response;
  }

  private cacheKey(source: Source, config: Settings) {
    return 'PCM#' + hash(JSON.stringify([spokenText(source.text), config.voiceId, config.model, voiceSettings(config, source.pose), 'pcm_16000']));
  }

  // The settings panel polls every three seconds. Cache only the numeric display limit;
  // actual reservations always use fresh settings and the current counter.
  async monthlyQuota() {
    const now = this.now();
    if (!this.displayLimit || this.displayLimit.expires <= now) {
      this.displayLimit = { limit: validate(await this.settings()).monthlyChars, expires: now + 60000 };
    }
    const { limit } = this.displayLimit;
    const usage = await this.store.get<Counter>(monthKey(now));
    return { limit, remaining: Math.max(0, limit - (usage?.value.count ?? 0)) };
  }

  async overBudget(source: Source) {
    const config = validate(await this.settings());
    const now = this.now();
    const [clip, usage] = await Promise.all([this.store.get<Cache>(this.cacheKey(source, config)),
      this.store.get<Counter>(monthKey(now))]);
    if (clip && clip.value.expires > now && clip.value.chunks) return false;
    return (usage?.value.count ?? 0) + Array.from(spokenText(source.text)).length > config.monthlyChars;
  }

  private async cached(key: string, count: number) {
    const chunks = await Promise.all(Array.from({ length: count }, (_, i) =>
      this.store.get<Uint8Array>(key + '#' + i)));
    if (chunks.some(c => !c)) return new Response(null, { status: 503 });
    const minute = Math.floor(this.now() / 60000);
    const rateKey = 'CACHE-RATE#' + minute;
    for (let attempt = 0; attempt < 8; attempt++) {
      const rate = await this.store.get<Counter>(rateKey);
      const delivered = rate?.value.count ?? 0;
      if (delivered >= cacheDeliveriesPerMinute) return new Response(null, { status: 429 });
      if (await this.store.commit([{ key: rateKey, revision: rate?.revision ?? null }],
        [row(rateKey, { count: delivered + 1 }, (minute + 2) * 60000)])) {
        return audio(Buffer.concat(chunks.map(c => c!.value)));
      }
    }
    return new Response(null, { status: 503 });
  }

  private async render(source: Source, config: Settings, fixed = false) {
    const text = spokenText(source.text);
    const count = Array.from(text).length;
    if (sensitive.test(source.text)) return new Response(null, { status: 403 });
    if (!count || Array.from(source.text).length > maxCharacters) return new Response(null, { status: 413 });
    const now = this.now();
    const voice = voiceSettings(config, source.pose);
    const key = (fixed ? 'WORKOUT#' : '') + this.cacheKey(source, config);
    const existing = await this.store.get<Cache>(key);
    if (existing && existing.value.expires > now) {
      if (!existing.value.chunks) return new Response(null, { status: 409 });
      return this.cached(key, existing.value.chunks);
    }

    const month = monthKey(now);
    const minute = Math.floor(now / 60000);
    const rateKey = 'RATE#' + minute;
    const [rate, usage] = await Promise.all([this.store.get<Counter>(rateKey), this.store.get<Counter>(month)]);
    const calls = rate?.value.count ?? 0;
    if (calls >= synthesisPerMinute) return new Response(null, { status: 429 });
    const total = (usage?.value.count ?? 0) + count;
    if (total > config.monthlyChars) return new Response(null, { status: 429, headers: { 'X-Talos-Monthly-Limit': '1' } });
    const conditions = [{ key, revision: existing?.revision ?? null }, { key: month, revision: usage?.revision ?? null },
      { key: rateKey, revision: rate?.revision ?? null }];
    // Reserve before calling the provider. A timeout may have been billed.
    if (!await this.store.commit(conditions, [row(key, { expires: now + 30000, chunks: 0 }, now + 30000),
      row(rateKey, { count: calls + 1 }, (minute + 2) * 60000),
      row(month, { count: total }, now + 62 * cacheMs)])) return new Response(null, { status: 409 });
    const bytes = await this.generate(config, text, voice);
    if (!bytes.length || bytes.length % 2 || bytes.length > maxAudio) throw new Error('Invalid PCM');
    const expires = this.now() + (fixed ? 365 * cacheMs : cacheMs);
    const chunks = Math.ceil(bytes.length / chunkSize);
    const writes = [row(key, { expires, chunks }, expires)];
    const guards: { key: string; revision: number | null }[] = [{ key, revision: (existing?.revision ?? 0) + 1 }];
    for (let i = 0; i < chunks; i++) {
      const part = key + '#' + i;
      const old = await this.store.get(part);
      guards.push({ key: part, revision: old?.revision ?? null });
      writes.push(row(part, bytes.slice(i * chunkSize, (i + 1) * chunkSize), expires));
    }
    if (!await this.store.commit(guards, writes)) return new Response(null, { status: 503 });
    return audio(bytes);
  }
}
