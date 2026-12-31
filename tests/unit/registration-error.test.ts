import test from 'node:test';
import assert from 'node:assert/strict';
import { registrationError } from '../../services/bot/src/registration-error.js';

test('Missing Access registration errors explain installation and provide a scoped invite', async () => {
  const response = new Response(JSON.stringify({ code: 50001, message: 'PRIVATE-INPUT' }), { status: 403 });
  const error = await registrationError(response, '111111111111111111', '222222222222222222');
  assert.ok(error.message.includes('Discord code 50001'));
  assert.ok(error.message.includes('Server ID'));
  const url = new URL(error.message.split('Invite: ')[1]!);
  assert.equal(url.searchParams.get('scope'), 'bot applications.commands');
  assert.equal(url.searchParams.get('permissions'), '3072');
  assert.equal(url.searchParams.get('guild_id'), '222222222222222222');
  assert.ok(!error.message.includes('PRIVATE-INPUT'));
});
test('registration failures never expose arbitrary provider error text', async () => {
  for (const response of [new Response('PRIVATE-TOKEN', { status: 502 }),
    new Response(JSON.stringify({ code: 'PRIVATE-TOKEN', message: 'PRIVATE-TOKEN' }), { status: 403 }),
    new Response(JSON.stringify({ code: 0, message: 'PRIVATE-TOKEN' }), { status: 401 })]) {
    const error = await registrationError(response, 'app', 'guild');
    assert.ok(!error.message.includes('PRIVATE-TOKEN'));
    assert.ok(error.message.includes(`HTTP ${response.status}`));
  }
});
