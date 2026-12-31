import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { scorePortrait } from '@gaasify/contracts/expressions';
import { FakeClock } from '@gaasify/adapters';
import { MemoryBotStore, OpenAIMailClassifier } from '@gaasify/adapters/bot';
import { parseBotConfig, defaultBotConfig, exerciseReward, mealReward } from '@gaasify/contracts/bot';
import type { BotCommand, MealAI, MealInput, ReportInput } from '@gaasify/ports/bot';
import { MailBot } from '../../services/bot/src/core.js';
import { mealDay } from '../../services/bot/src/meals.js';
import { mealImages } from '../../services/bot/src/images.js';
import type { DefenseCase } from '../../services/bot/src/defense.js';
import { Records } from '../../services/theia/src/history.js';
import { totals, scoreTotals } from '../../services/theia/src/model.js';

const hour = 3600000;
const reply = (result: unknown) => ({ result, inputTokens: 100, outputTokens: 20 });
async function setup(start = '2026-12-27T06:00:00+09:00', target = 1800) {
  const clock = new FakeClock(Date.parse(start));
  const store = new MemoryBotStore(clock);
  const bot = new MailBot(store, clock);
  await bot.initialize();
  let sequence = 0;
  const command = (input: BotCommand) => bot.command('owner', 'owner', 'cmd' + ++sequence, input);
  await command({ action: 'ai', enabled: true });
  await command({ action: 'meal-settings', kcal: target, cutoff: '06:00' });
  const sent: string[] = [];
  const portraits: (string | undefined)[] = [];
  const mirrors: (string | undefined)[] = [];
  const flush = () => bot.flush({ async send(_id, content, _case, _action, portrait) {
    sent.push(content);
    portraits.push(portrait);
  } }, 10, { destination: 'mock', async send(_content, portrait) { mirrors.push(portrait); } });
  await flush();
  sent.length = portraits.length = mirrors.length = 0;
  const inputs: MealInput[] = [];
  const reports: ReportInput[] = [];
  const ai: MealAI = {
    estimateMicros: () => 1000,
    async estimate(input) { inputs.push(input); return reply({ kcal: 600, summary: '小さなピザ1枚', message: '小さなピザ一枚かしら？' }); },
    async report(input) { reports.push(input); return reply({ score: input.outcome === 'penalty' ? 60 : 85, message: 'ふふん、今日の記録を確認したぞ。' }); },
  };
  const submit = (id: string, images: string[] = []) => bot.meals.submit({
    action: 'meal', submittedAt: clock.now(), messageId: id, images, text: 'ピザ小さいのを一枚食べました',
  }, ai, async urls => urls.map(() => 'data:image/jpeg;base64,AA=='));
  return { bot, clock, store, ai, command, submit, inputs, reports, sent, flush, portraits, mirrors };
}

test('expressions distinguish rewards, penalties, and neutral decisions at the boundaries', () => {
  assert.equal(scorePortrait('neutral', 0), 'idle');
  assert.equal(scorePortrait('reward', 29), 'encourage');
  assert.equal(scorePortrait('reward', 30), 'happy');
  assert.equal(scorePortrait('penalty', 29), 'encourage');
  assert.equal(scorePortrait('penalty', 30), 'angry');
});

