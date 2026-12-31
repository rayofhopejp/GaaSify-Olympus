import test from 'node:test';
import assert from 'node:assert/strict';
import { deferredCommandResponse } from '../../services/bot/src/discord.js';

test('Discord command responses are visible only to the requester', () => {
  assert.deepEqual(deferredCommandResponse(), { type: 5, data: { flags: 64 } });
});
