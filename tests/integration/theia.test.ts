import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { MemoryBotStore } from '@gaasify/adapters/bot';
import { defaultBotConfig } from '@gaasify/contracts/bot';
import { Records, Conflict, InvalidEdit } from '../../services/theia/src/history.js';
import { TalosApi } from '../../services/talos/src/api.js';
import { Conversation } from '../../services/talos/src/conversation.js';
import { encodeWav } from '../../services/talos/src/wav.js';
import { MuseSpeech } from '../../services/talos/src/muse-speech.js';
import { Announcements } from '../../services/speech/src/announcements.js';
import { mockSpeech } from '../../scripts/mock-speech.js';
import { TheiaApi } from '../../services/theia/src/api.js';
import { summary } from '../../services/theia/src/muse-data.js';
import { csv, localDate, range, totals, yen, scoreTotals, scoresInRange, scoresCsv, recentWeek, dailyCalories } from '../../services/theia/src/model.js';
import type { Edit } from '../../services/theia/src/model.js';
import { MailBot } from '../../services/bot/src/core.js';
import { summarizeRecords } from '../../services/bot/src/summaries.js';
import { OpenAIMailClassifier } from '@gaasify/adapters/bot';
import { occurrence } from '../../services/bot/src/occurrence.js';
import { NOW } from '../helpers.js';
import type { ChatAI, ChatInput } from '@gaasify/ports/bot';

async function setup(ai?: ChatAI) {
  const store = new MemoryBotStore();
  const auth = new MemoryBotStore();
  const devices = new MemoryBotStore();
  let now = NOW;
  const clock = { now: () => now };
  const bot = new MailBot(store, clock);
  await bot.initialize();
  const records = new Records(store, clock.now, ai);
  const origin = 'https://theia.example.invalid';
  const speech = mockSpeech();
  const announcements = new Announcements(new MemoryBotStore(), clock.now);
  const talk = new Conversation(auth, records, async () => 'こんにちは', clock.now, speech, devices);
  const browserTalos = new TalosApi(auth, records, clock.now, speech, announcements, talk, new MuseSpeech(new MemoryBotStore(), store, clock.now, speech));
  const api = new TheiaApi(records, auth, { async verify(password) { return password === 'fixture' ? 'theia' : password === 'family' ? 'family' : false; } }, origin, clock.now, undefined, devices, browserTalos);
  function request(path: string, body?: unknown, cookie = '', csrf = '', from = origin) {
    return api.handle(new Request(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET', headers: { cookie, origin: from, 'X-Theia': '1', 'X-CSRF-Token': csrf,
        'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    }));
  }
  return { store, auth, devices, bot, records, request, api, origin, announcements, advance(ms: number) { now += ms; } };
}
function edit(overrides: Partial<Edit> = {}): Edit {
  return { schemaVersion: '2.0', epoch: 0, operation: randomUUID(), id: '', revision: 0, title: 'お昼', note: '',
    occurredAt: NOW - 60000, value: 1234, currency: 'USD', category: 'purchase', excluded: null, ...overrides };
}

test('old records migrate on read, with separate event, receipt and late explanation times', async () => {
  const { store, records } = await setup();
  await store.commit([], [
    { key: 'SPEND#old', value: { receivedAt: NOW, amountJPY: 0, category: 'purchase' } },
    { key: 'MEAL#old', value: { submittedAt: NOW, kcal: 500, state: 'done', message: '朝食' } },
    { key: 'CASE#one', value: { id: 'one', openedAt: NOW, category: 'meal', meal: { kcal: 500 }, sourceKey: 'MEAL#old', judgment: { score: 70, rationale: '裁定' } } },
    { key: 'LATE#one', value: { explanation: '記録用', submittedAt: NOW + 4000 } },
    { key: 'CASE#two', value: { id: 'two', openedAt: NOW, category: 'purchase', amountJPY: 0, submittedAt: NOW + 5000, explanation: '旧記録' } },
  ]);
  const history = await records.read();
  assert.equal(history.entries.length, 2);
  assert.equal(history.entries[0]!.occurredAt, null);
  assert.equal(history.entries[0]!.value, 0);
  const meal = history.entries[1]!;
  assert.equal(meal.defense?.submittedAt, NOW + 4000);
  assert.equal(meal.defense?.late, true);
  assert.equal(meal.defense?.score, 70);
  assert.equal(history.unlinked[0]!.explanation, '旧記録');
  assert.equal((await store.query('THEIA#')).length, 0);
});

test('score history counts separate decisions and reports once, including legacy cases and zero rewards', async () => {
  const { records, store } = await setup();
  const item = { category: 'purchase', amountJPY: 10, openedAt: NOW - 86400000 };
  const report = { start: '2026-12-27', end: '2026-12-27', count: 3, kcal: 1700, state: 'done', outcome: 'reward', score: 0, message: '記録完了' };
  await store.commit([], [
    { key: 'SPEND#one', value: { ...item, receivedAt: item.openedAt } },
    { key: 'CASE#one', value: { ...item, id: 'one', sourceKey: 'SPEND#one', decidedAt: NOW, judgment: { score: 40, rationale: '理由' } } },
    { key: 'CASE#zero', value: { ...item, id: 'zero', judgment: { score: 0, rationale: '妥当' } } },
    { key: 'CASE#held', value: { ...item, id: 'held', state: 'held' } },
    { key: 'LATE#one', value: { explanation: '記録用', submittedAt: NOW + 1000 } },
    { key: 'MEALREPORT#day#2026-12-27', value: { ...report, period: 'day' } },
    { key: 'MEALREPORT#week#2026-12-27', value: { ...report, period: 'week', start: '2026-12-21', score: 80, message: '=1+1' } },
    { key: 'MEALREPORT#month#2026-12-27', value: { ...report, period: 'month', state: 'held' } },
    { key: 'MEALREPORT#day#2026-12-26', value: { ...report, period: 'day', state: 'skipped' } },
  ]);
  const history = await records.read();
  assert.equal(history.scores.length, 4);
  const today = scoresInRange(history, '2026-12-27', '2026-12-27');
  assert.deepEqual(scoreTotals(today, 'penalty'), { count: 1, value: 40, missing: 0 });
  assert.deepEqual(scoreTotals(today, 'reward'), { count: 2, value: 80, missing: 0 });
  assert.equal(scoreTotals(today.filter(s => s.source === 'day'), 'reward').value, 0);
  assert.equal(scoreTotals([], 'reward').value, null);
  assert.equal(today.find(s => s.source === 'spend')?.defense?.late, true);
  assert.equal(history.scores.at(-1)?.outcome, 'neutral');
  assert.match(scoresCsv(today, history.timezone), /"'=1\+1"/);
  const source = history.entries[0]!;
  await records.save(edit({ id: source.id, excluded: 'test' }));
  assert.equal(scoreTotals((await records.read()).scores, 'penalty').value, null);
  await records.save(edit({ id: source.id, revision: 1, excluded: null }));
  assert.equal(scoreTotals((await records.read()).scores, 'penalty').value, 40);
});

test('record summaries use complete estimates and linked explanations, preserving edits and judgments', async () => {
  const { records, store, bot } = await setup();
  const meal = { submittedAt: NOW, kcal: 500, state: 'done', message: '一口大のクッキー1枚を、完食した記録として推定した。' };
  await store.commit([], [
    { key: 'MEAL#old', value: meal },
    { key: 'MEAL#new', value: { ...meal, summary: 'ピザ1枚' } },
    { key: 'SPEND#one', value: { receivedAt: NOW, category: 'custom', amountJPY: 3000 } },
    { key: 'SPEND#two', value: { receivedAt: NOW, category: 'payment', amountJPY: 900 } },
    { key: 'CASE#one', value: { id: 'one', amountJPY: 3000, category: 'custom', sourceKey: 'SPEND#one', openedAt: NOW,
      explanation: '家族で使うために掃除機を買った', judgment: { score: 0, rationale: '必要な買い物' } } },
    { key: 'CASE#two', value: { id: 'two', amountJPY: 900, category: 'payment', sourceKey: 'SPEND#two', openedAt: NOW } },
    { key: 'LATE#two', value: { explanation: '出勤のために電車に乗った', submittedAt: NOW } },
    { key: 'CASE#unlinked', value: { id: 'unlinked', amountJPY: 1200, category: 'custom', explanation: '対象外', openedAt: NOW } },
  ]);
  const inputs = [meal.message, '家族で使うために掃除機を買った', '出勤のために電車に乗った'];
  let calls = 0;
  const ai = new OpenAIMailClassifier('mock', async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.store, false);
    assert.deepEqual(JSON.parse(request.messages[1].content), inputs.map((message, index) =>
      ({ index, message, kind: index === 0 ? 'meal' : 'spend' })));
    const items = [
      { index: 2, summary: '通勤の電車代' }, { index: 1, summary: '掃除機' },
      { index: 0, summary: ++calls === 1 ? '一口大のクッキー1枚を&完食した記録として推定した' : '一口大のクッキー1枚' },
    ];
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ items }) } }] });
  });
  await summarizeRecords(bot, ai);
  assert.equal(calls, 0);
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await Promise.all([summarizeRecords(bot, ai), summarizeRecords(bot, ai)]);
  await summarizeRecords(bot, ai);
  assert.equal(calls, 2);
  const history = await records.read();
  const fresh = history.entries.find(e => e.title === 'ピザ1枚')!;
  assert.equal(fresh.description, meal.message);
  assert.ok(history.entries.some(e => e.title === '一口大のクッキー1枚'));
  assert.equal(history.entries.find(e => e.title === '掃除機')?.defense?.score, 0);
  assert.equal(history.entries.find(e => e.title === '通勤の電車代')?.defense?.late, true);
  assert.equal(history.unlinked.length, 1);
  await store.commit([], [
    { key: 'SPEND#three', value: { receivedAt: NOW, category: 'custom', amountJPY: 300 } },
    { key: 'CASE#three', value: { id: 'three', amountJPY: 300, category: 'custom', sourceKey: 'SPEND#three', openedAt: NOW,
      explanation: '雑誌を買った' } },
    { key: 'SUMMARYJOB#CASE#three', value: {} },
  ]);
  await summarizeRecords(bot, {
    summaryMicros: () => 1000,
    async summarizeRecords(messages) {
      assert.deepEqual(messages, [{ kind: 'spend', message: '雑誌を買った' }]);
      return { result: { items: [{ index: 0, summary: '雑誌' }] }, inputTokens: 100, outputTokens: 10 };
    },
  });
  assert.ok((await records.read()).entries.some(e => e.title === '雑誌'));
  assert.equal((await store.query('SUMMARYJOB#')).length, 0);
  const change = edit({ id: fresh.id, category: 'meal', currency: 'kcal', value: 500, title: 'マルゲリータ' });
  await records.save(change);
  const edited = (await records.read()).entries.find(e => e.id === fresh.id)!;
  assert.equal(edited.title, 'マルゲリータ');
  await records.save({ ...change, operation: randomUUID(), revision: edited.revision, title: '' });
  assert.equal((await records.read()).entries.find(e => e.id === fresh.id)!.title, 'ピザ1枚');
});