test('weight reports deduplicate, accept pictures and use corrected measurements for new exercise only', async () => {
  const { bot, store, clock, command } = await setup('2026-12-28T10:00:00+09:00');
  const records = new Records(store, clock.now);
  let calls = 0;
  const ai = new OpenAIMailClassifier('mock', async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.response_format.json_schema.name, 'weight_reading');
    assert.equal(request.messages[1].content[0].image_url.detail, 'low');
    calls++;
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"kg":71.5}' } }] });
  });
  const load = async () => ['data:image/jpeg;base64,AA=='];
  const weigh = (messageId: string, text: string, images: string[] = []) =>
    bot.recordWeight({ action: 'weigh-in', messageId, submittedAt: clock.now(), text, images }, ai, load);
  await command({ action: 'ai', enabled: false });
  await Promise.all([weigh('1', '体重は７２．４㎏'), weigh('1', '体重は７２．４㎏')]);
  await weigh('2', '72kgと74kg');
  await weigh('3', '0kg');
  assert.equal((await records.read()).entries.length, 1);
  assert.equal(calls, 0);
  await command({ action: 'ai', enabled: true });
  clock.advance(hour);
  await Promise.all([weigh('4', '', ['photo']), weigh('4', '', ['photo'])]);
  assert.equal(calls, 1);
  const history = await records.read();
  assert.deepEqual(history.entries.map(e => e.value), [7150, 7240]);
  const exercise = async (messageId: string) => bot.exercises.submit({
    action: 'exercise', messageId, submittedAt: clock.now(), text: '散歩20分', images: [],
  }, { estimateMicros: () => 1, async exercise() {
    return reply({ summary: '歩行', message: 'おおっ！ やればできるじゃないか！', minutes: 20, mets: 3, score: 30 });
  } }, load);
  await exercise('5');
  const entry = history.entries[0]!;
  const edit = { schemaVersion: '2.0', operation: crypto.randomUUID(), epoch: history.epoch, id: entry.id,
    revision: 0, occurredAt: entry.occurredAt, category: 'weight', currency: 'kg', value: 7050,
    excluded: null, title: '', note: '' };
  await records.save(edit);
  clock.advance(hour);
  await exercise('6');
  await records.save({ ...edit, operation: crypto.randomUUID(), revision: 1, excluded: 'mistake' });
  clock.advance(hour);
  await exercise('7');
  const updated = await records.read();
  assert.deepEqual(updated.entries.filter(e => e.exercise).map(e => e.exercise!.weightKg), [72.4, 70.5, 71.5]);
  assert.equal((await bot.config()).weightKg, 100);
  assert.match(await command({ action: 'status' }), /計算用体重 72.4 kg/);
  assert.equal(updated.scores.length, 3);
});

test('lunch uses the edited breakfast once for notification, status and excess detection', async () => {
  const { bot, clock, store, submit, inputs, sent, flush } = await setup(undefined, 1300);
  const records = new Records(store, () => clock.now());
  await submit('breakfast');
  const breakfast = (await records.read()).entries[0]!;
  const edit = { schemaVersion: '2.0', epoch: 0, id: breakfast.id, revision: 0, operation: crypto.randomUUID(),
    category: 'meal', currency: 'kcal', value: 750, occurredAt: breakfast.occurredAt, title: '', note: '', excluded: null };
  await records.save(edit);
  assert.match(await bot.meals.status(await bot.config()), /1回 \/ 推定750 kcal/);
  assert.equal((await store.query('CASE#')).length, 0);
  clock.advance(6 * hour);
  await Promise.all([submit('lunch'), submit('lunch')]);
  await flush();
  assert.equal(inputs.length, 2);
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /2回目.*\n.*本日合計 1350 kcal/);
  const cases = await store.query<DefenseCase>('CASE#');
  assert.equal(cases.length, 1);
  assert.equal(cases[0]!.value.meal?.kcal, 1350);
  assert.match(await bot.meals.status(await bot.config()), /2回 \/ 推定1350 kcal/);
  assert.deepEqual((await store.query<{ totalKcal: number }>('MEAL#')).map(row => row.value.totalKcal), [600, 1350]);
});

test('meal edits during registration trigger a fresh total without repeating the estimate or scanning on cache hits', async () => {
  const { bot, clock, store, submit, inputs, sent, flush } = await setup();
  const records = new Records(store, () => clock.now());
  await submit('breakfast');
  const breakfast = (await records.read()).entries[0]!;
  const commit = store.commit.bind(store);
  let edited = false;
  store.commit = async (conditions, writes, deletes) => {
    if (!edited && deletes?.some(key => key.startsWith('MEALPENDING#'))) {
      edited = true;
      await records.save({ schemaVersion: '2.0', epoch: 0, id: breakfast.id, revision: 0, operation: crypto.randomUUID(),
        category: 'meal', currency: 'kcal', value: 450, occurredAt: breakfast.occurredAt, title: '', note: '', excluded: null });
    }
    return commit(conditions, writes, deletes);
  };
  await submit('lunch');
  assert.ok(edited);
  const query = store.query.bind(store);
  store.query = async prefix => {
    assert.ok(prefix !== 'MEAL#' && prefix !== 'THEIA#');
    return query(prefix);
  };
  await submit('dinner');
  assert.match(await bot.meals.status(await bot.config()), /3回 \/ 推定1650 kcal/);
  await flush();
  assert.equal(inputs.length, 3);
  assert.equal(sent.length, 3);
  assert.match(sent[1]!, /本日合計 1050 kcal/);
  assert.match(sent[2]!, /本日合計 1650 kcal/);
  assert.equal((await store.query('CASE#')).length, 0);
});

