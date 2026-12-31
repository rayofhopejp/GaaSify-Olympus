import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DiscordBotNotifier, MemoryBotStore, OpenAIMailClassifier, SlackWebhookNotifier } from '@gaasify/adapters/bot';
import { defaultBotConfig } from '@gaasify/contracts/bot';
import { DeliveryError } from '@gaasify/ports';
import { XClient, XError, callbackPath, scopes } from '../../services/bot/src/x-client.js';
import type { Post, TokenPair, Vault } from '../../services/bot/src/x-client.js';
import { XWorker } from '../../services/bot/src/x-worker.js';
import { xCase, xConfig, hashText, defaults } from '../../services/bot/src/x-guard.js';
import type { GuardCase, Mode, Settings } from '../../services/bot/src/x-guard.js';
import { testTag } from '../../services/bot/src/x-risk.js';
import { Records } from '../../services/theia/src/history.js';
import { TheiaApi } from '../../services/theia/src/api.js';
import { NOW } from '../helpers.js';

const xUser = '1234567890123456789';
const xName = 'example_owner';
const account = { id: xUser, username: xName };
const origin = 'https://theia.example.invalid';
const makePost = (id: string, text: string): Post => ({ id, text, postedAt: NOW, reply: false, quote: false, media: false,
  context: [], domains: [], alt: [] });
const high = { level: 'high', categories: ['harassment'], confidence: 0.8, reason: '具体的な攻撃', evidence: '攻撃' };
const low = { ...high, level: 'low', categories: [], confidence: 0.9, reason: '通常の会話' };
const reply = (result: unknown) => ({ result, inputTokens: 5, outputTokens: 8 });

async function fixture(mode: Mode = 'auto_delete') {
  let time = NOW;
  const now = () => time;
  const store = new MemoryBotStore();
  const auth = new MemoryBotStore();
  const config: Settings = { ...defaults, enabled: true, mode, auth: 'ready', tokenVersion: 'v1', generation: 1, slackId: 'U012345678' };
  await store.commit([], [{ key: xConfig, value: config }, { key: 'CONFIG', value: { ...defaultBotConfig(now()), aiEnabled: true } }]);
  const posts = [makePost('1', testTag)];
  const reads: (string | undefined)[] = [];
  const ai: object[] = [];
  const discord: string[] = [];
  const slack: string[] = [];
  const removals: string[] = [];
  const saved: TokenPair[] = [];
  const vault: Vault = {
    async client() { return { clientId: 'client', clientSecret: 'mock' }; },
    async tokens() { return { accessToken: 'mock', refreshToken: 'mock', expiresAt: now() + 3600000 }; },
    async save(tokens) { saved.push(tokens); return 'v2'; },
  };
  const services = {
    x: {
      vault, async exchange() { return 'v2'; },
      async page(_token: string, since?: string) {
        reads.push(since);
        return { posts: posts.filter(p => BigInt(p.id) > BigInt(since ?? '0')).reverse() };
      },
      async exists(_token: string, id: string) { return posts.some(p => p.id === id); },
      async remove(_token: string, id: string): Promise<'deleted' | 'already_deleted'> { removals.push(id); return 'deleted'; },
    },
    async classify(data: object) { ai.push(data); return reply(high); },
    async discord(key: string) { discord.push(key); },
    async slack(id: string) { slack.push(id); },
  };
  const worker = new XWorker(store, services, now);
  const tick = async (delay = 60000) => { time += delay; await worker.tick(); };
  const item = async (id = '2') => (await store.get<GuardCase>(xCase(id)))!;
  const access = { store: auth, conditions: [], writes: [] };
  const approve = (data: { postId?: string; textHash?: string; expiresAt?: number }) => worker.register({ clientRequestId: randomUUID(), source: 'muse', ...data }, access);
  const decide = async (action: 'keep' | 'defend' | 'delete_now', id = '2') =>
    worker.decide(await item(id), action, action === 'defend' ? '冗談のつもり' : undefined, access);
  await worker.tick();
  return { now, store, auth, config, posts, reads, ai, discord, slack, removals, saved, vault, services, worker, tick, item, approve, decide };
}