test('manual and corrected records are idempotent, excluded reversibly, and do not execute rules', async () => {
  const { records, store, bot, advance } = await setup();
  const add = edit({ title: '=1+2', note: '一行目\n二行目' });
  const [id, replay] = await Promise.all([records.save(add), records.save(add)]);
  assert.equal(id, replay);
  assert.equal((await records.read()).entries.length, 1);
  const entry = (await records.read()).entries[0]!;
  assert.equal(yen(entry), 1974);
  assert.equal(totals([entry], 'JPY').value, 1974);
  assert.match(csv([entry], 'UTC+09:00'), /"'=1\+2"/);
  const flag = edit({ id, revision: 1, excluded: 'test' });
  await records.save(flag);
  assert.equal(totals((await records.read()).entries, 'JPY').value, null);
  await assert.rejects(records.save(edit({ id, revision: 1 })), Conflict);
  await records.save(edit({ id, revision: 2, value: 0 }));
  assert.equal(totals((await records.read()).entries, 'JPY').value, 0);
  await assert.rejects(records.save({ ...add, value: 3 }), Conflict);
  await assert.rejects(records.save({ ...add, action: 'approve' }), InvalidEdit);
  await assert.rejects(records.save(edit({ currency: 'kcal' })), InvalidEdit);
  for (const prefix of ['OUT#', 'CASE#', 'BUDGET#', 'MEALDAY#', 'SPEND#']) assert.equal((await store.query(prefix)).length, 0);
  advance(1);
  await bot.clear(NOW);
  await assert.rejects(records.save(add), Conflict);
  assert.equal((await records.read()).entries.length, 0);
});

test('recent seven days use the configured local date across month and year boundaries', () => {
  const now = Date.parse('2026-12-31T16:00:00Z');
  assert.deepEqual(recentWeek(now, 'UTC+09:00'), range('custom', '2026-12-26', '2027-01-01'));
  assert.deepEqual(recentWeek(now, 'UTC-05:00'), range('custom', '2026-12-25', '2026-12-31'));
});

test('daily calories combine same-day entries and distinguish zero, missing and excluded days', async () => {
  const { records, store } = await setup();
  const record = { category: 'meal' as const, currency: 'kcal' };
  await records.save(edit({ ...record, value: 500 }));
  await records.save(edit({ ...record, value: 700 }));
  await records.save(edit({ ...record, value: 0, occurredAt: NOW - 86400000 }));
  await records.save(edit({ ...record, value: null, occurredAt: NOW - 2 * 86400000 }));
  await records.save(edit({ ...record, value: 6000, excluded: 'test', occurredAt: NOW - 3 * 86400000 }));
  await store.commit([], [{ key: 'EXERCISE#one', value: { state: 'done', submittedAt: NOW, kcal: 100,
    score: 20, summary: '歩行', message: '運動', weightKg: 100, minutes: 20, mets: 3 } }]);
  const history = await records.read();
  assert.deepEqual(dailyCalories(history.entries, 'kcal', history), { count: 4, missing: 1, recordedDays: 2, sum: 1200, value: 600 });
  assert.equal(dailyCalories(history.entries, 'burn', history).value, 100);
  assert.equal(dailyCalories([], 'kcal', history).value, null);
  assert.equal(dailyCalories(history.entries.filter(e => e.value === 0), 'kcal', history).value, 0);
});

test('periods include leap days, Monday and the configured meal boundary', async () => {
  assert.deepEqual(range('month', '2024-03-12'), { start: '2024-03-01', end: '2024-03-31',
    previous: '2024-02-01', previousEnd: '2024-02-29', days: 31 });
  assert.equal(range('week', '2026-12-27').start, '2026-12-21');
  assert.equal(range('custom', '2026-12-26', '2026-12-28').previous, '2026-12-23');
  const { records } = await setup();
  await records.save(edit({ category: 'meal', currency: 'kcal', value: 0, occurredAt: Date.parse('2026-12-27T05:59:59+09:00') }));
  const history = await records.read();
  assert.equal(localDate(history.entries[0]!, history), '2026-12-26');
  assert.equal(localDate(history.entries[0]!, { ...history, timezone: 'UTC+10:00' }), '2026-12-27');
  const settings = defaultBotConfig(NOW).defense;
  assert.equal(occurrence('2026/12/27 10:00', settings, NOW), Date.parse('2026-12-27T01:00:00Z'));
  assert.equal(occurrence('2026/02/30 10:00', settings, NOW), undefined);
  assert.equal(occurrence('2026/12/28 10:00', settings, NOW), undefined);
});

