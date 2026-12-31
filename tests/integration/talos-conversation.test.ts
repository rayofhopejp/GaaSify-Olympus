import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { takePhoto } from '../../services/talos/src/camera.js';
import { packPhoto, unpackPhoto, maxPhotoBytes, maxPhotoTurnBytes, photoPath } from '../../services/talos/src/photo.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { MemoryBotStore } from '@gaasify/adapters/bot';
import { defaultBotConfig } from '@gaasify/contracts/bot';
import type { ChatInput } from '@gaasify/ports/bot';
import { Records } from '../../services/theia/src/history.js';
import { TalosApi, deviceRecord } from '../../services/talos/src/api.js';
import { Conversation } from '../../services/talos/src/conversation.js';
import { conversationPath } from '../../services/talos/src/protocol.js';
import { encodeWav, inspectWav, maxSamples, maxWavBytes } from '../../services/talos/src/wav.js';
import { PushToTalk } from '../../services/talos/src/push-to-talk.js';
import type { Turn } from '../../services/talos/src/push-to-talk.js';
import { transcribe } from '../../services/speech/src/transcription.js';
import { mockSpeech } from '../../scripts/mock-speech.js';
import { NOW } from '../helpers.js';

const wav = encodeWav(new Int16Array(16000).fill(2000));
const session = randomUUID();
async function setup(recognize = async () => '食事の目標は？') {
  let now = NOW;
  const clock = () => now;
  const devices = new MemoryBotStore();
  const store = new MemoryBotStore();
  const token = randomBytes(8).toString('hex') + '.' + randomBytes(32).toString('hex');
  await devices.commit([], [deviceRecord(token)]);
  await store.commit([], [{ key: 'CONFIG', value: { ...defaultBotConfig(now), aiEnabled: true } },
    { key: 'THEIACHAT', value: { profile: '読書が趣味', context: null, summary: '' } }]);
  const calls: ChatInput[] = [];
  const records = new Records(store, clock, {
    chatMicros: () => 100, async chat(input) {
      calls.push(input);
      return { inputTokens: 10, outputTokens: 5,
        result: { ...(input.allowAddition ? { addition: { category: 'meal', currency: 'kcal', value: 400,
          title: 'おにぎり2個', date: null, minutes: null, mets: null, explanation: null } } : {}), ...(input.targets?.length ? { edit: { type: 'complete', target: 1, title: null,
          date: null, value: null, note: null, report: '1章読んだ' } } : {}), reply: 'よく聞きなさい。', expression: 'review', lookup: input.question === '昨日の食事は？' ? input.question : '', profile: '', summary: '相談した', forget: [] } };
    },
  });
  const speech = mockSpeech();
  const conversation = new Conversation(devices, records, recognize, clock, speech);
  const api = new TalosApi(devices, records, clock, speech, undefined, conversation);
  function send(body: BodyInit, turn: string = randomUUID(), options: { photo?: boolean; confirm?: string; button?: boolean; audio?: boolean; speak?: boolean; session?: string; auth?: string } = {}) {
    const { audio, button, photo, speak, auth = token } = options;
    return api.handle(new Request('https://fixture.invalid' + (photo ? photoPath : conversationPath + (audio ? '/audio' : button ? '/confirm' : '')), {
      method: 'POST', body, headers: { authorization: 'Bearer ' + auth, 'content-type': photo ? 'application/octet-stream' : audio || button ? 'application/json' : 'audio/wav',
        'x-talos-session': options.session ?? session, 'x-talos-turn': turn, ...(options.confirm ? { 'x-talos-confirm': options.confirm } : {}), ...(speak ? { 'x-talos-speak': '1' } : {}) },
    }));
  }
  return { send, store, devices, calls, records, advance: (ms: number) => { now += ms; } };
}

