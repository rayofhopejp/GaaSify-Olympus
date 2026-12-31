import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { MemoryBotStore, OpenAIMailClassifier } from '@gaasify/adapters/bot';
import { WorkoutClock, cheers, defaults, fixedSeconds } from '@gaasify/contracts/workout';
import { personaVersion } from '@gaasify/contracts/persona';
import { MailBot } from '../../services/bot/src/core.js';
import { Records } from '../../services/theia/src/history.js';
import { TheiaApi } from '../../services/theia/src/api.js';
import { TalosApi } from '../../services/talos/src/api.js';
import { Conversation } from '../../services/talos/src/conversation.js';
import { encodeWav } from '../../services/talos/src/wav.js';
import { MuseApi } from '../../services/theia/src/muse.js';
import { mockSpeech } from '../../scripts/mock-speech.js';
import { NOW } from '../helpers.js';

test('workout clock counts active time, prioritizes context and fades out fixed cheers', () => {
  const clock = new WorkoutClock(defaults, () => 0.5);
  clock.resume(0);
  assert.equal(clock.tick(4999), undefined);
  assert.equal(clock.tick(5000)?.kind, 'fixed');
  assert.equal(clock.tick(10000)?.kind, 'fixed');
  assert.equal(clock.tick(16000)?.kind, 'fixed');
  clock.pause(20100);
  clock.pause(30000);
  assert.equal(clock.pauses, 1);
  assert.equal(clock.tick(90000), undefined);
  clock.resume(100000);
  assert.equal(clock.seconds(109899), 29);
  assert.equal(clock.tick(109900)?.kind, 'fixed');
  clock.stop(120000);
  clock.resume(130000);
  assert.equal(clock.seconds(200000), 40);
  const long = new WorkoutClock(defaults, () => 0.5);
  long.resume(0);
  let last = -1;
  const moments: number[] = [];
  const contexts: number[] = [];
  for (let second = 1; second <= 3600; second++) {
    const cue = long.tick(second * 1000);
    if (cue?.kind === 'fixed') {
      assert.notEqual(cue.index, last);
      last = cue.index;
      moments.push(second);
    }
    if (cue?.kind === 'context') contexts.push(second);
  }
  assert.deepEqual(moments.slice(0, 4), [5, 10, 16, 22]);
  const stable = moments.filter(time => time > 300 && time < 540);
  assert.ok(stable.length > 2 && stable.every((time, i) => i === 0 || time - stable[i - 1]! === 30));
  assert.ok(moments.every(time => time < 1800));
  assert.deepEqual(contexts, Array.from({ length: 13 }, (_, i) => (i + 1) * 270));
  const quiet = new WorkoutClock({ ...defaults, fixed: false, interval: 120 });
  quiet.resume(0);
  assert.equal(quiet.tick(15000), undefined);
  assert.deepEqual(quiet.tick(120000), { kind: 'context', seconds: 120 });
});

test('fixed cheers vary in timing and order without changing generated coaching frequency', () => {
  assert.deepEqual([0, 0.5, 0.99].map(r => fixedSeconds(0, 5, r)), [4, 5, 6]);
  assert.deepEqual([0, 0.5, 0.99].map(r => fixedSeconds(300, 5, r)), [24, 30, 36]);
  assert.equal(fixedSeconds(900, 5, 0.5), 30);
  const clock = new WorkoutClock(defaults, () => 0);
  clock.resume(0);
  const order: number[] = [];
  const contexts: number[] = [];
  for (let second = 1; second <= 1800; second++) {
    const cue = clock.tick(second * 1000);
    if (cue?.kind === 'fixed') order.push(cue.index);
    if (cue?.kind === 'context') contexts.push(second);
  }
  assert.equal(new Set(order.slice(0, cheers.length)).size, cheers.length);
  assert.ok(order.every((index, i) => index !== order[i - 1]));
  assert.deepEqual(contexts, [270, 540, 810, 1080, 1350, 1620]);
});

