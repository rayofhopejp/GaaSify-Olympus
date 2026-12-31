import { parseConfig } from '@gaasify/contracts';
import { FakeClock, InMemoryRepository, MockNotificationAdapter, MockActionAdapter, MockMailSource } from '@gaasify/adapters';
import { readFileSync } from 'node:fs';
import { GaaSify } from './index.js';

const config = parseConfig(JSON.parse(readFileSync(new URL('../../../packages/contracts/fixtures/config.valid.json', import.meta.url), 'utf8')));
const clock = new FakeClock(Date.parse('2026-12-27T03:00:00.000Z'));
const repository = new InMemoryRepository(config, clock);
const service = new GaaSify(repository, clock);
const notifications = new MockNotificationAdapter();
const actions = new MockActionAdapter();
await service.pollMail(new MockMailSource([{ id: 'demo-synthetic-1', from: 'auto-confirm@amazon.co.jp',
  subject: '注文済み（架空サンプル）', plainText: '商品名: 通知しない架空の商品\n注文合計: ￥3,000',
  authentication: 'verified', receivedAt: new Date(clock.now()).toISOString() }]));
await service.flushNotifications(notifications);
const decision = [...repository.read().decisions.values()][0]!;
const token = service.issueButton('owner', decision.id);
service.click('owner', '100', token);
await service.dispatchActions(actions);
clock.advance(config.liveness.staleAfterMs);
service.checkLiveness();
await service.flushNotifications(notifications);
service.heartbeat('owner', service.issueChallenge('owner'));
await service.flushNotifications(notifications);
console.log('Local Mock only: no network, no physical vibration.');
for (const notification of notifications.deliveries) console.log(`[${notification.kind}] ${notification.content}`);
for (const action of actions.requests) console.log(`[mock iPhone action] severity=${action.severity}, receipt=accepted (not executed)`);