test('WAV accepts only bounded canonical mono PCM, rejects silence and inconsistent headers', () => {
  assert.equal(inspectWav(wav), 1);
  assert.equal(inspectWav(encodeWav(new Int16Array(maxSamples).fill(2000))), 15);
  assert.equal(inspectWav(encodeWav(new Int16Array(8000))), 'silence');
  assert.equal(inspectWav(encodeWav(new Int16Array(100))), 'invalid_audio');
  assert.equal(inspectWav(new Uint8Array(maxWavBytes + 2)), 'invalid_audio');
  for (const at of [0, 4, 22, 24, 34, 40]) {
    const invalid = wav.slice();
    invalid[at]! ^= 1;
    assert.equal(inspectWav(invalid), 'invalid_audio');
  }
});

test('authenticated turns share Theia memory and AI budget, bind TTS to one turn, and keep only short context', async () => {
  const { send, store, devices, calls, records, advance } = await setup();
  const turn = randomUUID();
  assert.equal((await send(wav, turn, { auth: 'invalid' })).status, 401);
  assert.equal((await send(wav, 'bad')).status, 400);
  const reply = await (await send(wav, turn, { speak: true })).json();
  assert.equal(reply.question, '食事の目標は？');
  assert.equal(reply.expression, 'review');
  assert.equal(calls[0]?.profile, '読書が趣味');
  assert.equal((await records.settings()).hasRecent, true);
  const audio = JSON.stringify({ ticket: reply.ticket });
  assert.equal((await send(audio, turn, { audio: true, session: randomUUID() })).status, 410);
  assert.equal((await send(audio, turn, { audio: true })).headers.get('Content-Type'), 'audio/pcm');
  assert.equal((await send(wav, turn)).status, 409);
  const next = await (await send(wav)).json();
  assert.equal(next.ticket, undefined);
  assert.equal(calls[1]?.recent.length, 1);
  assert.equal((await send(audio, turn, { audio: true })).status, 410);
  assert.equal((await store.query<{ reservedMicros: number }>('BUDGET#'))[0]?.value.reservedMicros, 350);
  assert.equal((await devices.query<number>('STT#'))[0]?.value, 2);
  assert.equal(JSON.stringify(await devices.query('')).includes('2000,2000'), false);
  advance(16 * 60000);
  await send(wav);
  assert.equal(calls[2]?.recent.length, 0);
});

test('recognition failure, silence, throttling and exhausted monthly budget do not call chat', async () => {
  let called = 0;
  const { send, calls, devices, advance } = await setup(async () => { called++; throw new Error('provider'); });
  assert.equal((await send(encodeWav(new Int16Array(8000)))).status, 400);
  assert.equal((await send(new Uint8Array(maxWavBytes + 1))).status, 413);
  for (let i = 0; i < 3; i++) assert.equal((await (await send(wav)).json()).error, 'recognition');
  assert.equal((await send(wav)).status, 429);
  const month = (await devices.query('STT#'))[0]!;
  await devices.commit([{ key: month.key, revision: month.revision }], [{ key: month.key, value: 3600 }]);
  advance(60000);
  assert.equal((await send(wav)).status, 429);
  assert.equal(called, 3);
  assert.equal(calls.length, 0);
});

test('the transcription adapter sends only the WAV and model, with no user context', async () => {
  const result = await transcribe(wav, 'fixture', async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
    const data = init?.body as FormData;
    assert.deepEqual([...data.keys()], ['model', 'file']);
    assert.equal(data.get('model'), 'gpt-transcribe');
    assert.equal((data.get('file') as Blob).size, wav.length);
    return Response.json({ text: ' こんにちは ' });
  });
  assert.equal(result, 'こんにちは');
});

