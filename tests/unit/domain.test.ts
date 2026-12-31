import test from 'node:test';
import assert from 'node:assert/strict';
import { extractOrderAmount, checkAction, evaluate } from '@gaasify/domain';
import { mail, setup, NOW, usage } from '../helpers.js';

test('synthetic order extractor picks total rather than subtotal, points or private text', () => {
  const rule = setup().config.mailRules[0]!;
  assert.deepEqual(extractOrderAmount(mail({ plainText: '小計: 5,000円\nポイント: 2,000円\n注文合計: 3,000円' }), rule),
    { status: 'extracted', amountJPY: 3000 });
});
test('ambiguous, malformed, unsupported currency and excessive amounts are held', () => {
  const rule = setup().config.mailRules[0]!;
  for (const body of ['注文合計: 1,000円\n注文合計: 2,000円', '小計: 1,000円', '注文合計: 1,00円',
    '注文合計: -50円', '注文合計: $30', '注文合計: 1.5円', '注文合計: 1000000001円']) {
    assert.equal(extractOrderAmount(mail({ plainText: body }), rule).status, 'held', body);
  }
});
test('sender, subject, authentication and size are checked before extraction', () => {
  const rule = setup().config.mailRules[0]!;
  assert.deepEqual(extractOrderAmount(mail({ from: 'auto-confirm@amazon.co.jp.evil.invalid' }), rule), { status: 'ignored' });
  assert.deepEqual(extractOrderAmount(mail({ subject: '広告' }), rule), { status: 'ignored' });
  assert.deepEqual(extractOrderAmount(mail({ authentication: 'unknown' }), rule), { status: 'held', reason: 'untrusted_sender' });
  assert.deepEqual(extractOrderAmount(mail({ plainText: 'x'.repeat(65537) }), rule), { status: 'held', reason: 'invalid_input' });
});
test('application threshold must correspond to configured selection and threshold', () => {
  const { config } = setup();
  const event = usage();
  assert.equal(evaluate(event, config)?.verdict, 'match');
  if (event.type !== 'app.usage_threshold_reached') throw new Error('fixture');
  event.payload.thresholdSeconds = 1;
  assert.equal(evaluate(event, config), null);
});
test('action limits, stop, expiry and consent changes are enforced', () => {
  const { config } = setup();
  const check = (severity: number, expiry = NOW + 1000, cv = 1, consent = 1) =>
    checkAction(config, severity, expiry, cv, consent, [], NOW);
  assert.deepEqual(check(100), { allowed: true, severity: 30 });
  assert.deepEqual(check(20, NOW), { allowed: false, reason: 'expired' });
  assert.deepEqual(check(20, NOW + 1000, 2), { allowed: false, reason: 'settings_changed' });
  assert.deepEqual(check(20, NOW + 1000, 1, 2), { allowed: false, reason: 'settings_changed' });
  assert.deepEqual(check(1.5), { allowed: false, reason: 'invalid_severity' });
  assert.deepEqual(checkAction(config, 20, NOW + 1000, 1, 1, [{ dispatchedAt: NOW - 1, severity: 20 }], NOW),
    { allowed: false, reason: 'cooldown' });
  config.actions.dailyLimit = 1;
  assert.deepEqual(checkAction(config, 20, NOW + 1000, 1, 1, [{ dispatchedAt: NOW - 700_000, severity: 20 }], NOW),
    { allowed: false, reason: 'daily_limit' });
  config.monitoringEnabled = false;
  assert.deepEqual(check(20), { allowed: false, reason: 'stopped' });
});
