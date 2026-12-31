import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { DynamoBotStore, MemoryBotStore } from '@gaasify/adapters/bot';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { defaultBotConfig } from '@gaasify/contracts/bot';
import { MailBot } from '../../services/bot/src/core.js';
import { Records } from '../../services/theia/src/history.js';
import { TheiaApi } from '../../services/theia/src/api.js';
import { processCaptions } from '../../services/theia/src/registry-captions.js';
import { generatedDescription } from '../../services/theia/src/registry-data.js';

const origin = 'https://theia.example.invalid';
async function picture(color: string) {
  const data = await sharp({ create: { width: 500, height: 340, channels: 3, background: color } }).jpeg().toBuffer();
  return 'data:image/jpeg;base64,' + data.toString('base64');
}
async function setup() {
  let at = Date.UTC(2026, 11, 31);
  const now = () => at;
  const store = new MemoryBotStore();
  const sessions = new MemoryBotStore();
  const config = { ...defaultBotConfig(at), aiEnabled: true };
  await store.commit([], [{ key: 'CONFIG', value: config }]);
  const api = new TheiaApi(new Records(store, now), sessions, { async verify(p) { return p === 'owner' ? 'theia' : 'family'; } }, origin, now);
  const send = (path: string, body: unknown, headers: Record<string, string>) => api.handle(new Request(origin + '/api/' + path,
    { headers, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) }));
  async function login(password: string) {
    const headers = { origin, 'X-Theia': '1', 'Content-Type': 'application/json' };
    const session = await send('login', { password }, headers);
    const { csrf } = await session.json();
    return (path: string, body?: object) => send(path, body, { ...headers, cookie: session.headers.get('set-cookie')!, 'X-CSRF-Token': csrf });
  }
  const owner = await login('owner');
  const family = await login('family');
  async function call(path: string, body?: object) {
    const response = await owner('registry' + path, body && { epoch: 0, ...body });
    assert.equal(response.status, 200);
    return response.json();
  }
  const change = async (action: string) => {
    const { version } = await (await owner('muse-settings')).json();
    const response = await owner('muse-settings', { action, version });
    assert.equal(response.status, 200);
    return response.json();
  };
  const { key } = await change('issue');
  await change('enable');
  const muse = (path: string, body?: object) => send('v1/muse/' + path, body, { authorization: 'Bearer ' + key });
  const box = await call('', { action: 'box', value: { place: '棚の上' } });
  return { owner, family, store, sessions, now, call, change, muse, box, advance(ms: number) { at += ms; } };
}

test('Muse previews a new container and delivers a printable PDF only after confirmation', async () => {
  const { call, owner, family, change, muse, store } = await setup();
  const body = { type: 'registry_create', clientProposalId: randomUUID(), payload: { nickname: 'テスト', place: '棚の上' } };
  await change('enable_write');
  assert.equal((await muse('proposals', body)).status, 403);
  await change('enable_registry');
  const proposal = await (await muse('proposals', body)).json();
  assert.equal(proposal.preview.code, 'C-02');
  assert.equal(proposal.preview.copies, 3);
  assert.equal((await call('')).boxes.length, 1);
  const confirm = () => muse('proposals/' + proposal.proposalId + '/confirm', {});
  const result = (await (await confirm()).json()).result;
  assert.equal(result.code, proposal.preview.code);
  assert.equal(result.labelUrl, origin + '/#registry/C-02/print');
  const pdf = await PDFDocument.load(Buffer.from(result.labelPdf, 'base64'));
  assert.equal(pdf.getPageCount(), 1);
  assert.ok(Math.abs(pdf.getPage(0).getWidth() - 595.28) < 0.1);
  assert.ok(Math.abs(pdf.getPage(0).getHeight() - 841.89) < 0.1);
  assert.equal((await (await confirm()).json()).result.code, 'C-02');
  assert.equal((await call('')).boxes.length, 2);
  assert.equal((await call('')).boxes[1].nickname, 'テスト');
  assert.ok(!JSON.stringify(await store.query('')).includes(result.labelPdf));
  const path = 'registry/label?container=C-02';
  assert.equal((await family(path)).status, 403);
  assert.equal((await owner(path)).headers.get('Content-Type'), 'application/pdf');
  assert.equal((await muse(path)).headers.get('Content-Type'), 'application/pdf');
  await change('disable_registry');
  assert.equal((await muse(path)).status, 403);
});

