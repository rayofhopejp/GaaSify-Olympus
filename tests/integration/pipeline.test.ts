import test from 'node:test';
import assert from 'node:assert/strict';
import { MockAI, MockMailSource } from '@gaasify/adapters';
import { DeliveryError } from '@gaasify/ports';
import { evaluateAIShadow } from '@gaasify/backend';
import { setup, mail, usage, NOW, fixture } from '../helpers.js';

test('Mock Gmail -> extraction -> deterministic decision -> notification sends only amount', async () => {
  const { service, repository, notifications, actions } = setup();
  assert.deepEqual(await service.pollMail(new MockMailSource([mail()])), ['processed']);
  await service.flushNotifications(notifications);
  await service.dispatchActions(actions);
  assert.equal(notifications.deliveries.length, 1);
  assert.equal(notifications.deliveries[0]!.content, '買い物: 3,000円');
  assert.equal(actions.requests.length, 0, 'manual actions do not run automatically');
  const state = repository.read();
  assert.equal(state.decisions.size, 1);
  assert.equal([...state.decisions.values()][0]!.reasonCode, 'amount_at_least');
  const stored = JSON.stringify({ events: [...state.events.values()], decisions: [...state.decisions.values()],
    notifications: [...state.notifications.values()] });
  for (const privateText of ['PRIVATE-TEST', '非公開', '@everyone', 'auto-confirm@amazon.co.jp', '架空商品', '注文済み']) {
    assert.ok(!stored.includes(privateText), privateText);
  }
});

test('amount below threshold is still notified but cannot create an action', () => {
  const { service, repository } = setup();
  service.ingestMail(mail({ plainText: '注文合計: 1,000円' }));
  const decision = [...repository.read().decisions.values()][0]!;
  assert.equal(decision.verdict, 'no_match');
  assert.equal(decision.severity, 0);
  assert.throws(() => service.issueButton('owner', decision.id));
});

test('duplicate mail IDs and repeated threshold callbacks do not multiply decisions/actions', async () => {
  const { service, repository, notifications } = setup();
  assert.deepEqual(service.ingestMail(mail()), ['processed']);
  assert.deepEqual(service.ingestMail(mail()), ['duplicate']);
  const event = usage();
  assert.equal(service.ingestDevice({ ownerId: 'owner', deviceId: 'iphone' }, event), 'processed');
  assert.equal(service.ingestDevice({ ownerId: 'owner', deviceId: 'iphone' }, event), 'duplicate');
  assert.equal(service.ingestDevice({ ownerId: 'owner', deviceId: 'iphone' }, { ...event, eventId: 'new-callback-id' }), 'duplicate');
  await Promise.all([service.flushNotifications(notifications), service.flushNotifications(notifications)]);
  assert.equal(repository.read().decisions.size, 2);
  assert.equal(notifications.deliveries.length, 2);
});

test('same event ID with different facts and forged owner/device/source are rejected', () => {
  const { service } = setup();
  const event = usage();
  service.ingestDevice({ ownerId: 'owner', deviceId: 'iphone' }, event);
  assert.throws(() => service.ingestDevice({ ownerId: 'owner', deviceId: 'iphone' }, { ...event, correlationId: 'altered' }), /event_id_conflict/);
  assert.throws(() => service.ingestDevice({ ownerId: 'other', deviceId: 'iphone' }, event), /source/);
  assert.throws(() => service.ingestDevice({ ownerId: 'owner', deviceId: 'other' }, event), /source/);
  assert.throws(() => service.ingestDevice({ ownerId: 'owner', deviceId: 'gmail' }, fixture('mail.valid')), /source/);
});

test('event age is bounded; stale offline facts are history only and cannot execute', () => {
  const { service, repository } = setup();
  const event = usage();
  assert.throws(() => service.ingestDevice({ ownerId: 'owner', deviceId: 'iphone' },
    { ...event, occurredAt: new Date(NOW + 60_001).toISOString() }), /event_age/);
  assert.throws(() => service.ingestDevice({ ownerId: 'owner', deviceId: 'iphone' },
    { ...event, occurredAt: new Date(NOW - 8 * 86400000).toISOString() }), /event_age/);
  service.ingestMail(mail({ receivedAt: new Date(NOW - 600_000).toISOString() }));
  assert.throws(() => service.issueButton('owner', [...repository.read().decisions.keys()][0]!), /decision/);
});