test('daily, weekly and monthly reports use Theia corrections at wake, including for the verdict', async () => {
  const { bot, clock, store, ai, submit, reports, sent, flush } = await setup('2027-02-28T06:00:00+09:00');
  const records = new Records(store, () => clock.now());
  await submit('1');
  await submit('2');
  clock.advance(hour);
  ai.estimate = async () => reply({ kcal: 350, summary: '夕食', message: '夕食だわ。' });
  await submit('3');
  await flush();
  assert.match(sent[2]!, /本日合計 1550 kcal/);
  const last = (await records.read()).entries.find(e => e.value === 350)!;
  const edit = { schemaVersion: '2.0', epoch: 0, id: last.id, category: 'meal', currency: 'kcal',
    occurredAt: last.occurredAt, title: '', note: '', excluded: null };
  clock.advance(25 * hour);
  await records.save({ ...edit, revision: 0, operation: crypto.randomUUID(), value: 660 });
  assert.equal(totals((await records.read()).entries, 'kcal').value, 1860);
  clock.advance(hour);
  await bot.meals.tick(ai);
  await flush();
  assert.deepEqual(reports.map(r => r.period), ['day', 'week', 'month']);
  for (const report of reports) {
    assert.equal(report.outcome, 'penalty');
    assert.deepEqual(report.days, [{ date: '2027-02-28', count: 3, kcal: 1860, target: 1800 }]);
  }
  assert.equal(sent.slice(3).length, 3);
  assert.ok(sent.slice(3).every(message => message.includes('推定合計 1860 kcal') && message.includes('見直し点')));
  await records.save({ ...edit, revision: 1, operation: crypto.randomUUID(), value: 500 });
  await bot.meals.tick(ai);
  await flush();
  assert.equal(sent.length, 6);
  assert.equal((await store.get<{ kcal: number }>('MEALREPORT#day#2027-02-28'))!.value.kcal, 1860);
  assert.equal((await store.query('CASE#')).length, 0);
});

test('report uses meal dates, manual entries and exclusions and holds unknown kcal', async () => {
  const { bot, clock, store, ai, submit, reports, sent, flush } = await setup('2026-12-28T06:00:00+09:00');
  const records = new Records(store, () => clock.now());
  await submit('1');
  await submit('2');
  clock.advance(26 * hour);
  const entries = (await records.read()).entries;
  const save = (id: string, value: number | null, occurredAt: number, excluded: string | null = null) =>
    records.save({ schemaVersion: '2.0', epoch: 0, id, revision: 0, operation: crypto.randomUUID(),
      category: 'meal', currency: 'kcal', value, occurredAt, title: '', note: '', excluded });
  const cutoff = Date.parse('2026-12-29T06:00:00+09:00');
  await save(entries[0]!.id, 600, cutoff - 1, 'test');
  await save(entries[1]!.id, 600, cutoff);
  await save('', 400, cutoff - 1);
  await save('', 0, cutoff - 1);
  await save('', null, cutoff - 1);
  clock.advance(hour);
  await bot.meals.tick(ai);
  await flush();
  assert.equal(reports.length, 0);
  assert.match(sent.at(-1)!, /3回・推定合計 400 kcal.*\n⚠️.*保留/);
});

