import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { verifyDiscordClick, InteractionError, toDiscordPayload } from '@gaasify/adapters';
import { NOW } from '../helpers.js';

// Deterministic test-only key. Never used outside local tests.
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'),
  Buffer.alloc(32, 7)]), type: 'pkcs8', format: 'der' });
const publicKeyHex = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
const policy = { publicKeyHex, applicationId: 'app', userId: 'owner', guildId: 'guild', channelId: 'private-channel' };
const token = '00000000-0000-4000-8000-000000000000';
function request(overrides: Record<string, unknown> = {}, timestamp = String(NOW / 1000)) {
  const body = JSON.stringify({ id: '123456', type: 3, application_id: 'app', guild_id: 'guild',
    channel_id: 'private-channel', member: { user: { id: 'owner' } }, data: { component_type: 2, custom_id: `act:${token}` }, ...overrides });
  return { body, timestamp, signature: sign(null, Buffer.from(timestamp + body), privateKey).toString('hex') };
}
function rejected(status: number) { return (error: unknown) => error instanceof InteractionError && error.status === status; }

test('valid raw-body signature and authorized owner produce a button reference', () => {
  assert.deepEqual(verifyDiscordClick(request(), policy, NOW), { interactionId: '123456', token });
});
test('modified body, invalid signature, stale/future timestamp are rejected', () => {
  const valid = request();
  assert.throws(() => verifyDiscordClick({ ...valid, body: valid.body + ' ' }, policy, NOW), rejected(401));
  assert.throws(() => verifyDiscordClick({ ...valid, signature: '00'.repeat(64) }, policy, NOW), rejected(401));
  for (const delta of [-301, 301]) assert.throws(() => verifyDiscordClick(request({}, String(NOW / 1000 + delta)), policy, NOW), rejected(401));
});
test('correctly signed other user, guild, channel or application is denied', () => {
  for (const override of [{ member: { user: { id: 'intruder' } } }, { guild_id: 'other' },
    { channel_id: 'public' }, { application_id: 'other' }, { member: null }]) {
    assert.throws(() => verifyDiscordClick(request(override), policy, NOW), rejected(403));
  }
});
test('signed malformed component, extra arbitrary action value and oversized body cannot create a click', () => {
  assert.throws(() => verifyDiscordClick(request({ data: { component_type: 2, custom_id: 'severity=100' } }), policy, NOW), rejected(400));
  assert.throws(() => verifyDiscordClick(request({ id: 123 }), policy, NOW), rejected(400));
  assert.throws(() => verifyDiscordClick({ ...request(), body: 'x'.repeat(65537) }, policy, NOW), rejected(400));
});
test('Discord formatter disables mentions', () => {
  assert.deepEqual(toDiscordPayload({ id: 'n', kind: 'config', content: '@everyone', decisionId: null }).allowed_mentions, { parse: [] });
});
