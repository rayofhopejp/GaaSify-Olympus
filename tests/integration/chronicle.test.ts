import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MemoryBotStore, OpenAIMailClassifier } from '@gaasify/adapters/bot';
import { DeliveryError } from '@gaasify/ports';
import { personaVersion } from '@gaasify/contracts/persona';
import { MailBot } from '../../services/bot/src/core.js';
import { deliverChronicles, entryKey, messages, morning } from '../../services/bot/src/chronicle.js';
import type { Journal } from '../../services/bot/src/chronicle.js';
import { TheiaApi } from '../../services/theia/src/api.js';
import { Records } from '../../services/theia/src/history.js';
import { chroniclePath } from '../../services/theia/src/chronicle.js';

const origin = 'https://theia.example.invalid';
const sample = () => ({ clientEntryId: randomUUID(), title: '他社AIチャットツール用のAPI・MCPの開発',
  summary: '家族に公開した記録を参照できるよう、読み取り専用APIを実装した。',
  links: ['https://github.com/example/project/pull/7'], tags: ['連携'] });

async function setup() {
  let time = Date.parse('2026-12-29T12:00:00Z'); // 21:00 in Tokyo
  const now = () => time;
  const store = new MemoryBotStore();
  const bot = new MailBot(store, { now });
  await bot.initialize();
  await bot.command('owner', 'owner', 'enable', { action: 'ai', enabled: true });
  const records = new Records(store, now);
  const api = new TheiaApi(records, new MemoryBotStore(), { async verify(password) {
    return password === 'owner' ? 'theia' : 'family';
  } }, origin, now);
  async function login(password: string) {
    const headers = { origin, 'X-Theia': '1', 'Content-Type': 'application/json' };
    const login = await api.handle(new Request(origin + '/api/login', { method: 'POST', headers, body: JSON.stringify({ password }) }));
    const { csrf } = await login.json();
    const cookie = login.headers.get('set-cookie')!;
    return (path: string, body?: object) => api.handle(new Request(origin + '/api/' + path, {
      headers: { ...headers, cookie, 'X-CSRF-Token': csrf }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    }));
  }
  const owner = await login('owner');
  const family = await login('family');
  async function change(path: string, action: string, fields = {}) {
    const { version } = await (await owner(path)).json();
    const response = await owner(path, { version, action, ...fields });
    assert.equal(response.status, 200);
    return response.json();
  }
  const { key } = await change('chronicle-settings', 'issue');
  const muse = (await change('muse-settings', 'issue')).key;
  await change('muse-settings', 'enable');
  function send(body: object, token = key, path = chroniclePath) {
    return api.handle(new Request(origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token }, body: JSON.stringify(body) }));
  }
  const get = (path: string, token = muse) => api.handle(new Request(origin + '/api/v1/muse/' + path, {
    headers: { Authorization: 'Bearer ' + token },
  }));
  const list = async () => (await (await owner('chronicle')).json()).entries;
  const discord: string[] = [];
  const slack: string[] = [];
  const requests: { messages: { content: string }[] }[] = [];
  let bad = false;
  let failed = false;
  let ambiguous = false;
  const ai = new OpenAIMailClassifier('mock', async (_, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const data = { focus: bad ? '本番で全機能を公開した' : '読み取り専用API',
      first: 'ふふん、我はこういう工夫が好きだぞ！', second: 'おぬしのペースで進めるがよいぞ。', third: null };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(data) } }] });
  });
  const tick = () => deliverChronicles(bot, ai, async () => ({
    discord: { send: async (_id, text) => { discord.push(text); } },
    slack: { destination: 'mock', send: async text => {
      if (failed) throw new DeliveryError(true);
      slack.push(text);
      if (ambiguous) throw new Error('connection lost');
    } },
  }));
  return { now, store, bot, records, owner, family, change, send, get, key, muse, list, tick, discord, slack, requests,
    advance: (hours: number) => { time += hours * 3600000; },
    fail: (value: boolean) => { failed = value; }, invalid: (value: boolean) => { bad = value; },
    uncertain: () => { ambiguous = true; } };
}