test('an intervening Theia creation invalidates the proposed container number', async () => {
  const { call, change, muse } = await setup();
  await change('enable_registry');
  await change('enable_write');
  const body = { type: 'registry_create', clientProposalId: randomUUID(), payload: {} };
  const proposal = await (await muse('proposals', body)).json();
  await call('', { action: 'box', value: {} });
  assert.equal((await muse('proposals/' + proposal.proposalId + '/confirm', {})).status, 409);
  assert.equal((await call('')).boxes.length, 2);
});

test('registry photos are durable, deduplicated and visible only under the selected permissions', async () => {
  const { owner, family, store, call, now, box } = await setup();
  assert.equal(box.label, '🐙 C-01');
  const photo = await picture('silver');
  const request = { action: 'photo', container: box.code, photo };
  const { ids } = await call('', request);
  assert.deepEqual((await call('', request)).ids, ids);
  assert.equal((await call('?q=C-01')).items.length, 1);
  const item = (await call('')).items[0];
  assert.equal(item.blockedBy, 'registry_ai');
  const path = 'registry/photo?target=' + item.id + '&photoId=' + item.photos[0];
  assert.equal((await owner(path)).status, 200);
  assert.equal((await family(path)).status, 403);
  assert.equal((await family('registry', { action: 'box' })).status, 403);
  const familyView = await (await family('registry')).json();
  assert.equal(familyView.boxes, undefined);
  assert.equal(familyView.items[0].place, '');
  assert.deepEqual(familyView.items[0].photos, []);
  let calls = 0;
  const describe = async () => {
    calls++;
    return { result: { name: '銀色のカード', tags: ['カード'], caption: '銀色のJCBカード', keywords: ['クレカ'] }, inputTokens: 5, outputTokens: 6 };
  };
  await processCaptions(store, describe, now);
  assert.equal(calls, 0);
  await call('', { action: 'ai', revision: 0, value: true });
  await Promise.all([processCaptions(store, describe, now), processCaptions(store, describe, now)]);
  assert.equal(calls, 1);
  const result = (await call('?q=キャッシュカード')).items[0];
  assert.equal(result.state, 'ready');
  assert.equal(result.blockedBy, undefined);
  const edit = { action: 'edit', id: item.id, revision: result.revision,
    value: { name: 'しずぎんjoyca J', caption: result.caption, tags: result.tags, memo: '2026-12-30に解約済み', container: box.code, publicPhotos: true } };
  await call('', edit);
  assert.equal((await family(path)).status, 200);
  const viewed = await (await family('registry?q=カード')).json();
  assert.equal(viewed.items[0].caption, result.caption);
  assert.equal(viewed.items[0].memo, '');
  assert.equal((await (await family('registry?q=解約済み')).json()).items.length, 0);
  await call('', { ...edit, revision: result.revision + 1, value: { ...edit.value, publicCaption: false } });
  assert.equal((await family(path)).status, 403);
  assert.deepEqual((await (await family('registry')).json()).items, []);
});

test('a rejected caption or keyword cannot leak into the safe description of a searchable object', () => {
  const result = generatedDescription({ name: '封筒', tags: ['郵便', '住所'], caption: '暗証番号 1234',
    keywords: ['手紙', '1234-5678-9012-3456'] });
  assert.deepEqual(result, { name: '封筒', tags: ['郵便'], caption: '封筒・郵便', keywords: ['手紙'] });
  assert.throws(() => generatedDescription({ name: '書類', caption: '封筒', tags: ['1234'], keywords: ['5678'] }));
});

