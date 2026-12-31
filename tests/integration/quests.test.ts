import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MemoryBotStore } from '@gaasify/adapters/bot';
import { parseBotJob } from '@gaasify/contracts/bot';
import type { Change, Draft, QuestRequest } from '@gaasify/contracts/quest';
import { MailBot } from '../../services/bot/src/core.js';
import { InvalidQuest, QuestConflict } from '../../services/bot/src/quests.js';
import { parseSlashCommand } from '../../services/bot/src/discord.js';
import { Announcements } from '../../services/speech/src/announcements.js';
import { mockSpeech } from '../../scripts/mock-speech.js';
import { isQuestList, questItems, questTree } from '../../services/theia/src/quest-view.js';
import { Records } from '../../services/theia/src/history.js';
import { TheiaApi } from '../../services/theia/src/api.js';
import { NOW } from '../helpers.js';

async function setup(start = NOW) {
  let now = start;
  const clock = { now: () => now };
  const store = new MemoryBotStore();
  const speech = new Announcements(new MemoryBotStore(), clock.now);
  const bot = new MailBot(store, clock, 'mock.invalid', speech);
  await bot.initialize();
  const quests = bot.quests;
  const request = async (change: Change): Promise<QuestRequest> => {
    const { epoch, revision } = await quests.read();
    return { ...change, schemaVersion: '2.0', epoch, revision, operation: randomBytes(16).toString('hex') };
  };
  const change = async (value: Change) => quests.change(await request(value));
  const create = async (fields: Partial<Draft> = {}) => (await change({ action: 'save', id: null, origin: 'manual', draft: draft(fields) })).id;
  const sent: string[] = [];
  const flush = () => bot.flush({ async send(_id, content) { sent.push(content); } });
  return { store, clock, bot, quests, request, change, create, sent, flush, speech, advance: (ms: number) => { now += ms; } };
}
function draft(fields: Partial<Draft> = {}): Draft {
  return { title: '読書', description: '', kind: 'quest', phase: 'todo', parentId: null, visibility: 'public',
    due: null, repeat: 'none', xp: 10, ...fields };
}

test('only personal requests for aspirations include active goals and an opt-out leaves memory unchanged', async () => {
  const { bot, store, clock, create } = await setup();
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  await create({ kind: 'goal', title: '絵本を作る', visibility: 'private' });
  await create({ kind: 'goal', title: '別の大願', phase: 'cancelled' });
  const received: (string[] | undefined)[] = [];
  const records = new Records(store, clock.now, {
    chatMicros: () => 1000,
    async chat(input) {
      received.push(input.aspirations);
      return { result: { reply: '願いを聞かせてくれ。', summary: '秘密の話', profile: '', lookup: '', forget: [] },
        inputTokens: 50, outputTokens: 20 };
    },
  });
  for (const scope of ['personal', 'shared'] as const) {
    await records.chat({ version: (await records.chat(undefined, scope)).version, question: '大願を相談したい。覚えないで',
      period: 'day', start: '2026-12-27', end: '2026-12-27' }, scope);
    assert.equal((await records.settings(undefined, scope)).items?.length, 0);
  }
  assert.deepEqual(received, [['絵本を作る'], undefined]);
});

test('a failed attempt, postponement and cancellation leave XP and announcements untouched', async () => {
  const { quests, create, change, flush, sent } = await setup();
  const id = await create({ phase: 'active', due: '2026-12-01' });
  for (const phase of ['postponed', 'cancelled'] as const) {
    await change({ action: 'save', id, origin: 'manual', draft: draft({ phase, description: '今日は疲れて進められなかった' }) });
    assert.equal((await quests.read()).xp, 0);
  }
  await flush();
  assert.deepEqual(sent, []);
});

test('existing accounts start empty, hierarchy is validated and private ancestors hide XP and reports', async () => {
  const { quests, create, change, sent, flush } = await setup();
  const initial = await quests.read();
  assert.equal(initial.xp, 0);
  assert.equal(initial.level, 1);
  assert.equal(initial.morning, false);
  const goal = await create({ kind: 'goal', visibility: 'private' });
  const project = await create({ kind: 'project', parentId: goal });
  const id = await create({ parentId: project, xp: 130 });
  await assert.rejects(create({ parentId: goal }), InvalidQuest);
  await assert.rejects(change({ action: 'delete', id: project }), QuestConflict);
  await change({ action: 'complete', id, report: '本人だけの記録' });
  assert.equal((await quests.read()).level, 2);
  const family = await quests.read(false);
  assert.deepEqual(family.nodes, []);
  assert.equal(family.xp, 0);
  await flush();
  assert.equal(sent.length, 0);
  await change({ action: 'reopen', id });
  await change({ action: 'delete', id });
  assert.equal((await quests.read()).xp, 0);
});