test('chronicle keys are write-only, independently revocable and rate limited', async () => {
  const t = await setup();
  const data = sample();
  assert.equal((await t.send(data, t.muse)).status, 401);
  assert.equal((await t.get('chronicle', t.key)).status, 401);
  assert.equal((await t.send(data, t.key, '/api/v1/muse/proposals')).status, 401);
  assert.equal((await t.family('chronicle-settings')).status, 403);
  assert.equal((await t.family('chronicle-settings', { action: 'issue', version: 1 })).status, 403);
  assert.equal((await t.send(data, '', chroniclePath + '?key=invalid')).status, 401);
  assert.equal((await t.send(data, '')).status, 401);
  assert.equal((await t.send({ ...data, extra: 1 })).status, 400);
  assert.equal((await t.send({ ...data, summary: 'あ'.repeat(2001) })).status, 400);
  assert.equal((await t.send({ ...data, links: ['https://github.com/org/project/pull/1?token=x'] })).status, 400);
  for (const summary of ['API key: secret-value', 'Bearer ' + 'x'.repeat(40), '住所: 東京都', 'test@example.invalid', '090-1234-5678']) {
    assert.equal((await t.send({ ...data, summary })).status, 400);
  }
  assert.equal((await t.list()).length, 0);
  assert.ok(!JSON.stringify(await t.store.query('CHRONICLE#')).includes(t.key));
  for (let i = 0; i < 10; i++) assert.equal((await t.send(sample())).status, 202);
  const limited = await t.send(sample());
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '3600');
  t.advance(1);
  assert.equal((await t.send(sample())).status, 202);
  await t.change('chronicle-settings', 'revoke');
  assert.equal((await t.send(sample())).status, 401);
  assert.equal((await t.store.query('OUT#')).length, 1); // Only the original AI setting change.
  assert.equal((await t.store.query('CHRONICLE#AUDIT#')).filter(row => (row.value as { action: string }).action === 'settings').length, 2);
});

test('concurrent submissions create one public event, one reflection and one delivery per destination', async () => {
  const t = await setup();
  const data = sample();
  const add = async (scope: 'shared' | 'personal', text: string) => {
    const { memoryVersion } = await t.records.settings(undefined, scope);
    await t.records.editMemory({ version: memoryVersion, action: 'add', text, kind: 'profile' }, scope);
  };
  await add('shared', '読み取り専用APIを作りたい');
  await add('shared', '旅行が好き');
  await add('personal', '読み取り専用APIの秘密');
  const submissions = await Promise.all([t.send(data), t.send(data)]);
  assert.deepEqual(submissions.map(r => r.status).sort(), [200, 202]);
  const [a, b] = await Promise.all(submissions.map(r => r.json()));
  assert.deepEqual(a, b);
  assert.equal((await t.list()).length, 1);
  const notes = (await t.records.settings(undefined, 'shared')).items!;
  assert.equal(notes.filter(n => n.id.startsWith('chronicle-')).length, 1);
  assert.deepEqual((await t.records.settings()).items!.map(n => n.text), ['読み取り専用APIの秘密']);
  assert.equal(t.requests.length, 0);
  const events = await (await t.get('events')).json();
  assert.equal(events.events.length, 1);
  assert.equal(events.events[0].type, 'chronicle');
  assert.equal(events.events[0].title, data.title);
  assert.equal((await (await t.get('events?since=' + events.nextCursor)).json()).events.length, 0);
  await Promise.all([t.tick(), t.tick()]);
  assert.equal(t.requests.length, 1);
  assert.match(t.requests[0]!.messages[0]!.content, new RegExp(personaVersion));
  assert.deepEqual(JSON.parse(t.requests[0]!.messages[1]!.content).memory, ['読み取り専用APIを作りたい']);
  assert.equal(t.discord.length + t.slack.length, 0);
  t.advance(11.99);
  await t.tick();
  assert.equal(t.discord.length, 0);
  t.advance(0.01);
  await Promise.all([t.tick(), t.tick()]);
  await t.tick();
  assert.equal(t.discord.length, 1);
  assert.deepEqual(t.discord, t.slack);
  assert.match(t.discord[0]!, /^日誌:他社AI/);
  const { entries } = await (await t.get('chronicle')).json();
  assert.deepEqual(Object.keys(entries[0]).sort(), ['createdAt', 'id', 'reflection', 'summary', 'tags', 'title']);
  assert.ok(Array.from(entries[0].reflection).length <= 200);
  assert.match(entries[0].reflection, /おぬし.*我/);
  assert.ok(entries[0].reflection.split(/[。！？]/u).filter(Boolean).length <= 4);
  const audit = JSON.stringify(await t.store.query('CHRONICLE#AUDIT#'));
  for (const text of [data.title, data.summary, entries[0].reflection]) assert.ok(!audit.includes(text));
  assert.match(audit, /generation/);
  assert.match(audit, /discord/);
  assert.match(audit, /slack/);
});

