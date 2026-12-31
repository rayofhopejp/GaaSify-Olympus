import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { marshall } from '@aws-sdk/util-dynamodb';
import { DiscordBotNotifier, MemoryBotStore } from '@gaasify/adapters/bot';
import type { Change, Draft } from '@gaasify/contracts/quest';
import type { MealAI } from '@gaasify/ports/bot';
import { MailBot } from '../../services/bot/src/core.js';
import { commitEvent, eventPrefix, pruneEvents, reportEvent } from '../../services/bot/src/muse-events.js';
import { TheiaApi } from '../../services/theia/src/api.js';
import { MuseApi } from '../../services/theia/src/muse.js';
import { Records } from '../../services/theia/src/history.js';
import { dailyCalories, entriesInRange, scoresInRange, scoreTotals, totals, weightTotals } from '../../services/theia/src/model.js';
import { NOW } from '../helpers.js';

const day = 86400000;
const origin = 'https://theia.example.invalid';
const sentinels = ['MAIL_BODY', 'PRIVATE_ADDRESS', 'ORDER_NUMBER', 'PRODUCT_NAME', 'EXPLANATION', 'PRIVATE_MEMORY', 'RATIONALE'];
const secretText = sentinels.join(' ');
const clean = (value: unknown) => {
  for (const secret of sentinels) assert.ok(!JSON.stringify(value).includes(secret));
};
const fields = (value: object, names: string) => assert.deepEqual(Object.keys(value).sort(), names.split(' ').sort());

async function setup() {
  let time = NOW;
  const now = () => time;
  const store = new MemoryBotStore();
  const auth = new MemoryBotStore();
  const integration = new MemoryBotStore();
  const bot = new MailBot(store, { now });
  await bot.initialize();
  const records = new Records(store, now);
  const muse = new MuseApi(records, integration, now);
  const api = new TheiaApi(records, auth, { async verify(p) { return p === 'owner' ? 'theia' : 'family'; } },
    origin, now, undefined, undefined, undefined, muse);
  async function login(password: string) {
    const headers = { 'X-Theia': '1', 'Content-Type': 'application/json', origin };
    const result = await api.handle(new Request(origin + '/api/login', { method: 'POST', headers, body: JSON.stringify({ password }) }));
    const cookie = result.headers.get('set-cookie')!;
    const { csrf } = await result.json();
    return (body?: unknown, token = csrf) => api.handle(new Request(origin + '/api/muse-settings', {
      headers: { ...headers, cookie, 'X-CSRF-Token': token }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    }));
  }
  const settings = await login('owner');
  async function change(action: string) {
    const { version } = await (await settings()).json();
    const response = await settings({ version, action });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function get(path: string, key?: string, options: RequestInit = {}) {
    return api.handle(new Request(origin + '/api/v1/muse/' + path, {
      headers: key ? { Authorization: 'Bearer ' + key } : {}, ...options,
    }));
  }
  async function connect() {
    const { key } = await change('issue');
    await change('enable');
    return (path: string) => get(path, key);
  }
  async function quest(change: Change) {
    const { epoch, revision } = await bot.quests.read();
    return bot.quests.change({ ...change, schemaVersion: '2.0', epoch, revision, operation: randomBytes(16).toString('hex') });
  }
  async function create(fields: Partial<Draft>) {
    const draft: Draft = { title: '読書', description: secretText, kind: 'quest', phase: 'todo', parentId: null, visibility: 'public',
      due: null, repeat: 'none', xp: 10, ...fields };
    return (await quest({ action: 'save', id: null, origin: 'manual', draft })).id;
  }
  return { store, auth, integration, bot, records, api, now, login, settings, change, connect, get, quest, create,
    advance: (ms: number) => { time += ms; } };
}

test('Muse is off by default, owner-only, and a key is returned only on issuance', async () => {
  const { settings, change, login, get, api, store, integration } = await setup();
  const family = await login('family');
  assert.equal((await family()).status, 403);
  assert.equal((await family({ action: 'issue', version: 0 })).status, 403);
  assert.equal((await settings({ action: 'issue', version: 0 }, 'invalid')).status, 403);
  const { key } = await change('issue');
  assert.match(key, /^[a-f0-9]{64}$/);
  for (const path of ['summary', 'quests', 'events', 'records']) {
    const response = await get(path, key);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'integration_disabled' });
  }
  await change('enable');
  assert.equal((await api.handle(new Request('http://theia.example.invalid/api/v1/muse/summary'))).status, 403);
  for (const response of [await get('quests'), await get('quests', 'invalid'), await get('quests?key=' + key)]) {
    assert.equal(response.status, 401);
  }
  assert.equal((await get('summary', key, { method: 'POST' })).status, 400);
  assert.equal((await get('summary?ignored=' + secretText, key)).status, 200);
  const status = await (await settings()).json();
  assert.equal(status.accessCount24h, 10);
  assert.equal(status.lastAccessAt, NOW);
  fields(status, 'enabled writeEnabled hasKey version lastAccessAt accessCount24h talos');
  assert.equal(status.writeEnabled, false);
  const rotated = await change('issue');
  assert.equal((await get('events', key)).status, 401);
  assert.equal((await get('events', rotated.key)).status, 200);
  await change('revoke');
  assert.equal((await get('events', rotated.key)).status, 401);
  await change('disable');
  assert.equal((await get('events', rotated.key)).status, 403);
  const audit = await integration.query('MUSE#ACCESS#');
  for (const item of audit) fields(item.value as object, 'at endpoint status count');
  const notices = await store.query<{ content: string }>('OUT#');
  assert.equal(notices.length, 0);
  const changes = await store.query<{ before: string; after: string }>('MUSEAUDIT#');
  assert.equal(changes.length, 5);
  assert.ok(changes.some(n => n.value.before.startsWith('OFF') && n.value.after.startsWith('ON')));
  for (const row of [status, audit, await store.query(''), await integration.query('')]) {
    const text = JSON.stringify(row);
    assert.ok(!text.includes(key) && !text.includes(rotated.key));
    clean(row);
  }
});

test('a failed settings transaction leaves no usable key or public notice', async () => {
  const { store, settings, integration } = await setup();
  store.failNextCommit = true;
  assert.equal((await settings({ action: 'issue', version: 0 })).status, 503);
  assert.equal((await integration.query('MUSE#CONFIG')).length, 0);
  assert.equal((await store.query('OUT#')).length, 0);
});

test('a request waiting for the ledger cannot release data after revocation', async () => {
  const { connect, records, change } = await setup();
  const read = await connect();
  const original = records.read.bind(records);
  records.read = async () => {
    const history = await original();
    await change('revoke');
    return history;
  };
  assert.equal((await read('summary')).status, 401);
});