test('daily reports show the last included weight for the report date on Discord and Slack', async () => {
  const { bot, clock, store, ai } = await setup('2026-12-27T06:00:00+09:00');
  const records = new Records(store, () => clock.now());
  const weigh = async (value: number, excluded: 'test' | null = null) => {
    clock.advance(hour);
    await records.save({ schemaVersion: '2.0', operation: crypto.randomUUID(), epoch: 0, id: '', revision: 0,
      category: 'weight', currency: 'kg', value, occurredAt: clock.now(), title: '', note: '', excluded });
  };
  await weigh(7250);
  await weigh(7235);
  await weigh(8100, 'test');
  clock.advance(23 * hour);
  await weigh(7100);
  await bot.meals.tick(ai);
  const discord: string[] = [];
  const slack: string[] = [];
  await bot.flush({ async send(_id, message, _case, actionRequired) {
    assert.equal(actionRequired, false);
    discord.push(message);
  } }, 10, { destination: 'mock', async send(message) { slack.push(message); } });
  assert.deepEqual(slack, discord);
  const daily = discord.find(message => message.includes('日次食事報告'))!;
  assert.match(daily, /体重：測定済み（72\.35 kg）/);
  assert.doesNotMatch(daily, /前日の体重報告がない/);
  assert.equal(discord.filter(message => message.includes('測定済み')).length, 1);
});

test('daily report reminds once per day and flags ten missing days without assigning points', async () => {
  const { bot, clock, store, ai, flush, sent } = await setup('2026-12-28T06:00:00+09:00');
  const day = 24 * hour;
  for (let i = 0; i < 11; i++) {
    clock.advance(i === 0 ? day + 3 * hour : day);
    await bot.meals.tick(ai);
    await bot.meals.tick(ai);
    await flush();
  }
  assert.equal(sent.filter(message => message.includes('今日は体重を測り')).length, 11);
  assert.equal(sent.filter(message => message.includes('体重の未報告が10日続いた')).length, 1);
  const history = await new Records(store, clock.now).read();
  assert.deepEqual(history.scores.filter(s => s.source === 'weight').map(s => s.points), []);
  await bot.recordWeight({ action: 'weigh-in', submittedAt: clock.now(), messageId: '10', images: [], text: '70kg' },
    { weightMicros: () => 1, async readWeight() { throw new Error('unexpected'); } }, async () => []);
  clock.advance(day);
  await bot.meals.tick(ai);
  await flush();
  assert.doesNotMatch(sent.at(-1)!, /前日の体重報告がない/);
});

test('reward references stay consistent at intensity boundaries and across calendar periods', () => {
  assert.equal(exerciseReward(20, 3), 30);
  assert.equal(exerciseReward(20, 4), 38);
  assert.equal(exerciseReward(30, 6), 68);
  assert.equal(exerciseReward(0.1, 1), 1);
  assert.equal(exerciseReward(120, 6), 100);
  assert.equal(mealReward('day', '2026-12-27', 1), 30);
  assert.equal(mealReward('week', '2026-12-27', 3), 26);
  assert.equal(mealReward('week', '2026-12-27', 7), 60);
  assert.equal(mealReward('month', '2028-02-29', 29), 90);
  assert.equal(mealReward('month', '2026-02-28', 14), 45);
});