async function setup() {
  const store = new MemoryBotStore();
  const auth = new MemoryBotStore();
  const devices = new MemoryBotStore();
  let time = NOW;
  const now = () => time;
  const bot = new MailBot(store, { now });
  await bot.initialize();
  await bot.command('owner', 'owner', 'on', { action: 'ai', enabled: true });
  const requests: { messages: [{ content: string }, { content: { text: string; image_url: { url: string } }[] }] }[] = [];
  const ai = new OpenAIMailClassifier('mock', async (_, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const reply = { expression: 'happy', reply: 'ふふん！ おぬしの一歩、我はうれしいぞ！' };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] });
  });
  const records = new Records(store, now, {
    chat: input => ai.chat(input), chatMicros: input => ai.chatMicros(input), coach: input => ai.coach(input),
    workoutEstimate: {
      estimateMicros: () => 1000,
      async exercise(input) {
        assert.match(input.text, /実働時間：60分/);
        return { result: { minutes: 30, mets: 6.5, summary: '坂道', message: '坂道を歩いたのだな！', score: 20 },
          inputTokens: 1, outputTokens: 1 };
      },
    },
  });
  const speech = mockSpeech();
  const muse = new MuseApi(records, new MemoryBotStore(), now, speech);
  const talk = new Conversation(auth, records, async () => '坂道を歩いた', now, speech, devices);
  const talos = new TalosApi(auth, records, now, speech, undefined, talk, muse.talos);
  const origin = 'https://example.invalid';
  const api = new TheiaApi(records, auth, { async verify(p) { return p === 'owner' ? 'theia' : 'family'; } }, origin, now, speech, devices, talos, muse);
  async function login(password: string) {
    const headers = { 'X-Theia': '1', 'Content-Type': 'application/json', origin };
    const response = await api.handle(new Request(origin + '/api/login', { headers, method: 'POST', body: JSON.stringify({ password }) }));
    const session = { ...headers, cookie: response.headers.get('set-cookie')!, 'X-CSRF-Token': (await response.json()).csrf };
    return (path: string, data?: unknown, extra = {}) => api.handle(new Request(origin + '/api/' + path, {
      headers: { ...session, ...extra }, ...(data ? { method: 'POST', body: data instanceof Uint8Array ? new Uint8Array(data) : JSON.stringify(data) } : {}),
    }));
  }
  return { store, devices, requests, owner: await login('owner'), family: await login('family'), advance: (ms: number) => { time += ms; } };
}
const facts = { activity: 'エアロバイク', seconds: 270, pauses: 1, loops: 2, previous: [], final: false };

test('workout intensity uses measured pace for walking and AI for more complex notes without recording', async () => {
  const t = await setup();
  const input = { activity: '散歩', title: '散歩', minutes: 60, note: '５kmくらいあるいた！' };
  const estimate = async (data: typeof input) => (await t.owner('workout/intensity', data)).json();
  assert.equal((await t.family('workout/intensity', input)).status, 403);
  assert.equal((await t.owner('workout/intensity', { ...input, minutes: 0 })).status, 400);
  assert.equal((await estimate(input)).mets, 3.8);
  assert.equal((await estimate({ ...input, minutes: 50 })).mets, 4.8);
  assert.equal((await estimate({ ...input, note: '' })).mets, 3);
  assert.equal((await t.store.query('BUDGET#')).length, 0);
  assert.equal((await estimate({ ...input, note: '5kmの坂道を歩いた' })).mets, 6.5);
  assert.equal((await t.store.get<{ calls: number }>('BUDGET#2026-12'))?.value.calls, 1);
  assert.equal((await t.store.query('EXERCISE#')).length, 0);
});

