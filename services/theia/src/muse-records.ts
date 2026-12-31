import { sensitive } from '@gaasify/contracts/chronicle';
import type { Entry } from './model.js';
import { categories, currencies, group, localTime, scale } from './model.js';

export type RecordType = 'meal' | 'exercise' | 'weight';

export function publicExpense(entry: Entry, fields: string[], timezone: string) {
  if (entry.visibility === 'private' || group(entry.category) !== 'spend') return;
  const recordedAt = entry.occurredAt ?? entry.recordedAt;
  const category = fields.includes('category') ? entry.category : 'spend' as const;
  const currency = fields.includes('amountJPY') && currencies.includes(entry.currency) ? entry.currency : null;
  const judgment = !entry.defense || entry.defense.cancelled ? 'none' as const :
    entry.defense.score === null ? 'pending' as const : 'judged' as const;
  // Titles can contain a merchant, a product or an AI summary of the owner's explanation.
  return { type: 'expense' as const, recordId: entry.id, recordedAt, date: localTime(recordedAt, timezone).slice(0, 10),
    category, description: category === 'spend' ? '支出' : categories[category],
    amount: currency && entry.value !== null ? entry.value / scale(currency) : null, currency,
    excluded: !!entry.excluded, judgment, closedByExclusion: !!entry.defense?.cancelledByExclusion };
}

// Only titles intended for display are eligible. Never fall back to notes, AI commentary,
// the original message, or the linked defense and its corrections.
export function publicText(value: string) {
  const normalized = value.normalize('NFKC');
  if (sensitive(normalized)) return false;
  return !/(?:住所|配送先|お届け先|注文番号|注文ID|商品名|メール本文|申し開き|訂正理由|商品コード|(?:mail[ _-]body|private[ _-]address|order[ _-]number|product[ _-]name|explanation|rationale)|https?:\/\/|(?:\d{3}-\d{7}-\d{7})|(?:都|道|府|県).{0,20}(?:市|区|町|村))/iu.test(normalized);
}

export function publicRecord(entry: Entry) {
  if (entry.excluded || entry.visibility === 'private') return;
  const base = { id: entry.id, recordedAt: entry.occurredAt ?? entry.recordedAt };
  if (entry.category === 'weight') {
    return { ...base, type: 'weight' as const, weightKg: entry.value === null ? null : entry.value / 100 };
  }
  if ((entry.category !== 'meal' && entry.category !== 'exercise') || !publicText(entry.title)) return;
  const summary = entry.title;
  if (entry.category === 'meal') return { ...base, type: 'meal' as const, summary, kcal: entry.value };
  const workout = entry.exercise;
  return { ...base, type: 'exercise' as const, summary, kcal: entry.value, minutes: workout?.minutes ?? null,
    mets: workout?.mets ?? null, weightKg: workout?.weightKg ?? null };
}