test('failed AI output and manual secrets are discarded, the original remains available for regeneration', async () => {
  const { call, owner, store, now, box } = await setup();
  await call('', { action: 'photo', container: box.code, photo: await picture('green'), pending: true });
  await call('', { action: 'ai', revision: 0, value: true });
  const unsafe = '１２３４ ５６７８ ９０１２ ３４５６';
  await processCaptions(store, async () => ({ result: { name: '書類', tags: [], keywords: [], caption: unsafe }, inputTokens: 5, outputTokens: 5 }), now);
  const item = (await call('?pending=true')).items[0];
  assert.equal(item.state, 'failed');
  assert.equal(item.failure, 'invalid_metadata');
  assert.equal(item.caption, '');
  assert.ok((await call('/photo?target=' + item.id + '&photoId=' + item.photos[0])).data);
  for (const memo of [unsafe, '暗証番号 4321', '東京都新宿区新宿1丁目', '口座番号 8765432', 'パスワード: abc']) {
    assert.equal((await owner('registry', { epoch: 0, action: 'edit', revision: item.revision, id: item.id, value: { memo } })).status, 400);
  }
  assert.ok(!JSON.stringify(await store.query('')).includes(unsafe));
  await call('', { action: 'retry', revision: item.revision, id: item.id });
  await processCaptions(store, async () => ({ result: { name: '封筒', tags: ['封筒'], keywords: ['郵便'], caption: '銀行からの封筒' }, inputTokens: 5, outputTokens: 5 }), now);
  assert.equal((await call('?q=封筒')).items[0].pending, true);
});

test('enabling captions drains a backlog in bounded batches without periodic invocation', async () => {
  const { call, store, now, box } = await setup();
  const commit = store.commit.bind(store);
  store.commit = async (conditions, writes, deletes, extra) => {
    assert.ok(!deletes?.length, 'Theia has no DeleteItem permission on the ledger');
    return commit(conditions, writes, deletes, extra);
  };
  const queued = async () => (await store.query('CAPTION#')).filter(job => job.value).length;
  for (const color of ['red', 'blue', 'yellow', 'green', 'pink']) {
    await call('', { action: 'photo', container: box.code, photo: await picture(color) });
  }
  const describe = async () => ({ result: { name: '書類', caption: '封筒', tags: ['封筒'], keywords: [] }, inputTokens: 1, outputTokens: 1 });
  await processCaptions(store, describe, now);
  assert.equal(await queued(), 5);
  await call('', { action: 'ai', revision: 0, value: true });
  await processCaptions(store, describe, now);
  assert.equal(await queued(), 1);
  assert.ok(await store.get('REGISTRYWAKE'));
  await processCaptions(store, describe, now);
  assert.equal(await queued(), 0);
  assert.equal((await call('?q=封筒')).items.length, 5);
});

test('a late caption cannot overwrite an owner correction or a private visibility choice', async () => {
  const { call, store, now, box, family } = await setup();
  const { ids } = await call('', { action: 'photo', photo: await picture('pink'), container: box.code });
  await call('', { action: 'ai', revision: 0, value: true });
  await processCaptions(store, async () => {
    const item = (await call('')).items[0];
    await call('', { action: 'edit', id: ids[0], revision: item.revision,
      value: { name: '本人の訂正', publicCaption: false, container: box.code } });
    return { result: { name: '古い名前', caption: '古い説明', tags: [], keywords: [] }, inputTokens: 1, outputTokens: 1 };
  }, now);
  assert.equal((await call('')).items[0].name, '本人の訂正');
  assert.deepEqual((await (await family('registry')).json()).items, []);
});

test('registry move, missing and archive preserve history and never reuse a label', async () => {
  const { call, store, box, now, advance } = await setup();
  const { id } = await call('', { action: 'manual', operation: randomUUID(), value: { name: '鍵', container: box.code } });
  await call('', { action: 'missing', id, revision: 1 });
  assert.equal((await call('?q=鍵')).items[0].missing, true);
  const next = await call('', { action: 'box', value: {} });
  advance(5000);
  await call('', { action: 'edit', id, revision: 2, value: { name: '鍵', container: next.code } });
  const item = (await call('?q=鍵')).items[0];
  assert.equal(item.confirmedAt, now());
  assert.equal(item.missing, false);
  assert.equal((await store.query('MOVE#' + id)).length, 2);
  await call('', { action: 'box', id: box.code, revision: 1, value: { archived: true } });
  assert.equal((await call('', { action: 'box', value: {} })).code, 'C-03');
  await new MailBot(store, { now }).clear(now());
  assert.equal((await store.query('THING#')).length, 0);
  assert.equal((await store.get<number>('BOXCOUNT'))?.value, 3);
});