test('concurrent completion and replays credit once, publish one blessing and reverse without a penalty', async () => {
  const { quests, create, change, request, store, flush, sent, speech } = await setup();
  const id = await create({ xp: 100 });
  const done = await request({ action: 'complete', id, report: '一章読んだ' });
  const result = await Promise.all([quests.change(done), quests.change(done)]);
  assert.equal(result.filter(r => r.blessing).length, 1);
  assert.equal((await quests.read()).xp, 100);
  assert.equal((await quests.read()).level, 2);
  assert.equal((await store.query('QUESTXP#')).length, 1);
  await assert.rejects(change({ action: 'complete', id, report: '再送' }), QuestConflict);
  await change({ action: 'save', id, origin: 'manual', draft: draft({ xp: 100, phase: 'active', description: '読書メモ' }) });
  assert.equal((await quests.read()).xp, 100);
  assert.equal((await store.query('QUESTXP#')).length, 1);
  await flush();
  await flush();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /一章読んだ/);
  const batch = await speech.incoming();
  assert.equal(batch?.lines.length, 1);
  const cue = batch?.lines[0];
  assert.equal(cue?.pose, 'happy');
  assert.equal(cue?.text, result.find(r => r.blessing)?.blessing);
  const { store: ingress, conditions, writes } = batch!.change;
  assert.equal(await ingress.commit(conditions, writes, batch!.change.deletes), true);
  assert.equal(await ingress.commit(conditions, writes, batch!.change.deletes), false);
  assert.equal(await speech.incoming(), undefined);
  await change({ action: 'reopen', id });
  assert.equal((await quests.read()).xp, 0);
  assert.equal((await store.query<{ delta: number }>('QUESTXP#')).reduce((sum, r) => sum + r.value.delta, 0), 0);
  assert.equal((await store.query('CASE#')).length, 0);
  assert.equal((await store.query('MEALREPORT#')).length, 0);
  assert.equal((await quests.change(done)).blessing, undefined);
  assert.equal((await quests.read()).xp, 0);
});

test('Theia can remove a completed trial and its untouched repeat without ledger DeleteItem permission', async () => {
  const { quests, create, change, store, request, flush, sent } = await setup();
  const id = await create({ repeat: 'daily', xp: 80 });
  await change({ action: 'complete', id, report: '完了報告' });
  const successor = (await quests.read()).nodes.find(n => n.id !== id)!;
  const originalCommit = store.commit.bind(store);
  store.commit = async (conditions, writes, deletes, extra) => {
    if (deletes?.length) throw new Error('DeleteItem denied');
    return originalCommit(conditions, writes, deletes, extra);
  };
  const deletion = await request({ action: 'delete', id });
  await quests.change(deletion);
  await quests.change(deletion);
  assert.deepEqual((await quests.read()).nodes, []);
  assert.deepEqual((await quests.read(false)).nodes, []);
  assert.equal((await quests.read()).xp, 80);
  assert.equal((await quests.read(false)).xp, 80);
  assert.deepEqual((await store.get('QUEST#' + successor.id))?.value, { deleted: true });
  const archived = await store.get<{ archived: boolean; report: string }>('QUEST#' + id);
  assert.equal(archived?.value.archived, true);
  assert.equal(archived?.value.report, '完了報告');
  assert.deepEqual((await store.query<{ delta: number }>('QUESTXP#')).map(row => row.value.delta), [80]);
  const next = await create({ repeat: 'weekly' });
  await change({ action: 'complete', id: next, report: '完了' });
  await change({ action: 'reopen', id: next });
  assert.deepEqual((await quests.read()).nodes.map(n => n.id), [next]);
  assert.equal((await quests.read()).xp, 80);
  // Apollo has separate permissions for removing obsolete notifications.
  store.commit = originalCommit;
  await flush();
  assert.deepEqual(sent, []);
});