test('editing and deletion are owner-only and a diary creates one shared note without approval', async () => {
  const t = await setup();
  const data = sample();
  const { id } = await (await t.send(data)).json();
  const entry = (await t.list())[0];
  const memo = await t.records.sharedMemory();
  assert.match(memo.profile, /2026-12-29 日誌: .*読み取り専用API/);
  const inputs: import('@gaasify/ports/bot').ChatInput[] = [];
  const chat = new Records(t.store, t.now, {
    chatMicros: () => 1,
    async chat(input) {
      inputs.push(input);
      return { inputTokens: 1, outputTokens: 1, result: { reply: 'ふふん、覚えておるぞ！', profile: '', summary: '',
        lookup: '', forget: [1] } };
    },
  });
  const ask = async (question: string) => chat.chat({ version: (await chat.chat()).version, question,
    period: 'day', start: '2026-12-29', end: '2026-12-29' });
  await ask('最近の神の日誌を教えて');
  assert.deepEqual(inputs[0]!.sharedNotes, [memo.profile]);
  assert.equal(inputs[0]!.profile, '');
  assert.equal(inputs[0]!.summary, '');
  assert.deepEqual(await chat.sharedMemory(), memo);
  assert.equal((await chat.settings()).items?.length, 0);
  await ask('今日はいい天気だね');
  assert.equal(inputs[1]!.sharedNotes, undefined);
  assert.equal((await t.family('chronicle', { id, version: entry.version, action: 'delete' })).status, 403);
  const family = (await (await t.family('chronicle')).json()).entries[0];
  assert.equal(family.title, data.title);
  assert.equal(family.version, undefined);
  const edit = { id, version: (await t.list())[0].version, action: 'edit', title: '改'.repeat(40), summary: data.summary };
  assert.equal((await t.owner('chronicle', edit)).status, 200);
  assert.match((await t.records.sharedMemory()).profile, /改{40}/);
  assert.equal((await (await t.get('events')).json()).events[0].title, '改'.repeat(30));
  const settings = await t.records.settings(undefined, 'shared');
  await t.records.editMemory({ version: settings.memoryVersion, action: 'edit', id: settings.items![0]!.id, text: '本人のメモ' }, 'shared');
  assert.equal((await t.owner('chronicle', { ...edit, version: (await t.list())[0].version, title: '別の題名' })).status, 200);
  assert.equal((await t.records.sharedMemory()).profile, '本人のメモ');
  assert.equal((await t.owner('chronicle', { id, version: (await t.list())[0].version, action: 'delete' })).status, 200);
  assert.equal((await t.send(data).then(r => r.json())).status, 'deleted');
  assert.deepEqual(await t.list(), []);
  assert.deepEqual((await (await t.get('events')).json()).events, []);
  assert.deepEqual((await (await t.get('chronicle')).json()).entries, []);
  assert.deepEqual((await t.store.get(entryKey(id)))?.value, { deleted: true });
  t.advance(12);
  await t.tick();
  assert.equal(t.discord.length + t.slack.length, 0);
});