test('summary shares Theia periods, corrected values, exclusions and currency units without exposing source text', async () => {
  const { store, records, connect, bot } = await setup();
  const read = await connect();
  const at = Date.parse('2026-12-27T05:30:00+09:00');
  const spend = { category: 'purchase', amountJPY: 500, receivedAt: NOW, title: secretText, note: secretText };
  const meal = { submittedAt: at, state: 'done', message: secretText };
  await store.commit([], [
    { key: 'SPEND#one', value: { ...spend, amountJPY: 500 } },
    { key: 'SPEND#two', value: { ...spend, amountJPY: null } },
    { key: 'SPEND#three', value: { ...spend, amountJPY: null, foreignAmount: { currency: 'USD', minorUnits: 1234 } } },
    { key: 'SPEND#repeat', value: { ...spend, amountJPY: 700, duplicateOf: 'one' } },
    { key: 'SPEND#early', value: { ...spend, occurredAt: at, amountJPY: 0, category: 'delivery' } },
    { key: 'MEAL#early', value: { ...meal, kcal: 700 } },
    { key: 'MEAL#one', value: { ...meal, submittedAt: NOW, kcal: 600 } },
    { key: 'MEAL#two', value: { ...meal, submittedAt: NOW, kcal: 800 } },
    { key: 'EXERCISE#one', value: { ...meal, submittedAt: NOW, kcal: 100, score: 30, summary: secretText } },
    { key: 'WEIGHT#one', value: { submittedAt: NOW, occurredAt: at, value: 7234, note: secretText } },
    { key: 'CASE#one', value: { ...spend, id: 'one', sourceKey: 'SPEND#one', openedAt: NOW, explanation: secretText,
      judgment: { score: 40, rationale: secretText } } },
    { key: 'CASE#zero', value: { ...spend, id: 'zero', openedAt: NOW, judgment: { score: 0, rationale: secretText } } },
    { key: 'MEALREPORT#day#2026-12-26', value: { period: 'day', start: '2026-12-26', end: '2026-12-26',
      state: 'done', outcome: 'reward', score: 30, message: secretText } },
    { key: 'THEIACHAT', value: { profile: secretText } },
    { key: 'MAIL#one', value: { body: secretText, matches: [] } },
  ]);
  const before = await records.read();
  const item = before.entries.find(e => e.value === 600)!;
  await records.save({ schemaVersion: '2.0', operation: randomUUID(), epoch: 0, id: item.id, revision: 0,
    occurredAt: NOW, title: '朝食', note: secretText, category: 'meal', currency: 'kcal', value: 400, excluded: null });
  const history = await records.read();
  const response = await read('summary?unknown=ignore');
  assert.equal(response.status, 200);
  const data = await response.json();
  fields(data, 'from to timezone spending meals exercise judgments blessings weight quests');
  assert.equal(data.from, '2026-12-21');
  assert.equal(data.to, '2026-12-27');
  const entries = entriesInRange(history, data.from, data.to);
  const scores = scoresInRange(history, data.from, data.to);
  const daily = dailyCalories(entries, 'kcal', history);
  assert.deepEqual(data.meals, { recordedDays: daily.recordedDays, achievedDays: 1, averageKcal: daily.value });
  assert.equal(data.meals.averageKcal, 950);
  assert.deepEqual(data.exercise, { count: 1, totalKcal: totals(entries, 'burn').value });
  assert.deepEqual(data.judgments, { count: 2, totalPoints: scoreTotals(scores, 'penalty').value });
  assert.deepEqual(data.blessings, { count: 2, totalPoints: scoreTotals(scores, 'reward').value });
  assert.deepEqual(data.weight, { kg: weightTotals(entries).value! / 100, date: '2026-12-27' });
  assert.deepEqual(data.quests, { openCount: 0, xp: 0, level: 1 });
  assert.deepEqual(data.spending, [
    { category: 'delivery', count: 1, totals: { JPY: 0 }, unknownAmountCount: 0 },
    { category: 'purchase', count: 3, totals: { JPY: 500, USD: 12.34 }, unknownAmountCount: 1 },
  ]);
  clean(data);
  const oneDay = await (await read('summary?from=2026-12-27&to=2026-12-27')).json();
  assert.equal(oneDay.meals.averageKcal, 1200);
  assert.equal(oneDay.meals.achievedDays, 0);
  await bot.command('owner', 'owner', 'visibility', { action: 'fields', value: 'category' });
  const hidden = await (await read('summary')).json();
  assert.deepEqual(hidden.spending[1].totals, {});
  for (const path of ['summary?from=2026-09-26&to=2026-12-27', 'summary?from=2026-02-29', 'summary?from=2027-01-01',
    'quests?limit=51', 'quests?status=done', 'events?limit=0', 'events?limit=101', 'events?since=bad']) {
    assert.equal((await read(path)).status, 400, path);
  }
  assert.equal((await read('summary?from=2026-09-27&to=2026-12-27')).status, 200);
});

test('quests include only open public branches in deadline order, and private XP never leaks', async () => {
  const { connect, create, quest } = await setup();
  const read = await connect();
  const goal = await create({ kind: 'goal', visibility: 'private', title: secretText });
  const project = await create({ kind: 'project', parentId: goal });
  const child = await create({ parentId: project, title: secretText, xp: 500 });
  await quest({ action: 'complete', id: child, report: secretText });
  await create({ parentId: project, title: secretText });
  await create({ visibility: 'private', title: secretText });
  await create({ phase: 'cancelled' });
  const active = await create({ due: '2026-12-30', phase: 'active' });
  const paused = await create({ due: '2026-12-29', phase: 'postponed' });
  const todo = await create({ kind: 'goal' });
  const done = await create({ xp: 110 });
  await quest({ action: 'complete', id: done, report: secretText });
  const list = await (await read('quests?status=open')).json();
  assert.deepEqual(list.quests.map((n: { id: string }) => n.id), [paused, active, todo]);
  for (const node of list.quests) fields(node, 'id title kind parentId status dueDate xp recurrence');
  clean(list);
  assert.equal((await (await read('quests?limit=1')).json()).quests.length, 1);
  assert.deepEqual((await (await read('summary')).json()).quests, { openCount: 2, xp: 110, level: 2 });
  const data = await (await read('events')).json();
  assert.equal(data.events.length, 1);
  clean(data);
});

test('commit-ordered events page through concurrent commits, replay and expire without notifying', async () => {
  const { bot, store, connect, records, now, advance, create, quest } = await setup();
  const read = await connect();
  const initial = await (await read('events')).json();
  const id = await create({ title: '本を読む' });
  await quest({ action: 'complete', id, report: secretText });
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  const record = { schemaVersion: '2.0', epoch: 0, id: '', revision: 0, excluded: null, note: secretText, title: secretText,
    operation: randomUUID(), occurredAt: NOW };
  await records.register({ record: { ...record, title: 'PRODUCT_NAME', category: 'exercise', currency: 'kcal', value: null },
    explanation: '', exercise: { minutes: 20, mets: 3 } });
  await records.register({ record: { ...record, operation: randomUUID(), category: 'purchase', currency: 'JPY', value: 700 },
    explanation: secretText });
  await bot.checkDeadlines({ estimateMicros: () => 1000, async judge() {
    return { result: { score: 40, reason: 'excess', rationale: secretText }, inputTokens: 10, outputTokens: 10 };
  } });
  const reports = ['day', 'week', 'month'] as const;
  await Promise.all(reports.map(period => commitEvent(store, now, [], [], reportEvent(period, 'reward', 30))));
  const notifications = await store.query('OUT#');
  const all = await (await read('events')).json();
  assert.equal(all.events.length, 6);
  assert.deepEqual(all.events.map((e: { type: string }) => e.type),
    ['quest_completed', 'blessing', 'judgment', 'daily_report', 'weekly_report', 'monthly_report']);
  fields(all, 'events nextCursor');
  for (const e of all.events) {
    fields(e, 'id type occurredAt title pose' + (e.type === 'quest_completed' ? '' : ' points'));
    assert.equal(e.occurredAt, NOW);
    assert.ok(e.title.length <= 30);
  }
  clean(all);
  const result = [];
  let cursor = initial.nextCursor;
  for (let i = 0; i < 3; i++) {
    const path = 'events?limit=2&since=' + cursor;
    const page = await (await read(path)).json();
    assert.deepEqual(await (await read(path)).json(), page);
    result.push(...page.events);
    cursor = page.nextCursor;
  }
  assert.deepEqual(result, all.events);
  assert.equal(new Set(result.map(e => e.id)).size, 6);
  assert.deepEqual(result.map(e => e.id).sort(), result.map(e => e.id));
  assert.deepEqual((await (await read('events?since=' + cursor)).json()).events, []);
  assert.deepEqual(await store.query('OUT#'), notifications);
  advance(day + 1);
  assert.deepEqual((await (await read('events')).json()).events, []);
  assert.equal((await (await read('events?since=' + initial.nextCursor)).json()).events.length, 6);
  advance(13 * day);
  assert.equal((await read('events?since=' + cursor)).status, 410);
  await pruneEvents(store, now());
  assert.equal((await store.query(eventPrefix)).length, 0);
  assert.deepEqual((await (await read('events')).json()).events, []);
});

test('events hide previously public completions after a parent becomes private and exclude flagged records', async () => {
  const { connect, create, quest, records, store, now } = await setup();
  const read = await connect();
  const goal = await create({ kind: 'goal' });
  const parentId = await create({ kind: 'project', parentId: goal });
  const id = await create({ parentId });
  await quest({ action: 'complete', id, report: secretText });
  await commitEvent(store, now, [], [], { type: 'blessing', title: '運動の祝福', entryId: 'a'.repeat(64), points: 30 });
  assert.equal((await (await read('events')).json()).events.length, 2);
  const old = (await records.quests.read()).nodes.find(n => n.id === goal)!;
  const draft: Draft = { kind: 'goal', title: old.title, description: old.description, parentId: null,
    visibility: 'private', phase: 'active', due: null, repeat: 'none', xp: 10 };
  await quest({ action: 'save', id: goal, draft, origin: 'manual' });
  await store.commit([], [{ key: 'THEIA#' + 'a'.repeat(64), value: { excluded: 'test' } }]);
  assert.deepEqual((await (await read('events?limit=1')).json()).events, []);
  assert.deepEqual((await (await read('summary')).json()).quests, { openCount: 0, xp: 0, level: 1 });
});