test('exercise records share image handling, reserve once and preserve the weight used for each reward', async () => {
  const { bot, store, clock, command, flush, sent, portraits, mirrors } = await setup();
  assert.equal((await bot.config()).weightKg, 100);
  const input = { action: 'exercise' as const, messageId: '100', submittedAt: clock.now(), images: ['photo'], text: '散歩30分' };
  let calls = 0;
  const ai = new OpenAIMailClassifier('mock', async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.response_format.json_schema.name, 'exercise_estimate');
    assert.match(request.messages[0].content, /普通の歩行20分・3 METsは30点/);
    assert.match(request.messages[0].content, /我が祝福を受け取るがよい！/);
    const parts = request.messages[1].content;
    assert.equal(JSON.parse(parts[0].text).weightKg, calls === 0 ? 100 : 80);
    if (!calls) assert.equal(parts[1].image_url.detail, 'low');
    calls++;
    const content = JSON.stringify({ summary: '散歩', minutes: 30, mets: 3, score: 60, message: 'おおっ！ 今日も歩いたのね。' });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  const load = async () => ['data:image/jpeg;base64,AA=='];
  await Promise.all([bot.exercises.submit(input, ai, load), bot.exercises.submit(input, ai, load)]);
  await command({ action: 'weight', kg: 80 });
  await bot.exercises.submit({ ...input, messageId: '101', images: [] }, ai, load);
  await flush();
  assert.equal(calls, 2);
  assert.equal(sent.filter(message => message.includes('神の祝福 45/100')).length, 2);
  assert.deepEqual(portraits.filter(Boolean), ['happy', 'happy']);
  assert.deepEqual(mirrors, portraits);
  assert.ok(sent.some(message => message.includes('変更前 100 kg') && message.includes('変更後 80 kg')));
  const records = new Records(store, clock.now);
  const history = await records.read();
  assert.equal(totals(history.entries, 'burn').value, 158 + 126);
  assert.equal(totals(history.entries, 'kcal').value, null);
  assert.equal(totals(history.entries, 'JPY').value, null);
  assert.equal(scoreTotals(history.scores, 'reward').value, 90);
  assert.deepEqual(history.entries.map(e => e.exercise?.weightKg).sort(), [100, 80]);
  assert.doesNotMatch(JSON.stringify(await store.query('EXERCISE#')), /base64|散歩30分/);
  assert.equal((await store.query('MEALDAY#')).length, 0);
  await bot.clear(clock.now());
  assert.equal((await records.read()).scores.length, 0);
  assert.equal((await bot.config()).weightKg, 100);
});

test('exercise without sufficient evidence is held, and invalid reward scores cannot be recorded', async () => {
  const { bot, store, clock, flush, sent } = await setup();
  const input = { action: 'exercise' as const, messageId: '100', submittedAt: clock.now(), images: [], text: '運動した' };
  const ai = { estimateMicros: () => 1000, async exercise() {
    return reply({ summary: '運動', minutes: null, mets: null, score: null, message: 'むぅ。何分歩いたのかしら？' });
  } };
  await bot.exercises.submit(input, ai, async () => []);
  ai.exercise = async () => reply({ summary: '散歩', minutes: 20, mets: 3, score: 0, message: '不正' });
  await bot.exercises.submit({ ...input, messageId: '101' }, ai, async () => []);
  await flush();
  assert.equal(sent.filter(message => message.includes('⚠️')).length, 2);
  assert.equal((await new Records(store, clock.now).read()).scores.length, 0);
});

test('old configurations opt out, and the day changes at the local cutoff', () => {
  const { meal: _, ...old } = defaultBotConfig(0);
  const config = parseBotConfig(old);
  assert.deepEqual(config.meal, { kcal: null, cutoff: '06:00', since: 0 });
  config.meal = { ...config.meal, kcal: 1800 };
  const dawn = Date.parse('2026-12-28T06:00:00+09:00');
  assert.equal(mealDay(dawn - 1, config).date, '2026-12-27');
  assert.equal(mealDay(dawn, config).date, '2026-12-28');
  assert.equal(mealDay(dawn - 1, config).wake, dawn + 3 * hour);
  config.meal.cutoff = '10:30';
  assert.equal(mealDay(dawn, config).wake, Date.parse('2026-12-29T09:00:00+09:00'));
});

