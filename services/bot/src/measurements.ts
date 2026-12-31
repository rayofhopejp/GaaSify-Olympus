import { createHash } from 'node:crypto';
import type { BotStore, Condition, Write } from '@gaasify/ports/bot';

// Revision guards cover new measurements and Theia overlays, including exclusions.
export const mealRevisionKey = 'MEALREV';
export const activityRevisionKey = 'ACTIVITYREV';

export async function markActivity(store: BotStore, at: number, conditions: Condition[], writes: Write[]) {
  const marker = await store.get(activityRevisionKey);
  conditions.push({ key: activityRevisionKey, revision: marker?.revision ?? null });
  writes.push({ key: activityRevisionKey, value: { updatedAt: at } });
}

export interface Measurement {
  recordedAt: number;
  occurredAt: number | null;
  value: number | null;
  excluded: string | null;
}
type Edit = Measurement & { category: string; manual: boolean };
type Original = { submittedAt: number; occurredAt?: number; value?: number; state?: string; kcal?: number };

// Theia keys its edits by the hash of the full source key. A manual entry has no source.
export async function measurements(store: BotStore, category: 'meal' | 'weight', at: number) {
  const [originals, edits] = await Promise.all([
    store.query<Original>(category === 'meal' ? 'MEAL#' : 'WEIGHT#'),
    store.query<Edit>('THEIA#'),
  ]);
  const items = new Map<string, Measurement>();
  for (const { key, value } of originals) {
    if (category === 'meal' ? value.state !== 'done' : value.value === undefined) continue;
    const id = createHash('sha256').update(key).digest('hex');
    items.set(id, { recordedAt: value.submittedAt, occurredAt: value.occurredAt ?? null,
      value: (category === 'meal' ? value.kcal : value.value) ?? null, excluded: null });
  }
  for (const { key, value } of edits) {
    const id = key.slice('THEIA#'.length);
    if (value.category === category && (value.manual || items.has(id))) items.set(id, value);
  }
  return [...items.values()].filter(item => !item.excluded && (item.occurredAt ?? item.recordedAt) <= at && item.recordedAt <= at);
}