test('simultaneous polls cannot spend the same rate slot', async () => {
  const { connect } = await setup();
  const read = await connect();
  const responses = await Promise.all(Array.from({ length: 62 }, () => read('events')));
  assert.equal(responses.filter(r => r.status === 200).length, 60);
  assert.equal(responses.filter(r => r.status === 429 && r.headers.get('retry-after') === '60').length, 2);
});

test('rate limit has a rolling one-minute window, retry hint and audited count', async () => {
  const { connect, advance, integration } = await setup();
  const read = await connect();
  for (let i = 0; i < 60; i++) assert.equal((await read('events')).status, 200);
  advance(59999);
  const limited = await read('quests');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '1');
  advance(1);
  assert.equal((await read('summary')).status, 200);
  const audit = await integration.query<{ status: number; count: number }>('MUSE#ACCESS#');
  assert.equal(audit.filter(x => x.value.status === 429 && x.value.count === 0).length, 1);
});

test('real scheduled report commits its event exactly once', async () => {
  const { store, bot, connect, advance, now } = await setup();
  const read = await connect();
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  advance(-6 * 3600000);
  await bot.command('owner', 'owner', 'meals', { action: 'meal-settings', kcal: 1800, cutoff: '06:00' });
  advance(27 * 3600000);
  const ai: MealAI = { estimateMicros: () => 1000, async estimate() { throw new Error(); }, async report() { throw new Error(); } };
  await bot.meals.tick(ai);
  await bot.meals.tick(ai);
  const data = await (await read('events')).json();
  assert.ok(data.events.some((event: { type: string }) => event.type === 'daily_report'));
  assert.equal(data.events.filter((event: { type: string }) => event.type === 'daily_report').length, 1);
  assert.ok((await store.query(eventPrefix)).every(row => (row.value as { occurredAt: number }).occurredAt === now()));
});

const proposal = (type: string, payload: object) => ({ type, clientProposalId: randomUUID(), payload });
async function writable() {
  const context = await setup();
  const { key } = await context.change('issue');
  await context.change('enable');
  await context.change('enable_write');
  const send = (path: string, body?: unknown) => context.get(path, key, {
    method: body === undefined ? 'GET' : 'POST', ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const post = (body: unknown) => send('proposals', body);
  const propose = async (type: string, payload: object) => {
    const response = await post(proposal(type, payload));
    assert.equal(response.status, 200, type);
    return response.json();
  };
  const confirm = (id: string) => send('proposals/' + id + '/confirm', {});
  const reject = (id: string) => send('proposals/' + id + '/reject', {});
  const view = (id: string) => send('proposals/' + id);
  return { ...context, send, post, propose, confirm, reject, view };
}

test('write access is opt-in, independent of reads, and stopping it invalidates pending proposals', async () => {
  const { change, get, settings } = await setup();
  const { key } = await change('issue');
  await change('enable');
  const send = (path: string, method = 'GET') => get(path, key, { method });
  for (const path of ['proposals', 'proposals/' + randomUUID() + '/confirm', 'proposals/' + randomUUID() + '/reject']) {
    const response = await send(path, 'POST');
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'integration_write_disabled' });
  }
  assert.equal((await send('summary')).status, 200);
  assert.equal((await send('defense-cases')).status, 200);
  await change('enable_write');
  assert.equal((await (await settings()).json()).writeEnabled, true);
  const pending = await (await get('proposals', key, { method: 'POST', body: JSON.stringify(proposal('weight_record', { kg: 72 })) })).json();
  await change('disable_write');
  assert.equal((await send('proposals/' + pending.proposalId)).status, 403);
  await change('enable_write');
  assert.equal((await send('proposals/' + pending.proposalId + '/confirm', 'POST')).status, 410);
  await change('disable');
  for (const path of ['summary', 'quests', 'events', 'defense-cases', 'proposals', 'proposals/' + pending.proposalId]) {
    assert.deepEqual(await (await send(path)).json(), { error: 'integration_disabled' });
  }
});

test('idempotent proposal replay, rejected and expired proposals, and atomic concurrent confirmation', async () => {
  const { post, confirm, reject, view, records, store, advance, integration } = await writable();
  const request = proposal('weight_record', { kg: 72.34 });
  const [first, second] = await Promise.all([post(request), post(request)]);
  const data = await first.json();
  assert.deepEqual(await second.json(), data);
  assert.equal(data.expiresAt, NOW + 120000);
  assert.deepEqual(data.preview, { kg: 72.34, recordedAt: NOW });
  assert.equal((await records.read()).entries.length, 0);
  const [a, b] = await Promise.all([confirm(data.proposalId), confirm(data.proposalId)]);
  const confirmed = await a.json();
  assert.equal(confirmed.status, 'confirmed');
  assert.deepEqual(await b.json(), confirmed);
  assert.deepEqual(await (await reject(data.proposalId)).json(), confirmed);
  assert.deepEqual(await (await view(data.proposalId)).json(), confirmed);
  assert.equal((await records.read()).entries[0]?.value, 7234);
  assert.equal((await store.query('WEIGHT#')).length, 1);
  const rejected = await (await post(proposal('weight_record', { kg: 73 }))).json();
  assert.equal((await (await reject(rejected.proposalId)).json()).status, 'rejected');
  assert.equal((await (await confirm(rejected.proposalId)).json()).status, 'rejected');
  const expired = await (await post(proposal('weight_record', { kg: 74 }))).json();
  advance(120000);
  const late = await confirm(expired.proposalId);
  assert.equal(late.status, 410);
  assert.deepEqual(await late.json(), { error: 'proposal_expired' });
  assert.equal((await (await reject(expired.proposalId)).json()).status, 'expired');
  assert.equal((await records.read()).entries.length, 1);
  assert.equal((await view(randomUUID())).status, 404);
  const audit = await integration.query<{ result: string }>('MUSE#AUDIT#');
  assert.deepEqual(audit.map(a => a.value.result).sort(), ['confirmed', 'created', 'created', 'created', 'rejected']);
  for (const item of audit) fields(item.value, 'at type proposalId result');
});

test('quest proposals enforce family visibility and use the existing XP and recurrence transaction', async () => {
  const { post, propose, confirm, create, records, quest, store } = await writable();
  const goal = await create({ kind: 'goal', visibility: 'private' });
  const parentId = await create({ kind: 'project', parentId: goal });
  assert.equal((await post(proposal('quest_create', { kind: 'quest', parentId, title: '非公開' }))).status, 400);
  const draft = await propose('quest_create', { title: '読書', kind: 'quest', dueDate: '2026-12-29', recurrence: 'daily' });
  assert.equal(draft.preview.xp, 10);
  assert.equal((await records.quests.read(false)).nodes.length, 0);
  const created = await (await confirm(draft.proposalId)).json();
  const questId = created.result.questId;
  const done = await propose('quest_complete', { questId, note: '一章読んだ' });
  assert.equal(done.preview.xp, 10);
  assert.equal(done.preview.blessing, '確定時に計算');
  const response = await (await confirm(done.proposalId)).json();
  assert.equal(response.result.xp, 10);
  assert.equal((await records.quests.read(false)).xp, 10);
  const list = (await records.quests.read(false)).nodes;
  assert.equal(list.find(n => n.phase === 'todo')?.due, '2026-12-30');
  assert.equal(list.find(n => n.phase === 'done')?.report, '一章読んだ');
  assert.equal((await store.query('QUESTXP#')).length, 1);
  assert.equal((await post(proposal('quest_complete', { questId }))).status, 400);
  const next = list.find(n => n.phase === 'todo')!;
  const stale = await propose('quest_complete', { questId: next.id });
  await quest({ action: 'save', id: next.id, origin: 'manual', draft: { kind: 'quest', title: '読書', description: '',
    phase: 'todo', visibility: 'private', due: next.due, repeat: 'daily', xp: 10, parentId: null } });
  assert.equal((await confirm(stale.proposalId)).status, 409);
  assert.equal((await records.quests.read()).xp, 10);
});