test('one message counts once for text alone or multiple images, even under concurrent retries', async () => {
  const { submit, store, clock, inputs, reports, bot, ai, flush, sent, portraits, mirrors } = await setup();
  await Promise.all([submit('1'), submit('1'), submit('2', ['one', 'two'])]);
  await submit('3');
  await flush();
  assert.equal(inputs.length, 3);
  assert.equal(inputs.find(input => input.images.length)?.images.length, 2);
  assert.ok(inputs.every(input => input.text.includes('ピザ')));
  const meals = await store.query<{ kcal: number; totalKcal: number; message: string; summary: string; submittedAt: number }>('MEAL#');
  assert.ok(meals.every(m => m.value.summary === '小さなピザ1枚'));
  assert.deepEqual(meals.map(m => m.value.totalKcal).sort((a, b) => a - b), [600, 1200, 1800]);
  assert.ok(meals.every(m => m.value.kcal === 600 && m.value.submittedAt === clock.now() && m.value.message.includes('ピザ')));
  assert.doesNotMatch(JSON.stringify(meals), /base64|食べました/);
  assert.equal(sent.length, 3);
  assert.equal((await store.query('CASE#')).length, 0);
  clock.advance(27 * hour - 1);
  await bot.meals.tick(ai);
  assert.equal(reports.length, 0);
  clock.advance(1);
  await Promise.all([bot.meals.tick(ai), bot.meals.tick(ai)]);
  await bot.meals.tick(ai);
  await flush();
  assert.deepEqual(reports.map(r => r.period), ['day', 'week']);
  assert.ok(reports.every(r => r.outcome === 'reward'));
  assert.deepEqual(reports.map(r => r.rewardScore), [30, 9]);
  assert.match(sent[3]!, /祝福 30\/100/);
  assert.deepEqual(portraits, [undefined, undefined, undefined, 'happy', 'encourage']);
  assert.deepEqual(mirrors, portraits);
  assert.match(sent[4]!, /祝福 9\/100/);
});

test('the first excess creates one defense with a strict hour, including at night', async () => {
  const { submit, clock, store, sent, bot, flush, portraits, mirrors } = await setup(undefined, 1000);
  clock.advance(17 * hour);
  await submit('1');
  await submit('2');
  await submit('3');
  await flush();
  const cases = await store.query<DefenseCase>('CASE#');
  assert.equal(cases.length, 1);
  const item = cases[0]!.value;
  assert.equal(item.deadline, clock.now() + hour);
  assert.match(sent[1]!, /目標を超えた/);
  assert.doesNotMatch(sent[2]!, /申し開き/);
  const explanation = '外出が長引き、夕食が遅くなった';
  const command = { action: 'explain' as const, submittedAt: clock.now() + hour - 1, explanation, caseId: item.id };
  const judge = { estimateMicros: () => 1000, async judge(input: unknown) {
    assert.deepEqual(input, { category: 'meal', date: '2026-12-27', target: 1000, kcal: 1200, explanation });
    return reply({ score: 25, reason: 'unclear', rationale: 'むぅ。事情は分かったわ。' });
  } };
  clock.advance(hour - 1);
  await bot.explain('one', command, judge);
  await flush();
  assert.match(sent[3]!, /1200 kcal.*目標1000 kcal/);
  assert.match(sent[3]!, /見直し点 25\/100/);
  assert.deepEqual(portraits, [undefined, undefined, undefined, 'encourage']);
  assert.deepEqual(mirrors, portraits);
});

test('a missed meal defense scores 10 once, even after a late reply and the daily report', async () => {
  const { submit, clock, store, sent, bot, flush, portraits, mirrors, ai } = await setup('2026-12-28T23:00:00+09:00', 500);
  await submit('1');
  await flush();
  const { id } = (await store.query<DefenseCase>('CASE#'))[0]!.value;
  const judge = { estimateMicros: () => 1, async judge() { assert.fail('unexpected scoring'); } };
  clock.advance(hour);
  await bot.checkDeadlines(judge);
  await flush();
  assert.match(sent[1]!, /見直し点 10\/100/);
  assert.equal(portraits[1], 'angry');
  assert.equal(mirrors[1], 'angry');
  await bot.explain('late', { action: 'explain', caseId: id, submittedAt: clock.now(), explanation: '家族と食べた' }, judge);
  clock.advance(9 * hour);
  await bot.checkDeadlines(judge);
  await bot.meals.tick(ai);
  await flush();
  const history = await new Records(store, clock.now).read();
  assert.deepEqual(history.scores.map(score => score.points), [10]);
  assert.equal(history.entries[0]!.defense?.late, true);
  assert.equal(sent.filter(text => text.includes('見直し点 10/100')).length, 1);
});