test('permission refusal and cancellation release the microphone and prevent uploads or late replies', async () => {
  const states: Turn[] = [];
  const refused = new PushToTalk(t => states.push(t), () => {}, async () => { throw new DOMException('', 'NotAllowedError'); });
  await refused.start(true);
  assert.equal(states.at(-1)?.stage, 'error');
  let stopped = 0;
  let requests = 0;
  let resolve!: (response: Response) => void;
  const talk = new PushToTalk(t => states.push(t), () => {}, async signal => {
    const cancel = () => { stopped++; signal.removeEventListener('abort', cancel); };
    signal.addEventListener('abort', cancel);
    return { finish() { cancel(); return wav; }, cancel };
  }, async () => { requests++; return new Promise<Response>(r => { resolve = r; }); });
  await talk.start(true);
  talk.cancel();
  assert.equal(stopped, 1);
  assert.equal(requests, 0);
  await talk.start(true);
  const pending = talk.finish(true);
  assert.equal(stopped, 2);
  assert.equal(states.at(-1)?.stage, 'thinking');
  talk.cancel();
  resolve(Response.json({ question: '質問', reply: '返答', expression: 'happy' }));
  await pending;
  assert.deepEqual(states.at(-1), { stage: 'idle' });
});

test('a network failure or missing TTS ticket gives an error while retaining any text reply', async () => {
  let state: Turn = { stage: 'idle' };
  let online = false;
  const talk = new PushToTalk(t => { state = t; }, () => assert.fail(), async () => ({ finish: () => wav, cancel() {} }),
    async () => {
      if (!online) throw new Error('offline');
      return Response.json({ question: '質問', text: '返答', reply: '返答', expression: 'happy' });
    });
  await talk.start(true);
  await talk.finish(true);
  assert.equal(state.stage, 'error');
  online = true;
  await talk.start(true);
  await talk.finish(true);
  assert.equal(state.stage, 'error');
  assert.equal(state.answer?.text, '返答');
  await talk.start(false);
  await talk.finish(false);
  assert.equal(state.stage, 'speaking');
  talk.end();
  assert.equal(state.stage, 'idle');
});

test('Talos meal creation requires a device grant and a separate confirmation', async () => {
  let question = '昼食のおにぎり2個を400 kcalで記録して';
  const { send, records, devices, calls, store } = await setup(async () => question);
  const config = (await store.get('CONFIG'))!;
  await store.commit([{ key: config.key, revision: config.revision }], [
    { key: config.key, value: { ...defaultBotConfig(NOW), aiEnabled: true, meal: { kcal: 1800, cutoff: '06:00', since: NOW } } },
  ]);
  const ask = async () => (await send(wav)).json();
  assert.equal((await ask()).change, undefined);
  assert.equal(calls[0]!.allowAddition, undefined);
  const [row] = await devices.query<{ active: boolean; digest: string }>('DEVICE#');
  await devices.commit([{ key: row!.key, revision: row!.revision }], [{ key: row!.key, value: { ...row!.value, editEnabled: true } }]);
  const { change } = await ask();
  assert.match(change.text, /おにぎり2個.*\n400 kcal/);
  assert.equal((await records.read()).entries.length, 0);
  question = '確定';
  const response = await send(wav, randomUUID(), { confirm: change.id });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual((await records.read()).entries.map(e => e.value), [400]);
});