test('meal and exercise use preview values, including frozen weight, and only confirmed records affect totals', async () => {
  const { post, propose, confirm, records, bot, store, integration, send, advance } = await writable();
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  advance(-6 * 3600000);
  await bot.command('owner', 'owner', 'meals', { action: 'meal-settings', kcal: 1800, cutoff: '06:00' });
  const input = { activity: '歩行', minutes: 20, mets: 3 };
  assert.deepEqual(await (await post(proposal('exercise_record', input))).json(), { error: 'weight_required' });
  const weight = await propose('weight_record', { kg: 80 });
  await confirm(weight.proposalId);
  const exercise = await propose('exercise_record', input);
  assert.equal(exercise.preview.kcal, 84);
  assert.equal(exercise.preview.blessing, 30);
  const changed = await propose('weight_record', { kg: 100 });
  await confirm(changed.proposalId);
  const applied = await (await confirm(exercise.proposalId)).json();
  assert.equal(applied.result.kcal, 84);
  assert.equal((await records.read()).entries.find(e => e.category === 'exercise')?.exercise?.weightKg, 80);
  advance(60000);
  for (const kcal of [400, 800, 600]) {
    const meal = await propose('meal_record', { description: '食事の詳細', estimatedKcal: kcal });
    const before = (await records.read()).entries.length;
    const applied = await (await confirm(meal.proposalId)).json();
    assert.equal(applied.status, 'confirmed');
    assert.equal((await records.read()).entries.length, before + 1);
    assert.equal((await records.read()).entries.find(e => e.id === applied.result.recordId)?.value, kcal);
  }
  assert.equal((await store.query('CASE#')).length, 0);
  assert.match(await bot.meals.status(await bot.config()), /3回 \/ 推定1800 kcal/);
  advance(27 * 3600000);
  await bot.meals.tick({ estimateMicros: () => 1000, async estimate() { throw new Error(); },
    async report() { return { result: { score: 30, message: 'よくやったぞ！' }, inputTokens: 1, outputTokens: 1 }; } });
  const totals = await (await send('summary')).json();
  assert.equal(totals.meals.achievedDays, 1);
  assert.equal(totals.meals.averageKcal, 1800);
  assert.equal(totals.exercise.totalKcal, 84);
  assert.ok(!JSON.stringify(await integration.query('MUSE#AUDIT#')).includes('食事の詳細'));
});

test('defense-cases expose only approved facts and Apollo judges a confirmed explanation once', async () => {
  const { store, bot, send, propose, confirm, view, integration, advance } = await writable();
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  const config = await bot.config();
  const sourceKey = 'SPEND#' + NOW + '#' + 'a'.repeat(64) + '#delivery';
  const item = { id: 'case1', category: 'delivery', amountJPY: 900, openedAt: NOW, deadline: NOW + 60000,
    notificationEpoch: config.notificationEpoch, monitoringSince: config.monitoringSince, state: 'open', sourceKey,
    summary: secretText, body: secretText, title: secretText, orderId: secretText };
  await store.commit([], [
    { key: 'CASE#case1', value: item }, { key: 'DUE#case1', value: { id: 'case1' } },
    { key: 'CASE#case2', value: { ...item, id: 'case2', amountJPY: null, category: 'purchase' } },
    { key: 'DUE#case2', value: { id: 'case2' } },
    { key: 'MAIL#' + 'a'.repeat(64), value: { body: secretText, matches: [{ category: 'delivery', restaurant: '架空食堂', product: secretText }] } },
  ]);
  const list = await (await send('defense-cases')).json();
  clean(list);
  assert.deepEqual(list.cases[0], { caseId: 'case1', category: 'delivery', deadline: NOW + 60000,
    status: 'open', restaurant: '架空食堂', amount: 900, currency: 'JPY' });
  assert.equal(list.cases[1].amount, null);
  assert.equal(list.cases[1].currency, null);
  const draft = await propose('defense', { caseId: 'case1', text: '家族で食べた' });
  assert.equal(draft.preview.mode, 'judgment');
  assert.equal((await store.get<{ explanation?: string }>('CASE#case1'))?.value.explanation, undefined);
  const accepted = await (await confirm(draft.proposalId)).json();
  assert.deepEqual(accepted.result, { caseId: 'case1', accepted: true, mode: 'judgment' });
  assert.equal((await store.get<{ state: string }>('CASE#case1'))?.value.state, 'queued');
  let calls = 0;
  const judge = { estimateMicros: () => 1000, async judge() {
    calls++;
    return { result: { score: 0, reason: 'justified', rationale: '家族との時間を大切にしたのだな。' }, inputTokens: 1, outputTokens: 1 };
  } };
  await bot.checkDeadlines(judge);
  await bot.checkDeadlines(judge);
  assert.equal(calls, 1);
  assert.deepEqual(await (await confirm(draft.proposalId)).json(), accepted);
  assert.deepEqual((await (await view(draft.proposalId)).json()).decision, { status: 'judged', points: 0 });
  const events = await (await send('events')).json();
  assert.equal(events.events[0].type, 'judgment');
  clean(events);
  advance(60000);
  await bot.checkDeadlines(judge);
  const overdue = (await (await send('events')).json()).events;
  assert.deepEqual(overdue.map((e: { points: number; pose: string }) => [e.points, e.pose]), [[0, 'normal'], [10, 'review']]);
  const late = await propose('defense', { caseId: 'case2', text: 'あとからの説明' });
  assert.equal(late.preview.mode, 'late');
  assert.match(late.preview.notice, /追記/);
  assert.equal((await confirm(late.proposalId)).status, 200);
  assert.equal((await store.query('LATE#')).length, 1);
  assert.equal((await (await send('defense-cases')).json()).cases.length, 0);
  assert.equal(calls, 1);
  const audit = JSON.stringify(await integration.query('MUSE#AUDIT#'));
  assert.ok(!audit.includes('家族で食べた') && !audit.includes('あとからの説明'));
  assert.match(audit, /defense_accepted/);
});

test('unknown fields, photos, invalid measurements and time boundaries fail closed; write quota is independent', async () => {
  const { post, send } = await writable();
  const invalid = [
    proposal('weight_record', { kg: 0 }), proposal('weight_record', { kg: 501 }), proposal('weight_record', { kg: 72.123 }),
    proposal('weight_record', { kg: 80, recordedAt: NOW - day - 1 }), proposal('weight_record', { kg: 80, recordedAt: NOW + 1 }),
    proposal('exercise_record', { activity: '歩行', minutes: 20, mets: 3, kcal: 80 }),
    proposal('exercise_record', { activity: '歩行', minutes: 20, mets: 3, blessing: 55 }),
    proposal('meal_record', { description: '朝食', estimatedKcal: 500, photo: 'image' }),
    proposal('meal_record', { description: '朝食', estimatedKcal: 5001 }),
    { ...proposal('weight_record', { kg: 80 }), hidden: true },
  ];
  for (const body of invalid) {
    const response = await post(body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_payload' });
  }
  const limited = await post(proposal('weight_record', { kg: 80 }));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '60');
  assert.equal((await send('summary')).status, 200);
});

test('a meal crossing the target opens the ordinary defense case instead of judging on the request path', async () => {
  const { bot, store, propose, confirm, records, send } = await writable();
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await bot.command('owner', 'owner', 'meals', { action: 'meal-settings', kcal: 500, cutoff: '06:00' });
  const description = '食'.repeat(200);
  const draft = await propose('meal_record', { description, estimatedKcal: 600, recordedAt: new Date(NOW).toISOString() });
  const data = await (await confirm(draft.proposalId)).json();
  assert.equal((await records.read()).entries[0]?.title, description);
  const edit = await propose('meal_update', { recordId: data.result.recordId, estimatedKcal: 500 });
  assert.equal((await confirm(edit.proposalId)).status, 200);
  assert.equal((await records.read()).entries[0]?.title, description);
  const outbox = await store.query<{ caseId: string }>('OUT#');
  assert.equal(outbox.filter(x => x.value.caseId === data.result.caseId).length, 1);
  await bot.flush({ async send() {} });
  const list = await (await send('defense-cases')).json();
  assert.deepEqual(list.cases, [{ caseId: data.result.caseId, category: 'meal', deadline: NOW + 3600000, status: 'open' }]);
  assert.equal((await send('events')).status, 200);
  assert.equal((await records.read()).scores.length, 0);
});

test('a write permission change during confirmation blocks the ledger commit and its outbox', async () => {
  const { propose, confirm, records, change, store, integration } = await writable();
  const draft = await propose('weight_record', { kg: 85 });
  const initial = await store.query('OUT#');
  const register = records.register.bind(records);
  records.register = async (...args) => {
    await change('disable_write');
    return register(...args);
  };
  const response = await confirm(draft.proposalId);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'integration_write_disabled' });
  assert.equal((await records.read()).entries.length, 0);
  assert.deepEqual(await store.query('OUT#'), initial);
  assert.equal((await integration.query('MUSE#AUDIT#')).length, 1);
});