test('a family greeting is retried before the meal verdict goes to the channel', async () => {
  const { submit, clock, store, sent, bot, flush } = await setup(undefined, 500);
  await submit('1');
  await flush();
  const item = (await store.query<DefenseCase>('CASE#'))[0]!.value;
  let calls = 0;
  await bot.explain('one', { action: 'explain', caseId: item.id, submittedAt: clock.now(), explanation: '退屈だった' }, {
    estimateMicros: () => 1000,
    async judge() {
      const rationale = ++calls === 1 ? '家族の皆さま、女神より申し上げます。' : 'むぅ。退屈だったからって、目標を超えていいわけないじゃないか！';
      return reply({ score: 50, reason: 'excess', rationale });
    },
  });
  await flush();
  assert.equal(calls, 2);
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /退屈だったからって/);
  assert.doesNotMatch(sent[1]!, /皆さま/);
});

test('at the next wake a zero-record Sunday at month end gets all three reports exactly once', async () => {
  const { bot, clock, reports, ai, sent, flush, store, portraits, mirrors } = await setup('2027-02-28T06:00:00+09:00');
  clock.advance(27 * hour);
  await bot.meals.tick(ai);
  await bot.meals.tick(ai);
  await flush();
  assert.equal(reports.length, 0);
  assert.ok(sent.every(s => s.includes('摂取量は不明') && s.includes('保留') && !s.includes('/100')));
  assert.deepEqual(portraits, ['encourage', 'encourage', 'encourage']);
  assert.deepEqual(mirrors, portraits);
  assert.equal((await store.query('MEALREPORT#')).length, 3);
});

test('a justified meal above the target can receive zero review points, without a second judgment', async () => {
  const { submit, clock, store, sent, bot, flush, ai } = await setup(undefined, 500);
  await submit('1');
  await submit('2');
  await flush();
  const item = (await store.query<DefenseCase>('CASE#'))[0]!.value;
  await bot.explain('one', { action: 'explain', submittedAt: clock.now(), explanation: '家族とお祝いをした', caseId: item.id },
    { estimateMicros: () => 1000, async judge() {
      return reply({ score: 0, reason: 'justified', rationale: '家族と祝いたかったのだな。' });
    } });
  await flush();
  assert.match(sent.at(-1)!, /見直し不要/);
  clock.advance(27 * hour);
  await bot.meals.tick(ai);
  await flush();
  assert.ok(sent.some(text => text.includes('日次の採点は省略')));
});

test('failed estimates and report generation result in a warning instead of a fabricated score', async () => {
  const { bot, clock, ai, flush, sent, submit, reports } = await setup('2026-12-28T06:00:00+09:00');
  ai.estimate = async () => reply({ kcal: null, summary: '不明', message: '不明' });
  await submit('1');
  clock.advance(27 * hour);
  await bot.meals.tick(ai);
  await flush();
  assert.equal(reports.length, 0);
  assert.equal(sent.length, 2);
  assert.ok(sent.every(s => s.includes('⚠️') && !s.includes('/100')));
  ai.report = async () => reply({ score: 101, message: '不正' });
  ai.estimate = async () => reply({ kcal: 400, summary: 'パン', message: 'パンだぞ。' });
  await submit('2');
  await submit('3');
  await submit('4');
  clock.advance(24 * hour);
  await bot.meals.tick(ai);
  await flush();
  assert.match(sent.at(-1)!, /裁定を生成できなかった/);
});