test('Muse stages photos and confirms atomically, guards both scopes and changes rankings via proposals', async () => {
  const { call, change, muse, box, store, advance, sessions } = await setup();
  const search = 'registry/search?q=カード';
  assert.equal((await muse(search)).status, 403);
  await change('enable_registry');
  await change('enable_write');
  const photos = [];
  for (const color of ['blue', 'white']) {
    const body = { uploadId: randomUUID(), photo: await picture(color) };
    const result = await (await muse('registry/upload', body)).json();
    assert.ok(result.photoId);
    photos.push(result.photoId);
  }
  const proposal = async (type: string, payload: object) => {
    const response = await muse('proposals', { type, clientProposalId: randomUUID(), payload });
    assert.equal(response.status, 200);
    return response.json();
  };
  const confirm = (id: string) => muse('proposals/' + id + '/confirm', {});
  const batch = await proposal('registry_import', { container: box.code, photos });
  assert.equal(batch.preview.count, 2);
  assert.equal(batch.preview.destination, box.label);
  assert.equal(batch.preview.photos, 'owner');
  assert.equal((await call('')).items.length, 0);
  store.failNextCommit = true;
  assert.equal((await confirm(batch.proposalId)).status, 503);
  assert.equal((await call('')).items.length, 0);
  const result = await (await confirm(batch.proposalId)).json();
  assert.equal(result.result.ids.length, 2);
  assert.deepEqual(await (await confirm(batch.proposalId)).json(), result);
  assert.equal((await call('')).items.length, 2);
  const items = (await call('')).items;
  for (const item of items) await call('', { action: 'edit', id: item.id, revision: item.revision,
    value: { name: 'キャッシュカード', caption: '銀色', container: box.code, publicCaption: false } });
  const candidates = (await (await muse(search)).json()).candidates;
  assert.equal(candidates.length, 2);
  assert.deepEqual(candidates[0].photos, []);
  const itemId = candidates[0].id;
  const path = 'registry/photo?itemId=' + itemId + '&photoId=' + items.find((i: { id: string }) => i.id === itemId).photos[0];
  assert.equal((await muse(path)).status, 403);
  await change('enable_registry_photos');
  assert.ok((await (await muse(path)).json()).data);
  assert.ok((await (await muse(path + '&size=full')).json()).data);
  const audit = (await sessions.query<{ endpoint: string }>('MUSE#ACCESS#')).filter(row => row.value.endpoint === 'registry/photo');
  assert.equal(audit.length, 3);
  assert.ok(!JSON.stringify(audit).includes(itemId));
  const pending = await proposal('registry_pending', { itemId, pending: true });
  assert.equal((await call('?pending=true')).items.length, 0);
  assert.equal((await confirm(pending.proposalId)).status, 200);
  assert.equal((await (await muse('registry/search?pending=true')).json()).candidates.length, 1);
  const feedback = await proposal('registry_feedback', { itemId, query: 'カード', feedback: 'missing' });
  await confirm(feedback.proposalId);
  assert.notEqual((await (await muse(search)).json()).candidates[0].id, itemId);
  advance(60001);
  const expired = await proposal('registry_pending', { itemId, pending: false });
  advance(120001);
  assert.equal((await confirm(expired.proposalId)).status, 410);
  assert.equal((await call('?pending=true')).items.length, 1);
  const resolved = await proposal('registry_pending', { itemId, pending: false });
  assert.equal((await confirm(resolved.proposalId)).status, 200);
  assert.equal((await call('?pending=true')).items.length, 0);
  await change('disable_registry');
  assert.equal((await muse(search)).status, 403);
  assert.equal((await muse(path)).status, 403);
  assert.equal((await muse('proposals/' + batch.proposalId)).status, 403);
});