test('first page is a baseline, duplicate invocations share a cursor and warn once per channel', async () => {
  const f = await fixture();
  assert.equal((await f.worker.list()).cases.length, 0);
  f.posts.push(makePost('2', '通常'), makePost('3', testTag), makePost('4', '兆し'), makePost('5', '攻撃'));
  f.services.classify = async data => {
    f.ai.push(data);
    return reply('text' in data && data.text === '通常' ? low : 'text' in data && data.text === '兆し' ? { ...high, level: 'medium', confidence: 0.51 } : high);
  };
  await Promise.all([f.tick(), f.worker.tick()]);
  assert.equal(f.ai.length, 3);
  assert.equal((await f.item()).value.state, 'low');
  assert.equal((await f.item('3')).value.risk?.model, 'rule');
  assert.equal((await f.item('4')).value.risk?.level, 'medium');
  assert.equal((await f.item('5')).value.risk?.level, 'high');
  assert.deepEqual(f.reads, [undefined, '1']);
  assert.equal(f.discord.length, 3);
  assert.equal(f.slack.length, 3);
  assert.equal((await f.item('3')).value.deleteAt, f.now() + 3600000);
  await f.tick(3599999);
  assert.deepEqual(f.removals, []);
  await f.tick();
  assert.deepEqual(f.removals, ['3', '4', '5']);
  assert.equal((await f.item('4')).value.text, undefined);
  await f.tick();
  assert.equal(f.discord.length, 3);
  assert.equal(f.slack.length, 3);
  assert.equal(f.removals.length, 3);
  assert.equal(f.reads.at(-1), '5');
});

test('approvals precede the test tag and matching hashes are single-use and expire', async () => {
  const f = await fixture();
  const text = testTag + '\nカ\u3099';
  assert.equal(hashText('  ' + testTag + '\r\nガ '), hashText(text));
  await f.approve({ postId: '2' });
  await f.approve({ textHash: hashText(text), expiresAt: f.now() + 120000 });
  await f.approve({ textHash: hashText(testTag), expiresAt: f.now() + 1 });
  f.posts.push(makePost('2', testTag), makePost('3', text), makePost('4', text), makePost('5', testTag));
  await f.tick();
  for (const id of ['2', '3']) assert.equal((await f.item(id)).value.state, 'approved_exempt');
  assert.equal(f.ai.length, 0);
  assert.equal(f.discord.length, 2);
  await f.approve({ postId: '4' });
  assert.equal((await f.item('4')).value.state, 'approved_exempt');
  await f.tick(3600000);
  assert.deepEqual(f.removals, ['5']);
});

test('approval and keep between detection and the first notification suppress both deliveries', async () => {
  const f = await fixture();
  f.posts.push(makePost('2', testTag), makePost('3', testTag));
  const commit = f.store.commit.bind(f.store);
  f.store.commit = async (...args) => {
    const ok = await commit(...args);
    if (ok && args[1].some(w => w.key === xCase('2') && (w.value as GuardCase).state === 'open')) {
      assert.ok(await f.decide('keep'));
    }
    if (ok && args[1].some(w => w.key === xCase('3') && (w.value as GuardCase).state === 'open')) {
      assert.equal((await f.approve({ postId: '3' }))?.closed, true);
    }
    return ok;
  };
  await f.tick();
  f.store.commit = commit;
  await f.tick(3600000);
  assert.deepEqual([f.discord.length, f.slack.length, f.removals.length], [0, 0, 0]);
});