test('Talos requires a device grant and a bound confirmation for quest completion', async () => {
  let question = '読書のクエストを完了。1章読んだ';
  const { send, records, devices, calls, advance } = await setup(async () => question);
  const { epoch, revision } = await records.quests.read();
  await records.quests.change({ schemaVersion: '2.0', epoch, revision, operation: randomBytes(16).toString('hex'),
    action: 'save', id: null, origin: 'manual', draft: { title: '読書', description: '', kind: 'quest',
      phase: 'todo', parentId: null, visibility: 'public', due: null, repeat: 'none', xp: 10 } });
  const grant = async (editEnabled: boolean) => {
    const [row] = await devices.query<{ active: boolean; digest: string }>('DEVICE#');
    assert.ok(row);
    await devices.commit([{ key: row.key, revision: row.revision }], [{ key: row.key, value: { ...row.value, editEnabled } }]);
  };
  const ask = async (turn: string = randomUUID()) => (await send(wav, turn)).json();
  assert.equal((await ask()).change, undefined);
  await grant(true);
  const turn = randomUUID();
  const { change } = await ask(turn);
  assert.match(change.text, /1章読んだ/);
  const click = (id: string, session?: string) => send(JSON.stringify({ id }), turn, { button: true, ...(session ? { session } : {}) });
  assert.equal((await click(change.id, randomUUID())).status, 409);
  await grant(false);
  assert.equal((await click(change.id)).status, 403);
  await grant(true);
  assert.equal((await click(change.id)).status, 409);
  assert.equal((await records.quests.read()).xp, 0);
  advance(61000);
  const fresh = (await ask()).change;
  question = '確定。';
  const count = calls.length;
  const confirmed = await send(wav, randomUUID(), { confirm: fresh.id });
  assert.equal(confirmed.status, 200);
  assert.equal(calls.length, count);
  assert.equal((await records.quests.read()).xp, 10);
  assert.equal((await records.quests.read()).nodes[0]!.report, '1章読んだ');
  assert.equal((await click(fresh.id)).status, 409);
  const board = await records.quests.read();
  await records.quests.change({ schemaVersion: '2.0', epoch, revision: board.revision, operation: randomBytes(16).toString('hex'),
    action: 'reopen', id: board.nodes[0]!.id });
  question = '読書のクエストを完了。1章読んだ';
  advance(61000);
  const photo = packPhoto(wav, await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).jpeg().toBuffer());
  const proposal = await (await send(photo, randomUUID(), { photo: true })).json();
  assert.ok(proposal.change);
  assert.equal((await records.quests.read()).xp, 0);
  question = '確定';
  assert.equal((await send(photo, randomUUID(), { photo: true, confirm: proposal.change.id })).status, 200);
  assert.equal((await records.quests.read()).xp, 0);
  question = '読書のクエストを完了。1章読んだ';
  const lastTurn = randomUUID();
  const { change: last } = await ask(lastTurn);
  const confirm = () => send(JSON.stringify({ id: last.id }), lastTurn, { button: true });
  assert.equal((await confirm()).status, 200);
  assert.equal((await confirm()).status, 409);
  assert.equal((await records.quests.read()).xp, 10);
});

test('the simulator sends the displayed change ID for button and voice confirmation', async () => {
  const id = randomUUID();
  let state: Turn = { stage: 'idle' };
  const requests: Request[] = [];
  const talk = new PushToTalk(t => { state = t; }, () => assert.fail(), async () => ({ finish: () => wav, cancel() {} }),
    async (path, init) => {
      requests.push(new Request('https://fixture.invalid' + path, init));
      return Response.json({ question: '質問', text: '返答', reply: '返答', expression: 'review',
        ...(requests.length % 2 ? { change: { id, text: '朝食 500 → 600 kcal' } } : {}) });
    });
  await talk.start(false);
  await talk.finish(false);
  talk.end();
  assert.equal(state.answer?.change?.id, id);
  await talk.confirm();
  assert.equal(requests[1]!.url.endsWith('/confirm'), true);
  assert.deepEqual(await requests[1]!.json(), { id });
  assert.equal(requests[1]!.headers.get('x-talos-turn'), requests[0]!.headers.get('x-talos-turn'));
  await talk.start(false);
  await talk.finish(false);
  talk.end();
  await talk.start(false);
  await talk.finish(false);
  assert.equal(requests[3]!.headers.get('x-talos-confirm'), id);
  talk.end();
  await talk.start(false);
  await talk.finish(false);
  talk.end();
  talk.cancel();
  await talk.confirm();
  assert.equal(requests.length, 5);
});

