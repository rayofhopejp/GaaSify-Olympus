import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { MemoryBotStore } from '@gaasify/adapters/bot';
import { lines } from '@gaasify/contracts/persona';
import { defaultBotConfig } from '@gaasify/contracts/bot';
import { Speech } from '../../services/speech/src/tts.js';
import { Announcements } from '../../services/speech/src/announcements.js';
import { TalosApi, deviceRecord } from '../../services/talos/src/api.js';
import { prefix, validState } from '../../services/talos/src/protocol.js';
import { defaults } from '../../services/talos/src/muse-lines.js';
import { MuseApi } from '../../services/theia/src/muse.js';
import { Records } from '../../services/theia/src/history.js';
import { TheiaApi } from '../../services/theia/src/api.js';

const origin = 'https://theia.example.invalid';
const text = 'ふふん！ 試練を成し遂げたか。よくやったぞ、おぬし！';
const proposal = () => ({ clientSpeechId: randomUUID(), kind: 'blessing', text });
async function setup(start = '2026-12-29T03:00:00Z', monthlyChars = 10000) {
  let time = Date.parse(start);
  const now = () => time;
  const ledger = new MemoryBotStore();
  const integration = new MemoryBotStore();
  const devices = new MemoryBotStore();
  const auth = new MemoryBotStore();
  const tts = new MemoryBotStore();
  const records = new Records(ledger, now);
  await ledger.commit([], [{ key: 'CONFIG', value: defaultBotConfig(now()) }]);
  const voices: string[] = [];
  const speech = new Speech(tts, async () => ({ apiKey: 'mock', ticketKey: randomBytes(32).toString('hex'),
    voiceId: 'mock', model: 'eleven_v4', monthlyChars }), async (_, value) => {
    voices.push(value);
    return new Uint8Array(1024);
  }, now);
  const muse = new MuseApi(records, integration, now, speech);
  const api = new TheiaApi(records, auth, { async verify(p) { return p === 'owner' ? 'theia' : 'family'; } },
    origin, now, speech, devices, undefined, muse);
  const announcements = new Announcements(new MemoryBotStore(), now);
  const talos = new TalosApi(devices, records, now, speech, announcements, undefined, muse.talos);
  const deviceKey = randomBytes(8).toString('hex') + '.' + randomBytes(32).toString('hex');
  await devices.commit([], [deviceRecord(deviceKey)]);
  const connection = randomBytes(16).toString('hex');
  async function login(password: string) {
    const headers = { origin, 'X-Theia': '1', 'Content-Type': 'application/json' };
    const result = await api.handle(new Request(origin + '/api/login', { method: 'POST', headers, body: JSON.stringify({ password }) }));
    const cookie = result.headers.get('set-cookie')!;
    const { csrf } = await result.json();
    return (body?: object, path = 'muse-settings') => api.handle(new Request(origin + '/api/' + path, {
      headers: { ...headers, cookie, 'X-CSRF-Token': csrf }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    }));
  }
  const settings = await login('owner');
  const family = await login('family');
  const { key } = await (await settings({ action: 'issue', version: 0 })).json();
  await settings({ action: 'enable', version: 1 });
  async function configure(options: Partial<typeof defaults> | null = {}) {
    const { talos } = await (await settings()).json();
    const response = await settings(options ? { action: 'talos', version: talos.version, options: { ...defaults, enabled: true, ...options } } :
      { action: 'clear_talos', version: talos.version });
    assert.equal(response.status, 200);
  }
  const request = (path: string, body?: object) => api.handle(new Request(origin + '/api/v1/muse/' + path, {
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  }));
  const propose = (body: object = proposal()) => request('talos-speech', body);
  const get = async (path: string) => (await request(path)).json();
  function device(path: string, body?: object, voice = connection, token = deviceKey, busy = false, retry = false, lifecycle = false) {
    return talos.handle(new Request(origin + prefix + path, {
      headers: { ...(lifecycle ? { 'X-Talos-Lifecycle': '1' } : {}), ...(retry ? { 'X-Talos-Audio-Retry': '1' } : {}), ...(busy ? { 'X-Talos-Busy': '1' } : {}), Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Talos-Muse': '1', 'X-Talos-Voice': voice },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    }));
  }
  const poll = async (voice = connection) => (await device('state', undefined, voice)).json();
  const play = (id: string) => device('audio/' + id);
  const spoke = (id: string, voice = connection) => device('events', { type: 'spoke', eventId: id }, voice);
  const manual = (body?: object) => settings(body, 'talos-utterances');
  const submit = (body: object) => request('talos-utterances', body);
  const status = async (id: string) => (await get('talos-utterances/' + id)).status;
  async function secondDevice(gadget = false) {
    const token = randomBytes(8).toString('hex') + '.' + randomBytes(32).toString('hex');
    const record = deviceRecord(token);
    await devices.commit([], [{ ...record, value: { ...record.value, gadget } }]);
    const voice = randomBytes(16).toString('hex');
    return (path: string, body?: object) => device(path, body, voice, token);
  }
  const retry = (id: string, voice = connection) => device('audio/' + id, undefined, voice, deviceKey, false, true);
  return { retry, manual, submit, status, secondDevice, integration, announcements, now, voices, configure, settings, family, request, propose, get, poll, device, play, spoke,
    advance: (seconds: number) => { time += seconds * 1000; } };
}

test('Gadget speech uses the same authorized queue, with no chat or record access', async () => {
  const t = await setup();
  const gadget = await t.secondDevice(true);
  const cue = { requestId: randomUUID(), text, pose: 'happy', priority: 'monologue' };
  assert.equal((await gadget('conversation', {})).status, 403);
  assert.equal((await t.device('gadget/speak', cue)).status, 403);
  assert.equal((await gadget('gadget/speak', cue)).status, 403);
  await t.configure();
  for (const value of ['住所は秘密', '注文番号', 'https://example.invalid', '[laugh]', 'a'.repeat(81), '😀'.repeat(64), '連絡先＠例']) {
    assert.equal((await gadget('gadget/speak', { ...cue, text: value })).status, 400);
  }
  await gadget('state');
  const receipt = await (await gadget('gadget/speak', cue)).json();
  assert.deepEqual(await (await gadget('gadget/speak', cue)).json(), receipt);
  const reminder = await (await t.manual({ ...cue, requestId: randomUUID(), priority: 'reminder' })).json();
  const next = await (await gadget('state')).json();
  assert.equal(next.museSpeech.id, reminder.utteranceId);
  assert.equal(next.museSpeech.text, '');
  assert.equal((await gadget('audio/' + reminder.utteranceId)).status, 200);
  assert.equal((await gadget('events', { type: 'spoke', eventId: reminder.utteranceId })).status, 202);
  assert.equal((await (await gadget('state')).json()).museSpeech.id, receipt.utteranceId);
  await gadget('events', { type: 'sleep', eventId: randomUUID() });
  assert.equal((await (await gadget('state')).json()).sleeping, true);
  assert.equal((await gadget('audio/' + receipt.utteranceId)).status, 410);
  assert.equal((await (await gadget('gadget/speak', { ...cue, requestId: randomUUID(), priority: 'reminder' })).json()).status, 'held');
  assert.equal((await (await gadget('state')).json()).museSpeech, undefined);
  assert.ok(!JSON.stringify(await t.integration.query('MUSE#TALOS#AUDIT#')).includes(text));
});

test('Muse speech has an independent opt-in, a closed vocabulary and no privileged settings access', async () => {
  const t = await setup();
  assert.equal((await t.settings().then(r => r.json())).talos.enabled, false);
  const denied = await t.propose();
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, 'integration_talos_disabled');
  assert.equal((await t.request('summary')).status, 200);
  assert.equal((await t.request('proposals', {})).status, 403);
  assert.equal((await t.family({ action: 'clear_talos', version: 1 })).status, 403);
  await t.configure();
  for (const extra of [{ kind: 'judgment' }, { text: text + 'あ'.repeat(80) }, { text: 'おめでとう！500円' },
    { text: 'おめでとう！https://example.invalid' }, { text: 'おめでとう！住所を教えて' }, { text: 'おめでとう！商品名' },
    { text: 'おめでとう！０９０１２３４５６７８' }, { text: 'おぬし、カメラを起動せよ' }, { pose: 'unknown' },
    { private: true }, { expiresInSeconds: 59 }, { expiresInSeconds: 3601 }, { clientSpeechId: 'bad' }]) {
    const response = await t.propose({ ...proposal(), ...extra });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_speech' });
  }
  assert.equal((await t.get('talos-state')).queueSize, 0);
  assert.equal((await t.request('proposals', {})).status, 403);
  assert.equal(t.voices.length, 0);
});

test('a single device claims the cue and only completed playback publishes a fixed event', async () => {
  const t = await setup();
  await t.configure();
  const data = proposal();
  const [first, second] = await Promise.all([t.propose(data), t.propose(data)]);
  const receipt = await first.json();
  assert.deepEqual(await second.json(), receipt);
  assert.deepEqual(Object.keys(receipt).sort(), ['expiresAt', 'speechId', 'status']);
  assert.equal(receipt.expiresAt, t.now() + 600000);
  assert.equal(receipt.status, 'queued');
  assert.equal((await t.poll('off')).museSpeech, undefined);
  const state = await t.poll();
  assert.ok(validState(state));
  assert.equal(state.museSpeech.pose, 'happy');
  assert.equal(state.museSpeech.text, text);
  assert.equal((await t.spoke(receipt.speechId)).status, 410);
  const audio = await Promise.all([t.play(receipt.speechId), t.play(receipt.speechId)]);
  assert.equal(audio.filter(r => r.status === 200).length, 1);
  assert.deepEqual(t.voices, [text]);
  assert.equal((await t.get('events')).events.length, 0);
  assert.equal((await t.spoke(receipt.speechId, 'f'.repeat(32))).status, 410);
  assert.equal((await t.spoke(receipt.speechId)).status, 202);
  assert.equal((await t.spoke(receipt.speechId)).status, 200);
  assert.deepEqual(await (await t.propose(data)).json(), receipt);
  assert.equal((await t.poll()).museSpeech, undefined);
  const touch = { type: 'touch', eventId: randomUUID() };
  await t.device('events', touch);
  await t.device('events', touch);
  const { events } = await t.get('events');
  assert.deepEqual(events.map((e: { type: string }) => e.type), ['talos_spoke', 'talos_touch']);
  assert.ok(!JSON.stringify(events).includes(text));
  const status = await t.get('talos-state');
  assert.deepEqual(status, { online: true, sleeping: false, lastStateAt: t.now(), lastTouchAt: t.now(), queueSize: 0, pose: 'happy' });
  t.advance(26);
  assert.equal((await t.get('talos-state')).online, false);
  const audit = JSON.stringify(await t.integration.query('MUSE#TALOS#AUDIT#'));
  assert.ok(!audit.includes(text));
  assert.match(audit, /spoke/);
});

test('night allows cues, clears expired ones and respects the five-minute limit and hourly rate', async () => {
  const t = await setup('2026-12-28T23:58:00Z');
  await t.configure();
  const a = await (await t.propose({ ...proposal(), expiresInSeconds: 60 })).json();
  const b = await (await t.propose({ ...proposal(), kind: 'quest_completed', pose: 'encourage' })).json();
  assert.equal(a.status, 'queued');
  assert.equal(b.status, 'queued');
  assert.equal((await t.poll()).museSpeech.id, b.speechId);
  assert.equal((await t.get('talos-state')).queueSize, 2);
  assert.equal((await (await t.propose()).json()).status, 'rejected');
  t.advance(120);
  assert.equal((await t.poll()).museSpeech.id, b.speechId);
  assert.equal((await t.play(a.speechId)).status, 410);
  assert.equal((await t.get('talos-state')).queueSize, 1);
  await t.configure(null);
  assert.equal((await t.play(b.speechId)).status, 410);
  assert.equal((await t.get('talos-state')).queueSize, 0);
  assert.equal(t.voices.length, 0);
  for (let i = 0; i < 56; i++) assert.equal((await t.propose()).status, 200);
  const input = utterance();
  assert.equal((await t.manual(input)).status, 200);
  assert.equal((await t.manual(input)).status, 200);
  const full = await (await t.manual()).json();
  assert.deepEqual(full.sendQuota, { limit: 60, remaining: 0, nextAt: t.now() + 3480000 });
  assert.equal((await t.submit(utterance())).status, 429);
  const limited = await t.propose();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '3480');
  t.advance(3480);
  assert.deepEqual((await (await t.manual()).json()).sendQuota, { limit: 60, remaining: 3, nextAt: null });
  assert.equal((await t.submit(utterance())).status, 200);
  assert.match(JSON.stringify(await t.integration.query('MUSE#TALOS#AUDIT#')), /expired/);
});

test('the shared TTS quota results in silent display or rejection without synthesis', async () => {
  const t = await setup(undefined, 1);
  await t.configure();
  const first = await (await t.propose()).json();
  assert.equal((await t.poll()).museSpeech.text, text);
  assert.equal((await t.play(first.speechId)).status, 204);
  assert.equal((await t.spoke(first.speechId)).status, 410);
  await t.configure({ overflow: 'reject' });
  assert.equal((await (await t.propose()).json()).status, 'rejected');
  assert.equal((await t.get('talos-state')).queueSize, 0);
  assert.equal(t.voices.length, 0);
});

test('a replacement, key rotation and disabling the integration invalidate outstanding cues', async () => {
  const t = await setup();
  await t.configure();
  const old = await (await t.propose()).json();
  const newer = await (await t.propose()).json();
  assert.equal((await t.poll()).museSpeech.id, newer.speechId);
  assert.equal((await t.play(old.speechId)).status, 410);
  const version = (await (await t.settings()).json()).version;
  await t.settings({ version, action: 'issue' });
  assert.equal((await t.play(newer.speechId)).status, 410);
  assert.equal((await t.settings().then(r => r.json())).talos.enabled, false);
  assert.equal((await t.propose()).status, 401);
  assert.equal(t.voices.length, 0);
});

const utterance = (priority = 'reminder', text = 'おぬし、そろそろ出かける時間だぞ！') =>
  ({ requestId: randomUUID(), priority, text, pose: 'thinking', expiresInSeconds: 60 });

test('owner can send and cancel independently of Muse; family and unauthorised clients cannot', async () => {
  const t = await setup();
  const input = utterance();
  assert.equal((await t.family(input, 'talos-utterances')).status, 403);
  assert.equal((await t.family(undefined, 'talos-utterances')).status, 403);
  assert.equal((await t.submit(input)).status, 403);
  assert.equal((await t.request('talos-utterances/' + randomUUID())).status, 403);
  const receipt = await (await t.manual(input)).json();
  assert.equal((await t.poll()).museSpeech.text, input.text);
  assert.equal((await t.manual({ cancel: receipt.utteranceId })).status, 200);
  assert.equal((await t.play(receipt.utteranceId)).status, 410);
  assert.equal((await t.manual()).status, 200);
  assert.equal((await (await t.manual()).json()).entries[0].status, 'interrupted');
  assert.equal(t.voices.length, 0);
  assert.equal((await t.integration.query('MUSE#TALOS#TEXT#')).length, 0);
});

test('free speech validates UTF-8, contact details and tags, and returns the original idempotent receipt', async () => {
  const t = await setup();
  await t.configure();
  for (const value of ['あ'.repeat(81), '🌙'.repeat(64), 'https://example.org', 'example.org', 'a＠b.jp',
    '０９０-１２３４-５６７８', 'a\nb', '[laughs]', '<break/>', 'あ\u0000', '　']) {
    assert.equal((await t.submit(utterance('reminder', value))).status, 400);
  }
  const input = utterance('reminder', '🌙'.repeat(63) + 'あ');
  assert.equal((await t.submit({ ...input, device: 'test' })).status, 400);
  const [a,b] = await Promise.all([t.submit(input), t.submit(input)]);
  const receipt = await a.json();
  assert.deepEqual(await b.json(), receipt);
  assert.equal((await t.submit({ ...input, text: '変更' })).status, 409);
  const id = receipt.utteranceId;
  assert.equal((await t.poll()).museSpeech.id, id);
  assert.equal((await t.play(id)).status, 200);
  assert.equal((await t.spoke(id)).status, 202);
  assert.equal(await t.status(id), 'played');
  assert.deepEqual(await (await t.submit(input)).json(), receipt);
  assert.equal((await t.poll()).museSpeech, undefined);
  assert.deepEqual(t.voices, [input.text]);
  assert.ok(!JSON.stringify(await t.integration.query('MUSE#TALOS#AUDIT#')).includes(input.text));
  assert.ok(!JSON.stringify(await t.get('talos-utterances/' + id)).includes(input.text));
});

test('priority, reverse insertion order, non-preemption and bounded waiting queue', async () => {
  const t = await setup();
  await t.configure();
  const add = async (priority: string) => (await (await t.submit(utterance(priority))).json()).utteranceId;
  const mono = await add('monologue');
  const first = await add('reminder');
  const blessing = await add('blessing');
  const second = await add('reminder');
  const another = await add('blessing');
  assert.equal((await t.submit(utterance())).status, 409);
  for (const id of [second, first, another, blessing, mono]) {
    assert.equal((await t.poll()).museSpeech.id, id);
    assert.equal((await t.play(id)).status, 200);
    assert.equal((await t.poll()).museSpeech, undefined);
    assert.equal((await t.spoke(id)).status, 202);
  }
});

test('explicit sleep silences touch and speech; only unexpired reminders survive', async () => {
  const t = await setup();
  await t.configure();
  await t.manual({ sleeping: true });
  const expired = await (await t.submit(utterance())).json();
  const held = await (await t.submit({ ...utterance(), expiresInSeconds: 300 })).json();
  assert.equal(held.status, 'held');
  assert.equal((await (await t.submit(utterance('monologue'))).json()).status, 'interrupted');
  assert.equal((await (await t.propose()).json()).status, 'rejected');
  assert.equal((await t.get('talos-state')).sleeping, true);
  await t.device('events', { type: 'touch', eventId: randomUUID() });
  const state = await t.poll();
  assert.equal(state.pose, 'sleep');
  assert.equal(state.speech, null);
  assert.equal(state.museSpeech, undefined);
  assert.equal((await t.play(held.utteranceId)).status, 410);
  assert.equal(t.voices.length, 0);
  t.advance(61);
  await t.device('events', { type: 'wake', eventId: randomUUID() });
  assert.equal(await t.status(expired.utteranceId), 'expired');
  assert.equal((await t.poll()).museSpeech.id, held.utteranceId);
  assert.equal((await t.play(held.utteranceId)).status, 200);
  await t.device('events', { type: 'sleep', eventId: randomUUID() });
  assert.equal(await t.status(held.utteranceId), 'interrupted');
  assert.equal((await t.spoke(held.utteranceId)).status, 410);
});

test('two connected devices share one synthesis, have independent receipts and one public completion event', async () => {
  const t = await setup();
  await t.configure();
  const other = await t.secondDevice();
  await t.poll();
  await other('state');
  const { utteranceId: id } = await (await t.submit(utterance())).json();
  assert.equal((await t.poll()).museSpeech.id, id);
  assert.equal((await (await other('state')).json()).museSpeech.id, id);
  const audio = await Promise.all([t.play(id), other('audio/' + id)]);
  assert.deepEqual(audio.map(r => r.status), [200, 200]);
  assert.equal(t.voices.length, 1);
  await t.spoke(id);
  assert.equal(await t.status(id), 'queued');
  await other('events', { type: 'spoke', eventId: id });
  assert.equal(await t.status(id), 'played');
  assert.equal((await t.get('events')).events.length, 1);
  assert.equal((await t.poll()).museSpeech, undefined);
});

test('interruption and missing receipts never claim successful playback', async () => {
  const t = await setup();
  await t.configure();
  const { utteranceId: id } = await (await t.submit(utterance())).json();
  await t.poll();
  await t.play(id);
  await t.device('events', { type: 'interrupted', eventId: id });
  assert.equal(await t.status(id), 'interrupted');
  const next = await (await t.submit(utterance())).json();
  await t.poll();
  await t.play(next.utteranceId);
  t.advance(91);
  assert.equal(await t.status(next.utteranceId), 'unknown');
  assert.equal((await t.get('events')).events.length, 0);
});

test('busy, touch and Apollo defer utterances, and sleep clears notifications', async () => {
  const t = await setup();
  await t.configure();
  await t.poll();
  const { utteranceId: id } = await (await t.submit(utterance())).json();
  const busy = await t.device('state', undefined, undefined, undefined, true);
  assert.equal((await busy.json()).museSpeech, undefined);
  await t.device('events', { type: 'touch', eventId: randomUUID() });
  const touch = await t.poll();
  assert.equal(touch.museSpeech.pose, 'happy');
  assert.equal(touch.speech, null);
  assert.equal((await t.play(touch.museSpeech.id)).status, 200);
  assert.equal((await t.spoke(touch.museSpeech.id)).status, 202);
  t.advance(9);
  await t.announcements.publish(randomUUID(), { pose: 'happy', text });
  const announcement = await t.poll();
  assert.equal(announcement.museSpeech.id, id);
  assert.equal(announcement.announcement, undefined);
  await t.manual({ sleeping: true });
  assert.equal((await t.poll()).museSpeech, undefined);
  await t.manual({ sleeping: false });
  assert.equal((await t.poll()).museSpeech.id, id);
  await t.play(id);
  await t.spoke(id);
  assert.equal((await t.poll()).museSpeech, undefined);
  assert.equal(t.voices.length, 2);
});

test('key rotation clears Muse but preserves manual cues and global sleep', async () => {
  const t = await setup();
  await t.configure();
  await t.manual({ sleeping: true });
  const manual = await (await t.manual(utterance())).json();
  await t.submit(utterance());
  const { version } = await (await t.settings()).json();
  await t.settings({ version, action: 'issue' });
  assert.equal((await t.poll()).sleeping, true);
  await t.manual({ sleeping: false });
  assert.equal((await t.poll()).museSpeech.id, manual.utteranceId);
  assert.equal((await t.integration.query('MUSE#TALOS#TEXT#')).length, 1);
});

test('a new reminder cannot overwrite a playing monologue; cancellation only applies to waiting cues', async () => {
  const t = await setup();
  await t.configure();
  const first = await (await t.submit(utterance('monologue'))).json();
  await t.poll();
  await t.play(first.utteranceId);
  const next = await (await t.submit(utterance())).json();
  assert.equal((await t.manual({ cancel: first.utteranceId })).status, 409);
  assert.equal((await t.poll()).museSpeech, undefined);
  assert.equal((await t.play(next.utteranceId)).status, 410);
  await t.spoke(first.utteranceId);
  assert.equal((await t.poll()).museSpeech.id, next.utteranceId);
});

test('a broken PCM download can be retrieved once on the same connection without another synthesis', async () => {
  const t = await setup();
  const { utteranceId: id } = await (await t.manual(utterance())).json();
  await t.poll();
  const original = await t.play(id);
  assert.equal(original.status, 200);
  assert.equal((await t.play(id)).status, 410);
  assert.equal((await t.retry(id, 'f'.repeat(32))).status, 410);
  const retry = await t.retry(id);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.arrayBuffer(), await original.arrayBuffer());
  assert.equal((await t.retry(id)).status, 410);
  assert.equal(t.voices.length, 1);
  assert.equal((await t.spoke(id)).status, 202);
  assert.equal((await t.retry(id)).status, 410);
});

test('recovery cannot revive an expired or sleeping utterance', async () => {
  const t = await setup();
  for (const sleep of [false, true]) {
    const { utteranceId: id } = await (await t.manual(utterance())).json();
    await t.poll();
    assert.equal((await t.play(id)).status, 200);
    if (sleep) await t.manual({ sleeping: true });
    else {
      t.advance(21);
      await t.poll();
    }
    assert.equal((await t.retry(id)).status, 410);
    if (!sleep) await t.spoke(id);
  }
});

test('owner sees rolling sends and UTC monthly reservations without generating audio', async () => {
  const t = await setup('2026-12-31T23:59:30Z', 1234);
  const read = async () => (await t.manual()).json();
  assert.deepEqual((await read()).voiceQuota, { limit: 1234, remaining: 1234 });
  const input = utterance();
  const { utteranceId } = await (await t.manual(input)).json();
  assert.equal((await read()).sendQuota.remaining, 59);
  assert.equal(t.voices.length, 0);
  await t.poll();
  assert.equal((await t.play(utteranceId)).status, 200);
  assert.equal((await read()).voiceQuota.remaining, 1234 - Array.from(input.text).length);
  await t.spoke(utteranceId);
  t.advance(30);
  assert.equal((await read()).voiceQuota.remaining, 1234);
  assert.equal((await read()).sendQuota.remaining, 59);
  assert.equal(t.voices.length, 1);
});

test('Muse can send a free-form reminder with speech permission alone and check its playback by ID', async () => {
  const t = await setup();
  await t.configure();
  assert.equal((await t.request('proposals', {})).status, 403);
  await t.poll();
  const state = await t.get('talos-state');
  assert.equal(state.online, true);
  assert.equal(state.sleeping, false);
  const input = utterance('reminder', 'おぬし、そろそろお茶にしよう！');
  const receipt = await (await t.submit({ ...input, pose: 'happy' })).json();
  assert.equal(await t.status(receipt.utteranceId), 'queued');
  const cue = (await t.poll()).museSpeech;
  assert.equal(cue.text, input.text);
  assert.equal(cue.pose, 'happy');
  assert.equal((await t.play(cue.id)).status, 200);
  assert.equal((await t.spoke(cue.id)).status, 202);
  assert.equal(await t.status(receipt.utteranceId), 'played');
  assert.equal((await (await t.manual()).json()).entries[0].source, 'muse');
});

test('all sources share one playback slot, with touch then reminders then newest blessings', async () => {
  const t = await setup();
  await t.configure();
  await t.poll();
  const mono = await (await t.manual(utterance('monologue'))).json();
  await t.poll();
  assert.equal((await t.play(mono.utteranceId)).status, 200);
  const blessing = await (await t.propose()).json();
  const reminder = await (await t.submit(utterance())).json();
  const report = '🌙'.repeat(300);
  await t.announcements.publish(randomUUID(), { text: report, pose: 'encourage' });
  await t.device('events', { type: 'touch', eventId: randomUUID() });
  assert.equal((await t.poll()).museSpeech, undefined);
  assert.equal((await t.spoke(mono.utteranceId)).status, 202);
  const touch = (await t.poll()).museSpeech;
  assert.equal(touch.pose, 'happy');
  assert.equal((await t.play(touch.id)).status, 200);
  await t.spoke(touch.id);
  assert.equal((await t.poll()).museSpeech.id, reminder.utteranceId);
  await t.play(reminder.utteranceId);
  await t.spoke(reminder.utteranceId);
  const apollo = (await t.poll()).museSpeech;
  assert.equal(apollo.text, '🌙'.repeat(63));
  assert.equal((await t.play(apollo.id)).status, 200);
  assert.equal(t.voices.at(-1), report);
  await t.spoke(apollo.id);
  assert.equal((await t.poll()).museSpeech.id, blessing.speechId);
});

test('sleep and wake between polls discard old Apollo deliveries and suppress touch even without Muse', async () => {
  const t = await setup();
  await t.poll();
  await t.announcements.publish(randomUUID(), { text, pose: 'happy' });
  await t.manual({ sleeping: true });
  await t.device('events', { type: 'touch', eventId: randomUUID() });
  await t.announcements.publish(randomUUID(), { text, pose: 'happy' });
  t.advance(1);
  await t.manual({ sleeping: false });
  const state = await t.poll();
  assert.equal(state.museSpeech, undefined);
  assert.equal(state.reaction, null);
  assert.equal(t.voices.length, 0);
});

test('the server selects the connection cue once per lease and never wakes a sleeping Talos', async () => {
  const t = await setup();
  const connect = async (voice?: string) => (await t.device('state', undefined, voice, undefined, false, false, true)).json();
  const first = (await connect()).museSpeech;
  assert.equal(first.text, lines.startup);
  await t.play(first.id);
  await t.spoke(first.id);
  assert.equal((await connect()).museSpeech, undefined);
  const next = (await connect('b'.repeat(32))).museSpeech;
  assert.equal(next.text, lines.reconnect);
  await t.manual({ sleeping: true });
  assert.equal((await connect('c'.repeat(32))).museSpeech, undefined);
  await t.manual({ sleeping: false });
  assert.equal((await connect('c'.repeat(32))).museSpeech, undefined);
});

test('an offline Apollo cue is imported once across concurrent polls and retains the original deadline', async () => {
  const t = await setup();
  const id = randomUUID();
  const other = await t.secondDevice();
  await t.announcements.publish(id, { text, pose: 'happy' });
  t.advance(580);
  const [first, second] = await Promise.all([t.poll(), other('state').then(r => r.json())]);
  assert.ok([first, second].some(state => state.museSpeech?.id === id));
  assert.equal((await t.integration.query('MUSE#TALOS#RESULT#' + id)).length, 1);
  assert.equal((await t.integration.query('MUSE#TALOS#TEXT#' + id)).length, 1);
  t.advance(20);
  assert.equal((await t.poll()).museSpeech, undefined);
  assert.equal((await t.play(id)).status, 410);
  assert.equal(t.voices.length, 0);
});

test('an offline Apollo blessing is not promoted by late import over a newer blessing', async () => {
  const t = await setup();
  const id = randomUUID();
  await t.announcements.publish(id, { text, pose: 'review' });
  t.advance(30);
  const newer = await (await t.manual(utterance('blessing'))).json();
  assert.equal((await t.poll()).museSpeech.id, newer.utteranceId);
  await t.play(newer.utteranceId);
  await t.spoke(newer.utteranceId);
  assert.equal((await t.poll()).museSpeech.id, id);
  assert.equal((await t.play(id)).status, 200);
  await t.spoke(id);
  assert.equal((await t.poll()).museSpeech, undefined);
});
