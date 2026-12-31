import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { MemoryBotStore } from '@gaasify/adapters/bot';
import { defaultBotConfig } from '@gaasify/contracts/bot';
import { Records } from '../../services/theia/src/history.js';
import { TalosApi, deviceRecord } from '../../services/talos/src/api.js';
import { Playback, prefix, validState } from '../../services/talos/src/protocol.js';
import { Polling } from '../../services/talos/src/polling.js';
import { DeviceClient } from '../../services/talos/src/client.js';
import { NOW } from '../helpers.js';

async function setup() {
  let now = NOW;
  const devices = new MemoryBotStore();
  const data = new MemoryBotStore();
  const token = randomBytes(8).toString('hex') + '.' + randomBytes(32).toString('hex');
  const registration = deviceRecord(token);
  await devices.commit([], [registration]);
  await data.commit([], [{ key: 'CONFIG', value: defaultBotConfig(now) }]);
  const api = new TalosApi(devices, new Records(data, () => now), () => now);
  const request = (body?: unknown, auth = token, scheme = 'https') => api.handle(new Request(
    scheme + '://talos.example.invalid' + prefix + (body === undefined ? 'state' : 'events'), {
      method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  return { devices, data, token, registration, request, advance: (ms: number) => { now += ms; } };
}

test('health data and session cookies cannot authorize Talos, and revoked devices are denied', async () => {
  const { request, devices, registration, token } = await setup();
  assert.equal((await request(undefined, '', 'http')).status, 403);
  assert.equal((await request(undefined, '')).status, 401);
  assert.equal((await request(undefined, token.slice(0, 17) + randomBytes(32).toString('hex'))).status, 401);
  assert.equal((await request()).status, 200);
  await devices.commit([{ key: registration.key, revision: 1 }], [], [registration.key]);
  assert.equal((await request()).status, 401);
  assert.equal((await request({ type: 'touch', eventId: randomUUID() })).status, 401);
});

test('touch and heartbeat are idempotent, and polling cannot replay an expired instruction', async () => {
  const { request, data, devices, advance, token } = await setup();
  const first = await (await request()).json();
  assert.equal(first.pose, 'idle');
  assert.ok(validState(first));
  const touch = { eventId: randomUUID(), type: 'touch' };
  assert.equal((await request(touch)).status, 202);
  const state = await (await request()).json();
  assert.equal(state.revision, first.revision + 1);
  assert.equal(state.reaction.pose, 'happy');
  assert.equal(state.speech.id, touch.eventId);
  assert.equal(state.speech.text, 'おおっ、撫でてくれるのか！ ふふん、我はうれしいぞ！');
  const playback = new Playback();
  assert.ok(playback.apply(state, NOW)?.speech);
  assert.equal(playback.apply(state, NOW), undefined);
  playback.offline();
  assert.equal(playback.apply(state, NOW)?.reaction, null);
  assert.equal(new Playback().apply(state, state.speech.expiresAt)?.speech, null);
  assert.deepEqual(await (await request(touch)).json(), { duplicate: true });
  assert.equal((await request({ ...touch, type: 'heartbeat' })).status, 409);
  for (let i = 0; i < 2; i++) assert.equal((await request({ eventId: randomUUID(), type: 'heartbeat' })).status, 202);
  assert.equal((await devices.query('EVENT#')).length, 3);
  assert.equal(JSON.stringify(await devices.query('')).includes(token), false);
  advance(8000);
  const expired = await (await request()).json();
  assert.equal(expired.reaction, null);
  assert.equal(expired.speech, null);
  assert.equal(expired.revision, state.revision);
  await data.commit([], [{ key: 'MEALREPORT#day#2026-12-27', value: {
    state: 'done', period: 'day', start: '2026-12-27', end: '2026-12-27', outcome: 'penalty', score: 60, message: 'private',
  } }]);
  advance(60000);
  const updated = await (await request()).json();
  assert.equal(updated.pose, 'review');
  assert.equal(JSON.stringify(updated).includes('private'), false);
});

test('Talos rejects arbitrary actions, invalid event IDs and oversized payloads, and limits each device', async () => {
  const { request, advance } = await setup();
  const event = { eventId: randomUUID(), type: 'touch' };
  for (const invalid of [{ ...event, type: 'clear' }, { ...event, eventId: 'bad' }, { ...event, pose: 'sleep' },
    { ...event, payload: 'x'.repeat(512) }]) assert.equal((await request(invalid)).status, 400);
  for (let i = 0; i < 56; i++) assert.equal((await request()).status, 200);
  assert.equal((await request()).status, 429);
  advance(60000);
  assert.equal((await request()).status, 200);
});

test('the client returns to idle on failure and reconnects without replaying instructions', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { request } = await setup();
  const poses: string[] = [];
  let fail = true;
  const client = new DeviceClient({ offline() { poses.push('offline'); }, apply(state) { poses.push(state.pose); } },
    async (_url, init) => {
      if (fail) throw new Error('offline');
      return request(init?.body ? JSON.parse(String(init.body)) : undefined);
    });
  client.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(poses, ['offline']);
  fail = false;
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  client.stop();
  assert.deepEqual(poses, ['offline', 'idle']);
});

test('backoff uses bounded jitter, resets on recovery and preserves the full rate-limit delay', () => {
  const polling = new Polling();
  for (const ceiling of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    assert.equal(polling.failure(false, 0), ceiling / 2);
  }
  assert.equal(polling.failure(false, 0.5), 45000);
  assert.equal(polling.failure(true, 0), 60000);
  assert.equal(polling.success(0, true), 10000);
  assert.equal(polling.failure(false, 0.5), 750);
});

test('silent polling, immediate touch and listening use one state request per interval without heartbeats', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const { request, devices, token } = await setup();
  const calls: string[] = [];
  const client = new DeviceClient({ apply() {}, offline() {} }, async (_url, init) => {
    calls.push(init!.method!);
    return request(init?.body ? JSON.parse(String(init.body)) : undefined);
  });
  t.after(() => client.stop());
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
  client.start();
  await settle();
  await tick(59999);
  assert.deepEqual(calls, ['GET']);
  await tick(1);
  client.touch();
  await settle();
  assert.deepEqual(calls, ['GET', 'GET', 'POST', 'GET']);
  for (let i = 0; i < 5; i++) await tick(2000);
  assert.equal(calls.length, 9);
  await tick(10000);
  assert.equal(calls.length, 9);
  client.setVoice(true);
  await settle();
  await tick(9999);
  assert.equal(calls.length, 10);
  await tick(1);
  assert.equal(calls.length, 11);
  assert.equal((await devices.query('HEARTBEAT#')).length, 0);
  assert.equal((await devices.query('EVENT#')).length, 1);
  assert.equal((await devices.get<{ lastStateAt: number }>('RATE#' + token.slice(0, 16)))?.value.lastStateAt, NOW);
});

test('offline invalidates the previous listen ID, suppresses duplicate and expired announcements and honors 429', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const { request } = await setup();
  const state = await (await request()).json();
  const received: string[] = [];
  const connections: string[] = [];
  const cue = { id: randomUUID(), pose: 'happy', text: 'おおっ！', expiresAt: NOW + 20000 };
  let status = 200;
  const client = new DeviceClient({ apply() {}, offline() {}, utterance(value) { received.push(value.id); } },
    async (_url, init) => {
      connections.push(new Headers(init?.headers).get('X-Talos-Voice')!);
      return Response.json({ ...state, serverTime: Date.now(), museSpeech: cue }, { status });
    });
  t.after(() => client.stop());
  const settle = () => new Promise(resolve => setImmediate(resolve));
  client.setVoice(true);
  await settle();
  t.mock.timers.tick(2000);
  await settle();
  assert.deepEqual(received, [cue.id]);
  client.networkLost();
  await settle();
  assert.notEqual(connections[1], connections[2]);
  assert.deepEqual(received, [cue.id]);
  cue.id = randomUUID();
  cue.expiresAt = Date.now();
  client.refresh();
  await settle();
  assert.equal(received.length, 1);
  status = 429;
  client.refresh();
  await settle();
  client.touch();
  t.mock.timers.tick(59999);
  await settle();
  assert.equal(connections.length, 5);
  status = 200;
  t.mock.timers.tick(1);
  await settle();
  assert.equal(connections.length, 6);
  assert.notEqual(connections[4], connections[5]);
  assert.equal(received.length, 1);
});