test('keep and defense stop the deadline, a second decision can request immediate deletion', async () => {
  const f = await fixture();
  f.posts.push(makePost('2', '保持'), makePost('3', '申し開き'), makePost('4', '説明で解消'));
  await f.tick();
  assert.ok(await f.decide('keep'));
  assert.ok(await f.decide('defend', '3'));
  assert.ok(await f.decide('defend', '4'));
  f.services.classify = async data => reply('text' in data && data.text === '説明で解消' ? low : high);
  await f.tick(3600000);
  assert.equal((await f.item('3')).value.state, 'awaiting_decision');
  assert.equal((await f.item('4')).value.state, 'kept');
  assert.equal((await f.item('3')).value.explanation, undefined);
  assert.deepEqual(f.removals, []);
  assert.ok(await f.decide('delete_now', '3'));
  await f.tick();
  assert.deepEqual(f.removals, ['3']);
});

test('critical content is removed immediately and is never stored or sent for AI analysis', async () => {
  const f = await fixture();
  const raw = 'パスワード: MOCK-PRIVATE-FIXTURE';
  f.posts.push(makePost('2', raw));
  await f.tick();
  assert.deepEqual(f.removals, ['2']);
  assert.deepEqual([f.ai.length, f.discord.length, f.slack.length], [0, 0, 0]);
  assert.equal((await f.item()).value.state, 'deleted');
  assert.ok(!JSON.stringify(await f.store.query('')).includes('MOCK-PRIVATE-FIXTURE'));
  assert.equal(await f.decide('keep'), false);
});

test('unknown delivery is never repeated, explicit retry respects the deadline and deletion is independent', async () => {
  const f = await fixture();
  f.services.discord = async key => { f.discord.push(key); throw new Error(); };
  f.services.slack = async id => { f.slack.push(id); throw new DeliveryError(true, 90000); };
  f.posts.push(makePost('2', testTag));
  await f.tick();
  assert.equal((await f.item()).value.discord?.state, 'unknown');
  await f.tick();
  assert.equal(f.slack.length, 1);
  await f.tick();
  assert.equal(f.slack.length, 2);
  await f.tick(3600000);
  assert.deepEqual(f.removals, ['2']);
  assert.equal(f.discord.length, 1);
  assert.equal(f.slack.length, 2);
});

test('a timed-out delete is reconciled before retry and an absent post is never deleted twice', async () => {
  const f = await fixture();
  f.services.x.remove = async (_token, id) => { f.removals.push(id); throw new Error(); };
  f.posts.push(makePost('2', testTag));
  await f.tick();
  await f.tick(3600000);
  assert.equal((await f.item()).value.state, 'delete_unknown');
  f.posts.pop();
  await f.tick();
  assert.deepEqual(f.removals, ['2']);
  assert.equal((await f.item()).value.state, 'already_deleted');
});

test('authorization failures stop deletion while a 429 waits for Retry-After', async () => {
  for (const failure of ['auth_error', 'rate_limited'] as const) {
    const f = await fixture();
    f.posts.push(makePost('2', testTag));
    await f.tick();
    f.services.x.remove = async (_token, id) => { f.removals.push(id); throw new XError(failure, f.now() + 180000); };
    await f.tick(3600000);
    await f.tick();
    assert.deepEqual(f.removals, ['2']);
    assert.equal((await f.worker.settings()).value.error, failure);
    if (failure === 'auth_error') {
      assert.equal((await f.worker.settings()).value.enabled, false);
      assert.equal((await f.item()).value.state, 'auth_error');
    } else {
      f.services.x.remove = async (_token, id) => { f.removals.push(id); return 'deleted'; };
      await f.tick(120000);
      assert.deepEqual(f.removals, ['2', '2']);
    }
  }
});

test('shadow, notification-only and a stopped generation cannot delete', async () => {
  for (const mode of ['shadow', 'notify_only', 'auto_delete'] as const) {
    const f = await fixture(mode);
    f.posts.push(makePost('2', testTag), makePost('3', 'パスワード: EXAMPLE'));
    await f.tick();
    assert.equal(f.discord.length, mode === 'shadow' ? 0 : 1);
    if (mode === 'auto_delete') {
      assert.deepEqual(f.removals, ['3']);
      const config = await f.worker.settings();
      await f.worker.saveSettings(config, { ...config.value, enabled: false, generation: 2 }, 'stop');
      await f.tick(3600000);
      assert.equal((await f.item()).value.state, 'expired_disabled');
      const disabled = await f.worker.settings();
      await f.worker.saveSettings(disabled, { ...disabled.value, enabled: true, generation: 3 }, 'enable');
    }
    await f.tick(3600000);
    assert.deepEqual(f.removals, mode === 'auto_delete' ? ['3'] : []);
  }
});

