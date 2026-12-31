import { createHash } from 'node:crypto';
import type { BotStore, Condition, SpendingEvent, Write } from '@gaasify/ports/bot';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function merchantHash(name: string) {
  const normalized = name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  return normalized.length >= 2 ? digest(normalized) : undefined;
}

// A sparse index is written in the same transaction as the spending record and notification.
interface Match {
  kind: 'order' | 'card' | 'moneyforward';
  imported?: boolean;
  emailKind?: 'order' | 'card';
  original: string;
  ambiguous?: boolean;
  paired?: boolean;
}

export async function identifyDuplicates(store: BotStore, events: SpendingEvent[], keyOf: (event: SpendingEvent) => string,
  conditions: Condition[], writes: Write[]) {
  const grouped = new Map<string, SpendingEvent[]>();
  for (const event of events) {
    const amount = event.foreignAmount?.minorUnits ?? event.amountJPY;
    if (!event.sourceKind || !event.merchantHash || event.occurredAt === undefined || !amount) continue;
    const key = 'DUP#' + digest(JSON.stringify([
      event.merchantHash, event.occurredAt, event.foreignAmount?.currency ?? 'JPY', amount,
    ]));
    grouped.set(key, [...(grouped.get(key) ?? []), event]);
  }
  for (const [key, group] of grouped) {
    const previous = await store.get<Match>(key);
    const event = group[0]!;
    const first = previous?.value ?? { kind: event.sourceKind!, original: digest(keyOf(event)) };
    conditions.push({ key, revision: previous?.revision ?? null });
    if (group.length > 1 || first.ambiguous) {
      writes.push({ key, value: { ...first, ambiguous: true } });
    } else if (!previous) {
      writes.push({ key, value: first });
    } else if (event.sourceKind === 'moneyforward') {
      if (first.kind === 'moneyforward' || first.imported) {
        // Distinct external IDs can represent separate payments at the same minute.
        writes.push({ key, value: { ...first, ambiguous: true } });
      } else {
        event.duplicateOf = first.original;
        writes.push({ key, value: { ...first, imported: true } });
      }
    } else if (first.kind === 'moneyforward' && !first.paired && first.emailKind !== event.sourceKind) {
      event.duplicateOf = first.original;
      writes.push({ key, value: { ...first, emailKind: event.sourceKind, paired: !!first.emailKind } });
    } else if (first.kind === event.sourceKind || first.paired) {
      writes.push({ key, value: { ...first, ambiguous: true } });
    } else {
      event.duplicateOf = first.original;
      writes.push({ key, value: { ...first, paired: true } });
    }
  }
}