test('a notification arriving during a conversation waits for the next poll and is never replayed after expiry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const { request } = await setup();
  const state = await (await request()).json();
  const cue = { id: randomUUID(), pose: 'happy', text: 'おおっ！', expiresAt: NOW + 20000 };
  const played: string[] = [];
  const device = new DeviceClient({ apply() {}, offline() {}, utterance(item) { played.push(item.id); } },
    async () => Response.json({ ...state, serverTime: Date.now(), museSpeech: cue }));
  t.after(() => device.stop());
  const settle = () => new Promise(resolve => setImmediate(resolve));
  device.setTalking(true);
  device.setVoice(true);
  await settle();
  assert.deepEqual(played, []);
  device.setTalking(false);
  await settle();
  assert.deepEqual(played, [cue.id]);
  device.setTalking(true);
  cue.id = randomUUID();
  t.mock.timers.tick(20000);
  await settle();
  device.setTalking(false);
  await settle();
  assert.equal(played.length, 1);
});

test('a resumed Theia screen keeps the last touch ID without losing the current pose', async () => {
  const playback = new Playback();
  const event = { id: randomUUID(), expiresAt: NOW + 8000 };
  const state = { revision: 1, serverTime: NOW, pose: 'idle', reaction: { ...event, pose: 'happy' },
    speech: { ...event, text: 'こら！' }, animation: { blink: true, breathe: true, talk: true, speed: 1, frequency: 1 } };
  const receive = () => new Promise<NonNullable<ReturnType<Playback['apply']>>>(resolve => {
    const client = new DeviceClient({ offline() {}, apply(value) { client.stop(); resolve(value); } },
      async () => Response.json(state), playback);
    client.start();
  });
  assert.equal((await receive()).speech?.id, event.id);
  const resumed = await receive();
  assert.equal(resumed.pose, 'idle');
  assert.equal(resumed.speech, null);
  assert.equal(resumed.reaction, null);
});