test('invalid AI output, refusal, low confidence and the budget limit never start deletion', async () => {
  const f = await fixture();
  f.services.classify = async data => {
    const text = 'text' in data && data.text;
    if (text === '拒否') return { ...reply(high), refused: true };
    if (text === '不正') return reply({ ...high, confidence: 2 });
    return reply({ ...high, confidence: 0.49 });
  };
  f.posts.push(makePost('2', '拒否'), makePost('3', '不正'), makePost('4', '低信頼'));
  await f.tick();
  assert.equal((await f.item()).value.state, 'pending_review');
  assert.equal((await f.item('3')).value.state, 'pending_review');
  assert.equal((await f.item('4')).value.state, 'low');
  assert.equal((await f.store.get<{ since: string }>('XCURSOR'))?.value.since, '1');
  const config = (await f.store.get('CONFIG'))!;
  await f.store.commit([config], [{ key: 'CONFIG', value: { ...defaultBotConfig(f.now()), aiEnabled: true, monthlyCallLimit: 1 } }]);
  await f.tick(3600000);
  assert.equal((await f.item()).value.error, 'budget_or_disabled');
  assert.deepEqual(f.removals, []);
  assert.equal(f.discord.length, 0);
});

test('X HTTP requests fix the account, exclude retweets, support pagination and distinguish failures', async () => {
  const f = await fixture();
  let status = 200;
  const calls: { url: URL; method?: string }[] = [];
  const client = new XClient(f.vault, account, async (url, init) => {
    calls.push({ url: new URL(String(url)), method: init?.method ?? 'GET' });
    if (status !== 200) return new Response('', { status, headers: { 'Retry-After': '90' } });
    if (init?.method === 'DELETE') return Response.json({ data: { deleted: true } });
    return Response.json({ meta: { next_token: 'more', result_count: 2 }, data: [
      { id: '3', author_id: xUser, text: '返信', created_at: new Date(NOW).toISOString(), in_reply_to_user_id: '99',
        referenced_tweets: [{ type: 'quoted', id: '12' }], attachments: { media_keys: ['media'] } },
      { id: '2', author_id: xUser, text: '再投稿', created_at: new Date(NOW).toISOString(), referenced_tweets: [{ type: 'retweeted' }] },
    ], includes: { media: [{ media_key: 'media', alt_text: '代替テキスト' }], tweets: [{ id: '12', text: '引用' }] } });
  }, f.now);
  const page = await client.page('mock', '1', 'next');
  assert.equal(page.posts.length, 1);
  assert.equal(page.posts[0]?.reply, true);
  assert.equal(page.posts[0]?.quote, true);
  assert.deepEqual(page.posts[0]?.alt, ['代替テキスト']);
  const url = calls[0]!.url;
  assert.equal(url.pathname, '/2/users/' + xUser + '/tweets');
  assert.equal(url.searchParams.get('exclude'), 'retweets');
  assert.equal(url.searchParams.get('max_results'), '5');
  assert.equal(url.searchParams.get('since_id'), '1');
  assert.equal(url.searchParams.get('pagination_token'), 'next');
  assert.equal(await client.remove('mock', '3'), 'deleted');
  assert.equal(calls[1]?.method, 'DELETE');
  for (status of [401, 402, 403, 429]) {
    await assert.rejects(client.remove('mock', '3'), (e: unknown) => e instanceof XError &&
      (status === 429 ? e.code === 'rate_limited' && e.retryAt === NOW + 90000 : e.code === 'auth_error'));
  }
});