test('hospital report shares Muse totals, keeps the cutoff and never exports private fields', async () => {
  const { store, request, records } = await setup();
  const meal = { submittedAt: NOW, note: 'PRIVATE_NOTE', state: 'done', message: 'PRIVATE_MESSAGE' };
  const early = Date.parse('2026-12-27T05:59:00+09:00');
  await store.commit([], [
    { key: 'MEAL#early', value: { ...meal, occurredAt: early, summary: '夜食', kcal: 2000 } },
    { key: 'MEAL#start', value: { ...meal, occurredAt: early + 60000, summary: '朝食', kcal: 0 } },
    { key: 'MEAL#private', value: { ...meal, visibility: 'private', summary: 'PRIVATE_MEAL', kcal: 999 } },
    { key: 'MEAL#unsafe', value: { ...meal, summary: '注文番号 PRIVATE_ID', kcal: 100 } },
    { key: 'MEAL#unknown', value: { ...meal, summary: '間食', kcal: null } },
    { key: 'MEAL#excluded', value: { ...meal, summary: 'PRIVATE_EXCLUDED', kcal: 500 } },
    { key: 'EXERCISE#walk', value: { ...meal, occurredAt: early, summary: '散歩', minutes: 30, kcal: 140, score: 12 } },
    { key: 'WEIGHT#one', value: { submittedAt: NOW, occurredAt: early, value: 7234, note: 'PRIVATE_NOTE' } },
    { key: 'SPEND#one', value: { category: 'purchase', amountJPY: 600, title: 'PRIVATE_PRODUCT', receivedAt: NOW } },
  ]);
  const excluded = (await records.read()).entries.find(e => e.title === 'PRIVATE_EXCLUDED')!;
  await records.save(edit({ id: excluded.id, category: 'meal', currency: 'kcal', value: 500, excluded: 'test' }));
  const query = 'from=2026-12-21&to=2026-12-27';
  const path = 'hospital-report?' + query;
  assert.equal((await request(path)).status, 401);
  for (const password of ['family', 'fixture']) {
    const cookie = (await request('login', { password })).headers.get('set-cookie')!;
    const read = (path: string) => request(path, undefined, cookie);
    const response = await read(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const report = await response.json();
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE|注文番号|note|description|defense|message|entryId/);
    assert.deepEqual(report.meals, { averageKcal: 1050, recordedDays: 2, targetDays: 1, achievedDays: 0 });
    const [week] = report.pages;
    assert.equal(week.length, 7);
    assert.equal(week[0].kcal, null);
    assert.deepEqual(week[5].meals, [{ title: '夜食', time: '翌05:59', kcal: 2000 }]);
    assert.equal(week[5].difference, 0);
    assert.equal(week[6].partial, true);
    assert.equal(week[6].difference, null);
    assert.equal(week[6].meals[0].kcal, 0);
    assert.deepEqual(week[6].exercise, [{ title: '散歩', time: '05:59', minutes: 30, kcal: 140 }]);
    assert.deepEqual(week[6].weights, [{ time: '05:59', kg: 72.34 }]);
    const muse = await summary(records, new URLSearchParams(query + '&targetKcal=2000'), NOW);
    assert.deepEqual(muse.meals, { ...report.meals, targetKcal: 2000 });
    const across = await (await read('hospital-report?from=2026-12-29&to=2027-01-04')).json();
    assert.equal(across.pages.length, 1);
    assert.equal(across.meals.averageKcal, null);
    const multi = await (await read('hospital-report?from=2026-12-29&to=2027-01-05')).json();
    assert.deepEqual(multi.pages.map((page: unknown[]) => page.length), [6, 2]);
    assert.equal((await read('hospital-report?from=2026-01-01&to=2026-05-01')).status, 400);
  }
});

test('every record endpoint requires a live session and mutations require same origin and CSRF', async () => {
  const { request, auth } = await setup();
  assert.equal((await request('history')).status, 401);
  assert.equal((await request('records', edit())).status, 401);
  const login = await request('login', { password: 'fixture' });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!;
  assert.match(cookie, /Secure; HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(JSON.stringify(await auth.query('')), /fixture/);
  const { csrf } = await login.json();
  assert.equal((await request('history', undefined, cookie)).status, 200);
  assert.equal((await request('records', edit(), cookie)).status, 403);
  assert.equal((await request('records', edit(), cookie, csrf, 'https://wrong.invalid')).status, 403);
  assert.equal((await request('records', { record: edit({ category: 'weight', currency: 'kg', value: 7400 }), explanation: '' }, cookie, csrf)).status, 200);
  assert.equal((await request('logout', {}, cookie, csrf)).status, 200);
  assert.equal((await request('history', undefined, cookie)).status, 401);
});

test('browser sessions expire after 30 days and logout revokes only its own session', async () => {
  const { request, advance, auth } = await setup();
  const first = await request('login', { password: 'fixture' });
  const second = await request('login', { password: 'fixture' });
  const one = first.headers.get('set-cookie')!;
  const two = second.headers.get('set-cookie')!;
  const a = await first.json();
  const b = await second.json();
  assert.notEqual(one, two);
  assert.equal((await auth.query('SESSION#')).length, 2);
  advance(29 * 86400000);
  const history = await request('history', undefined, one);
  assert.equal(history.status, 200);
  assert.equal(history.headers.get('set-cookie'), null);
  assert.equal((await request('records', edit(), one, b.csrf)).status, 403);
  assert.equal((await request('logout', {}, one, a.csrf)).status, 200);
  assert.equal((await request('history', undefined, one)).status, 401);
  assert.equal((await request('history', undefined, two)).status, 200);
  assert.equal((await request('records', { record: edit({ category: 'weight', currency: 'kg', value: 7400 }), explanation: '' }, two, b.csrf)).status, 200);
  advance(86400000);
  assert.equal((await request('history', undefined, two)).status, 401);
});

test('chat uses the local clock, anchors memories and lets AI retire only old conversation notes', async () => {
  const inputs: ChatInput[] = [];
  const { bot, records, advance } = await setup({
    chatMicros: () => 1000,
    async chat(input) {
      inputs.push(input);
      const first = inputs.length === 1;
      return { inputTokens: 100, outputTokens: 20, result: {
        reply: '心得たぞ。', lookup: '', profile: '誕生日が近い',
        summary: first ? '最近旅行に行った。誕生日が近い。昨日は散歩した。合計1200円' : '',
        forget: first ? [] : [1, 99],
      } };
    },
  });
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  const send = async (question: string) => records.chat({ version: (await records.chat()).version,
    question, start: '2026-12-21', end: '2026-12-27', period: 'week' });
  await send('12/31が誕生日。最近旅行に行った');
  assert.equal(inputs[0]!.now, '2026-12-27T12:00:00+09:00');
  advance(5 * 86400000);
  await send('もう年が明けたね');
  assert.equal(inputs[1]!.now, '2027-01-01T12:00:00+09:00');
  assert.equal(inputs[1]!.profile, '12/31が誕生日');
  assert.equal(inputs[1]!.summary, '2026年12月ごろに旅行に行った\n2026年12月26日に散歩した');
  await send('覚えてる？');
  assert.equal(inputs[2]!.profile, '12/31が誕生日');
  assert.equal(inputs[2]!.summary, '2026年12月26日に散歩した');
});

test('memory keeps introductions and recent topics without replacing older conversation notes', async () => {
  const inputs: ChatInput[] = [];
  const { bot, store, records } = await setup({
    chatMicros: () => 1000,
    async chat(input) {
      inputs.push(input);
      const profile = inputs.length === 1 ? '絵を描くのが趣味' : '';
      const summary = ['京都を旅行した', '海辺を散歩した', '新しい旅の話', '次の旅行を計画中'][inputs.length - 1] ?? '';
      return { result: { reply: 'ちゃんと聞いてるぞ。', profile, summary, forget: [], lookup: '' }, inputTokens: 100, outputTokens: 20 };
    },
  });
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await store.commit([], [{ key: 'THEIACHAT', value: { context: null, summary: '古い雑談' } }]);
  const send = async (question: string) => records.chat({ version: (await records.chat()).version,
    question, start: '2026-12-21', end: '2026-12-27', period: 'week' });
  await send('自己紹介');
  await send('散歩の話');
  await send('旅行の話');
  assert.equal(inputs[2]!.profile, '絵を描くのが趣味');
  assert.equal(inputs[2]!.summary, '海辺を散歩した\n京都を旅行した\n古い雑談');
  assert.deepEqual(Object.keys(await records.chat()), ['version']);
  await send('次の旅行');
  await send('こんにちは');
  assert.equal(inputs[4]!.profile, inputs[2]!.profile);
  assert.match(inputs[4]!.summary, /^次の旅行/);
  assert.match(inputs[4]!.summary, /京都|古い雑談/);
  assert.ok(inputs[4]!.summary.length <= 2400);
  await records.editMemory({ profile: '', clearRecent: true, version: (await records.chat()).version });
  assert.ok((await store.query<{ deleted: boolean }>('THEIAMEM#')).every(row => row.value.deleted));
  assert.equal((await records.settings()).items?.length, 0);
});

test('image chat uses live settings, re-encodes images and retains only useful conversation memory', async () => {
  const inputs: ChatInput[] = [];
  const ai = new OpenAIMailClassifier('mock', async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const content = body.messages[1].content;
    const input = JSON.parse(typeof content === 'string' ? content : content[0].text);
    inputs.push(input);
    if (inputs.length === 1) {
      assert.equal(content[1].image_url.detail, 'low');
      const file = Buffer.from(content[1].image_url.url.split(',')[1], 'base64');
      const meta = await sharp(file).metadata();
      assert.equal(meta.format, 'jpeg');
      assert.equal(meta.width, 512);
      assert.equal(meta.exif, undefined);
    }
    const result = { reply: 'よく見せてくれたな。', forget: [], lookup: '', profile: '', summary: '休日の散歩が好き。食事目標は1800kcal。今週の罰は合計40点。\n' + '山歩きが好き。'.repeat(40) };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }] });
  });
  const { bot, store, request } = await setup(ai);
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await bot.command('owner', 'owner', 'goal', { action: 'meal-settings', kcal: 1800, cutoff: '05:00' });
  const login = await request('login', { password: 'fixture' });
  const { csrf } = await login.json();
  const cookie = login.headers.get('set-cookie')!;
  const file = await sharp({ create: { width: 800, height: 600, channels: 3, background: 'blue' } }).withMetadata().jpeg().toBuffer();
  const image = 'data:image/jpeg;base64,' + file.toString('base64');
  const payload = { version: '0:0', start: '2026-12-21', end: '2026-12-27', period: 'week', question: '', images: [image] };
  assert.equal((await request('chat', payload, cookie)).status, 403);
  assert.equal((await request('chat', { ...payload, images: ['https://example.invalid/a'] }, cookie, csrf)).status, 400);
  assert.equal((await request('chat', { ...payload, images: [image, image, image, image] }, cookie, csrf)).status, 400);
  assert.equal((await request('chat', { ...payload, images: [image.replace('jpeg', 'png')] }, cookie, csrf)).status, 400);
  const first = await (await request('chat', payload, cookie, csrf)).json();
  assert.equal(first.answer.text, 'よく見せてくれたな。');
  assert.equal(inputs[0]!.settings.meal.kcal, 1800);
  assert.equal(inputs[0]!.settings.meal.cutoff, '05:00');
  assert.equal(first.summary, undefined);
  assert.doesNotMatch(JSON.stringify(await store.get('THEIACHAT')), /base64|1800|40点|2026-12/);
  await bot.command('owner', 'owner', 'goal2', { action: 'meal-settings', kcal: 2000, cutoff: '06:00' });
  await request('chat', { ...payload, version: first.version, question: '目標は？', images: [] }, cookie, csrf);
  assert.equal(inputs[1]!.settings.meal.kcal, 2000);
  assert.equal(inputs[1]!.summary, '休日の散歩が好き\n山歩きが好き');
  assert.equal(inputs[1]!.images, undefined);
  assert.equal((await store.query('MEAL#')).length, 0);
});