test('monthly repeats preserve the anchor day, fail atomically and do not accrue XP for postponement', async () => {
  const { quests, create, change, store, request } = await setup(Date.parse('2027-01-30T16:00:00Z'));
  const id = await create({ due: '2027-01-31', repeat: 'monthly' });
  assert.equal((await quests.read()).today, '2027-01-31');
  const done = await request({ action: 'complete', id, report: '終了' });
  store.failNextCommit = true;
  await assert.rejects(quests.change(done), /Injected store failure/);
  assert.equal((await quests.read()).xp, 0);
  await quests.change(done);
  const feb = (await quests.read()).nodes.find(n => n.phase === 'todo')!;
  assert.equal(feb.due, '2027-02-28');
  await change({ action: 'complete', id: feb.id, report: '次も終了' });
  const march = (await quests.read()).nodes.find(n => n.phase === 'todo')!;
  assert.equal(march.due, '2027-03-31');
  await change({ action: 'save', id: march.id, origin: 'manual', draft: draft({ phase: 'postponed' }) });
  assert.equal((await quests.read()).xp, 20);
  await assert.rejects(change({ action: 'reopen', id: feb.id }), QuestConflict);
});

test('morning proposals are opt-in, local-time, one per day, and stop invalidates queued notices', async () => {
  const { store, quests, create, change, flush, sent, advance } = await setup(Date.parse('2026-12-27T00:00:00Z') - 60000);
  await create({ title: '休憩する', visibility: 'private' });
  const id = await create({ title: '小説を書く' });
  await quests.morning();
  await change({ action: 'settings', morning: true, notifications: true });
  await flush();
  assert.equal(sent.length, 0);
  await quests.morning();
  await flush();
  assert.equal(sent.length, 0);
  advance(60000);
  await Promise.all([quests.morning(), quests.morning()]);
  await quests.morning();
  await flush();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /小説を書く/);
  await change({ action: 'complete', id, report: 'ひと段落' });
  await change({ action: 'settings', morning: true, notifications: false });
  await change({ action: 'settings', morning: false, notifications: true });
  await flush();
  assert.equal(sent.length, 1);
  assert.equal((await store.query('QUESTAUDIT#')).length, 3);
  assert.ok(!sent.some(message => message.includes('ひと段落')));
});

test('Discord commands enter through v2 validation, private completion stays private and retries do not create another quest', async () => {
  const { quests, clock, flush, sent } = await setup();
  const parse = (name: string, options: unknown[]) => parseSlashCommand({ name: 'gaasify', options: [{ type: 1, name, options }] });
  const cmd = parse('quest-add', [{ type: 3, name: 'title', value: '休息' }, { type: 5, name: 'private', value: true }]);
  const job = parseBotJob({ schemaVersion: '2.0', kind: 'command', interactionId: '1', token: 'mock', expiresAt: NOW + 60000, command: cmd });
  assert.equal(job.kind, 'command');
  assert.equal(cmd.action, 'quest-add');
  if (cmd.action !== 'quest-add') return;
  await quests.discord(cmd, '1', clock.now());
  await quests.discord(cmd, '1', clock.now());
  const { nodes } = await quests.read();
  assert.equal(nodes.length, 1);
  const done = parse('quest-done', [{ type: 3, name: 'id', value: nodes[0]!.id }, { type: 3, name: 'report', value: '昼寝した' }]);
  if (done.action !== 'quest-done') throw new Error();
  await quests.discord(done, '2', clock.now());
  await flush();
  assert.equal(sent.length, 0);
  assert.equal((await quests.read()).xp, 10);
  assert.throws(() => parse('quest-add', [{ type: 3, name: 'title', value: 'fake' }, { type: 3, name: 'xp', value: '100' }]));
});

