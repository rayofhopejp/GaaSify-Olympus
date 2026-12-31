import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, parseEvent, parseAIOutput, isTimestamp } from '@gaasify/contracts';
import { fixture } from '../helpers.js';

test('shared versioned valid fixtures parse', () => {
  assert.equal(parseConfig(fixture('config.valid')).version, 1);
  assert.equal(parseEvent(fixture('usage.valid')).type, 'app.usage_threshold_reached');
  assert.equal(parseEvent(fixture('mail.valid')).type, 'mail.fact_extracted');
  assert.equal(parseEvent(fixture('opened.valid')).source, 'ios.shortcut');
  assert.equal(parseAIOutput(fixture('ai.valid')).verdict, 'match');
});
test('invalid fixtures and unknown versions are rejected', () => {
  for (const name of ['event-extra-field.invalid', 'event-version.invalid', 'event-source.invalid', 'event-time.invalid']) {
    assert.throws(() => parseEvent(fixture(name)));
  }
  assert.throws(() => parseAIOutput(fixture('ai-severity.invalid')));
  assert.throws(() => parseConfig(fixture('config-extra-field.invalid')));
});
test('validation does not coerce values or leak external strings in errors', () => {
  const event = { ...parseEvent(fixture('usage.valid')), configVersion: '1', secret: 'PRIVATE-EMAIL' };
  assert.throws(() => parseEvent(event), error => error instanceof Error && !error.message.includes('PRIVATE'));
});
test('config rejects duplicate rule identifiers', () => {
  const config = parseConfig(fixture('config.valid'));
  config.appRules[0]!.id = config.mailRules[0]!.id;
  assert.throws(() => parseConfig(config));
});
test('strict UTC timestamps reject impossible dates and offset/local time', () => {
  assert.ok(isTimestamp('2026-12-27T03:00:00Z'));
  for (const stamp of ['2026-02-30T03:00:00Z', '2026-12-27T03:00:00+09:00', 'not-a-date']) assert.equal(isTimestamp(stamp), false);
});
test('AI semantic consistency is validated in addition to schema', () => {
  assert.throws(() => parseAIOutput({ verdict: 'abstain', proposedSeverity: 100,
    reasonCode: 'condition_met', evidenceRefs: [] }));
});