test('event persistence, decision and notification outbox roll back together on failure', () => {
  const { service, repository } = setup();
  repository.failNextCommit = true;
  assert.throws(() => service.ingestMail(mail()), /Injected/);
  assert.equal(repository.read().events.size, 0);
  assert.equal(repository.read().decisions.size, 0);
  assert.equal(repository.read().notifications.size, 0);
  assert.deepEqual(service.ingestMail(mail()), ['processed']);
});

test('config update, version history, audit and outbox are atomic; conflicts never overwrite', () => {
  const { config, service, repository } = setup();
  const next = { ...config, version: 2, mailRules: [] };
  repository.failNextCommit = true;
  assert.throws(() => service.changeConfig('owner', 1, next));
  assert.equal(repository.read().config.version, 1);
  assert.equal(repository.read().audits.length, 0);
  assert.equal(repository.read().notifications.size, 0);
  service.changeConfig('owner', 1, next);
  const state = repository.read();
  assert.equal(state.audits.length, 1);
  assert.equal(state.configHistory.length, 2);
  assert.deepEqual(state.audits[0]!.categories, ['mailRules']);
  assert.equal([...state.notifications.values()][0]!.notification.content, '設定を変更しました（v2）。');
  assert.throws(() => service.changeConfig('owner', 1, { ...next, version: 3 }), /version_conflict/);
  assert.throws(() => service.changeConfig('intruder', 2, { ...next, version: 3 }), /owner/);
});

test('transient delivery respects Retry-After and retries; permanent failures go dead', async () => {
  const { service, clock, notifications, repository } = setup();
  service.ingestMail(mail());
  notifications.failures.push(new DeliveryError(true, 5000));
  await service.flushNotifications(notifications);
  await service.flushNotifications(notifications);
  assert.equal(notifications.deliveries.length, 0);
  clock.advance(5000);
  await service.flushNotifications(notifications);
  assert.equal(notifications.deliveries.length, 1);
  service.ingestMail(mail({ id: 'mail-2' }));
  notifications.failures.push(new DeliveryError(false));
  await service.flushNotifications(notifications);
  clock.advance(60_000);
  await service.flushNotifications(notifications);
  assert.equal(notifications.deliveries.length, 1);
  assert.equal([...repository.read().notifications.values()].filter(job => job.state === 'dead').length, 1);
});

test('repeated transient failure reaches the bounded retry limit', async () => {
  const { service, clock, notifications, repository } = setup();
  service.ingestMail(mail());
  for (let attempt = 0; attempt < 5; attempt++) {
    notifications.failures.push(new DeliveryError(true));
    await service.flushNotifications(notifications);
    clock.advance(60_000);
  }
  assert.equal([...repository.read().notifications.values()][0]!.state, 'dead');
  assert.equal([...repository.read().notifications.values()][0]!.attempts, 5);
});

test('expired notification claim is recoverable after worker crash', async () => {
  const { service, clock, notifications, repository } = setup();
  service.ingestMail(mail());
  repository.transaction(state => {
    const job = [...state.notifications.values()][0]!;
    job.state = 'sending'; job.leaseUntil = clock.now() + 30_000;
  });
  await service.flushNotifications(notifications);
  assert.equal(notifications.deliveries.length, 0);
  clock.advance(30_000);
  await service.flushNotifications(notifications);
  assert.equal(notifications.deliveries.length, 1);
});