test('Muse can page through the pending list without leaking private images', async () => {
  const { call, change, muse } = await setup();
  for (let i = 0; i < 21; i++) {
    await call('', { action: 'manual', operation: randomUUID(), value: { name: '封筒', pending: true } });
  }
  await change('enable_registry');
  const first = await (await muse('registry/search?pending=true')).json();
  assert.equal(first.candidates.length, 20);
  assert.equal(first.nextOffset, 20);
  const second = await (await muse('registry/search?pending=true&offset=20')).json();
  assert.equal(second.candidates.length, 1);
  assert.equal(second.nextOffset, null);
  assert.ok(!first.candidates.some((item: { id: string }) => item.id === second.candidates[0].id));
});

test('Muse deletes only the approved item, all its photos and lookup data, with idempotent receipts', async () => {
  const { call, change, muse, store, family, box, sessions } = await setup();
  const first = await picture('green');
  const { ids: [itemId] } = await call('', { action: 'photo', container: box.code, photo: first, pending: true });
  const { ids: [other] } = await call('', { action: 'photo', container: box.code, photo: await picture('blue') });
  await call('', { action: 'append', id: itemId, revision: 1, photo: await picture('yellow') });
  await call('', { action: 'edit', id: itemId, revision: 2, value: { container: box.code, name: 'はさみ', caption: '緑色の持ち手',
    tags: ['文房具'], memo: '本人だけのメモ', pending: true, publicPhotos: true } });
  await call('', { action: 'missing', id: itemId, revision: 3 });
  const item = (await call('?pending=true')).items[0];
  const body = { type: 'registry_delete', clientProposalId: randomUUID(), payload: { itemId } };
  assert.equal((await muse('proposals', body)).status, 403);
  await change('enable_write');
  assert.equal((await muse('proposals', body)).status, 403);
  await change('enable_registry');
  await change('enable_registry_photos');
  const feedback = await (await muse('proposals', { type: 'registry_feedback', clientProposalId: randomUUID(),
    payload: { itemId, feedback: 'wrong', query: '工作' } })).json();
  await muse('proposals/' + feedback.proposalId + '/confirm', {});
  const preview = await (await muse('proposals', body)).json();
  assert.equal(preview.status, 'pending');
  assert.deepEqual(preview.preview, { action: 'delete', itemId, name: 'はさみ', caption: '緑色の持ち手',
    container: { code: box.code, emoji: '🐙', nickname: '' }, place: '棚の上', position: '', photoCount: 2, pending: true });
  assert.doesNotMatch(JSON.stringify(preview), /本人だけのメモ/);
  assert.equal((await call('?q=文房具')).items.length, 1);
  assert.equal((await (await family('registry')).json()).items.length, 2);
  const confirm = () => muse('proposals/' + preview.proposalId + '/confirm', {});
  sessions.failNextCommit = true;
  assert.equal((await confirm()).status, 503);
  assert.ok(await store.get('THING#' + itemId));
  const result = await (await confirm()).json();
  assert.deepEqual(result.result, { itemId, deleted: true });
  assert.deepEqual(await (await confirm()).json(), result);
  assert.deepEqual(await (await muse('proposals', body)).json(), result);
  assert.equal((await muse('proposals', { ...body, payload: { itemId: other } })).status, 409);
  assert.equal((await muse('proposals', { ...body, clientProposalId: randomUUID() })).status, 404);
  assert.equal(await store.get('THING#' + itemId), null);
  assert.equal(await store.get('CAPTION#' + itemId), null);
  assert.equal((await store.query('MOVE#' + itemId)).length, 0);
  assert.equal((await store.query('FIND#')).length, 0);
  assert.equal((await store.query('PHOTOHASH#')).length, 1);
  assert.equal((await store.query('REGISTRYDELETED#')).length, 1);
  assert.doesNotMatch(JSON.stringify(await sessions.query('MUSE#AUDIT#')), /緑色|はさみ|本人だけのメモ/);
  for (const photoId of item.photos) {
    assert.equal((await store.query('PICTURE#' + photoId + '#')).length, 0);
    assert.equal((await muse('registry/photo?itemId=' + itemId + '&photoId=' + photoId)).status, 404);
    assert.equal((await family('registry/photo?target=' + itemId + '&photoId=' + photoId)).status, 403);
  }
  assert.deepEqual((await (await muse('registry/search?pending=true')).json()).candidates, []);
  assert.deepEqual((await call('?q=文房具')).items, []);
  assert.equal((await (await family('registry')).json()).items.length, 1);
  assert.equal((await call('')).items[0].id, other);
  assert.notEqual((await call('', { action: 'photo', photo: first, container: box.code })).ids[0], itemId);
});