test('score chat uses the same history as the dashboard and shows only the summary followed by feedback', async () => {
  const inputs: ChatInput[] = [];
  const { bot, store, records } = await setup({
    chatMicros: () => 1000,
    async chat(input) {
      inputs.push(input);
      return { result: { reply: 'ふふん。ちゃんと見てたぞ！', profile: '', summary: '褒美と罰の振り返り', forget: [], lookup: '今週の申し開き' },
        inputTokens: 100, outputTokens: 20 };
    },
  });
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await store.commit([], [
    { key: 'CASE#one', value: { id: 'one', category: 'purchase', amountJPY: 500, openedAt: NOW,
      judgment: { score: 40, rationale: '秘密の理由' }, explanation: '秘密の申し開き' } },
    { key: 'CASE#two', value: { id: 'two', category: 'purchase', amountJPY: 100, openedAt: NOW, judgment: { score: 0 } } },
    { key: 'EXERCISE#one', value: { state: 'done', submittedAt: NOW, score: 30, kcal: 100, summary: '秘密の運動' } },
    { key: 'MEALREPORT#day#2026-12-27', value: { state: 'done', period: 'day', outcome: 'reward',
      start: '2026-12-27', end: '2026-12-27', count: 3, kcal: 1200, score: 0, message: '秘密の報告' } },
    { key: 'MEALREPORT#day#2026-12-20', value: { state: 'done', period: 'day', outcome: 'penalty',
      start: '2026-12-20', end: '2026-12-20', count: 2, kcal: 1200, score: 60, message: '秘密の報告' } },
  ]);
  async function ask(question: string) {
    const { version } = await records.chat();
    const result = await records.chat({ question, version, start: '2026-12-21', end: '2026-12-27', period: 'week' });
    return result.answer!.text;
  }
  const first = await ask('今週の褒美と罰は？');
  assert.match(first, /見直し点は1件、合計40点、平均40点/);
  assert.match(first, /祝福は2件、合計30点、平均15点/);
  assert.match(first, /見直し不要の裁定は1件/);
  assert.equal(first, inputs[0]!.facts + '\n\nふふん。ちゃんと見てたぞ！');
  assert.doesNotMatch(first, /秘密/);
  assert.match(await ask('先週は？'), /見直し点は1件、合計60点/);
  assert.match(await ask('今週の運動の褒美は？'), /合計30点/);
  assert.match(await ask('先週は？'), /祝福の記録はありません/);
  assert.match(await ask('今週の罰を先週と比較'), /差 -20点/);
  assert.doesNotMatch(JSON.stringify(inputs), /秘密/);
  assert.doesNotMatch(JSON.stringify(await store.get('THEIACHAT')), /合計30点|ちゃんと見てた/);
});

test('AI conversation shares only a short memory, queries the ledger locally and charges once per turn', async () => {
  const inputs: ChatInput[] = [];
  const ai = new OpenAIMailClassifier('mock', async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.store, false);
    assert.equal(body.response_format.json_schema.strict, true);
    assert.equal(body.tools, undefined);
    assert.match(body.messages[0].content, /尊大で自信満々、慈愛に満ちた/);
    assert.match(body.messages[0].content, /常体で「我」/);
    assert.match(body.messages[0].content, /神の慈愛に条件はない/);
    assert.match(body.messages[0].content, /神託の拒否、異議、訂正、神への献策を歓迎する/);
    inputs.push(JSON.parse(body.messages[1].content));
    const content = JSON.stringify({ reply: '一緒に考えよう。', profile: '', summary: '散歩が好き', forget: [], lookup: inputs.length === 1 ? '' : '今月の出前の合計' });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  const { bot, store, records, request } = await setup(ai);
  const login = await request('login', { password: 'fixture' });
  const { csrf } = await login.json();
  const cookie = login.headers.get('set-cookie')!;
  const question = { version: '0:0', question: '散歩が好きだよ。今日も歩こうかな？', start: '2026-12-21', end: '2026-12-27', period: 'week' };
  await records.save(edit({ category: 'delivery', note: '非公開メモ' }));
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  assert.equal((await request('chat', question, cookie)).status, 403);
  const concurrent = await Promise.all([request('chat', question, cookie, csrf), request('chat', question, cookie, csrf)]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409]);
  const first = await concurrent.find(response => response.ok)!.json();
  assert.equal(first.answer.text, '一緒に考えよう。');
  assert.equal(first.summary, undefined);
  const second = await new Records(store, () => NOW, ai).chat();
  assert.equal(second.version, first.version);
  const result = await records.chat({ ...question, version: second.version, question: '今月はどのくらい頼んだかな？' });
  assert.match(result.answer!.text, /1,974 円/);
  assert.equal(inputs.length, 2);
  assert.equal(inputs[1]!.summary, '散歩が好き');
  assert.doesNotMatch(JSON.stringify(inputs), /非公開メモ/);
  assert.doesNotMatch(JSON.stringify(await store.get('THEIACHAT')), /今日も歩こう|一緒に考えよう|1,974/);
  assert.equal((await store.get<{ calls: number }>('BUDGET#2026-12'))?.value.calls, 2);
  await records.editMemory({ profile: '', clearRecent: true, version: result.version });
  const cleared = await records.chat();
  await bot.command('owner', 'owner', 'stop', { action: 'ai', enabled: false });
  const fallback = await records.chat({ ...question, version: cleared.version, question: '今月の出前は？' });
  assert.match(fallback.answer!.text, /1,974 円/);
  assert.equal(inputs.length, 2);
});

test('Theia supports weight additions, corrections, exclusion and kg exports', async () => {
  const { records } = await setup();
  const data = { schemaVersion: '2.0', operation: randomUUID(), epoch: 0, id: '', revision: 0,
    occurredAt: NOW, category: 'weight', currency: 'kg', value: 7125, title: '', note: '', excluded: null };
  for (const bad of [{ currency: 'JPY' }, { value: null }, { value: 0 }, { value: 50001 }, { category: 'meal' }]) {
    await assert.rejects(() => records.save({ ...data, ...bad }), InvalidEdit);
  }
  const id = await records.save(data);
  assert.equal(await records.save(data), id);
  const history = await records.read();
  assert.equal(history.entries.length, 1);
  assert.match(csv(history.entries, history.timezone), /"71\.25","kg"/);
  assert.equal(yen(history.entries[0]!), null);
  assert.equal(totals(history.entries, 'JPY').value, null);
  await records.save({ ...data, id, revision: 1, operation: randomUUID(), value: 7000, excluded: 'duplicate' });
  assert.equal((await records.read()).entries[0]!.excluded, 'duplicate');
});