test('failed confirmation rolls back data, notification and receipt together, and can be retried', async () => {
  const { propose, confirm, view, store, records, integration } = await writable();
  const draft = await propose('weight_record', { kg: 70 });
  const initial = await store.query('OUT#');
  store.failNextCommit = true;
  assert.equal((await confirm(draft.proposalId)).status, 503);
  assert.deepEqual(await store.query('OUT#'), initial);
  assert.equal((await records.read()).entries.length, 0);
  assert.equal((await (await view(draft.proposalId)).json()).status, 'pending');
  assert.equal((await integration.query('MUSE#AUDIT#')).length, 1);
  assert.equal((await confirm(draft.proposalId)).status, 200);
  assert.equal((await records.read()).entries.length, 1);
});

test('records are readable without write permission and expose only family-visible activity fields', async () => {
  const { store, get, change } = await setup();
  const { key } = await change('issue');
  await change('enable');
  const base = { submittedAt: NOW, state: 'done', message: secretText, note: secretText };
  await store.commit([], [
    { key: 'MEAL#visible', value: { ...base, summary: 'おにぎり', kcal: 180 } },
    { key: 'MEAL#hidden', value: { ...base, visibility: 'private', summary: '非公開', kcal: 100 } },
    { key: 'MEAL#sensitive', value: { ...base, summary: '住所: 東京都', kcal: 100 } },
    { key: 'WEIGHT#visible', value: { ...base, value: 7245, occurredAt: NOW - 1 } },
    { key: 'EXERCISE#visible', value: { ...base, summary: '散歩', kcal: 80, minutes: 20, mets: 3, weightKg: 76, score: 30 } },
    { key: 'SPEND#hidden', value: { ...base, category: 'purchase', receivedAt: NOW, amountJPY: 10, title: secretText } },
  ]);
  const data = await (await get('records', key)).json();
  assert.equal(data.records.length, 3);
  const meal = data.records.find((e: { type: string }) => e.type === 'meal');
  fields(meal, 'id type recordedAt summary kcal');
  fields(data.records.find((e: { type: string }) => e.type === 'weight'), 'id type recordedAt weightKg');
  fields(data.records.find((e: { type: string }) => e.type === 'exercise'), 'id type recordedAt summary kcal minutes mets weightKg');
  clean(data);
  assert.equal((await (await get('records?type=meal&limit=1', key)).json()).records[0].summary, 'おにぎり');
  for (const query of ['type=purchase', 'limit=101', 'limit=0', 'from=2026-01-01&to=2026-12-27']) {
    assert.equal((await get('records?' + query, key)).status, 400);
  }
  for (const type of ['meal_update', 'record_delete']) {
    const denied = await get('proposals', key, { method: 'POST', body: JSON.stringify(proposal(type, { recordId: meal.id })) });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error, 'integration_write_disabled');
  }
  await change('enable_write');
  const hiddenId = createHash('sha256').update('MEAL#hidden').digest('hex');
  const rejected = await get('proposals', key, { method: 'POST',
    body: JSON.stringify(proposal('meal_update', { recordId: hiddenId, estimatedKcal: 100 })) });
  assert.equal(rejected.status, 404);
  assert.deepEqual(await rejected.json(), { error: 'record_not_found' });
});

test('quest update honors family visibility, preserves the parent and rejects completed and cancelled trials', async () => {
  const { create, quest, propose, confirm, post, records } = await writable();
  const parentId = await create({ kind: 'project', description: '' });
  const questId = await create({ parentId, description: '一章を読む', phase: 'active' });
  const change = { questId, title: '読書の続き', xp: 30, dueDate: '2026-12-30', recurrence: 'weekly' };
  const draft = await propose('quest_update', change);
  assert.equal(draft.preview.before.title, '読書');
  assert.equal(draft.preview.after.description, '一章を読む');
  assert.equal(draft.preview.after.xp, 30);
  assert.equal((await confirm(draft.proposalId)).status, 200);
  const node = (await records.quests.read()).nodes.find(n => n.id === questId)!;
  assert.equal(node.parentId, parentId);
  assert.equal(node.phase, 'active');
  assert.equal(node.due, change.dueDate);
  assert.equal(node.repeat, 'weekly');
  assert.equal(node.xp, 30);
  assert.equal((await post(proposal('quest_update', { ...change, parentId: null }))).status, 400);
  await quest({ action: 'complete', id: questId, report: '完了' });
  const privateParent = await create({ kind: 'project', visibility: 'private' });
  for (const [id, code, status] of [
    [questId, 'quest_already_completed', 409], [await create({ phase: 'cancelled', description: '' }), 'quest_cancelled', 409],
    [await create({ visibility: 'private' }), 'quest_not_found', 404], [await create({ parentId: privateParent }), 'quest_not_found', 404],
  ] as const) {
    const response = await post(proposal('quest_update', { questId: id, title: '変更' }));
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error: code });
  }
});

test('meal corrections use the daily cutoff, preserve the judgment, and guard the reviewed totals', async () => {
  const { store, bot, records, propose, confirm, send, integration } = await writable();
  await bot.command('owner', 'owner', 'target', { action: 'meal-settings', kcal: 1800, cutoff: '06:00' });
  const meals = ['朝食', '昼食', '夕食'].map((summary, i) => ({ key: 'MEAL#' + i,
    value: { submittedAt: NOW - i * 1000, state: 'done', kcal: 700, summary, message: secretText, note: secretText } }));
  await store.commit([], [...meals, { key: 'CASE#meal', value: { id: 'meal', sourceKey: 'MEAL#0', openedAt: NOW,
    category: 'meal', meal: { kcal: 2100 }, explanation: secretText, judgment: { score: 70, rationale: secretText } } }]);
  const recordId = (await records.read()).entries[0]!.id;
  const draft = await propose('meal_update', { recordId, estimatedKcal: 400, description: 'お茶漬け' });
  clean(draft);
  assert.equal(draft.preview.judgment, 'preserved');
  const [day] = draft.preview.impact.days;
  assert.deepEqual([day.before.totalKcal, day.before.achieved, day.after.totalKcal, day.after.achieved], [2100, false, 1800, true]);
  // DynamoDB maps can return the same fields in a different order than the original object.
  const saved = (await integration.get<{ preview: { before: object } }>('MUSE#DRAFT#' + draft.proposalId))!;
  const before = saved.value.preview.before;
  saved.value.preview.before = Object.fromEntries(Object.entries(before).reverse());
  assert.ok(await integration.commit([{ key: saved.key, revision: saved.revision }], [{ key: saved.key, value: saved.value }]));
  const pending = await propose('meal_update', { recordId, estimatedKcal: 300 });
  const notices = await store.query('OUT#');
  const [a, b] = await Promise.all([confirm(draft.proposalId), confirm(draft.proposalId)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(await a.json(), await b.json());
  assert.equal((await confirm(pending.proposalId)).status, 409);
  const history = await records.read();
  assert.equal(history.entries[0]!.note, secretText);
  assert.equal(history.scores[0]!.points, 70);
  assert.equal(dailyCalories(history.entries, 'kcal', history).sum, 1800);
  assert.equal((await (await send('summary')).json()).meals.averageKcal, 1800);
  assert.deepEqual(await store.query('OUT#'), notices);
  const move = await propose('meal_update', { recordId, recordedAt: '2026-12-27T05:59:00+09:00' });
  assert.equal(move.preview.impact.days.length, 2);
  assert.equal(move.preview.impact.days[1].after.date, '2026-12-26');
  assert.equal(move.preview.impact.days[0].after.achieved, false);
  const audit = await integration.query('MUSE#AUDIT#');
  clean(audit);
  assert.ok(!JSON.stringify(audit).includes('お茶漬け'));
});

test('exercise recalculation uses latest measured weight, and weight edits and exclusions use Theia overlays', async () => {
  const { store, records, propose, post, confirm, send, advance } = await writable();
  await store.commit([], [{ key: 'EXERCISE#walk', value: { state: 'done', submittedAt: NOW, minutes: 20,
    mets: 3, summary: '散歩', weightKg: 80, kcal: 84, score: 30, message: secretText } }]);
  const recordId = (await records.read()).entries[0]!.id;
  const edit = { recordId, minutes: 40, mets: 4 };
  const noWeight = await post(proposal('exercise_update', edit));
  assert.equal(noWeight.status, 422);
  assert.equal((await noWeight.json()).error, 'weight_required');
  assert.equal((await post(proposal('exercise_update', { ...edit, kcal: 200 }))).status, 400);
  const weight = await propose('weight_record', { kg: 80 });
  const weightId = (await (await confirm(weight.proposalId)).json()).result.recordId;
  const stale = await propose('exercise_update', edit);
  const weightEdit = await propose('weight_update', { recordId: weightId, kg: 90.25 });
  assert.equal(weightEdit.preview.impact.afterWeightKg, 90.25);
  assert.equal((await confirm(weightEdit.proposalId)).status, 200);
  assert.equal((await confirm(stale.proposalId)).status, 409);
  advance(60001);
  for (const kg of [0, 501, 90.251]) assert.equal((await post(proposal('weight_update', { recordId: weightId, kg }))).status, 400);
  const draft = await propose('exercise_update', edit);
  assert.equal(draft.preview.before.blessing, 30);
  assert.equal(draft.preview.after.blessing, 75);
  assert.equal(draft.preview.after.kcal, 253);
  assert.equal((await confirm(draft.proposalId)).status, 200);
  const history = await records.read();
  const exercise = history.entries.find(e => e.id === recordId)!;
  assert.equal(exercise.exercise!.kcal, 253);
  assert.equal(history.scores[0]!.points, 75);
  const remove = await propose('record_delete', { recordId, recordType: 'exercise' });
  assert.equal(remove.preview.after.excluded, true);
  assert.equal(remove.preview.impact.days[0].after.totalKcal, null);
  assert.equal((await confirm(remove.proposalId)).status, 200);
  assert.equal((await (await send('records?type=exercise')).json()).records.length, 0);
  assert.equal((await (await send('summary')).json()).exercise.count, 0);
  const excluded = (await records.read()).entries.find(e => e.id === recordId)!;
  const { id, revision, category, currency, value, title, note, occurredAt } = excluded;
  await records.save({ schemaVersion: '2.0', epoch: history.epoch, operation: randomUUID(), id, revision, category, currency, value,
    title, note, occurredAt, excluded: null });
  assert.equal((await records.read()).scores[0]!.points, 75);
  assert.equal((await (await send('records?type=exercise')).json()).records[0].kcal, 253);
});

test('a changed family scope hides a pending preview and blocks confirmation', async () => {
  const { create, quest, propose, confirm, view, records } = await writable();
  const questId = await create({ description: '秘密の記録' });
  const draft = await propose('quest_update', { questId, title: '試練の修正' });
  const node = (await records.quests.read()).nodes.find(n => n.id === questId)!;
  const { kind, title, description, due, repeat, parentId, xp } = node;
  await quest({ action: 'save', origin: 'manual', id: questId, draft: {
    kind, title, description, due, repeat, parentId, xp, phase: 'todo', visibility: 'private',
  } });
  const hidden = await view(draft.proposalId);
  assert.equal(hidden.status, 404);
  assert.deepEqual(await hidden.json(), { error: 'quest_not_found' });
  const conflict = await confirm(draft.proposalId);
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: 'proposal_conflict' });
});