test('invalid AI output does not suppress the diary; only failed destinations can be retried', async () => {
  const t = await setup();
  await t.change('chronicle-settings', 'save', { discord: true, slack: true, delayNight: false });
  t.invalid(true);
  t.fail(true);
  const { id } = await (await t.send(sample())).json();
  await t.tick();
  const row = (await t.list())[0];
  assert.equal(row.generation, 'failed');
  assert.equal(row.reflection, null);
  assert.equal(row.discord, 'done');
  assert.equal(row.slack, 'failed');
  assert.equal(t.discord.length, 1);
  assert.doesNotMatch(t.discord[0]!, /本番で全機能/);
  assert.equal((await t.owner('chronicle', { id, version: row.version, action: 'retry', channel: 'discord' })).status, 400);
  t.invalid(false);
  t.fail(false);
  assert.equal((await t.owner('chronicle', { id, version: row.version, action: 'regenerate' })).status, 200);
  await t.tick();
  assert.ok((await t.list())[0].reflection);
  assert.equal((await t.owner('chronicle', { id, version: (await t.list())[0].version, action: 'retry', channel: 'slack' })).status, 200);
  await t.tick();
  assert.equal(t.slack.length, 1);
  assert.equal(t.discord.length, 1);
  t.uncertain();
  await t.send(sample());
  await t.tick();
  await t.tick();
  assert.equal(t.slack.length, 2);
  assert.ok((await t.list()).some((entry: { slack: string }) => entry.slack === 'uncertain'));
});

test('local morning boundaries, notification preferences, recent limits and long summaries', async () => {
  const t = await setup();
  const config = await t.bot.config();
  assert.equal(morning(t.now(), config), t.now() + 12 * 3600000);
  assert.equal(morning(t.now() - 1, config), t.now() - 1);
  assert.equal(morning(t.now(), { ...config, defense: { ...config.defense, timezone: 'UTC-05:30' } }), t.now() + 2.5 * 3600000);
  await t.change('chronicle-settings', 'save', { discord: false, slack: true, delayNight: false });
  for (let i = 0; i < 6; i++) {
    assert.equal((await t.send({ ...sample(), summary: '🍀'.repeat(2000) })).status, 202);
    t.advance(0.01);
  }
  await t.tick();
  await t.tick();
  assert.equal(t.discord.length, 0);
  assert.equal(t.slack.length, 6);
  const recent = await (await t.get('chronicle')).json();
  assert.equal(recent.entries.length, 5);
  assert.ok(recent.entries[0].createdAt > recent.entries[1].createdAt);
  assert.equal(Array.from(recent.entries[0].summary).length, 2000);
  assert.equal((await t.get('chronicle?limit=21')).status, 400);
  assert.equal((await (await t.get('chronicle?limit=1')).json()).entries.length, 1);
  const raw = (await t.store.get<Journal>(entryKey(recent.entries[0].id)))!.value;
  assert.ok(messages(raw).length <= 1900);
  assert.ok(!/[\uD800-\uDBFF]…/.test(messages(raw)));
})

test('stopping notifications cancels delayed delivery, even after re-enabling; disabled AI keeps the record', async () => {
  const t = await setup();
  await t.send(sample());
  await t.tick();
  await t.bot.command('owner', 'owner', 'stop', { action: 'notifications', enabled: false });
  await t.bot.command('owner', 'owner', 'start', { action: 'notifications', enabled: true });
  await t.bot.command('owner', 'owner', 'no-ai', { action: 'ai', enabled: false });
  t.advance(12);
  await t.tick();
  assert.equal(t.discord.length + t.slack.length, 0);
  assert.equal((await t.list())[0].discord, 'skipped');
  await t.send(sample());
  await t.tick();
  assert.equal(t.requests.length, 1);
  assert.equal(t.discord.length, 1);
  assert.equal((await t.list())[0].reflection, null);
  assert.equal((await t.list()).length, 2);
});

test('a deleted recent entry leaves room for an older one, and public links are never exposed to Muse', async () => {
  const t = await setup();
  for (let i = 0; i < 3; i++) {
    await t.send(sample());
    t.advance(0.1);
  }
  const [latest, prior] = await t.list();
  assert.equal((await t.owner('chronicle', { id: latest.id, version: latest.version, action: 'delete' })).status, 200);
  const { entries } = await (await t.get('chronicle?limit=1')).json();
  assert.equal(entries[0].id, prior.id);
  assert.equal(entries[0].links, undefined);
});