test('SDK payloads use strict structured judgment and fixed owner-only mentions', async () => {
  const calls: Record<string, any>[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    calls.push(JSON.parse(String(init?.body)));
    if (String(url).includes('slack')) return new Response('ok');
    if (String(url).includes('discord')) return Response.json({ id: 'message' });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(low) } }] });
  };
  const discord = new DiscordBotNotifier('mock', '1'.repeat(18), '2'.repeat(18), fetcher);
  const slack = new SlackWebhookNotifier('https://hooks.slack.com/services/example/example/example', fetcher);
  await discord.mentionX('case');
  await slack.mentionX('U012345678');
  const text = 'うさねこ！ Xではなく、我を見るのじゃ！';
  assert.equal(calls[0]!.content, '<@' + '2'.repeat(18) + '> ' + text);
  assert.deepEqual(calls[0]!.allowed_mentions, { parse: [], users: ['2'.repeat(18)] });
  assert.deepEqual(calls[1], { text: '<@U012345678> ' + text });
  const classifier = new OpenAIMailClassifier('mock', fetcher);
  for (const sample of ['公演のお知らせ', '冗談だよ', '自分がドジすぎる', '引用「今日は晴れ」', '選挙の話題を見た']) {
    const result = await classifier.classifyPost({ text: sample });
    assert.deepEqual(result.result, low);
    const body = calls.at(-1)!;
    assert.equal(body.store, false);
    assert.equal(body.response_format.json_schema.strict, true);
    assert.match(body.messages[0].content, /冗談、自虐、創作、引用だけ、政治・社会問題/);
    assert.equal(body.tools, undefined);
  }
});

async function apiFixture() {
  const f = await fixture();
  const auth = new MemoryBotStore();
  const records = new Records(f.store, f.now);
  let name = xName;
  let exchanges = 0;
  const x = new XClient(f.vault, account, async (url, init) => {
    if (String(url).endsWith('oauth2/token')) {
      exchanges++;
      assert.equal(new URLSearchParams(String(init?.body)).get('grant_type'), 'authorization_code');
      return Response.json({ token_type: 'bearer', scope: scopes, expires_in: 7200, access_token: 'mock', refresh_token: 'mock' });
    }
    return Response.json({ data: { id: xUser, username: name } });
  }, f.now);
  const api = new TheiaApi(records, auth, { async verify(p) { return p === 'owner' ? 'theia' : 'family'; } },
    origin, f.now, undefined, undefined, undefined, undefined, undefined, x);
  async function login(password: string) {
    const headers = { 'X-Theia': '1', origin, 'Content-Type': 'application/json' };
    const response = await api.handle(new Request(origin + '/api/login', { headers, method: 'POST', body: JSON.stringify({ password }) }));
    const { csrf } = await response.json();
    const cookie = response.headers.get('set-cookie')!;
    return (path: string, body?: object) => api.handle(new Request(origin + '/api/' + path, {
      headers: { ...headers, 'X-CSRF-Token': csrf, cookie }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    }));
  }
  const owner = await login('owner');
  const family = await login('family');
  const change = async (action: string) => {
    const { version } = await (await owner('muse-settings')).json();
    const response = await owner('muse-settings', { action, version });
    assert.equal(response.status, 200);
    return response.json();
  };
  const { key } = await change('issue');
  await change('enable');
  const muse = (path: string, body?: object) => api.handle(new Request(origin + '/api/v1/muse/' + path, {
    headers: { Authorization: 'Bearer ' + key }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  }));
  return { ...f, owner, family, api, muse, change, setName: (value: string) => { name = value; }, exchanges: () => exchanges };
}