test('an edit rolls back together with its receipt on failure, and a retry commits once', async () => {
  const { store, integration, records, propose, confirm, view } = await writable();
  const entry = await propose('weight_record', { kg: 75 });
  const { recordId } = (await (await confirm(entry.proposalId)).json()).result;
  const draft = await propose('weight_update', { recordId, kg: 74.5 });
  integration.failNextCommit = true;
  assert.equal((await confirm(draft.proposalId)).status, 503);
  assert.equal((await records.read()).entries[0]!.value, 7500);
  assert.equal((await (await view(draft.proposalId)).json()).status, 'pending');
  const first = await (await confirm(draft.proposalId)).json();
  assert.equal(first.status, 'confirmed');
  assert.deepEqual(await (await confirm(draft.proposalId)).json(), first);
  assert.equal((await records.read()).entries[0]!.value, 7450);
  assert.equal((await store.query('THEIA#')).length, 1);
});

test('new meals and exclusions invalidate a stale daily preview without changing the target', async () => {
  const { bot, records, propose, confirm } = await writable();
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await bot.command('owner', 'owner', 'meals', { action: 'meal-settings', kcal: 1800, cutoff: '06:00' });
  const meal = await propose('meal_record', { description: '昼食', estimatedKcal: 400 });
  const { recordId } = (await (await confirm(meal.proposalId)).json()).result;
  const draft = await propose('meal_update', { recordId, estimatedKcal: 0 });
  const added = await propose('meal_record', { description: 'おやつ', estimatedKcal: 200 });
  assert.equal((await confirm(added.proposalId)).status, 200);
  assert.equal((await confirm(draft.proposalId)).status, 409);
  assert.equal((await records.read()).entries.find(e => e.id === recordId)!.value, 400);
  const exclude = await propose('record_delete', { recordId, recordType: 'meal' });
  assert.equal(exclude.preview.impact.days[0].after.totalKcal, 200);
  assert.equal((await confirm(exclude.proposalId)).status, 200);
  assert.equal((await records.read()).entries.find(e => e.id === recordId)!.excluded, 'other');
});

const expense = {
  date: '2026-12-26', amount: 12345, currency: 'JPY', category: '口座振替', description: '口座振替 メイジヤスダセイメイ',
  source: 'moneyforward', externalId: createHash('sha256').update('sample-transfer').digest('hex'),
};

async function expenses() {
  const t = await writable();
  await t.bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await t.bot.flush({ async send() {} });
  return t;
}

test('Muse expenses require approval and use the Apollo defense button, judgment and Theia totals', async () => {
  const { bot, store, records, integration, propose, confirm, send, post } = await expenses();
  const draft = await propose('expense_record', expense);
  assert.equal(draft.expiresAt, NOW + 120000);
  assert.deepEqual(draft.preview, {
    date: expense.date, amount: expense.amount, currency: 'JPY', category: 'payment', description: expense.description,
    source: 'moneyforward', impact: { countDelta: 1, amountJPYDelta: expense.amount, duplicate: false },
  });
  for (const prefix of ['SPEND#', 'CASE#', 'OUT#', 'MF#']) assert.equal((await store.query(prefix)).length, 0);
  const result = await (await confirm(draft.proposalId)).json();
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(await (await confirm(draft.proposalId)).json(), result);
  assert.equal((await store.query('CASE#')).length, 1);
  assert.equal((await store.query('OUT#')).length, 1);
  const entry = (await records.read()).entries.find(e => e.id === result.result.recordId)!;
  assert.equal(entry.value, expense.amount);
  assert.equal(entry.occurredAt, Date.parse('2026-12-26T00:00:00+09:00'));
  const summary = await (await send('summary?from=2026-12-26&to=2026-12-26')).json();
  assert.deepEqual(summary.spending, [{ category: 'payment', count: 1, totals: { JPY: 12345 }, unknownAmountCount: 0 }]);
  const sent: { content: string; components: { components: { custom_id: string }[] }[] }[] = [];
  await bot.flush(new DiscordBotNotifier('mock', '2'.repeat(18), '1'.repeat(18), async (_, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ id: '1' });
  }));
  assert.equal(sent.length, 1);
  const { caseId } = result.result;
  assert.equal(sent[0]!.components[0]!.components[0]!.custom_id, 'defense:' + caseId);
  assert.match(sent[0]!.content, /12,345/);
  const cases = await (await send('defense-cases')).json();
  assert.equal(cases.cases[0].caseId, caseId);
  assert.equal(cases.cases[0].deadline, NOW + 3600000);
  const defense = await propose('defense', { caseId, text: '家族のために支払った' });
  assert.equal((await confirm(defense.proposalId)).status, 200);
  await bot.checkDeadlines({ estimateMicros: () => 1000, async judge() {
    return { result: { score: 0, reason: 'justified', rationale: '家族のために支払ったのだな。' }, inputTokens: 1, outputTokens: 1 };
  } });
  const events = await (await send('events')).json();
  assert.equal(events.events[0].type, 'judgment');
  assert.equal(events.events[0].points, 0);
  const publicData = JSON.stringify([sent, summary, entry, cases, events, await integration.query('MUSE#AUDIT#')]);
  assert.ok(!publicData.includes(expense.description) && !publicData.includes(expense.externalId));
  const repeat = await post(proposal('expense_record', { ...expense, amount: 1 }));
  assert.equal(repeat.status, 409);
  assert.deepEqual(await repeat.json(), { error: 'duplicate_expense' });
});

test('expense notifications respect the existing public fields and do not expose the preview label', async () => {
  const { bot, propose, confirm, send, store } = await expenses();
  await bot.command('owner', 'owner', 'fields', { action: 'fields', value: 'category' });
  await bot.flush({ async send() {} });
  const draft = await propose('expense_record', { ...expense, category: '未分類の支払い' });
  assert.equal(draft.preview.category, 'custom');
  assert.equal((await confirm(draft.proposalId)).status, 200);
  const out = await store.query('OUT#');
  assert.equal(out.length, 1);
  assert.doesNotMatch(JSON.stringify(out), /12,?345|メイジヤスダセイメイ|未分類の支払い/);
  await bot.flush({ async send() {} });
  const { cases } = await (await send('defense-cases')).json();
  assert.equal(cases[0].category, 'custom');
  assert.ok(!('amount' in cases[0]) && !('currency' in cases[0]));
});