test('Theia settings reuse the Discord audit and public notification atomically', async () => {
  const { request, bot, store } = await setup();
  const login = await request('login', { password: 'fixture' });
  const cookie = login.headers.get('set-cookie')!;
  const { csrf } = await login.json();
  assert.equal((await request('settings')).status, 401);
  const initial = await (await request('settings', undefined, cookie)).json();
  const settings = { ...initial.settings, weightKg: 83.5, monthlyBudgetUsd: 45, notificationsEnabled: false,
    meal: { kcal: 1900, cutoff: '05:00' }, defense: { hours: 3, start: '08:00', end: '22:00', timezone: 'UTC+08:00' } };
  const body = { settings, version: initial.version, operation: randomUUID() };
  assert.equal((await request('settings', body, cookie)).status, 403);
  assert.equal((await request('settings', { ...body, settings: { ...settings, rules: [] } }, cookie, csrf)).status, 400);
  assert.equal((await request('settings', { ...body, settings: { ...settings, weightKg: -1 } }, cookie, csrf)).status, 400);
  assert.equal((await request('settings', body, cookie, csrf)).status, 200);
  assert.equal((await request('settings', body, cookie, csrf)).status, 200);
  assert.equal((await request('settings', { ...body, operation: randomUUID() }, cookie, csrf)).status, 409);
  const config = await bot.config();
  assert.equal(config.weightKg, 83.5);
  assert.equal(config.meal.kcal, 1900);
  assert.equal(config.monthlyBudgetUsd, 45);
  assert.equal(config.defense.timezone, 'UTC+08:00');
  assert.equal(config.notificationsEnabled, false);
  assert.equal((await store.query('AUDIT#')).length, 1);
  const notices: string[] = [];
  await bot.flush({ async send(_id, message) { notices.push(message); } });
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /変更前 100 kg\n変更後 83.5 kg/);
  assert.match(notices[0]!, /1900 kcal/);
  assert.match(notices[0]!, /変更後 OFF/);
});

test('Theia validates rule changes, protects concurrent edits and publishes full audit details once', async () => {
  const { request, bot, store } = await setup();
  const login = await request('login', { password: 'fixture' });
  const cookie = login.headers.get('set-cookie')!;
  const { csrf } = await login.json();
  const read = async () => (await request('settings', undefined, cookie)).json();
  const initial = await read();
  const add = { action: 'add', id: 'coffee', category: 'custom', condition: 'カフェ'.repeat(333), enabled: true };
  const body = { version: initial.version, operation: randomUUID(), rule: add };
  const save = (rule: unknown, version: number) => request('settings', { rule, version, operation: randomUUID() }, cookie, csrf);
  assert.equal((await request('settings', body)).status, 401);
  assert.equal((await request('settings', body, cookie)).status, 403);
  for (const invalid of [{ id: 'A' }, { id: 'delivery' }, { category: 'food' }, { condition: '  ' },
    { condition: 'a'.repeat(1001) }, { enabled: false }, { extra: 1 }]) {
    assert.equal((await save({ ...add, ...invalid }, initial.version)).status, 400);
  }
  assert.equal((await request('settings', body, cookie, csrf)).status, 200);
  assert.equal((await request('settings', body, cookie, csrf)).status, 200);
  const added = await read();
  assert.equal(added.rules.length, initial.rules.length + 1);
  const edit = { ...add, action: 'edit', category: 'purchase', enabled: false, condition: '買い物'.repeat(333) };
  assert.equal((await save(edit, initial.version)).status, 409);
  assert.equal((await save(edit, added.version)).status, 200);
  const edited = await read();
  assert.deepEqual(edited.rules.at(-1), { id: 'coffee', category: 'purchase', enabled: false, condition: edit.condition });
  assert.equal((await save(edit, edited.version)).status, 200);
  assert.equal((await save({ action: 'remove', id: 'coffee' }, edited.version)).status, 200);
  assert.deepEqual((await read()).rules, initial.rules);
  assert.equal((await store.query('AUDIT#')).length, 3);
  const notices: string[] = [];
  await bot.flush({ async send(_id, message) { notices.push(message); } });
  assert.equal(notices.length, 4);
  assert.ok(notices.every(message => message.length <= 1900));
  assert.ok(notices.some(message => message.includes('変更前') && message.includes(add.condition)));
  assert.ok(notices.some(message => message.includes('変更後') && message.includes(edit.condition)));
  assert.ok(notices.some(message => message.includes('戒律の解除')));
});

test('memory items convert old lines independently, scope edits and reject stale writes', async () => {
  const { records, store, request } = await setup();
  const notes = Array.from({ length: 120 }, (_, i) => '思い出' + i);
  await store.commit([], [{ key: 'THEIACHAT', value: { context: null, profile: '猫が好き', summary: notes.join('\n') } }]);
  const login = await request('login', { password: 'fixture' });
  const { csrf } = await login.json();
  const call = (path: string, body?: unknown) => request(path, body, login.headers.get('set-cookie')!, csrf);
  const read = async () => (await call('settings')).json();
  const first = await read();
  assert.equal(first.items.length, 121);
  const id = first.items.find((item: { text: string }) => item.text === '猫が好き').id;
  const change = { action: 'edit', id, text: '黒猫が好き', version: first.memoryVersion };
  assert.equal((await call('memory', change)).status, 200);
  assert.equal((await call('memory', change)).status, 409);
  const second = await read();
  assert.equal(second.items.length, 121);
  assert.equal(second.items.find((item: { id: string }) => item.id === id).text, '黒猫が好き');
  assert.equal((await call('memory', { action: 'add', kind: 'profile', text: '週末は読書', version: second.memoryVersion })).status, 200);
  const third = await read();
  assert.equal((await store.query('THEIAMEM#')).length, 122);
  assert.equal((await call('memory?scope=shared', { action: 'delete', id, version: third.memoryVersion })).status, 409);
  // Production's owner table permits conditional writes, but denies DeleteItem.
  const commit = store.commit.bind(store);
  store.commit = async (conditions, writes, deletes) => {
    if (deletes?.length) throw new Error('DeleteItem denied');
    return commit(conditions, writes, deletes);
  };
  assert.equal((await call('memory', { action: 'delete', id, version: third.memoryVersion })).status, 200);
  assert.deepEqual((await store.get('THEIAMEM#personal#' + id))?.value, { deleted: true });
  const last = await read();
  assert.equal(last.items.length, 121);
  assert.equal(last.profile, '週末は読書');
  assert.deepEqual(new Set(last.items.map((item: { text: string }) => item.text)), new Set(['週末は読書', ...notes]));
  assert.deepEqual(await records.sharedMemory(), { summary: '', profile: '' });
});

test('chat recalls a relevant old note within a bounded context and protects manual notes', async () => {
  const inputs: ChatInput[] = [];
  const { bot, store, records } = await setup({
    chatMicros: () => 1,
    async chat(input) {
      inputs.push(input);
      return { inputTokens: 1, outputTokens: 1, result: { reply: '覚えているわ。', profile: '', summary: '',
        lookup: '', forget: [1, 99] } };
    },
  });
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  const notes = Array.from({ length: 40 }, (_, i) => '最近の雑談' + i + '海の話'.repeat(34));
  await store.commit([], [{ key: 'THEIACHAT', value: { context: null, profile: '陶芸を習っている',
    summary: [...notes, '奈良の鹿を見に行った'].join('\n') } }]);
  await records.editMemory({ version: (await records.chat()).version, action: 'add', kind: 'summary', text: '手動で覚えてほしい話題' });
  const send = async (question: string, scope: 'personal' | 'shared' = 'personal') =>
    records.chat({ version: (await records.chat(undefined, scope)).version, question, period: 'day',
      start: '2026-12-27', end: '2026-12-27' }, scope);
  await send('前に奈良の鹿を見た話を覚えている？');
  assert.match(inputs[0]!.summary, /奈良の鹿を見に行った/);
  assert.match(inputs[0]!.summary, /最近の雑談0/);
  assert.match(inputs[0]!.profile, /陶芸/);
  assert.ok(inputs[0]!.profile.length + inputs[0]!.summary.length <= 900);
  assert.ok((inputs[0]!.summary + '\n' + inputs[0]!.profile).split('\n').length <= 12);
  assert.equal((await store.query('THEIAMEM#')).length, 43);
  await send('奈良の話をして', 'shared');
  assert.equal(inputs[1]!.summary, '');
  assert.equal(inputs[1]!.profile, '');
  assert.equal((await store.get<{ calls: number }>('BUDGET#2026-12'))!.value.calls, 2);
});