test('workout coaching uses only validated facts and one temporary image, without writing memories or records', async () => {
  const t = await setup();
  const image = 'data:image/jpeg;base64,' + (await sharp({ create: { width: 800, height: 640, channels: 3, background: '#eee' } })
    .withMetadata().jpeg().toBuffer()).toString('base64');
  assert.equal((await t.family('workout/coach', facts)).status, 403);
  assert.equal((await t.owner('workout/coach', { ...facts, image, final: true })).status, 400);
  assert.equal((await t.owner('workout/coach', { ...facts, image: 'https://example.invalid' })).status, 400);
  assert.equal((await t.owner('workout/coach', { ...facts, arbitrary: 'x' })).status, 400);
  const response = await t.owner('workout/coach?voice=on', { ...facts, image });
  assert.equal(response.status, 200);
  const { ticket, reply } = await response.json();
  assert.ok(ticket);
  const [system, user] = t.requests[0]!.messages;
  assert.match(system.content, /我はGaaSify/);
  assert.deepEqual(JSON.parse(user.content[0]!.text), facts);
  const data = user.content[1]!.image_url.url.split(',')[1]!;
  const info = await sharp(Buffer.from(data, 'base64')).metadata();
  assert.equal(info.width, 512);
  assert.equal(info.exif, undefined);
  assert.equal((await t.store.query('THEIACHAT')).length, 0);
  assert.equal((await t.store.query('EXERCISE#')).length, 0);
  assert.doesNotMatch(JSON.stringify(await t.store.query('')), /data:image/);
  assert.equal((await t.store.get<{ chatImages: number }>('BUDGET#2026-12'))?.value.chatImages, 1);
  assert.equal((await t.owner('workout/coach', { ...facts, previous: [reply] })).status, 503);
  assert.equal((await t.owner('workout/speech', { ticket })).status, 200);
  assert.equal((await t.owner('speech', { ticket })).status, 403);
  await t.owner('talos-utterances', { sleeping: true });
  assert.equal((await t.owner('workout/speech', { ticket })).status, 410);
  assert.equal((await t.owner('workout/coach', facts)).status, 410);
  assert.equal((await t.owner('workout/status').then(r => r.json())).sleeping, true);
});

test('a custom workout name is available to the coach only for the other activity', async () => {
  const t = await setup();
  const custom = { ...facts, activity: 'その他', custom: 'ジョギング' };
  assert.equal((await t.owner('workout/coach', { ...facts, custom: custom.custom })).status, 400);
  assert.equal((await t.owner('workout/coach', { ...custom, custom: ' '.repeat(2) })).status, 400);
  assert.equal((await t.owner('workout/coach', { ...custom, custom: 'あ'.repeat(61) })).status, 400);
  assert.equal((await t.owner('workout/coach', custom)).status, 200);
  assert.equal(JSON.parse(String(t.requests[0]!.messages[1].content)).custom, 'ジョギング');
});

test('only the fixed collection is pre-generated, with a separate cache and a sleep guard', async () => {
  const t = await setup();
  const headers = { 'X-Talos': '1', 'X-Talos-Prepare': '1', 'X-Talos-Persona': personaVersion };
  const clip = (n: number) => t.owner('talos/audio/workout-' + n, undefined, headers);
  for (let n = 0; n < cheers.length; n++) assert.equal((await clip(n)).status, 200);
  assert.equal((await clip(cheers.length)).status, 404);
  t.advance(2 * 86400000);
  assert.equal((await clip(0)).status, 200);
  await t.owner('talos-utterances', { sleeping: true });
  assert.equal((await clip(0)).status, 410);
});

test('memo transcription is isolated from chat and one owner confirmation records exercise once', async () => {
  const t = await setup();
  const headers = { 'X-Talos': '1', 'Content-Type': 'audio/wav', 'X-Talos-Session': randomUUID(), 'X-Talos-Turn': randomUUID() };
  const wav = encodeWav(new Int16Array(16000).fill(1000));
  const result = await t.owner('talos/conversation/memo', wav, headers);
  assert.deepEqual(await result.json(), { text: '坂道を歩いた' });
  assert.equal(t.requests.length, 0);
  assert.equal((await t.devices.get<number>('STT#2026-12'))?.value, 1);
  assert.equal((await t.store.query('THEIACHAT')).length, 0);
  assert.equal((await t.store.query('EXERCISE#')).length, 0);
  const input = { record: { schemaVersion: '2.0', operation: randomUUID(), id: '', revision: 0, epoch: 0, title: '散歩',
    note: '坂道を歩いた', category: 'exercise', currency: 'kcal', value: null, occurredAt: NOW - 1200000, excluded: null },
    explanation: '', exercise: { minutes: 20, mets: 3 } };
  for (let i = 0; i < 2; i++) assert.equal((await t.owner('records', input)).status, 200);
  const rows = await t.store.query<{ note: string; score: number; kcal: number }>('EXERCISE#');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.value.note, input.record.note);
  assert.equal(rows[0]!.value.kcal, 105);
  assert.equal(rows[0]!.value.score, 30);
});