test('MoneyForward keys are reserved atomically, including concurrent confirmations and failed commits', async () => {
  const { propose, confirm, store, advance, change, post } = await expenses();
  const a = await propose('expense_record', expense);
  const b = await propose('expense_record', expense);
  store.failNextCommit = true;
  assert.equal((await confirm(a.proposalId)).status, 503);
  for (const prefix of ['SPEND#', 'CASE#', 'OUT#', 'MF#']) assert.equal((await store.query(prefix)).length, 0);
  const responses = await Promise.all([confirm(a.proposalId), confirm(b.proposalId)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  for (const prefix of ['SPEND#', 'CASE#', 'OUT#', 'MF#']) assert.equal((await store.query(prefix)).length, 1);
  const late = await propose('expense_record', { ...expense, externalId: 'late' });
  advance(120000);
  assert.equal((await confirm(late.proposalId)).status, 410);
  assert.equal((await store.query('SPEND#')).length, 1);
  await change('disable_write');
  assert.equal((await post(proposal('expense_record', expense))).status, 403);
});

test('expense input rejects invalid values, private details and unexpected fields', async () => {
  const { post } = await expenses();
  for (const patch of [{ amount: 0 }, { amount: 1.5 }, { currency: 'USD' }, { source: 'other' },
    { date: '2026-02-30' }, { date: '2026-12-28' }, { externalId: '' }, { description: '注文番号:123' },
    { merchant: '住所:東京都' }, { private: true }]) {
    const response = await post(proposal('expense_record', { ...expense, ...patch }));
    assert.equal(response.status, 400);
  }
});

test('mail and MoneyForward match in either order only with explicit transaction time and merchant', async () => {
  for (const mailFirst of [true, false]) {
    const { bot, store, propose, confirm, records } = await expenses();
    const input = { ...expense, date: '2026-12-27', amount: 3000, category: '購入', merchant: '青空商店', transactionTime: '11:00' };
    const mail = { id: 'card', from: 'example@domain.invalid', subject: 'カードご利用のお知らせ',
      body: '青空商店\n2026-12-27 11:00\n注文合計: 3,000円', labels: ['INBOX'], receivedAt: NOW, incomplete: false };
    const match = { ruleId: 'purchase', amountJPY: 3000, foreignAmount: null, restaurant: null, evidence: '注文合計: 3,000円',
      sourceKind: 'card', merchant: '青空商店', transactionTime: '2026-12-27 11:00' };
    const receive = () => bot.processMail('card', { async read() { return mail; } }, { estimateMicros: () => 1000,
      async classify() {
        return { result: { voice: 'record', verdict: 'match', reasonCode: 'matched', matches: [match] }, inputTokens: 1, outputTokens: 1 };
      } });
    if (mailFirst) {
      const stale = await propose('expense_record', input);
      await receive();
      assert.equal((await confirm(stale.proposalId)).status, 409);
    }
    const draft = await propose('expense_record', input);
    assert.equal(draft.preview.impact.countDelta, mailFirst ? 0 : 1);
    const applied = await (await confirm(draft.proposalId)).json();
    assert.equal(applied.result.duplicate, mailFirst);
    if (!mailFirst) await receive();
    assert.equal((await store.query('CASE#')).length, 1);
    assert.equal((await store.query('OUT#')).length, 1);
    assert.equal(totals((await records.read()).entries, 'JPY').value, 3000);
    const dateOnly = await propose('expense_record', { ...expense, date: input.date, amount: input.amount,
      merchant: input.merchant, externalId: 'separate' });
    assert.equal(dateOnly.preview.impact.duplicate, false);
  }
});

test('Muse previews a single daily trial, then removes it once without affecting earlier completions', async () => {
  const { create, quest, records, store, propose, confirm, post, send, view } = await writable();
  const parentId = await create({ kind: 'project', title: '生活習慣' });
  const first = await create({ title: '歯磨き', parentId, repeat: 'daily', xp: 5, due: '2026-12-27' });
  await quest({ action: 'complete', id: first, report: '完了' });
  const questId = (await records.quests.read()).nodes.find(n => n.origin === 'repeat')!.id;
  const request = proposal('quest_delete', { questId });
  const draft = await (await post(request)).json();
  assert.equal(draft.expiresAt, NOW + 120000);
  assert.deepEqual(draft.preview, { questId, title: '歯磨き', kind: 'quest', xp: 5, dueDate: '2026-12-28',
    recurrence: 'daily', parentTitle: '生活習慣', stopsRecurrence: true, preservesEarnedXp: true });
  assert.deepEqual(await (await post(request)).json(), draft);
  assert.deepEqual(await (await view(draft.proposalId)).json(), draft);
  assert.ok((await records.quests.read()).nodes.some(n => n.id === questId));
  const confirmed = await (await confirm(draft.proposalId)).json();
  assert.deepEqual(confirmed.result, { questId, deleted: true });
  assert.deepEqual(await (await confirm(draft.proposalId)).json(), confirmed);
  assert.equal((await records.quests.read()).nodes.find(n => n.id === first)?.successor, null);
  assert.equal((await (await send('quests')).json()).quests.some((n: { id: string }) => n.id === questId), false);
  assert.equal((await store.query('QUESTXP#')).length, 1);
  const archived = await propose('quest_delete', { questId: first });
  assert.equal((await confirm(archived.proposalId)).status, 200);
  assert.equal((await records.quests.read()).xp, 5);
  assert.equal((await (await send('summary')).json()).quests.xp, 5);
  assert.equal((await (await send('events')).json()).events.filter((e: { type: string }) => e.type === 'quest_completed').length, 1);
  assert.equal((await store.query('QUESTXP#')).length, 1);
  assert.notEqual(await create({ title: '歯磨き', parentId, repeat: 'daily', xp: 5 }), questId);
});

test('Muse deletion hides private hierarchy, rejects parents and never removes an unreviewed next trial', async () => {
  const { create, quest, post, records, propose, confirm, view } = await writable();
  const goal = await create({ kind: 'goal' });
  const project = await create({ kind: 'project', parentId: goal });
  const id = await create({ parentId: project, repeat: 'daily' });
  const hidden = await create({ kind: 'project', visibility: 'private' });
  const child = await create({ parentId: hidden });
  for (const questId of [hidden, child, '0'.repeat(32)]) {
    const result = await post(proposal('quest_delete', { questId }));
    assert.equal(result.status, 404);
    assert.deepEqual(await result.json(), { error: 'quest_not_found' });
  }
  for (const questId of [goal, project]) {
    const result = await post(proposal('quest_delete', { questId }));
    assert.equal(result.status, 400);
    assert.deepEqual(await result.json(), { error: 'quest_has_children' });
  }
  assert.equal((await post(proposal('quest_delete', { questId: id, status: 'postponed' }))).status, 400);
  const draft = await propose('quest_delete', { questId: id });
  await quest({ action: 'complete', id, report: '完了' });
  assert.equal((await confirm(draft.proposalId)).status, 409);
  assert.deepEqual(await (await post(proposal('quest_delete', { questId: id }))).json(), { error: 'quest_has_successor' });
  assert.equal((await records.quests.read()).nodes.length, 6);
  await quest({ action: 'save', id: project, origin: 'manual', draft: { title: '非公開', description: '',
    kind: 'project', visibility: 'private', phase: 'todo', due: null, repeat: 'none', xp: 10, parentId: goal } });
  assert.equal((await view(draft.proposalId)).status, 404);
});

test('Muse deletion respects the same expiry, rejection and write guard as other proposals', async () => {
  const { create, propose, confirm, reject, post, change, advance, records } = await writable();
  const questId = await create({ title: '試練' });
  const first = await propose('quest_delete', { questId });
  assert.equal((await (await reject(first.proposalId)).json()).status, 'rejected');
  const expired = await propose('quest_delete', { questId });
  advance(120000);
  assert.equal((await confirm(expired.proposalId)).status, 410);
  await change('disable_write');
  assert.equal((await post(proposal('quest_delete', { questId }))).status, 403);
  assert.equal((await records.quests.read()).nodes.length, 1);
});

test('expense_update previews and reverses a single exclusion without reopening its deadline', async () => {
  const { bot, store, propose, confirm, view, send, records, advance, integration } = await expenses();
  advance(5 * day);
  const date = '2026-12-31';
  const period = '?from=2026-12-01&to=' + date;
  const list = async () => (await (await send('records' + period + '&type=expense')).json()).records;
  const summary = async () => (await (await send('summary' + period)).json()).spending;
  const input = await propose('expense_record', { ...expense, date, amount: 50000, transactionTime: '09:00' });
  const { recordId, caseId } = (await (await confirm(input.proposalId)).json()).result;
  await store.commit([], [{ key: 'SPEND#legacy', value: { category: 'payment', receivedAt: Date.parse(date),
    amountJPY: 56000, title: secretText, note: secretText } }]);
  await bot.flush({ async send() {} });
  assert.equal((await list()).length, 2);
  const entry = (await list()).find((r: { recordId: string }) => r.recordId === recordId);
  assert.equal(entry.recordedAt, Date.parse('2026-12-31T09:00:00+09:00'));
  assert.deepEqual({ ...entry, recordedAt: 0 }, { recordId, type: 'expense', date, recordedAt: 0, amount: 50000, currency: 'JPY',
    description: '課金・支払い', category: 'payment', excluded: false, judgment: 'pending', closedByExclusion: false });
  clean(await list());
  const before = await summary();
  assert.equal(before[0].totals.JPY, 106000);
  const note = 'ふるさと納税（税金前払い）';
  const edit = await propose('expense_update', { recordId, category: 'other', excluded: true, note });
  const stale = await propose('expense_update', { recordId, category: 'purchase' });
  assert.equal(edit.preview.before.excluded, false);
  assert.equal(edit.preview.after.category, 'custom');
  assert.equal(edit.preview.after.excluded, true);
  assert.equal(edit.preview.after.note, note);
  assert.equal(edit.preview.judgment, 'close_by_exclusion');
  assert.deepEqual(edit.preview.impact, { countDelta: -1, currency: 'JPY', amountDelta: -50000,
    byCategory: [{ category: 'payment', countDelta: -1, amountDelta: -50000 }] });
  assert.deepEqual(await summary(), before);
  assert.equal((await store.query('DUE#')).length, 1);
  const result = await (await confirm(edit.proposalId)).json();
  assert.deepEqual(result.result, { recordId });
  assert.deepEqual(await (await confirm(edit.proposalId)).json(), result);
  for (const request of [view, confirm]) {
    const response = await request(stale.proposalId);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'proposal_conflict');
  }
  assert.equal((await summary())[0].totals.JPY, 56000);
  assert.equal((await list()).length, 2);
  assert.ok((await list()).find((r: { recordId: string }) => r.recordId === recordId).closedByExclusion);
  assert.equal((await records.read()).entries.find(e => e.id === recordId)?.note, note);
  assert.equal((await store.get<{ state: string }>('CASE#' + caseId))?.value.state, 'cancelled');
  assert.equal((await store.query('DUE#')).length, 0);
  assert.ok(!JSON.stringify(await integration.query('MUSE#AUDIT#')).includes(note));
  const restore = await propose('expense_update', { recordId, excluded: false });
  const pending = await integration.get('MUSE#DRAFT#' + restore.proposalId);
  assert.ok(pending);
  assert.doesNotThrow(() => marshall({ value: pending.value }));
  assert.equal(restore.preview.judgment, 'restore_without_reopening');
  assert.equal(restore.preview.impact.amountDelta, 50000);
  assert.equal((await confirm(restore.proposalId)).status, 200);
  assert.equal((await summary()).find((r: { category: string }) => r.category === 'custom').totals.JPY, 50000);
  advance(2 * 3600000);
  await bot.checkDeadlines({ estimateMicros: () => 1, async judge() { throw new Error(); } });
  assert.equal((await records.read()).scores.length, 0);
  assert.deepEqual((await (await send('defense-cases')).json()).cases, []);
  assert.equal((await store.query('CASE#')).length, 1);
});

test('legacy expenses preserve judged cases, redact old notes and respect amount and category permissions', async () => {
  const { store, bot, propose, confirm, post, send, records, advance } = await expenses();
  const sourceKey = 'SPEND#legacy';
  const recordId = createHash('sha256').update(sourceKey).digest('hex');
  const caseRow = { sourceKey, id: 'legacy', category: 'purchase', openedAt: NOW, decidedAt: NOW, state: 'closed',
    judgment: { score: 27, rationale: secretText }, explanation: secretText, amountJPY: null };
  await store.commit([], [{ key: sourceKey, value: { category: 'purchase', receivedAt: NOW, amountJPY: null,
    foreignAmount: { currency: 'USD', minorUnits: 1234 }, title: secretText, note: secretText } },
    { key: 'CASE#legacy', value: caseRow }]);
  const move = await propose('expense_update', { recordId, category: 'custom' });
  assert.equal(move.preview.judgment, 'preserve_judgment');
  assert.equal(move.preview.impact.amountDelta, 0);
  assert.deepEqual(move.preview.impact.byCategory.map((r: { amountDelta: number }) => r.amountDelta), [-12.34, 12.34]);
  clean(move);
  assert.equal((await confirm(move.proposalId)).status, 200);
  const hide = await propose('expense_update', { recordId, excluded: true });
  assert.equal(hide.preview.impact.amountDelta, -12.34);
  assert.equal((await confirm(hide.proposalId)).status, 200);
  assert.deepEqual((await store.get('CASE#legacy'))?.value, caseRow);
  assert.equal((await records.read()).scores[0]?.points, 27);
  assert.equal((await records.read()).entries[0]?.note, secretText);
  await bot.command('owner', 'owner', 'visibility', { action: 'fields', value: 'category' });
  const list = (await (await send('records?type=expense')).json()).records;
  clean(list);
  assert.equal(list[0].amount, null);
  assert.equal(list[0].currency, null);
  const restore = await propose('expense_update', { recordId, excluded: false });
  assert.equal(restore.preview.impact.amountDelta, null);
  await bot.command('owner', 'owner', 'hide-category', { action: 'fields', value: 'amount' });
  assert.equal((await confirm(restore.proposalId)).status, 409);
  assert.equal((await (await send('records?type=expense')).json()).records[0].category, 'spend');
  advance(60000);
  for (const payload of [{ recordId }, { recordId, excluded: 'true' }, { recordId, category: 'meal' },
    { recordId, note: '住所: 東京都' }, { recordId, amount: 1 }]) {
    const response = await post(proposal('expense_update', payload));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'invalid_payload');
  }
  const missing = await post(proposal('expense_update', { recordId: 'a'.repeat(64), excluded: true }));
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'record_not_found');
});