test('an authenticated photo turn shares conversation, speech and AI reservations without retaining the image', async () => {
  const { send, calls, store, devices, records } = await setup(async () => 'この写真をどう思う？');
  const jpeg = await sharp({ create: { width: 1024, height: 768, channels: 3, background: 'blue' } })
    .withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const payload = packPhoto(wav, jpeg);
  const turn = randomUUID();
  assert.equal((await send(payload, turn, { photo: true, auth: 'bad' })).status, 401);
  assert.equal((await send(wav)).status, 200);
  const response = await send(payload, turn, { photo: true, speak: true });
  assert.equal(response.status, 200);
  const reply = await response.json();
  assert.equal(reply.expression, 'review');
  assert.ok(reply.ticket);
  assert.equal((await send(JSON.stringify({ ticket: reply.ticket }), turn, { audio: true })).headers.get('content-type'), 'audio/pcm');
  assert.equal((await send(payload, turn, { photo: true })).status, 409);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.recent.length, 1);
  const image = calls[1]!.images[0]!;
  const meta = await sharp(Buffer.from(image.split(',')[1]!, 'base64')).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.deepEqual([meta.width, meta.height], [384, 512]);
  assert.equal(meta.exif, undefined);
  assert.equal(meta.orientation, undefined);
  assert.equal((await send(wav)).status, 200);
  assert.equal(calls[2]!.recent.length, 2);
  assert.deepEqual(calls[2]!.images, []);
  const budget = (await store.query<{ chatImages: number; calls: number }>('BUDGET#'))[0]!.value;
  assert.equal(budget.chatImages, 1);
  assert.equal(budget.calls, 6);
  assert.equal((await records.read()).entries.length, 0);
  const saved = JSON.stringify([await store.query(''), await devices.query('')]);
  assert.equal(saved.includes('data:image'), false);
  assert.equal(saved.includes(image.split(',')[1]!), false);
});

test('invalid photo turns consume neither transcription time nor the AI budget', async () => {
  let recognized = 0;
  const { send, devices, store } = await setup(async () => { recognized++; return '写真'; });
  const create = { width: 2001, height: 2000, channels: 3 as const, background: 'red' };
  const tooLarge = await sharp({ create }).jpeg().toBuffer();
  const png = await sharp({ create: { ...create, width: 2, height: 2 } }).png().toBuffer();
  const malformed = packPhoto(wav, png);
  new DataView(malformed.buffer).setUint32(0, 0xffffffff, true);
  for (const bytes of [new Uint8Array(3), malformed, packPhoto(wav, png), packPhoto(wav, tooLarge),
    packPhoto(wav, new Uint8Array([255, 216, 255, 217])), packPhoto(new Uint8Array(44), png)]) {
    assert.equal((await send(bytes, randomUUID(), { photo: true })).status, 400);
  }
  assert.equal((await send(new Uint8Array(maxPhotoTurnBytes + 1), randomUUID(), { photo: true })).status, 413);
  assert.throws(() => packPhoto(wav, new Uint8Array(maxPhotoBytes + 1)));
  assert.equal(recognized, 0);
  assert.equal((await store.query('BUDGET#')).length, 0);
  assert.equal((await devices.query('STT#')).length, 0);
});

test('photo capture is local until recording finishes and cancellation discards the frame', async () => {
  const states: Turn[] = [];
  const requests: Request[] = [];
  const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'green' } }).jpeg().toBuffer();
  const image = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  const talk = new PushToTalk(t => states.push(t), () => assert.fail(), async () => ({ finish: () => wav, cancel() {} }),
    async (path, init) => {
      requests.push(new Request('https://fixture.invalid' + path, init));
      return Response.json({ question: 'どう？', reply: '素敵だわ。', text: '素敵だわ。', expression: 'happy' });
    }, async () => image);
  await talk.shoot();
  assert.equal(states.at(-1)?.photo, image);
  assert.equal(requests.length, 0);
  await talk.start(false);
  talk.cancelRecording();
  assert.equal(states.at(-1)?.photo, undefined);
  assert.equal(requests.length, 0);
  await talk.shoot();
  await talk.start(false);
  await talk.finish(false);
  const req = requests[0]!;
  assert.equal(new URL(req.url).pathname, photoPath);
  assert.equal(req.headers.get('content-type'), 'application/octet-stream');
  assert.equal(req.headers.get('x-talos-speak'), null);
  const parts = unpackPhoto(new Uint8Array(await req.arrayBuffer()))!;
  assert.deepEqual(parts.wav, wav);
  assert.deepEqual(Buffer.from(parts.jpeg), jpeg);
  assert.equal(states.at(-1)?.photo, undefined);
  assert.equal(states.at(-2)?.analyzingPhoto, true);
  assert.deepEqual(states.slice(-6).map(s => s.stage), ['capture', 'photo', 'permission', 'recording', 'thinking', 'speaking']);
  talk.end();
  await talk.start(false);
  await talk.finish(false);
  assert.equal(new URL(requests[1]!.url).pathname, conversationPath);
  talk.end();
});

