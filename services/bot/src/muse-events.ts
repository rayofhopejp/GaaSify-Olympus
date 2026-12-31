import { createHash } from 'node:crypto';
import type { BotStore, Condition, StoreChange, Write } from '@gaasify/ports/bot';
import type { MailCategory } from '@gaasify/contracts/bot';
import type { SpeechPose } from '@gaasify/contracts/expressions';
import { scorePortrait } from '@gaasify/contracts/expressions';

export const retentionMs = 14 * 86400000;
export const eventPrefix = 'MUSEEVENT#';
export const headKey = 'MUSEHEAD';
export const eventKey = (sequence: number) => eventPrefix + String(sequence).padStart(16, '0');
export type PublicEvent = {
  type: 'judgment' | 'blessing' | 'quest_completed' | 'daily_report' | 'weekly_report' | 'monthly_report' | 'chronicle' | 'talos_touch' | 'talos_spoke';
  title: string;
  pose?: SpeechPose;
  points?: number;
};
export type GuardEvent = {
  type: 'x_guard_case_opened' | 'x_guard_mentioned' | 'x_guard_kept' | 'x_guard_deleted' | 'x_guard_auth_error';
  caseId: string | null; level: 'low' | 'medium' | 'high' | 'critical' | null; deadline: number | null; result: string;
};
export type JournalEvent = (PublicEvent | GuardEvent) & { entryId?: string; questId?: string; chronicleId?: string };
export type EventRow = JournalEvent & { occurredAt: number; sequence: number };
export type EventHead = { occurredAt: number; sequence: number };

const entryId = (key: string) => createHash('sha256').update(key).digest('hex');
export function exerciseEvent(key: string, points: number): JournalEvent {
  return { type: 'blessing', title: '運動の祝福', points, pose: points >= 30 ? 'happy' : 'encourage', entryId: entryId(key) };
}

export function judgmentEvent(category: MailCategory | 'meal', points: number, sourceKey?: string, overdue = false): JournalEvent {
  const titles = { delivery: '出前', purchase: '購入', payment: '課金', custom: '支出', meal: '食事' };
  return { type: 'judgment', title: titles[category] + 'の裁定', points,
    pose: overdue || points >= 30 ? 'review' : points === 0 ? 'normal' : 'encourage',
    ...(sourceKey ? { entryId: entryId(sourceKey) } : {}) };
}

export function reportEvent(period: 'day' | 'week' | 'month', outcome: 'penalty' | 'reward', points?: number): JournalEvent {
  const types = { day: 'daily_report', week: 'weekly_report', month: 'monthly_report' } as const;
  const titles = { day: '食事の日報', week: '食事の週報', month: '食事の月報' };
  const event: JournalEvent = { type: types[period], title: titles[period] };
  if (points !== undefined) {
    const portrait = scorePortrait(outcome, points);
    event.points = points;
    event.pose = portrait === 'angry' ? 'review' : portrait === 'happy' ? 'happy' : 'encourage';
  }
  return event;
}

// Serialize only public event commits. The stable domain conditions and outbox are
// retried together with the sequence, without repeating a judgment or a delivery.
export async function commitEvent(store: BotStore, now: () => number, conditions: Condition[],
  writes: Write[], event?: JournalEvent, deletes: string[] = [], extra: StoreChange[] = []) {
  if (!event) return store.commit(conditions, writes, deletes, extra);
  for (let attempt = 0; attempt < 5; attempt++) {
    const head = await store.get<EventHead>(headKey);
    const sequence = (head?.value.sequence ?? 0) + 1;
    const occurredAt = Math.max(now(), head?.value.occurredAt ?? 0);
    const committed = await store.commit([...conditions, { key: headKey, revision: head?.revision ?? null }],
      [...writes, { key: headKey, value: { occurredAt, sequence } },
        { key: eventKey(sequence), value: { ...event, sequence, occurredAt } }], deletes, extra);
    if (committed) return true;
    if ((await store.get(headKey))?.revision === head?.revision) return false;
  }
  return false;
}

// The main ledger has no TTL. Only the derived event rows expire.
export async function pruneEvents(store: BotStore, now: number) {
  const rows = await store.query<EventRow>(eventPrefix, { limit: 90 });
  const expired = rows.filter(r => r.value.occurredAt < now - retentionMs);
  if (expired.length) await store.commit(expired.map(({ key, revision }) => ({ key, revision })), [], expired.map(r => r.key));
}
