import { MuseApi } from '../services/theia/src/muse.js';
import { lines } from '@gaasify/contracts/persona';
import { randomUUID } from 'node:crypto';
import { Announcements } from '../services/speech/src/announcements.js';
import { TalosApi } from '../services/talos/src/api.js';
import { Conversation } from '../services/talos/src/conversation.js';
import { mockPhoto } from './mock-photo.js';
import { mockSpeech } from './mock-speech.js';
import { assets } from '../services/theia/src/assets.js';
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryBotStore } from '@gaasify/adapters/bot';
import { defaultBotConfig } from '@gaasify/contracts/bot';
import { TheiaApi, headers } from '../services/theia/src/api.js';
import { Records } from '../services/theia/src/history.js';

// Local-only demo using fake records and an ephemeral TLS certificate.
const folder = mkdtempSync(join(tmpdir(), 'theia-'));
const key = join(folder, 'key.pem');
const cert = join(folder, 'certificate.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
  '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
const tls = { key: readFileSync(key), cert: readFileSync(cert) };
rmSync(folder, { recursive: true });
const store = new MemoryBotStore();
const now = Date.now();
await store.commit([], [{ key: 'CONFIG', value: { ...defaultBotConfig(now), aiEnabled: true, meal: { kcal: 1800, cutoff: '06:00', since: now - 86400000 } } }]);
const records = new Records(store, Date.now, {
  async coach(input) {
    const detail = input.image ? '写真も届いたぞ！' : 'おぬしのペースがよいぞ！';
    return { result: { reply: `${input.custom ?? input.activity}で${input.seconds}秒だな！ ${input.final ? 'よくやったぞ！' : detail}`, expression: 'happy' },
      inputTokens: 1, outputTokens: 1 };
  },
  chatMicros: () => 1, async chat(input) {
    if (input.allowAddition && input.question.includes('おにぎり')) {
      return { result: { reply: 'ふふん！ 登録の前に一緒に確かめよう。', profile: '', summary: '', forget: [], lookup: '',
        addition: { category: 'meal', title: 'おにぎり2個', currency: 'kcal', value: 400, date: null, minutes: null, mets: null, explanation: null } },
        inputTokens: 1, outputTokens: 1 };
    }
    if (input.images[0]) return mockPhoto(input.images[0]);
    return { result: { reply: lines.happy, expression: 'happy',
      profile: '', summary: '', forget: [], lookup: input.question,
      edit: input.targets?.length && input.question.includes('食事') ?
        { type: 'record', target: 1, value: 600, title: null, note: null, date: null, report: null } : null,
      proposal: /試練|クエスト/.test(input.question) ? { title: '10分読書する', description: '好きな本を1章だけ読んでみる。' } : null }, inputTokens: 1, outputTokens: 1 };
  },
});
for (let i = 0; i < 30; i++) {
  const at = now - i * 86400000;
  const date = new Date(at + 32400000).toISOString().slice(0, 10);
  await store.commit([], [
    { key: 'MEALREPORT#day#' + date, value: { period: 'day', state: 'done', outcome: i % 3 ? 'reward' : 'penalty',
      score: i % 3 ? 30 : 60, count: i % 3 ? 3 : 2, kcal: 1500, message: '食事の記録を確認した。',
      start: date, end: date } },
    { key: 'SPEND#' + i, value: { receivedAt: at, amountJPY: (i * 743 + 1270) % 5800, category: i % 2 ? 'purchase' : 'delivery' } },
    { key: 'MEAL#' + i, value: { submittedAt: at, occurredAt: at - 120000, state: 'done', kcal: (i * 137 + 530) % 1700,
      message: '食事の推定結果を記録した。' } },
  ]);
}
const origin = 'https://127.0.0.1:8443';
const devices = new MemoryBotStore();
await devices.commit([], [{ key: 'DEVICE#' + 'a'.repeat(16), value: { active: true, digest: 'demo' } }]);
const auth = new MemoryBotStore();
const speech = mockSpeech();
const announcements = new Announcements(new MemoryBotStore());
const talk = new Conversation(auth, records, async () => 'こんにちは、GaaSify。', Date.now, speech, devices);
const muse = new MuseApi(records, new MemoryBotStore(), Date.now, speech);
const talos = new TalosApi(auth, records, Date.now, speech, announcements, talk, muse.talos);
const api = new TheiaApi(records, auth, { async verify(p) { return p === 'demo' ? 'theia' : p === 'family' ? 'family' : false; } }, origin, Date.now, speech, devices, talos, muse);
const announced = new Set<string>();
createServer(tls, async (req, res) => {
  try {
    const path = (req.url ?? '/').split('?')[0]!;
    const asset = assets.get(path);
    if (asset) {
      res.writeHead(200, { ...headers, 'Content-Type': asset[1]! });
      res.end(readFileSync('.build/theia/' + asset[0]));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const result = await api.handle(new Request(origin + req.url, { method: req.method ?? 'GET',
      headers: req.headers as Record<string, string>, ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) }));
    const connection = req.headers['x-talos-voice'];
    if (result.ok && path === '/api/talos/state' && typeof connection === 'string' && connection.length === 32) {
      // One local notification on each new listening connection, without external services.
      if (!announced.has(connection)) {
        announced.add(connection);
        await announcements.publish(randomUUID(), { text: lines.happy, pose: 'happy' });
      }
    }
    res.writeHead(result.status, Object.fromEntries(result.headers));
    res.end(Buffer.from(await result.arrayBuffer()));
  } catch { res.writeHead(400).end(); }
}).listen(8443, '127.0.0.1', () => console.log('Local mock: ' + origin));