test('a chat proposal requires an authenticated owner confirmation and family cannot submit changes', async () => {
  const { store, quests, request, clock } = await setup();
  const records = new Records(store, clock.now, {
    chatMicros: () => 1, async chat() {
      return { result: { reply: 'こんな試練はどうかしら？', lookup: '', profile: '', summary: '', forget: [],
        proposal: { title: '英語を読む', description: '1ページだけ' } }, inputTokens: 1, outputTokens: 1 };
    },
  });
  const config = await store.get<Record<string, unknown>>('CONFIG');
  await store.commit([{ key: 'CONFIG', revision: config!.revision }], [{ key: 'CONFIG', value: { ...config!.value, aiEnabled: true } }]);
  const answer = await records.chat({ version: '0:0', question: 'クエストを提案して', period: 'day', start: '2026-12-27', end: '2026-12-27' });
  assert.equal(answer.answer?.proposal?.title, '英語を読む');
  assert.equal((await quests.read()).nodes.length, 0);
  const change = await request({ action: 'save', id: null, origin: 'ai', draft: draft(answer.answer?.proposal) });
  const origin = 'https://fixture.invalid';
  const api = new TheiaApi(records, new MemoryBotStore(), { async verify(p) { return p === 'owner' ? 'theia' : 'family'; } }, origin, clock.now, mockSpeech());
  for (const user of ['family', 'owner']) {
    const headers = { 'X-Theia': '1', 'Content-Type': 'application/json', origin };
    const login = await api.handle(new Request(origin + '/api/login', { headers, method: 'POST', body: JSON.stringify({ password: user }) }));
    const auth = { ...headers, cookie: login.headers.get('set-cookie')!, 'X-CSRF-Token': (await login.json()).csrf };
    const response = await api.handle(new Request(origin + '/api/quests', { method: 'POST',
      headers: auth,
      body: JSON.stringify(change) }));
    assert.equal(response.status, user === 'owner' ? 200 : 403);
    if (user === 'owner') {
      const id = (await response.json()).id;
      const done = await request({ action: 'complete', id, report: '1ページ読んだ' });
      const post = (path: string, body: unknown) => api.handle(new Request(origin + '/api/' + path, {
        headers: auth, method: 'POST', body: JSON.stringify(body),
      }));
      const result = await (await post('quests?voice=on', done)).json();
      assert.ok(result.ticket);
      assert.equal((await post('speech', { ticket: result.ticket })).headers.get('content-type'), 'audio/pcm');
      assert.equal((await (await post('quests?voice=on', done)).json()).ticket, undefined);
      await quests.change(await request({ action: 'reopen', id }));
      const deletion = await request({ action: 'delete', id });
      assert.equal((await post('quests', deletion)).status, 200);
      assert.deepEqual((await quests.read()).nodes, []);
    }
  }
  assert.deepEqual((await quests.read()).nodes, []);
  assert.equal((await quests.read()).xp, 0);
});

test('clear removes quest data and rejects stale submissions, including a late Discord job', async () => {
  const { store, bot, quests, clock, create, change, request } = await setup();
  const id = await create();
  const done = await request({ action: 'complete', id, report: '報告' });
  await quests.change(done);
  await change({ action: 'settings', notifications: false, morning: false });
  await bot.clear(clock.now());
  assert.deepEqual(await store.query('QUEST'), []);
  assert.equal((await quests.read()).xp, 0);
  await assert.rejects(quests.change(done), QuestConflict);
  await assert.rejects(quests.discord({ action: 'quest-add', title: '再送', private: false }, '1', clock.now()), QuestConflict);
});

test('the hierarchy links direct children and filters show only the requested kinds and phases', async () => {
  const { quests, create, change } = await setup();
  const goal = await create({ kind: 'goal', due: '2026-12-29' });
  const project = await create({ kind: 'project', parentId: goal, due: '2026-12-27', phase: 'active' });
  const active = await create({ parentId: project, phase: 'active', due: '2026-12-26' });
  const pending = await create({ phase: 'postponed' });
  const todo = await create();
  const completed = await create({ parentId: project, due: '2026-12-27' });
  await change({ action: 'complete', id: completed, report: '完了' });
  await create({ parentId: project, phase: 'cancelled', due: '2026-12-27' });
  const board = await quests.read();
  const tree = questTree(board.nodes);
  assert.equal(tree.roots[0]!.id, goal);
  assert.equal(tree.children.get(goal)![0]!.id, project);
  assert.equal(tree.children.get(project)!.find(n => n.id === active)?.id, active);
  assert.deepEqual(tree.progress(tree.roots[0]!), { count: 2, done: 1 });
  assert.deepEqual(questItems(board, '未達成').map(n => n.id).sort(), [active, pending, todo].sort());
  assert.deepEqual(questItems(board, '進行中').map(n => n.id), [active]);
  assert.deepEqual(questItems(board, '期限順').map(n => n.id), [active, project, goal]);
});

