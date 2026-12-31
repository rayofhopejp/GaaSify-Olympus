import { MuseApi } from '../services/theia/src/muse.js';
import { defaults } from '../services/talos/src/muse-lines.js';
import { lines } from '@gaasify/contracts/persona';
import { MailBot } from '../services/bot/src/core.js';
import { mockPhoto } from './mock-photo.js';
import { mockSpeech } from './mock-speech.js';
import { Announcements } from '../services/speech/src/announcements.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { MemoryBotStore } from '@gaasify/adapters/bot';
import { defaultBotConfig } from '@gaasify/contracts/bot';
import { Records } from '../services/theia/src/history.js';
import { Conversation } from '../services/talos/src/conversation.js';
import { TalosApi, deviceRecord } from '../services/talos/src/api.js';
import { prefix } from '../services/talos/src/protocol.js';

export async function mockTalos(editDemo = false, clipFolder?: string) {
  const devices = new MemoryBotStore();
  const data = new MemoryBotStore();
  const token = randomBytes(8).toString('hex') + '.' + randomBytes(32).toString('hex');
  const device = deviceRecord(token);
  await devices.commit([], [{ ...device, value: { ...device.value, editEnabled: editDemo } }]);
  await data.commit([], [{ key: 'CONFIG', value: { ...defaultBotConfig(Date.now()), aiEnabled: true } }]);
  const announcements = new Announcements(new MemoryBotStore());
  const speech = mockSpeech(clipFolder);
  const records = new Records(data, Date.now, {
    chatMicros: () => 1, async chat(input) {
      if (input.images[0]) return mockPhoto(input.images[0]);
      if (input.targets?.length) return { inputTokens: 1, outputTokens: 1, result: {
        expression: 'review', reply: 'むむっ、変更案を一緒に確かめよう！', profile: '', summary: '', forget: [], lookup: '',
        edit: { type: 'record', target: 1, title: null, value: 600, note: null, report: null, date: null },
      } };
      return { inputTokens: 1, outputTokens: 1, result: { expression: 'normal', reply: lines.normal,
        profile: '', summary: '', forget: [], lookup: input.question } };
    },
  });
  let next = 0;
  if (editDemo) await data.commit([], [{ key: 'MEAL#demo', value: {
    state: 'done', submittedAt: Date.now(), summary: '朝食', kcal: 500, message: '朝食',
  } }]);
  const recognize = async () => editDemo ? (next++ === 0 ? '朝食を600kcalに修正して' : '確定') : 'こんにちは、GaaSify。';
  const conversation = new Conversation(devices, records, recognize, Date.now, speech);
  const integration = new MemoryBotStore();
  const muse = new MuseApi(records, integration, Date.now, speech);
  const session = { key: 'demo', revision: null };
  const { key } = await muse.change({ action: 'issue', version: 0 }, session, integration);
  await muse.change({ action: 'enable', version: 1 }, session, integration);
  await muse.change({ action: 'talos', version: 1, options: { ...defaults, enabled: true } }, session, integration);
  const api = new TalosApi(devices, records, Date.now, speech, announcements, conversation, muse.talos);
  const bot = new MailBot(data, { now: Date.now }, 'mock.invalid', announcements);
  const send = (path: string, body?: string | Uint8Array<ArrayBuffer>, headers?: Record<string, string>) => api.handle(new Request('https://talos.example.invalid' + path, {
    method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
    ...(body ? { body } : {}),
  }));
  async function postDiscord() {
    const notice = bot.exerciseNotice('**運動の奉告** 散歩・30分\n神の祝福 45/100\n' + lines.happy,
      await bot.config(), { score: 45, text: lines.happy });
    await data.commit([], [notice]);
    await bot.flush({ async send() { /* Local Discord delivery succeeded. */ } });
    return { text: lines.happy };
  }
  async function postMuse() {
    const response = await muse.handle(new Request('https://talos.example.invalid/api/v1/muse/talos-speech', {
      method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientSpeechId: randomUUID(), kind: 'blessing', text: lines.happy }),
    }));
    const result = await response.json();
    if (!response.ok || result.status !== 'queued') throw new Error('Mock speech unavailable');
    return result;
  }
  async function museEvents() {
    const result = await muse.handle(new Request('https://talos.example.invalid/api/v1/muse/events', {
      headers: { Authorization: 'Bearer ' + key },
    }));
    return result.json();
  }
  return { send, postDiscord, postMuse, museEvents };
}

if (process.argv.includes('--client')) {
  const { send } = await mockTalos();
  const state = async () => (await send(prefix + 'state')).json();
  const event = JSON.stringify({ type: 'touch', eventId: randomUUID() });
  const before = await state();
  const first = await send(prefix + 'events', event);
  const after = await state();
  const retry = await send(prefix + 'events', event);
  if (first.status !== 202 || retry.status !== 200 || before.pose !== 'idle' || after.reaction?.pose !== 'happy' ||
      (await state()).revision !== after.revision) throw new Error('Unexpected API state');
  console.log('idle → happy / touch accepted / duplicate ignored');
}