test('only settings expose long-term memory and stale edits cannot erase newer chat turns', async () => {
  const { request, store } = await setup();
  const login = await request('login', { password: 'fixture' });
  const cookie = login.headers.get('set-cookie')!;
  const { csrf } = await login.json();
  await store.commit([], [{ key: 'THEIACHAT', value: { profile: '趣味は絵', summary: '旅行の話', context: null } }]);
  const initial = await (await request('settings', undefined, cookie)).json();
  assert.equal(initial.profile, '趣味は絵');
  assert.equal(initial.hasRecent, true);
  assert.deepEqual(await (await request('chat', undefined, cookie)).json(), { version: initial.memoryVersion });
  const edit = { version: initial.memoryVersion, profile: '趣味は読書', clearRecent: false };
  assert.equal((await request('memory', edit, cookie)).status, 403);
  assert.equal((await request('memory', { ...edit, profile: 'あ'.repeat(2401) }, cookie, csrf)).status, 400);
  assert.equal((await request('memory', edit, cookie, csrf)).status, 200);
  assert.equal((await request('memory', { ...edit, profile: '' }, cookie, csrf)).status, 409);
  const saved = await (await request('settings', undefined, cookie)).json();
  assert.equal(saved.profile, '趣味は読書');
  assert.equal(saved.hasRecent, true);
  assert.equal((await request('memory', { ...edit, version: saved.memoryVersion, profile: '' }, cookie, csrf)).status, 200);
  const cleared = await (await request('settings', undefined, cookie)).json();
  assert.equal(cleared.profile, '');
  assert.equal(cleared.hasRecent, true);
  assert.equal((await store.query('OUT#')).length, 0);
});

test('chat shares a short context across sessions, excludes flagged entries and rejects stale writes', async () => {
  const { request, records, store, bot } = await setup();
  const login = async () => {
    const response = await request('login', { password: 'fixture' });
    const { csrf } = await response.json();
    return (body?: unknown) => request('chat', body, response.headers.get('set-cookie')!, csrf);
  };
  const first = await login();
  const second = await login();
  const ask = { start: '2026-12-21', end: '2026-12-27', period: 'week', question: '今月の出前はいくら？', version: '0:0' };
  assert.equal((await request('chat')).status, 401);
  assert.equal((await request('chat', ask)).status, 401);
  assert.equal((await first({ ...ask, start: '2026-02-30' })).status, 400);
  await records.save(edit({ category: 'delivery', title: '架空店' }));
  await records.save(edit({ category: 'delivery', excluded: 'duplicate' }));
  await records.save(edit({ category: 'delivery', value: 500, currency: 'JPY', occurredAt: Date.parse('2026-11-15') }));
  const result = await (await first(ask)).json();
  assert.match(result.answer.text, /1,974 円/);
  assert.equal(result.answer.records, undefined);
  assert.equal((await first(ask)).status, 409);
  const memory = await (await second()).json();
  assert.equal(memory.context, undefined);
  const follow = await (await second({ ...ask, version: memory.version, question: '先月は？' })).json();
  assert.match(follow.answer.text, /500 円/);
  const stored = await store.get('THEIACHAT');
  assert.doesNotMatch(JSON.stringify(stored), /先月は|架空店|500|1,974/);
  assert.equal((await first({ clear: true, version: memory.version })).status, 400);
  await records.editMemory({ profile: '', clearRecent: true, version: follow.version });
  const fresh = await (await first()).json();
  await first({ ...ask, version: fresh.version });
  await bot.clear(NOW);
  assert.equal((await store.get('THEIACHAT')), null);
  assert.equal((await second(ask)).status, 409);
});

test('meal advice uses the dashboard daily average and keeps it even if AI requests the total', async () => {
  const inputs: ChatInput[] = [];
  const { bot, records } = await setup({
    chatMicros: () => 1000,
    async chat(input) {
      inputs.push(input);
      return { result: { reply: '記録のある日を見てみましょう。', profile: '', summary: '', forget: [], lookup: '今月の食事の合計' },
        inputTokens: 100, outputTokens: 20 };
    },
  });
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await bot.command('owner', 'owner', 'goal', { action: 'meal-settings', kcal: 2000, cutoff: '06:00' });
  const meal = { category: 'meal' as const, currency: 'kcal' };
  await records.save(edit({ ...meal, value: 400, occurredAt: Date.parse('2026-12-10T18:00+09:00') }));
  await records.save(edit({ ...meal, value: 800, occurredAt: Date.parse('2026-12-11T05:00+09:00') }));
  await records.save(edit({ ...meal, value: 0 }));
  await records.save(edit({ ...meal, value: null, occurredAt: NOW - 86400000 }));
  await records.save(edit({ ...meal, value: 6000, excluded: 'test' }));
  await records.save(edit({ ...meal, value: 900, occurredAt: Date.parse('2026-11-10T18:00+09:00') }));
  async function ask(question: string) {
    const { version } = await records.chat();
    const result = await records.chat({ question, version, start: '2026-12-21', end: '2026-12-27', period: 'week' });
    return result.answer!.text;
  }
  const answer = await ask('今月の食事についてどう思う？');
  assert.match(inputs[0]!.facts, /平均は600 kcal（集計対象2日）（数値不明1件）.*前期間.*900 kcal（集計対象1日）.*-300 kcal/);
  assert.equal(inputs[0]!.settings.meal.kcal, 2000);
  assert.equal(answer, inputs[0]!.facts + '\n\n記録のある日を見てみましょう。');
  assert.match(await ask('先月は？'), /平均は900 kcal/);
  assert.match(await ask('今月の食事の合計'), /1,200 kcal/);
  await ask('今月の1食あたりの平均');
  assert.match(inputs.at(-1)!.facts, /1件あたり平均400 kcal/);
});

test('chat separates zero, unknown and missing values and uses the meal cutoff', async () => {
  const { records } = await setup();
  await records.save(edit({ category: 'meal', value: 0, currency: 'kcal', occurredAt: Date.parse('2026-12-26T20:00Z') }));
  await records.save(edit({ category: 'meal', value: null, currency: 'kcal' }));
  const query = async (question: string) => {
    const state = await records.chat();
    const result = await records.chat({ version: state.version, question, start: '2026-12-27', end: '2026-12-27', period: 'day' });
    return result.answer!.text;
  };
  assert.match(await query('昨日のカロリー'), /0 kcal/);
  assert.match(await query('今日は？'), /数値不明/);
  assert.match(await query('先月は？'), /記録はありません/);
  assert.match(await query('今日の食事を昨日と比較'), /前期間.*0 kcal/);
  assert.match(await query('お天気は？'), /期間と知りたい内容/);
});

test('login throttles before calling the provider and recovers after the window', async () => {
  const { request, advance } = await setup();
  for (let i = 0; i < 5; i++) assert.equal((await request('login', { password: 'incorrect' })).status, 401);
  assert.equal((await request('login', { password: 'fixture' })).status, 429);
  advance(15 * 60000);
  assert.equal((await request('login', { password: 'fixture' })).status, 200);
});

test('family access is read only, memory is isolated and each account controls only its sessions', async () => {
  const { request, store, records } = await setup();
  await store.commit([], [{ key: 'THEIACHAT', value: { profile: '本人の記憶', summary: '個人の話題', context: null } }]);
  const shared = await records.settings(undefined, 'shared');
  await records.editMemory({ version: shared.memoryVersion, profile: '共有情報', clearRecent: false }, 'shared');
  async function login(password: string) {
    const response = await request('login', { password });
    const cookie = response.headers.get('set-cookie')!;
    const { csrf } = await response.json();
    return (path: string, body?: unknown) => request(path, body, cookie, csrf);
  }
  const owner = await login('fixture');
  const family = await login('family');
  const second = await login('family');
  assert.equal((await (await family('history')).json()).owner, false);
  assert.deepEqual(await (await family('shared-memory')).json(), { profile: '共有情報', summary: '' });
  const personal = await (await owner('settings')).json();
  assert.equal(personal.profile, '本人の記憶');
  assert.deepEqual(personal.items.map((item: { text: string }) => item.text), ['本人の記憶', '個人の話題']);
  for (const path of ['chat', 'settings', 'reviews', 'chat?scope=shared']) assert.equal((await family(path)).status, 403);
  for (const path of ['records', 'settings', 'chat', 'memory?scope=shared', 'reviews', 'corrections', 'speech']) {
    assert.equal((await family(path, edit())).status, 403);
  }
  const devices = await (await family('sessions')).json();
  assert.equal(devices.length, 2);
  assert.equal((await owner('sessions', { id: devices[0].id })).status, 404);
  assert.equal((await family('sessions', { id: devices.find((d: { current: boolean }) => !d.current).id })).status, 200);
  assert.equal((await second('history')).status, 401);
  assert.equal((await family('history')).status, 200);
});