test('legacy milestone links are flattened without losing completion, XP or private visibility', async () => {
  const { store, create, quests, change, flush, sent } = await setup();
  const project = await create({ kind: 'project' });
  const task = await create({ parentId: project });
  const original = (await quests.read()).nodes.find(node => node.id === task)!;
  const milestone = 'a'.repeat(32);
  await store.commit([{ key: 'QUEST#' + task, revision: 1 }], [
    { key: 'QUEST#' + milestone, value: { ...original, id: milestone, kind: 'milestone', visibility: 'private' } },
    { key: 'QUEST#' + task, value: { ...original, parentId: milestone } },
  ]);
  const view = await quests.read();
  assert.equal(view.nodes.length, 2);
  assert.equal(view.nodes.find(node => node.id === task)?.parentId, project);
  assert.equal((await quests.read(false)).nodes.length, 1);
  await change({ action: 'complete', id: task, report: '非公開の報告' });
  const after = await quests.read();
  assert.equal(after.xp, 10);
  assert.equal(after.nodes.find(node => node.id === task)?.report, '非公開の報告');
  assert.equal((await quests.read(false)).xp, 0);
  await flush();
  assert.equal(sent.length, 0);
  const migrated = await store.get<{ parentId: string; visibility: string }>('QUEST#' + task);
  assert.equal(migrated?.value.parentId, project);
  assert.equal(migrated?.value.visibility, 'private');
  await assert.rejects(quests.change({ schemaVersion: '2.0', operation: 'b'.repeat(32), epoch: after.epoch,
    revision: after.revision, action: 'save', id: null, origin: 'manual', draft: { ...draft(), kind: 'milestone' } }), InvalidQuest);
});

test('Discord quest-add attaches the selected project, revalidates the ID and inherits private visibility', async () => {
  const { quests, create, change, clock, flush, sent } = await setup();
  const project = await create({ title: '学習', kind: 'project', visibility: 'private' });
  const parse = (value: string) => parseSlashCommand({ name: 'gaasify', options: [{ type: 1, name: 'quest-add',
    options: [{ type: 3, name: 'title', value: '英語を読む' }, { type: 3, name: 'project', value },
      { type: 5, name: 'private', value: false }] }] });
  const cmd = parse(project);
  assert.deepEqual(cmd, { action: 'quest-add', title: '英語を読む', private: false, projectId: project });
  assert.throws(() => parse('学習'));
  const job = parseBotJob({ schemaVersion: '2.0', kind: 'command', interactionId: '12', token: 'mock',
    expiresAt: NOW + 60000, command: cmd });
  if (job.kind !== 'command' || job.command.action !== 'quest-add') throw new Error();
  await quests.discord(job.command, '12', clock.now());
  const task = (await quests.read()).nodes.find(n => n.kind === 'quest')!;
  assert.equal(task.parentId, project);
  await change({ action: 'complete', id: task.id, report: '読了' });
  await flush();
  assert.equal(sent.length, 0);
  assert.equal((await quests.read(false)).nodes.length, 0);
  await assert.rejects(quests.discord({ ...job.command, projectId: task.id }, '13', clock.now()), InvalidQuest);
  await assert.rejects(quests.discord({ ...job.command, projectId: 'f'.repeat(32) }, '14', clock.now()), InvalidQuest);
  assert.equal((await quests.read()).nodes.length, 2);
});

test('Theia uses current visible quests for list questions, without interpreting suggestions or edits as lists', async () => {
  const { store, clock, create, change, quests } = await setup();
  const records = new Records(store, clock.now);
  const ask = async (question: string, scope: 'personal' | 'shared' = 'personal') => {
    const { version } = await records.chat(undefined, scope);
    const { answer } = await records.chat({ version, question, period: 'day', start: '2026-12-21', end: '2026-12-21' }, scope);
    return answer?.reply;
  };
  assert.equal(await ask('残っているクエストは？'), '未完了の試練はないぞ。');
  const parentId = await create({ kind: 'project', title: '個人用', visibility: 'private' });
  await create({ parentId, title: '秘密の読書' });
  const completed = await create({ title: '終わった仕事' });
  await change({ action: 'complete', id: completed, report: '完了' });
  const today = (await quests.read()).today;
  await create({ title: '本日の課題', due: today });
  assert.equal(await ask('今日が期限のクエストは？'), '今日が期限の未完了の試練は1件だぞ。「本日の課題」だ。');
  assert.equal(await ask('クエスト一覧', 'shared'), '未完了の試練は1件だぞ。「本日の課題」だ。');
  assert.match((await ask('タスクは何が残ってる？'))!, /秘密の読書/);
  for (const query of ['今日のクエストを提案して', '読書クエストを完了。1章読んだ', 'クエストの期限を明日にして']) {
    assert.equal(isQuestList(query), false);
  }
});