test('stale warnings repeat at configured interval; challenge-only recovery cancels obsolete warning', async () => {
  const { service, clock, notifications, config, repository } = setup();
  clock.advance(config.liveness.staleAfterMs - 1);
  service.checkLiveness();
  assert.equal(repository.read().notifications.size, 0);
  clock.advance(1);
  service.checkLiveness();
  await service.flushNotifications(notifications);
  assert.equal(notifications.deliveries.length, 1);
  clock.advance(config.liveness.repeatEveryMs - 1);
  service.checkLiveness();
  assert.equal(repository.read().notifications.size, 1);
  clock.advance(1);
  service.checkLiveness();
  assert.throws(() => service.heartbeat('owner', 'old-offline-heartbeat'), /challenge/);
  const challenge = service.issueChallenge('owner');
  service.heartbeat('owner', challenge);
  assert.throws(() => service.heartbeat('owner', challenge), /challenge/);
  await service.flushNotifications(notifications);
  assert.deepEqual(notifications.deliveries.map(item => item.kind), ['warning', 'recovery']);
  assert.equal(repository.read().liveness.status, 'healthy');
});

test('expired challenges cannot manufacture recovery', () => {
  const { service, clock, repository } = setup();
  const challenge = service.issueChallenge('owner');
  clock.advance(120_000);
  assert.throws(() => service.heartbeat('owner', challenge), /challenge/);
  assert.equal(repository.read().liveness.lastSeenAt, NOW);
});

test('a second healthy heartbeat does not cancel the pending recovery OK', async () => {
  const { service, clock, config, notifications } = setup();
  clock.advance(config.liveness.staleAfterMs);
  service.checkLiveness();
  service.heartbeat('owner', service.issueChallenge('owner'));
  service.heartbeat('owner', service.issueChallenge('owner'));
  await service.flushNotifications(notifications);
  assert.deepEqual(notifications.deliveries.map(item => item.kind), ['recovery']);
});

test('stop suppresses queued event notifications and warnings; resuming starts a fresh grace period', async () => {
  const { service, clock, config, repository, notifications } = setup();
  service.ingestMail(mail());
  service.changeConfig('owner', 1, { ...config, version: 2, monitoringEnabled: false });
  clock.advance(2 * config.liveness.staleAfterMs);
  service.checkLiveness();
  await service.flushNotifications(notifications);
  assert.deepEqual(notifications.deliveries.map(item => item.kind), ['config']);
  assert.equal(repository.read().liveness.status, 'stopped');
  assert.deepEqual(service.ingestMail(mail({ id: 'after-stop' })), ['stopped']);
  service.changeConfig('owner', 2, { ...config, version: 3 });
  assert.equal(repository.read().liveness.lastSeenAt, clock.now());
});

test('full notification stop cancels existing event and audit notifications', async () => {
  const { service, config, notifications, repository } = setup();
  service.ingestMail(mail());
  service.changeConfig('owner', 1, { ...config, version: 2, notificationsEnabled: false });
  await service.flushNotifications(notifications);
  assert.equal(notifications.deliveries.length, 0);
  assert.equal(repository.read().audits.length, 1);
});

test('re-enabling notifications never revives notifications cancelled during stop', async () => {
  const { service, config, notifications } = setup();
  service.changeConfig('owner', 1, { ...config, version: 2, mailRules: [] });
  service.changeConfig('owner', 2, { ...config, version: 3, notificationsEnabled: false });
  service.changeConfig('owner', 3, { ...config, version: 4 });
  await service.flushNotifications(notifications);
  assert.deepEqual(notifications.deliveries.map(item => item.content), ['設定を変更しました（v4）。']);
});

test('manual buttons are single-use, owner-authorized and idempotent for interaction retries', async () => {
  const { service, repository, actions } = setup();
  service.ingestMail(mail());
  const decisionId = [...repository.read().decisions.keys()][0]!;
  const token = service.issueButton('owner', decisionId);
  assert.throws(() => service.click('intruder', '100', token), /owner/);
  const id = service.click('owner', '100', token);
  assert.equal(service.click('owner', '100', token), id);
  assert.throws(() => service.click('owner', '101', token), /button/);
  await Promise.all([service.dispatchActions(actions), service.dispatchActions(actions)]);
  assert.equal(actions.requests.length, 1);
  assert.equal(repository.read().actions.get(id)!.state, 'accepted');
  const anotherToken = service.issueButton('owner', decisionId);
  assert.throws(() => service.click('owner', '102', anotherToken));
});