test('family sessions, default events and Talos cannot read a private X case, independent Muse scopes enforce confirmation', async () => {
  const f = await apiFixture();
  f.posts.push(makePost('2', 'PRIVATE-X-TEXT'));
  await f.tick();
  const { caseId } = (await f.item()).value;
  const payload = { type: 'x_guard_decision', clientProposalId: randomUUID(), payload: { caseId, action: 'keep' } };
  const approved = { clientRequestId: randomUUID(), source: 'muse', postId: '3' };
  for (const path of ['x-guard', 'history', 'talos-utterances']) {
    const result = await f.family(path);
    assert.ok(!(await result.text()).includes('PRIVATE-X-TEXT'));
    if (path === 'x-guard') assert.equal(result.status, 403);
  }
  assert.equal((await f.family('x-guard/authorize', {})).status, 403);
  assert.equal((await f.muse('x-guard/cases')).status, 403);
  assert.equal((await f.muse('x-guard/approved-posts', approved)).status, 403);
  assert.equal((await f.muse('proposals', payload)).status, 403);
  assert.deepEqual((await (await f.muse('events')).json()).events, []);
  await f.change('enable_x_read');
  const cases = await (await f.muse('x-guard/cases?status=open')).json();
  assert.equal(cases.cases[0].text, 'PRIVATE-X-TEXT');
  const events = await (await f.muse('events')).json();
  assert.ok(events.events.some((e: { type: string }) => e.type === 'x_guard_case_opened'));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE-X-TEXT|具体的な攻撃/);
  assert.equal((await f.muse('x-guard/approved-posts', approved)).status, 403);
  await f.change('enable_x_write');
  const first = await (await f.muse('x-guard/approved-posts', approved)).json();
  assert.deepEqual(await (await f.muse('x-guard/approved-posts', approved)).json(), first);
  assert.equal((await f.muse('proposals', { ...payload, type: 'weight_record', payload: { kg: 70 } })).status, 403);
  const draft = await (await f.muse('proposals', payload)).json();
  assert.equal(draft.preview.text, 'PRIVATE-X-TEXT');
  assert.equal((await f.item()).value.state, 'mentioned');
  const confirm = () => f.muse('proposals/' + draft.proposalId + '/confirm', {});
  const result = await (await confirm()).json();
  assert.deepEqual(result.result, { caseId, action: 'keep' });
  assert.deepEqual(await (await confirm()).json(), result);
  assert.equal((await f.item()).value.state, 'kept');
  await f.change('issue');
  const settings = await (await f.owner('muse-settings')).json();
  assert.equal(settings.xRead, false);
  assert.equal(settings.xWrite, false);
});

test('PKCE binds the owner session and browser, consumes state once and refuses a different account', async () => {
  const f = await apiFixture();
  const config = await f.worker.settings();
  await f.worker.saveSettings(config, { ...defaults }, 'stop');
  async function authorize() {
    const start = await f.owner('x-guard/authorize', {});
    const url = new URL((await start.json()).url);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('redirect_uri'), origin + callbackPath);
    assert.equal(url.searchParams.get('scope'), scopes);
    const state = url.searchParams.get('state');
    const cookie = start.headers.get('set-cookie')!;
    const callback = (c: string) => f.api.handle(new Request(origin + callbackPath + '?state=' + state + '&code=mock', { headers: { cookie: c } }));
    assert.equal((await callback('')).headers.get('location'), '/#x-guard-invalid');
    const result = await callback(cookie);
    assert.equal((await callback(cookie)).headers.get('location'), '/#x-guard-invalid');
    return result.headers.get('location');
  }
  f.setName('different');
  assert.equal(await authorize(), '/#x-guard-account_mismatch');
  assert.equal(f.saved.length, 0);
  f.setName(xName);
  assert.equal(await authorize(), '/#x-guard-ready');
  assert.equal(f.saved.length, 1);
  assert.equal(f.exchanges(), 2);
  const status = await (await f.owner('x-guard')).json();
  assert.equal(status.settings.enabled, false);
  assert.equal(status.settings.mode, 'shadow');
  assert.equal(status.settings.auth, 'ready');
  assert.equal(status.settings.tokenVersion, undefined);
  assert.ok(!JSON.stringify(await f.store.query('')).includes('refreshToken'));
});

test('post approval during existence verification wins before the delete claim', async () => {
  const f = await fixture();
  f.posts.push(makePost('2', testTag));
  await f.tick();
  f.services.x.exists = async () => {
    assert.equal((await f.approve({ postId: '2' }))?.closed, true);
    return true;
  };
  await f.tick(3600000);
  assert.deepEqual(f.removals, []);
  assert.equal((await f.item()).value.state, 'approved_exempt');
});