test('a queued deletion expires, cannot be confirmed after revocation, and survives a new proposal', async () => {
  const { call, change, muse, advance, store, box } = await setup();
  await change('enable_registry');
  const { ids: [itemId] } = await call('', { action: 'photo', photo: await picture('red'), container: box.code });
  const body = { type: 'registry_delete', clientProposalId: randomUUID(), payload: { itemId } };
  assert.equal((await muse('proposals', body)).status, 403);
  await change('enable_write');
  for (const id of [randomUUID(), 'bad-id']) {
    const response = await muse('proposals', { ...body, payload: { itemId: id } });
    assert.equal(response.status, id === 'bad-id' ? 400 : 404);
    if (id !== 'bad-id') assert.equal((await response.json()).error, 'registry_item_not_found');
  }
  const p = await (await muse('proposals', body)).json();
  assert.equal(p.preview.name, '');
  assert.equal(p.preview.container.code, box.code);
  assert.equal(p.preview.photoCount, 1);
  advance(120000);
  assert.equal((await muse('proposals/' + p.proposalId + '/confirm', {})).status, 410);
  const q = await (await muse('proposals', { ...body, clientProposalId: randomUUID() })).json();
  await change('disable_write');
  assert.equal((await muse('proposals/' + q.proposalId)).status, 403);
  assert.equal((await muse('proposals/' + q.proposalId + '/confirm', {})).status, 403);
  assert.ok(await store.get('THING#' + itemId));
  await change('enable_write');
  const final = await (await muse('proposals', { ...body, clientProposalId: randomUUID() })).json();
  await muse('proposals/' + final.proposalId + '/confirm', {});
  assert.equal((await store.query('CAPTION#')).length, 0);
  assert.equal((await store.query('PICTURE#')).length, 0);
});

test('Theia owner confirmation during generation prevents late AI output from resurrecting the item', async () => {
  const { call, owner, family, store, now, box } = await setup();
  const { ids: [id] } = await call('', { action: 'photo', photo: await picture('orange'), container: box.code });
  await call('', { action: 'ai', value: true, revision: 0 });
  const body = { action: 'delete', id, revision: 1, boxRevision: (await call('')).boxes[0].revision, epoch: 0 };
  assert.equal((await family('registry', body)).status, 403);
  await processCaptions(store, async () => {
    assert.equal((await owner('registry', body)).status, 409);
    const current = (await call('')).items[0];
    assert.equal(current.state, 'processing');
    assert.deepEqual(await call('', { ...body, revision: current.revision }), { itemId: id, deleted: true });
    return { result: { name: '鍵', caption: '鍵', tags: ['鍵'], keywords: [] }, inputTokens: 1, outputTokens: 1 };
  }, now);
  assert.deepEqual((await call('')).items, []);
  assert.equal((await store.query('PICTURE#')).length, 0);
  assert.equal((await store.query('CAPTION#')).length, 0);
});