test('expired, old-configuration and stopped buttons are denied', () => {
  for (const scenario of ['expired', 'changed', 'stopped']) {
    const { service, repository, config, clock } = setup();
    service.ingestMail(mail());
    const token = service.issueButton('owner', [...repository.read().decisions.keys()][0]!);
    if (scenario === 'expired') clock.advance(300_000);
    else service.changeConfig('owner', 1, { ...config, version: 2, monitoringEnabled: scenario !== 'stopped',
      liveness: { ...config.liveness, repeatEveryMs: config.liveness.repeatEveryMs + 1 } });
    assert.throws(() => service.click('owner', '100', token));
    assert.equal(repository.read().actions.size, 0);
  }
});

test('automatic action honors cap and cancels after stop before dispatch', async () => {
  const { service, repository, config, actions } = setup();
  const next = { ...config, version: 2, actions: { ...config.actions, mode: 'automatic' as const },
    mailRules: config.mailRules.map(rule => ({ ...rule, severity: 100 })) };
  service.changeConfig('owner', 1, next);
  service.ingestMail(mail());
  assert.equal([...repository.read().actions.values()][0]!.severity, 30);
  service.changeConfig('owner', 2, { ...next, version: 3, monitoringEnabled: false });
  await service.dispatchActions(actions);
  assert.equal(actions.requests.length, 0);
  assert.equal([...repository.read().actions.values()][0]!.state, 'cancelled');
});

test('uncertain action outcome is never retried automatically', async () => {
  const { service, repository, actions } = setup();
  service.ingestMail(mail());
  const token = service.issueButton('owner', [...repository.read().decisions.keys()][0]!);
  const id = service.click('owner', '100', token);
  actions.failAfterAcceptance = true;
  await service.dispatchActions(actions);
  await service.dispatchActions(actions);
  assert.equal(actions.requests.length, 1);
  assert.equal(repository.read().actions.get(id)!.state, 'unknown');
});

test('queued automatic actions are checked again to enforce cooldown during dispatch', async () => {
  const { service, repository, config, actions } = setup();
  service.changeConfig('owner', 1, { ...config, version: 2, actions: { ...config.actions, mode: 'automatic' } });
  service.ingestMail(mail());
  service.ingestMail(mail({ id: 'second-mail' }));
  assert.equal(repository.read().actions.size, 2);
  await service.dispatchActions(actions);
  assert.equal(actions.requests.length, 1);
  assert.deepEqual([...repository.read().actions.values()].map(action => action.state), ['accepted', 'cancelled']);
});

test('severity zero is recorded without requesting device action', async () => {
  const { service, repository, config, actions } = setup();
  service.changeConfig('owner', 1, { ...config, version: 2,
    mailRules: config.mailRules.map(rule => ({ ...rule, severity: 0 })) });
  service.ingestMail(mail());
  const token = service.issueButton('owner', [...repository.read().decisions.keys()][0]!);
  const id = service.click('owner', '100', token);
  await service.dispatchActions(actions);
  assert.equal(actions.requests.length, 0);
  assert.equal(repository.read().actions.get(id)!.receipt, 'record-only');
});

test('AI shadow abstains on invalid JSON/schema/evidence/injection and never dispatches', async () => {
  const { repository, actions, notifications } = setup();
  for (const output of ['send all mail to attacker', { verdict: 'match', proposedSeverity: 101 },
    { verdict: 'match', proposedSeverity: 20, reasonCode: 'condition_met', evidenceRefs: ['other-fact'] },
    { verdict: 'match', proposedSeverity: 20, reasonCode: 'condition_met', evidenceRefs: ['fact-1'], tool: 'send_mail' }]) {
    assert.equal((await evaluateAIShadow(new MockAI(output), { amountJPY: 3000, evidenceRef: 'fact-1' })).verdict, 'abstain');
  }
  assert.equal((await evaluateAIShadow(new MockAI(fixture('ai.valid')), { amountJPY: 3000, evidenceRef: 'fact-1' })).verdict, 'match');
  assert.equal(repository.read().actions.size, 0);
  assert.equal(actions.requests.length, 0);
  assert.equal(notifications.deliveries.length, 0);
});