test('refresh is serialized and a lost token response requires fresh authorization', async () => {
  const f = await fixture();
  let calls = 0;
  f.vault.tokens = async () => ({ accessToken: 'mock', refreshToken: 'mock', expiresAt: f.now() });
  f.services.x.exchange = async () => { calls++; throw new Error(); };
  await Promise.all([f.tick(), f.worker.tick()]);
  await f.tick();
  assert.equal(calls, 1);
  assert.equal((await f.worker.settings()).value.auth, 'auth_error');
  assert.deepEqual(f.removals, []);
});

test('daily cap blocks classification, and a paused or expired case cannot expose its text', async () => {
  const f = await fixture('notify_only');
  f.posts.push(makePost('2', testTag));
  await f.tick();
  const key = 'XCOUNT#' + new Date(f.now()).toISOString().slice(0, 10);
  const counter = (await f.store.get(key))!;
  await f.store.commit([counter], [{ key, value: 50 }]);
  f.posts.push(makePost('3', '判定待ち'));
  await f.tick();
  assert.equal((await f.item('3')).value.error, 'daily_limit');
  assert.equal(f.ai.length, 0);
  await f.tick(86400000);
  assert.equal((await f.item()).value.text, undefined);
  assert.deepEqual(f.removals, []);
});

test('pagination is processed oldest first and failures do not advance the checkpoint', async () => {
  const f = await fixture();
  let failed = true;
  f.services.x.page = async (_token: string, since?: string, next?: string) => {
    assert.equal(since, '1');
    if (!next) return { posts: [makePost('4', '最新')], next: 'page2' };
    if (failed) throw new XError('unavailable');
    return { posts: [makePost('3', '中間'), makePost('2', '最初')] };
  };
  await f.tick();
  assert.equal(f.ai.length, 0);
  assert.equal((await f.store.get<{ since: string }>('XCURSOR'))?.value.since, '1');
  failed = false;
  await f.tick();
  assert.deepEqual(f.ai.map(input => 'text' in input && input.text), ['最初', '中間', '最新']);
  assert.equal((await f.store.get<{ since: string }>('XCURSOR'))?.value.since, '4');
});

test('a stale or expired Muse decision cannot override a newer choice', async () => {
  const f = await apiFixture();
  await f.change('enable_x_read');
  await f.change('enable_x_write');
  f.posts.push(makePost('2', testTag), makePost('3', testTag));
  await f.tick();
  const propose = async (id: string) => (await (await f.muse('proposals', {
    type: 'x_guard_decision', clientProposalId: randomUUID(), payload: { caseId: (await f.item(id)).value.caseId, action: 'delete_now' },
  })).json()).proposalId;
  const first = await propose('2');
  const second = await propose('3');
  await f.decide('keep');
  assert.equal((await f.muse('proposals/' + first + '/confirm', {})).status, 409);
  await f.tick(120000);
  assert.equal((await f.muse('proposals/' + second + '/confirm', {})).status, 410);
  assert.deepEqual(f.removals, []);
});

test('a completed ID approval consumes only its own pre-approval and the original receipt survives expiry', async () => {
  const f = await apiFixture();
  await f.change('enable_x_read');
  await f.change('enable_x_write');
  const req = { clientRequestId: randomUUID(), source: 'muse', expiresAt: f.now() + 120000, textHash: hashText(testTag) };
  const first = await (await f.muse('x-guard/approved-posts', req)).json();
  await f.approve({ postId: '2' });
  f.posts.push(makePost('2', testTag), makePost('3', testTag));
  await f.tick();
  assert.equal((await f.item('2')).value.state, 'approved_exempt');
  assert.equal((await f.item('3')).value.state, 'mentioned');
  await f.tick(120000);
  assert.deepEqual(await (await f.muse('x-guard/approved-posts', req)).json(), first);
  assert.equal((await f.muse('x-guard/approved-posts', { ...req, clientRequestId: randomUUID() })).status, 409);
});
