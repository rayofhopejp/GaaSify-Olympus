import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { lines, personaVersion } from '@gaasify/contracts/persona';
import { MemoryBotStore } from '@gaasify/adapters/bot';
import { MailBot } from '../../services/bot/src/core.js';
import { Records } from '../../services/theia/src/history.js';
import { TheiaApi } from '../../services/theia/src/api.js';
import { TalosApi, deviceRecord } from '../../services/talos/src/api.js';
import { Speech, elevenLabs } from '../../services/speech/src/tts.js';
import { MuseSpeech } from '../../services/talos/src/muse-speech.js';
import { Announcements } from '../../services/speech/src/announcements.js';
import { NOW } from '../helpers.js';

const settings = () => ({
  apiKey: 'mock', ticketKey: randomBytes(32).toString('hex'), voiceId: 'voice', model: 'eleven_flash_v2_5' as const,
  monthlyChars: 500,
});
const phrase = { text: 'ふふん。やるじゃないか！', pose: 'happy' as const };

test('ElevenLabs receives only the line and selected synthesis parameters', async () => {
  const config = settings();
  const bytes = await elevenLabs(config, phrase.text, { stability: 0.5, similarity_boost: 0.75, style: 0.2, speed: 1,
    use_speaker_boost: true }, async (url, init) => {
    assert.equal(String(url), 'https://api.elevenlabs.io/v1/text-to-speech/voice?output_format=pcm_16000');
    assert.equal(new Headers(init?.headers).get('xi-api-key'), 'mock');
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(Object.keys(body), ['text', 'model_id', 'voice_settings']);
    assert.equal(body.text, phrase.text);
    assert.equal(body.model_id, config.model);
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'audio/pcm' } });
  });
  assert.equal(bytes.length, 2);
});

test('Theia and Talos share the spoken pronunciation of GaaSify and charge only the submitted text', async () => {
  const source = { ...phrase, text: 'GaaSifyちゃん、GaaSify Theiaへようこそ！' };
  const spoken = 'ガーシファイちゃん、ガーシファイ Theiaへようこそ！';
  const config = { ...settings(), monthlyChars: Array.from(spoken).length };
  const requests: string[] = [];
  const service = new Speech(new MemoryBotStore(), async () => config, (settings, text, voice) =>
    elevenLabs(settings, text, voice, async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'audio/pcm' } });
    }), () => NOW);
  assert.equal(await service.overBudget(source), false);
  const ticket = await service.ticket('chat', source);
  assert.ok(ticket);
  assert.equal((await service.chat('chat', ticket)).status, 200);
  assert.equal((await service.utterance(source)).response.status, 200);
  assert.equal((await service.device({ ...source, text: spoken })).status, 200);
  assert.deepEqual(requests, [spoken]);
  assert.equal((await service.monthlyQuota()).remaining, 0);
  assert.equal(source.text, 'GaaSifyちゃん、GaaSify Theiaへようこそ！');
  assert.equal((await service.device({ ...source, text: 'GaaSify'.repeat(43) })).status, 413);
});

test('Eleven v4 sends only stability and similarity and uses a separate cache from Flash', async () => {
  const config: import('../../services/speech/src/tts.js').Settings = { ...settings(), style: 0.4, speed: 1.1, speakerBoost: true };
  const store = new MemoryBotStore();
  const requests: { model_id: string; voice_settings: unknown }[] = [];
  const service = new Speech(store, async () => config, (settings, text, voice) => elevenLabs(settings, text, voice,
    async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'audio/pcm' } });
    }), () => NOW);
  await service.device(phrase);
  config.model = 'eleven_v4';
  const ticket = await service.ticket('chat', phrase);
  assert.ok(ticket);
  assert.equal((await service.chat('chat', ticket)).status, 200);
  assert.equal((await service.device(phrase)).status, 200);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.model_id, 'eleven_flash_v2_5');
  assert.equal(requests[1]!.model_id, 'eleven_v4');
  assert.deepEqual(requests[1]!.voice_settings, { stability: 0.35, similarity_boost: 0.75 });
});