test('only empty containers can be deleted, their own photos disappear and numbers are not reused', async () => {
  const { call, change, muse, store, box, owner } = await setup();
  const other = await call('', { action: 'box', value: { nickname: '予備' }, photo: await picture('white') });
  await change('enable_registry');
  await change('enable_write');
  const propose = (container: string) => muse('proposals', { type: 'registry_container_delete', clientProposalId: randomUUID(), payload: { container } });
  const p = await (await propose(box.code)).json();
  const { id } = await call('', { action: 'manual', operation: randomUUID(), value: { name: '鍵', container: box.code } });
  assert.equal((await muse('proposals/' + p.proposalId + '/confirm', {})).status, 409);
  assert.equal((await propose(box.code)).status, 409);
  assert.equal((await owner('registry', { epoch: 0, action: 'delete_box', id: box.code, revision: 1 })).status, 409);
  const preview = await (await propose(other.code)).json();
  assert.equal(preview.preview.photoCount, 1);
  assert.deepEqual((await (await muse('proposals/' + preview.proposalId + '/confirm', {})).json()).result,
    { container: other.code, deleted: true });
  assert.equal((await store.query('PICTURE#')).length, 0);
  assert.equal((await call('')).items[0].id, id);
  assert.equal((await call('', { action: 'box', value: {} })).code, 'C-03');
  await call('', { action: 'delete', id, revision: 1, boxRevision: 1 });
  await call('', { action: 'delete_box', id: box.code, revision: 1 });
  assert.equal((await call('')).boxes.length, 1);
});

test('large deletions resume from the confirmed operation after a partial storage failure', async () => {
  const { call, change, muse, store, now, box } = await setup();
  const { ids: [itemId] } = await call('', { action: 'photo', container: box.code, photo: await picture('red') });
  const row = await store.get<{ photos: string[] }>('THING#' + itemId);
  const key = 'PICTURE#' + row!.value.photos[0]! + '#';
  await store.commit([], Array.from({ length: 90 }, (_, index) => ({ key: key + (index + 1), value: 'test-payload' })));
  await change('enable_registry');
  await change('enable_write');
  const proposal = await (await muse('proposals', { type: 'registry_delete', clientProposalId: randomUUID(), payload: { itemId } })).json();
  const original = store.commit.bind(store);
  let fail = true;
  store.commit = async (conditions, writes, deletes, extra) => {
    if (fail && conditions.some(c => c.key.startsWith('CAPTION#ERASE#'))) throw new Error('Simulated interrupted cleanup');
    return original(conditions, writes, deletes, extra);
  };
  const confirm = () => muse('proposals/' + proposal.proposalId + '/confirm', {});
  assert.equal((await confirm()).status, 503);
  assert.equal(await store.get('THING#' + itemId), null);
  assert.ok((await store.query(key)).length);
  fail = false;
  await processCaptions(store, async () => { throw new Error('Should not run analysis'); }, now);
  assert.deepEqual((await (await confirm()).json()).result, { itemId, deleted: true });
  assert.equal((await store.query(key)).length, 0);
  assert.equal((await store.query('CAPTION#ERASE#')).length, 0);
  assert.equal((await store.query('REGISTRYDELETED#')).length, 1);
});

test('Theia replaces photo chunks with empty markers and leaves their keys available for a full purge', async () => {
  const key = 'PICTURE#test#0';
  let row: Record<string, unknown> = { pk: 'owner', sk: key, revision: 1, value: 'photo' };
  const client = {
    async send({ input }: { input: { TransactItems?: { Put: { Item: Record<string, unknown>; ConditionExpression: string } }[] } }) {
      if (input.TransactItems) {
        const [operation] = input.TransactItems;
        assert.ok(operation);
        assert.equal(operation.Put.ConditionExpression, 'revision = :revision');
        row = operation.Put.Item;
      }
      return { Item: row, Items: [row] };
    },
  } as unknown as DynamoDBDocumentClient;
  const store = new DynamoBotStore(client, 'ledger', 'owner', true);
  assert.equal(await store.commit([{ key, revision: 1 }], [], [key]), true);
  assert.deepEqual(row, { pk: 'owner', sk: key, revision: 2, erased: true });
  assert.equal(await store.get(key), null);
  assert.deepEqual(await store.query('PICTURE#'), []);
  assert.deepEqual(await store.query('PICTURE#', { keysOnly: true }), []);
  assert.equal((await store.query('', { keysOnly: true }))[0]?.key, key);
});