test('a pending expense cannot be judged after exclusion, including an in-flight review', async () => {
  const { bot, store, records, propose, confirm, send } = await expenses();
  const draft = await propose('expense_record', expense);
  const { recordId, caseId } = (await (await confirm(draft.proposalId)).json()).result;
  await bot.flush({ async send() {} });
  const stale = await propose('expense_update', { recordId, excluded: true });
  const defense = await propose('defense', { caseId, text: '税金の前払い' });
  assert.equal((await confirm(defense.proposalId)).status, 200);
  assert.equal((await confirm(stale.proposalId)).status, 409);
  let reviewed = false;
  await bot.checkDeadlines({ estimateMicros: () => 1000, async judge() {
    reviewed = true;
    const current = await propose('expense_update', { recordId, excluded: true });
    assert.equal((await confirm(current.proposalId)).status, 200);
    return { result: { score: 30, reason: 'excess', rationale: 'テスト' }, inputTokens: 1, outputTokens: 1 };
  } });
  assert.ok(reviewed);
  assert.equal((await records.read()).scores.length, 0);
  assert.equal((await store.query('DUE#')).length, 0);
  assert.deepEqual((await (await send('events')).json()).events, []);
});

test('exclusion before delivery cancels the button and failed confirmation leaves the case intact', async () => {
  const { bot, store, integration, propose, confirm, send } = await expenses();
  const draft = await propose('expense_record', expense);
  const { recordId, caseId } = (await (await confirm(draft.proposalId)).json()).result;
  const edit = await propose('expense_update', { recordId, excluded: true });
  integration.failNextCommit = true;
  assert.equal((await confirm(edit.proposalId)).status, 503);
  assert.equal((await store.get<{ state: string }>('CASE#' + caseId))?.value.state, 'sending');
  assert.equal((await (await send('records?type=expense')).json()).records[0].excluded, false);
  assert.equal((await confirm(edit.proposalId)).status, 200);
  let sent = 0;
  await bot.flush({ async send() { sent++; } });
  assert.equal(sent, 0);
  assert.equal((await store.query('DUE#')).length, 0);
});