test('hold resolution and corrections are atomic, replay-safe and do not create an outbox or change the original decision', async () => {
  const { store, records } = await setup();
  const id = 'a'.repeat(64);
  await store.commit([], [
    { key: 'MAIL#' + id, value: { at: NOW, verdict: 'abstain', reasonCode: 'insufficient_evidence' } },
    { key: 'SPEND#old', value: { receivedAt: NOW, amountJPY: 10, category: 'purchase' } },
    { key: 'CASE#one', value: { id: 'one', openedAt: NOW, category: 'purchase', amountJPY: 10, sourceKey: 'SPEND#old',
      judgment: { score: 70, rationale: '元の裁定' } } },
  ]);
  const review = { id, epoch: 0, record: edit() };
  const target = await records.review(review);
  assert.equal(await records.review(review), target);
  await assert.rejects(records.review({ ...review, record: null }), Conflict);
  assert.equal((await records.reviews())[0]!.resolution?.entryId, target);
  const before = await records.read();
  assert.equal(before.entries.length, 2);
  const correction = { id: before.scores[0]!.id, epoch: 0, revision: 0, operation: randomUUID(), points: 0, reason: '誤認' };
  await records.correct(correction);
  await records.correct(correction);
  await assert.rejects(records.correct({ ...correction, operation: randomUUID() }), Conflict);
  const after = await records.read();
  assert.equal(after.scores[0]!.outcome, 'neutral');
  assert.equal(after.scores[0]!.corrections?.length, 1);
  assert.equal(after.scores[0]!.corrections?.[0]?.before.points, 70);
  assert.equal(after.entries.find(item => item.defense)?.defense?.score, 0);
  assert.equal((await store.query('OUT#')).length, 0);
  assert.equal((await store.get('CASE#one'))?.revision, 1);
});

test('Theia excludes the second transaction by default and allows restoring a mistaken match', async () => {
  const { store, records } = await setup();
  const value = { receivedAt: NOW, amountJPY: 3000, category: 'purchase' };
  await store.commit([], [{ key: 'SPEND#first', value }]);
  const original = (await records.read()).entries[0]!;
  await store.commit([], [{ key: 'SPEND#second', value: { ...value, duplicateOf: original.id } }]);
  const history = await records.read();
  const duplicate = history.entries.find(item => item.duplicateOf)!;
  assert.equal(duplicate.excluded, 'duplicate');
  assert.equal(totals(history.entries, 'JPY').value, 3000);
  await records.save(edit({ id: duplicate.id, currency: 'JPY', value: 3000, occurredAt: null, excluded: null }));
  assert.equal(totals((await records.read()).entries, 'JPY').value, 6000);
  assert.equal((await store.query('CASE#')).length, 0);
});

test('personal chat previews new records and rejects unsolicited, invalid and repeated changes', async () => {
  const meal = { category: 'meal', title: 'おにぎり2個', currency: 'kcal', value: 400, date: null, minutes: null, mets: null, explanation: null };
  const exercise = { ...meal, category: 'exercise', title: '散歩20分', value: null, minutes: 20, mets: 3, date: '2026-12-27T10:00:00' };
  const purchase = { ...meal, category: 'purchase', title: '本', currency: 'USD', value: 12.34, explanation: '仕事で必要だった' };
  let addition: unknown = meal;
  const { bot, request, records, store } = await setup({
    chatMicros: () => 1,
    async chat() {
      return { inputTokens: 1, outputTokens: 1, result: { reply: '確認なさい。', profile: '', summary: '', forget: [], lookup: '', addition } };
    },
  });
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await bot.command('owner', 'owner', 'meal', { action: 'meal-settings', kcal: 1800, cutoff: '06:00' });
  const login = await request('login', { password: 'fixture' });
  const { csrf } = await login.json();
  const call = (path: string, body?: unknown) => request(path, body, login.headers.get('set-cookie')!, csrf);
  async function ask(question: string, scope = 'personal') {
    const path = 'chat?scope=' + scope;
    const { version } = await (await call(path)).json();
    const response = await call(path, { version, question, period: 'day', start: '2026-12-27', end: '2026-12-27' });
    assert.equal(response.status, 200);
    return (await response.json()).answer.change;
  }
  const question = '昼食におにぎり2個を400 kcalで記録して';
  assert.equal(await ask(question, 'shared'), undefined);
  assert.equal(await ask('おにぎり2個を食べたよ'), undefined);
  assert.equal(await ask('食事の記録を変更して'), undefined);
  for (const invalid of [{ ...meal, currency: 'JPY' }, { ...meal, date: '2026-12-28T12:00:00' },
    { ...meal, title: '  ' }, { ...meal, value: -1 }, { ...purchase, value: 12.345 }]) {
    addition = invalid;
    assert.equal(await ask(question), undefined);
  }
  const cases = [[meal, question], [exercise, '今日10時の散歩20分を運動記録に追加して'],
    [purchase, '本を12.34 USDで買った。仕事で必要だった。支出に登録して']] as const;
  for (const [item, text] of cases) {
    addition = item;
    const preview = await ask(text);
    assert.ok(preview.text.includes(item.title));
    assert.equal((await records.read()).entries.some(e => e.title === item.title), false);
    const results = await Promise.all([call('chat/confirm', { id: preview.id }), call('chat/confirm', { id: preview.id })]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  }
  const judged: unknown[] = [];
  const judge = { estimateMicros: () => 1, async judge(input: unknown) {
    judged.push(input);
    return { inputTokens: 1, outputTokens: 1, result: { score: 0, reason: 'justified', rationale: '必要な買い物ね。' } };
  } };
  await Promise.all([bot.checkDeadlines(judge), bot.checkDeadlines(judge)]);
  assert.deepEqual(judged, [{ category: 'purchase', amountJPY: null, foreignAmount: { currency: 'USD', minorUnits: 1234 },
    explanation: '仕事で必要だった' }]);
  const history = await records.read();
  assert.equal(history.entries.length, 3);
  assert.equal(totals(history.entries, 'kcal').value, 400);
  assert.equal(totals(history.entries, 'burn').value, 105);
  const spend = history.entries.find(e => e.category === 'purchase')!;
  assert.equal(spend.value, 1234);
  assert.equal(spend.defense?.explanation, '仕事で必要だった');
  assert.equal(history.entries.find(e => e.category === 'exercise')!.occurredAt, Date.parse('2026-12-27T10:00:00+09:00'));
  assert.equal(history.scores.length, 2);
  assert.equal((await store.query('CASE#')).length, 1);
});

test('Theia form submits defenses atomically and mirrors verdicts without a second request', async () => {
  const { request, records, store, bot } = await setup();
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await bot.command('owner', 'owner', 'meal', { action: 'meal-settings', kcal: 500, cutoff: '06:00' });
  const login = await request('login', { password: 'fixture' });
  const { csrf } = await login.json();
  const send = (body: unknown) => request('records', body, login.headers.get('set-cookie')!, csrf);
  const meal = edit({ category: 'meal', value: 600, currency: 'kcal', occurredAt: NOW, title: 'カレー', note: '非公開メモ' });
  const spend = edit({ category: 'purchase', value: 1000, currency: 'JPY', title: '本' });
  assert.equal((await send({ record: meal, explanation: '' })).status, 400);
  assert.equal((await send({ record: spend, explanation: '  ' })).status, 400);
  assert.equal((await records.read()).entries.length, 0);
  const payload = { record: meal, explanation: '家族で分けた' };
  const [first, second] = await Promise.all([send(payload), send(payload)]);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), await second.json());
  assert.equal((await send({ record: spend, explanation: '教材に必要' })).status, 200);
  const queued = await records.read();
  assert.equal(queued.entries.length, 2);
  assert.equal(queued.entries.find(e => e.category === 'meal')!.defense?.explanation, '家族で分けた');
  assert.equal(queued.scores.length, 0);
  assert.equal((await store.query('DUE#')).length, 2);
  const judge = { estimateMicros: () => 1, async judge() {
    return { inputTokens: 1, outputTokens: 1, result: { score: 30, reason: 'unclear', rationale: '次は量を確認しなさい。' } };
  } };
  await bot.checkDeadlines(judge);
  await bot.checkDeadlines(judge);
  const discord: string[] = [];
  const slack: string[] = [];
  await bot.flush({ async send(_id, text, caseId) {
    assert.equal(caseId, undefined);
    discord.push(text);
  } }, 10, { destination: 'mock', async send(text) { slack.push(text); } });
  assert.deepEqual(slack, discord);
  assert.equal(discord.filter(text => text.includes('見直し点 30/100')).length, 2);
  assert.match(discord.join('\n'), /家族で分けた/);
  assert.match(discord.join('\n'), /教材に必要/);
  assert.doesNotMatch(discord.join('\n'), /申し開きの期限|非公開メモ/);
  assert.equal((await records.read()).scores.length, 2);
  assert.equal((await store.query('DUE#')).length, 0);
});