test('a failed estimate on a day with a separate excess case reports the known total without a second judgment', async () => {
  const { bot, store, clock, ai, submit, flush, sent, reports } = await setup('2026-12-30T06:00:00+09:00', 2000);
  ai.estimate = async () => reply({ kcal: 433, summary: 'パン', message: 'パンだぞ。' });
  await submit('1');
  await submit('2');
  clock.advance(6.5 * hour);
  const estimate = ai.estimate;
  ai.estimate = async () => ({ ...reply(null), incompleteOutput: true, outputIssue: 'truncated' });
  await submit('failed');
  ai.estimate = estimate;
  for (const id of ['3', '4', '5']) await submit(id);
  await flush();
  const failed = (await store.query<{ state: string; issue?: string }>('MEAL#')).filter(m => m.value.state === 'failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.value.issue, 'truncated');
  assert.equal((await store.query('CASE#')).length, 1);
  clock.advance(20.5 * hour);
  await bot.meals.tick(ai);
  await bot.meals.tick(ai);
  await flush();
  assert.equal(reports.length, 0);
  const report = (await store.get<{ state: string; issue: string }>('MEALREPORT#day#2026-12-30'))!.value;
  assert.equal(report.state, 'skipped');
  assert.equal(report.issue, 'failed_estimate');
  assert.ok(!('score' in report));
  const daily = sent.filter(s => s.includes('日次食事報告'));
  assert.equal(daily.length, 1);
  assert.match(daily[0]!, /5回・推定合計 2165 kcal/);
  assert.match(daily[0]!, /判明分のみ/);
  assert.match(daily[0]!, /超過の申し開きで裁定/);
  assert.doesNotMatch(daily[0]!, /生成できなかった|判定を保留|truncated/);
});

test('daily review points stay held when AI fails after a correction exceeds the target', async () => {
  const { bot, store, clock, ai, submit, flush, sent } = await setup('2026-12-30T06:00:00+09:00');
  for (const id of ['1', '2', '3']) await submit(id);
  const records = new Records(store, () => clock.now());
  const meal = (await records.read()).entries[0]!;
  await records.save({ schemaVersion: '2.0', epoch: 0, id: meal.id, revision: 0, operation: crypto.randomUUID(),
    category: 'meal', currency: 'kcal', value: 700, occurredAt: meal.occurredAt, title: '', note: '', excluded: null });
  ai.report = async () => { throw new Error('private diagnostic detail'); };
  clock.advance(27 * hour);
  await bot.meals.tick(ai);
  await flush();
  const report = (await store.get<{ state: string; issue: string }>('MEALREPORT#day#2026-12-30'))!.value;
  assert.equal(report.state, 'held');
  assert.equal(report.issue, 'report_error');
  assert.ok(!('score' in report));
  assert.match(sent.at(-1)!, /裁定を生成できなかった/);
  assert.doesNotMatch(JSON.stringify([report, sent]), /private diagnostic detail/);
});

test('the model receives the description and every resized image in a single request', async () => {
  const urls = ['png', 'webp', 'gif', 'jpeg'].map(ext => 'https://cdn.discordapp.com/attachments/1/2/test.' + ext);
  const images = await mealImages(urls, async input => {
    const format = String(input).split('.').pop() as 'png' | 'webp' | 'gif' | 'jpeg';
    const data = await sharp({ create: { width: 1024, height: 512, channels: 3, background: 'blue' } }).toFormat(format).toBuffer();
    return new Response(new Uint8Array(data));
  });
  for (const photo of images) {
    const info = await sharp(Buffer.from(photo.split(',')[1]!, 'base64')).metadata();
    assert.equal(info.format, 'jpeg');
    assert.equal(info.width, 512);
    assert.equal(info.height, 256);
    assert.equal(info.exif, undefined);
  }
  await assert.rejects(() => mealImages(['https://cdn.discordapp.com.example.org/attachments/1/2/test.png']));
  let calls = 0;
  const api = new OpenAIMailClassifier('mock', async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.store, false);
    assert.equal(body.response_format.json_schema.strict, true);
    assert.ok(body.response_format.json_schema.schema.required.includes('summary'));
    const content = body.messages[1].content;
    assert.match(body.messages[0].content, /生命の幸福を支える神の顕現/);
    assert.match(content[0].text, /ピザ/);
    assert.deepEqual(content.slice(1).map((entry: { image_url: { url: string } }) => entry.image_url.url), images);
    assert.ok(content.slice(1).every((entry: { image_url: { detail: string } }) => entry.image_url.detail === 'low'));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"kcal":600,"summary":"ピザ1枚","message":"推定した。"}' } }] });
  });
  await api.estimate({ images, text: 'ピザ小さいのを一枚食べました' });
  assert.equal(calls, 1);
});