test('PCM is shared across clients, split into bounded items, and regenerated only after expiry or configuration changes', async () => {
  let now = NOW;
  const store = new MemoryBotStore();
  const config = settings();
  let calls = 0;
  const bytes = new Uint8Array(530000).fill(42);
  const service = new Speech(store, async () => config, async () => { calls++; return bytes; }, () => now);
  const ticket = await service.ticket('one', phrase);
  assert.ok(ticket);
  assert.equal((await service.chat('two', ticket)).status, 403);
  const changed = ticket[30] === 'X' ? 'Y' : 'X';
  assert.equal((await service.chat('one', ticket.slice(0, 30) + changed + ticket.slice(31))).status, 403);
  assert.equal((await service.chat('one', ticket)).status, 200);
  const replay = await service.device(phrase);
  assert.deepEqual(new Uint8Array(await replay.arrayBuffer()), bytes);
  assert.equal(calls, 1);
  assert.equal((await store.query('PCM#')).length, 4);
  config.voiceId = 'newVoice';
  await service.device(phrase);
  assert.equal(calls, 2);
  now += 600000;
  assert.equal((await service.chat('one', ticket)).status, 410);
  now += 86400000;
  await service.device(phrase);
  assert.equal(calls, 3);
});

test('concurrent requests reserve once, failed calls keep their quota, and the monthly cap resets in UTC', async () => {
  let now = NOW;
  const config = { ...settings(), monthlyChars: 1 };
  let calls = 0;
  const service = new Speech(new MemoryBotStore(), async () => config, async () => {
    calls++;
    throw new Error('provider failure');
  }, () => now);
  const results = await Promise.allSettled([service.device({ ...phrase, text: '一' }), service.device({ ...phrase, text: '一' })]);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert.equal(calls, 1);
  assert.equal((await service.device({ ...phrase, text: '二' })).status, 429);
  assert.equal((await service.device({ ...phrase, text: '長'.repeat(301) })).status, 413);
  now += 32 * 86400000;
  await assert.rejects(service.device({ ...phrase, text: '一' }));
  assert.equal(calls, 2);
});