test('owner chat proposes only scoped, single-use record edits. Family cannot change permission or records', async () => {
  const { request, store, devices, records, advance } = await setup({
    chatMicros: () => 1,
    async chat(input) {
      const target = input.targets?.find(t => input.question.includes(t.title));
      return { inputTokens: 1, outputTokens: 1, result: { reply: '確認なさい。', profile: '', summary: '', forget: [], lookup: '',
        edit: { type: 'record', target: target?.target ?? 1, value: 20, title: null, note: null, report: null, date: null } } };
    },
  });
  const config = (await store.get('CONFIG'))!;
  await store.commit([{ key: config.key, revision: config.revision }], [
    { key: config.key, value: { ...defaultBotConfig(NOW), aiEnabled: true } },
    { key: 'MEAL#one', value: { submittedAt: NOW, kcal: 500, state: 'done', message: '朝食', summary: 'パン' } },
    { key: 'EXERCISE#one', value: { submittedAt: NOW, kcal: 70, state: 'done', message: '運動', summary: '散歩', minutes: 10, score: 5 } },
  ]);
  await records.save(edit({ title: '本' }));
  const login = async (password: string) => {
    const res = await request('login', { password });
    const { csrf } = await res.json();
    return (path: string, body?: unknown) => request(path, body, res.headers.get('set-cookie')!, csrf);
  };
  const owner = await login('fixture');
  const other = await login('fixture');
  const family = await login('family');
  const chat = async (question: string, scope = 'personal') => {
    const path = 'chat?scope=' + scope;
    const { version } = await (await owner(path)).json();
    const res = await owner(path, { version, question, period: 'day', start: '2026-12-21', end: '2026-12-21' });
    assert.equal(res.status, 200);
    return (await res.json()).answer.change;
  };
  assert.equal(await chat('パンを修正', 'shared'), undefined);
  assert.equal(await chat('パンのカロリーは？'), undefined);
  for (const [title, expected] of [['本', 2000], ['パン', 20], ['散歩', 20]] as const) {
    const { id, text } = await chat(title + 'を20に修正');
    assert.match(text, /→/);
    const read = async () => (await records.read()).entries.find(entry => entry.title === title)!.value;
    assert.notEqual(await read(), expected);
    assert.equal((await family('chat/confirm', { id })).status, 403);
    assert.equal((await other('chat/confirm', { id })).status, 409);
    const replies = await Promise.all([owner('chat/confirm', { id }), owner('chat/confirm', { id })]);
    assert.deepEqual(replies.map(res => res.status).sort(), [200, 409]);
    assert.equal(await read(), expected);
  }
  await records.save(edit({ title: '夕食', category: 'meal', currency: 'kcal' }));
  const stale = await chat('夕食を修正');
  const entry = (await records.read()).entries.find(e => e.title === '夕食')!;
  await records.save(edit({ category: 'meal', currency: 'kcal', title: '夕食', id: entry.id, revision: entry.revision, value: 700 }));
  assert.equal((await owner('chat/confirm', { id: stale.id })).status, 409);
  const expired = await chat('夕食を修正');
  advance(120000);
  assert.equal((await owner('chat/confirm', { id: expired.id })).status, 409);
  const cancelled = await chat('夕食を修正');
  await owner('chat/cancel', { id: cancelled.id });
  assert.equal((await owner('chat/confirm', { id: cancelled.id })).status, 409);
  await devices.commit([], [{ key: 'DEVICE#' + 'a'.repeat(16), value: { active: true, digest: 'hidden' } }]);
  assert.equal((await family('talos-devices')).status, 403);
  const [device] = await (await owner('talos-devices')).json();
  assert.deepEqual(Object.keys(device), ['id', 'revision', 'enabled']);
  assert.equal(device.enabled, false);
  const grant = { ...device, enabled: true };
  assert.equal((await family('talos-devices', grant)).status, 403);
  assert.equal((await owner('talos-devices', grant)).status, 200);
  assert.equal((await owner('talos-devices', grant)).status, 409);
  assert.equal((await (await owner('talos-devices')).json())[0].enabled, true);
});

test('Theia Talos only listens for authenticated owners and shares the voice budget with registered devices', async () => {
  const { api, origin, request, announcements, devices, store } = await setup({
    chatMicros: () => 1,
    async chat() {
      return { inputTokens: 1, outputTokens: 1, result: { reply: 'こんにちは。', profile: '', summary: '', forget: [], lookup: '' } };
    },
  });
  const config = (await store.get('CONFIG'))!;
  await store.commit([{ key: 'CONFIG', revision: config.revision }], [{ key: 'CONFIG', value: { ...defaultBotConfig(NOW), aiEnabled: true } }]);
  const login = async (password: string) => {
    const response = await request('login', { password });
    const { csrf } = await response.json();
    return { cookie: response.headers.get('set-cookie')!, 'X-CSRF-Token': csrf };
  };
  const owner = await login('fixture');
  const family = await login('family');
  const connection = randomUUID().replaceAll('-', '');
  const send = (path: string, headers: Record<string, string>, body?: BodyInit) =>
    api.handle(new Request(origin + '/api/talos/' + path, { method: body ? 'POST' : 'GET',
      headers: { origin, 'X-Theia': '1', 'X-Talos': '1', 'X-Talos-Voice': connection, ...headers }, ...(body ? { body } : {}) }));
  assert.equal((await send('state', {})).status, 401);
  assert.equal((await send('state', family)).status, 403);
  assert.equal((await send('state', { ...owner, 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await send('state', { ...owner, origin: 'https://cross.example.invalid' })).status, 403);
  assert.equal((await send('state', { ...owner, authorization: 'Bearer invalid' })).status, 403);
  assert.equal((await send('state', { ...owner, 'X-Talos-Voice': 'off' })).status, 200);
  const notificationId = randomUUID();
  await announcements.publish(notificationId, { text: 'お見事！', pose: 'happy' });
  assert.equal((await (await send('state', owner)).json()).museSpeech.id, notificationId);
  const cue = (await (await send('state', owner)).json()).museSpeech;
  assert.equal(cue.text, 'お見事！');
  const id = cue.id;
  const second = await login('fixture');
  assert.equal((await send('audio/' + id, second)).status, 410);
  assert.equal((await send('audio/' + id, owner)).headers.get('content-type'), 'audio/pcm');
  assert.equal((await send('audio/' + id, owner)).status, 410);
  const wav = new Uint8Array(encodeWav(new Int16Array(16000).fill(2000)));
  const speak = () => send('conversation', { ...owner, 'Content-Type': 'audio/wav',
    'X-Talos-Session': randomUUID(), 'X-Talos-Turn': randomUUID() }, wav);
  assert.equal((await speak()).status, 200);
  const [usage] = await devices.query<number>('STT#');
  assert.equal(usage?.value, 1);
  await devices.commit([{ key: usage!.key, revision: usage!.revision }], [{ key: usage!.key, value: 3600 }]);
  assert.equal((await speak()).status, 429);
  await send('state', { ...owner, 'X-Talos-Voice': 'off' });
  assert.equal((await send('audio/' + id, owner)).status, 410);
  await request('logout', {}, owner.cookie, owner['X-CSRF-Token']);
  assert.equal((await send('state', owner)).status, 401);
});