test('denied camera, late camera completion and network failure cannot leave a photo pending', async () => {
  const states: Turn[] = [];
  let resolve!: (value: string) => void;
  let attempt = 0;
  const talk = new PushToTalk(t => states.push(t), () => assert.fail(), async () => ({ finish: () => wav, cancel() {} }),
    async () => { throw new Error('offline'); }, async () => {
      attempt++;
      if (attempt === 1) throw new DOMException('', 'NotAllowedError');
      if (attempt === 2) return new Promise<string>(r => { resolve = r; });
      return 'data:image/jpeg;base64,/9j/2Q==';
    });
  await talk.shoot();
  assert.match(states.at(-1)!.error!, /カメラの使用/);
  const late = talk.shoot();
  talk.cancel();
  resolve('late');
  await late;
  assert.equal(states.at(-1)?.stage, 'idle');
  await talk.shoot();
  await talk.start(false);
  await talk.finish(false);
  assert.equal(states.at(-1)?.stage, 'error');
  assert.equal(states.at(-1)?.photo, undefined);
});

test('camera releases tracks on frame failure and when permission arrives after cancellation', async t => {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  const doc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (previous) Object.defineProperty(navigator, 'mediaDevices', previous);
    else Reflect.deleteProperty(navigator, 'mediaDevices');
    if (doc) Object.defineProperty(globalThis, 'document', doc);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  let stopped = 0;
  const stream = { getTracks: () => [{ stop: () => { stopped++; } }] };
  const video = Object.assign(new EventTarget(), { pause() {}, async play() { throw new Error('No frame'); } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => video } });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => stream } });
  await assert.rejects(takePhoto(new AbortController().signal), /No frame/);
  assert.equal(stopped, 1);
  const controller = new AbortController();
  const late = takePhoto(controller.signal);
  controller.abort();
  await assert.rejects(late, { name: 'AbortError' });
  assert.equal(stopped, 2);
});

test('Talos lists remaining quests even after a meal question and speaks the answer', async () => {
  let question = '昨日の食事は？';
  const { send, records, calls, store } = await setup(async () => question);
  const add = async (title: string, phase: 'todo' | 'active' | 'cancelled' | 'postponed', due: string | null) => {
    const { epoch, revision } = await records.quests.read();
    await records.quests.change({ action: 'save', id: null, origin: 'manual', schemaVersion: '2.0',
      operation: randomBytes(16).toString('hex'), epoch, revision, draft: { kind: 'quest', title, description: '',
        parentId: null, visibility: 'public', due, phase, repeat: 'none', xp: 10 } });
  };
  await add('読書', 'todo', '2027-01-01');
  await add('英語の復習', 'active', '2026-12-31');
  await add('延期した運動', 'postponed', null);
  await add('取消済み', 'cancelled', null);
  assert.equal((await send(wav)).status, 200);
  assert.equal((await store.get<{ context: { subject: string } }>('THEIACHAT'))?.value.context.subject, 'meal');
  question = 'クエストって残ってるの何がある？';
  const turn = randomUUID();
  const answer = await (await send(wav, turn, { speak: true })).json();
  assert.equal(answer.reply, '未完了の試練は3件だぞ。「英語の復習」「読書」「延期した運動」だ。');
  assert.equal(answer.text, answer.reply);
  assert.equal(calls.length, 1);
  assert.equal((await send(JSON.stringify({ ticket: answer.ticket }), turn, { audio: true })).headers.get('content-type'), 'audio/pcm');
  assert.equal((await store.get<{ context: null }>('THEIACHAT'))?.value.context, null);
  question = '進行中のクエストは何件？';
  assert.equal((await (await send(wav)).json()).reply, '進行中の試練は1件だぞ。');
});