test('Theia only issues speech for authenticated replies when opted in, never for the user input or ledger', async () => {
  const store = new MemoryBotStore();
  const bot = new MailBot(store, { now: () => NOW });
  await bot.initialize();
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  let answerText = phrase.text;
  const records = new Records(store, () => NOW, { chatMicros: () => 1, async chat() {
    return { result: { reply: answerText, expression: 'happy', profile: '', summary: '', forget: [], lookup: '' },
      inputTokens: 1, outputTokens: 1 };
  } });
  const config = settings();
  let calls = 0;
  let secretReads = 0;
  const service = new Speech(new MemoryBotStore(), async () => { secretReads++; return config; }, async (_, text) => {
    calls++;
    assert.equal(text, phrase.text);
    return new Uint8Array([0, 1]);
  });
  const origin = 'https://theia.example.invalid';
  const api = new TheiaApi(records, new MemoryBotStore(), { async verify() { return 'theia'; } }, origin, Date.now, service);
  let cookie = '', csrf = '';
  const post = (path: string, body: unknown) => api.handle(new Request(origin + '/api/' + path, {
    method: 'POST', headers: { cookie, origin, 'X-Theia': '1', 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
  assert.equal((await post('speech', { text: 'arbitrary' })).status, 401);
  const login = await post('login', { password: 'test' });
  cookie = login.headers.get('set-cookie')!;
  csrf = (await login.json()).csrf;
  const input = { version: '0:0', question: 'private', start: '2026-12-27', end: '2026-12-27', period: 'day' };
  const silent = await (await post('chat', input)).json();
  assert.equal(silent.answer.ticket, undefined);
  assert.equal(calls, 0);
  assert.equal(secretReads, 0);
  const result = await (await post('chat', { ...input, version: silent.version, voice: true })).json();
  assert.equal(result.answer.reply, phrase.text);
  assert.ok(result.answer.ticket);
  assert.equal(calls, 0);
  const ticket = result.answer.ticket;
  assert.equal((await post('speech', { ticket, text: 'arbitrary' })).status, 403);
  const csrfBefore = csrf;
  csrf = '';
  assert.equal((await post('speech', { ticket })).status, 403);
  csrf = csrfBefore;
  assert.equal((await post('speech', { ticket })).status, 200);
  assert.equal(calls, 1);
  answerText = '長'.repeat(301);
  const long = await (await post('chat', { ...input, version: result.version, voice: true })).json();
  assert.match(long.answer.speechNotice, /300文字/);
  assert.equal(long.answer.ticket, undefined);
  assert.equal(calls, 1);
  await post('logout', {});
  assert.equal((await post('speech', { ticket })).status, 401);
});

test('offline clips require a matching persona when requested and are charged only once per line', async () => {
  const devices = new MemoryBotStore();
  const token = randomBytes(8).toString('hex') + '.' + randomBytes(32).toString('hex');
  await devices.commit([], [deviceRecord(token)]);
  const calls: string[] = [];
  const speech = new Speech(new MemoryBotStore(), async () => ({ ...settings(), model: 'eleven_v4', monthlyChars: 10000 }),
    async (_, text) => { calls.push(text); return new Uint8Array([1, 2]); });
  const api = new TalosApi(devices, new Records(new MemoryBotStore()), Date.now, speech);
  const prepare = (name: string, version: string) => api.handle(new Request('https://fixture.invalid/api/v1/talos/audio/' + name, {
    headers: { Authorization: 'Bearer ' + token, 'X-Talos-Prepare': '1', 'X-Talos-Persona': version },
  }));
  assert.equal((await prepare('startup', 'persona-v1')).status, 409);
  assert.deepEqual(calls, []);
  for (const name of ['startup', 'error', 'reconnect']) {
    const response = await prepare(name, personaVersion);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Talos-Persona'), personaVersion);
    assert.equal((await prepare(name, personaVersion)).status, 200);
  }
  assert.deepEqual(calls, [lines.startup.replaceAll('GaaSify', 'ガーシファイ'), lines.error, lines.reconnect]);
});

test('Only delivered Discord lines reach Talos, including after offline periods, with no replay after completion', async () => {
  let now = NOW;
  const clock = { now: () => now };
  const announcements = new Announcements(new MemoryBotStore(), clock.now);
  const store = new MemoryBotStore();
  const bot = new MailBot(store, clock, 'fixture', announcements);
  await bot.initialize();
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  const devices = new MemoryBotStore();
  const token = randomBytes(8).toString('hex') + '.' + randomBytes(32).toString('hex');
  await devices.commit([], [deviceRecord(token)]);
  const config = settings();
  const calls: string[] = [];
  const speech = new Speech(new MemoryBotStore(), async () => config, async (_, text) => {
    calls.push(text);
    return new Uint8Array([1, 2]);
  });
  const api = new TalosApi(devices, new Records(store, clock.now), clock.now, speech, announcements, undefined, new MuseSpeech(new MemoryBotStore(), store, clock.now, speech));
  let connection = '';
  const get = (path = 'state') => api.handle(new Request('https://fixture.invalid/api/v1/talos/' + path, {
    headers: { Authorization: 'Bearer ' + token, 'X-Talos-Voice': connection },
  }));
  const send = async (fail = false) => {
    const notice = bot.exerciseNotice('金額や個人情報\n' + phrase.text, await bot.config(), { score: 40, text: phrase.text });
    await store.commit([], [notice]);
    await bot.flush({ async send() { if (fail) throw new Error('Discord unavailable'); } });
  };
  await send();
  assert.equal((await get('audio/startup')).status, 410);
  assert.deepEqual(calls, []);
  now += 599000;
  connection = 'a'.repeat(32);
  const cue = (await (await get()).json()).museSpeech;
  assert.equal(cue.pose, 'happy');
  assert.equal(cue.text, phrase.text);
  assert.deepEqual(calls, []);
  assert.equal((await get('audio/' + randomUUID())).status, 410);
  assert.equal((await get('audio/' + cue.id)).status, 200);
  assert.equal((await get('audio/' + cue.id)).status, 410);
  assert.deepEqual(calls, [phrase.text]);
  const receipt = await api.handle(new Request('https://fixture.invalid/api/v1/talos/events', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'X-Talos-Voice': connection, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'spoke', eventId: cue.id }),
  }));
  assert.equal(receipt.status, 202);
  assert.equal((await (await get()).json()).museSpeech, undefined);
  await send();
  connection = 'b'.repeat(32);
  const muted = (await (await get()).json()).museSpeech;
  connection = 'off';
  await get();
  assert.equal((await get('audio/' + muted.id)).status, 410);
  connection = 'c'.repeat(32);
  assert.equal((await (await get()).json()).museSpeech.id, muted.id);
  assert.equal((await get('audio/' + muted.id)).status, 200);
  assert.deepEqual(calls, [phrase.text]);
  connection = 'off';
  await get();
  await send();
  now += 600000;
  connection = 'd'.repeat(32);
  assert.equal((await (await get()).json()).museSpeech, undefined);
  assert.deepEqual(calls, [phrase.text]);
  await send(true);
  assert.equal((await (await get()).json()).museSpeech, undefined);
});

test('Speech separates provider reservations and cached deliveries, even when the provider limit is full', async () => {
  let calls = 0;
  const config = settings();
  const store = new MemoryBotStore();
  const service = new Speech(store, async () => config, async () => {
    calls++;
    return new Uint8Array([0, 0]);
  }, () => NOW);
  assert.equal(await service.ticket('one', { ...phrase, text: 'me@example.invalid' }), undefined);
  assert.equal((await service.device({ ...phrase, text: '電話 012-3456-7890' })).status, 403);
  const first = await service.utterance(phrase);
  assert.equal(first.response.status, 200);
  for (let i = 0; i < 11; i++) assert.equal((await service.device({ ...phrase, text: '台詞' + i })).status, 200);
  assert.equal((await service.device({ ...phrase, text: '未合成' })).status, 429);
  for (let i = 0; i < 119; i++) assert.equal((await service.device(phrase)).status, 200);
  assert.equal((await service.cachedUtterance(first.cacheKey)).status, 200);
  assert.equal((await service.device(phrase)).status, 429);
  assert.equal(calls, 12);
  assert.equal((await store.query<{ count: number }>('RATE#'))[0]?.value.count, 12);
  assert.equal((await store.query<{ count: number }>('CACHE-RATE#'))[0]?.value.count, 120);
});

test('the 25-second voice lease is independent of offline Apollo delivery and its 600-second deadline', async () => {
  let now = NOW;
  const queue = new Announcements(new MemoryBotStore(), () => now);
  const id = randomUUID();
  await queue.listen('device', 'first');
  await queue.publish(id, phrase);
  now += 25000;
  assert.equal(await queue.connected('device', 'first'), false);
  await queue.listen('device', 'second');
  assert.equal(await queue.connected('device', 'first'), false);
  assert.equal(await queue.connected('device', 'second'), true);
  const batch = await queue.incoming();
  assert.equal(batch?.lines[0]?.id, id);
  assert.equal(batch?.lines[0]?.expiresAt, NOW + 600000);
  const { store, conditions, writes, deletes } = batch!.change;
  assert.equal(await store.commit(conditions, writes, deletes), true);
  await queue.publish(id, phrase);
  await queue.publish(randomUUID(), { ...phrase, text: 'あ'.repeat(301) });
  assert.equal(await queue.incoming(), undefined);
  await queue.publish(randomUUID(), phrase);
  assert.equal(await store.commit(conditions, writes, deletes), false);
  assert.equal((await queue.incoming())?.lines.length, 1);
  now += 600000;
  assert.deepEqual((await queue.incoming())?.lines, []);
});
