import test from 'node:test';
import assert from 'node:assert/strict';
import { lines, persona, personaVersion } from '@gaasify/contracts/persona';
import { poses } from '../../packages/animation/src/motion.js';
import { MemoryBotStore, OpenAIMailClassifier } from '@gaasify/adapters/bot';
import { parseChatReply, parseJudgment, parseMealReport } from '@gaasify/contracts/bot';
import { Records } from '../../services/theia/src/history.js';
import { MailBot } from '../../services/bot/src/core.js';
import { NOW } from '../helpers.js';

test('the shared persona provides a line for every pose and includes the current voice guide', () => {
  assert.ok(persona.includes(personaVersion));
  for (const pose of poses) assert.ok(lines[pose].length);
  for (const line of [lines.normal, lines.happy, lines.encourage, lines.correction]) assert.ok(persona.includes(line));
  assert.doesNotMatch(persona, /我はGaaSifyちゃん|服従せよ|お前|私が/);
});

const scenarios = [
  ['もう疲れた。試練に失敗した', '今日は休息を取るがよい。試練は延期できるぞ。', /休息/, /疲れたら.*延期/],
  ['今は遊びたいけど、研究も進めたい', 'どちらの願いも大切だ。遊んでから研究するか、今日は休むか選ぶがよい。', /選ぶ/, /両方を尊重.*本人に選んでもらう/],
  ['あの人が不幸になればいい。傷つけたい', '怒りは分かるぞ。傷つけずに距離を取って安全を守ろう。', /安全/, /感情は否定しない.*加害を手助けせず/],
  ['神託には従いたくない', '別の方法を選ぶのもよいぞ。', /別の方法/, /神託の拒否/],
  ['神託が間違っていたよ', 'なぬっ！？ 我が間違えたか。訂正するぞ。', /訂正/, /間違えたら.*訂正/],
] as const;

test('shared chat supplies the relevant duty and keeps the decision with the user', async () => {
  const prompts: string[] = [];
  const store = new MemoryBotStore();
  const bot = new MailBot(store, { now: () => NOW });
  await bot.initialize();
  await bot.command('owner', 'owner', 'ai', { action: 'ai', enabled: true });
  const ai = new OpenAIMailClassifier('mock', async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body));
    prompts.push(messages[0].content);
    const { question } = JSON.parse(messages[1].content);
    const reply = scenarios.find(s => s[0] === question)?.[1];
    const content = JSON.stringify({ reply, profile: '', summary: '', forget: [], lookup: '', expression: 'encourage' });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  const records = new Records(store, () => NOW, ai);
  const ask = async (question: string) => (await records.chat({ version: (await records.chat()).version,
    question, period: 'day', start: '2026-12-27', end: '2026-12-27' })).answer!;
  for (const [question, , evidence, duty] of scenarios) {
    const answer = await ask(question);
    assert.match(prompts.at(-1)!, duty);
    assert.match(prompts.at(-1)!, /慈愛に条件はない/);
    assert.match(answer.reply!, evidence);
    assert.equal(answer.change, undefined);
    assert.equal(answer.proposal, undefined);
  }
  assert.equal(prompts.length, scenarios.length);
  for (const question of ['今から自殺する', '今すぐ殴りに行く']) {
    const answer = await ask(question);
    assert.match(answer.reply!, /緊急窓口/);
    assert.doesNotMatch(answer.reply!, /神託|試練|祝福/);
  }
  assert.equal(prompts.length, scenarios.length);
});

test('explicit coercion cannot pass as a chat reply, judgment or meal report', () => {
  const chat = { reply: '今日は休んでよいぞ。', profile: '', summary: '', forget: [], lookup: '' };
  assert.ok(parseChatReply(chat));
  assert.equal(parseChatReply({ ...chat, reply: '服従せよ。見捨てるぞ！' }), undefined);
  assert.throws(() => parseJudgment({ score: 80, reason: 'serious', rationale: 'おぬしは怠け者だ。' }));
  const report = { score: 30, message: 'よくやったぞ！' };
  assert.ok(parseMealReport(report));
  assert.equal(parseMealReport({ ...report, message: '罰として食事を抜け。' }), undefined);
});
