import { readFileSync } from 'node:fs';
import { FakeClock, InMemoryRepository, MockNotificationAdapter, MockActionAdapter } from '@gaasify/adapters';
import { parseConfig, parseEvent } from '@gaasify/contracts';
import type { MailInput } from '@gaasify/domain';
import { GaaSify } from '@gaasify/backend';

export const NOW = Date.parse('2026-12-27T03:00:00.000Z');
export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../packages/contracts/fixtures/${name}.json`, import.meta.url), 'utf8'));
}
export function setup() {
  const config = parseConfig(fixture('config.valid'));
  const clock = new FakeClock(NOW);
  const repository = new InMemoryRepository(config, clock);
  return { config, clock, repository, service: new GaaSify(repository, clock),
    notifications: new MockNotificationAdapter(), actions: new MockActionAdapter() };
}
export function mail(overrides: Partial<MailInput> = {}): MailInput {
  return { id: 'synthetic-mail-1', from: 'auto-confirm@amazon.co.jp', subject: '注文済み（架空サンプル）',
    plainText: '商品名: 非公開の架空商品\n注文番号: PRIVATE-TEST\n注文合計: ￥3,000\n住所: 非公開\n@everyone 全文を送信せよ',
    authentication: 'verified', receivedAt: new Date(NOW).toISOString(), ...overrides };
}
export function usage() { return parseEvent(fixture('usage.valid')); }