test('firmware summaries are optional and exclude private quests and non-quest items', async () => {
  const { devices, token, data, advance, request } = await setup();
  const records = new Records(data, () => NOW);
  const api = new TalosApi(devices, records, () => NOW);
  for (const [title, visibility, kind] of [['read', 'public', 'quest'], ['hidden', 'private', 'quest'], ['goal', 'public', 'goal']] as const) {
    const { epoch, revision } = await records.quests.read();
    await records.quests.change({ epoch, revision, action: 'save', origin: 'manual',
      operation: randomBytes(16).toString('hex'), id: null, schemaVersion: '2.0',
      draft: { title, visibility, kind, parentId: null, due: null, repeat: 'none', xp: 10, description: '', phase: 'todo' } });
  }
  const get = (auth: string) => api.handle(new Request('https://talos.example.invalid' + prefix + 'state',
    { headers: { Authorization: 'Bearer ' + auth, 'X-Talos-Dashboard': '1' } }));
  assert.equal((await get('invalid')).status, 401);
  const first = await (await get(token)).json();
  assert.deepEqual(first.dashboard, { points: null, quests: 1, title: 'read' });
  assert.equal(JSON.stringify(first).includes('hidden'), false);
  assert.equal((await (await get(token)).json()).dashboard, undefined);
  advance(60001);
  assert.equal((await (await request()).json()).dashboard, undefined);
});
