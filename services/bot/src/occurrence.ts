import type { DefenseSettings } from '@gaasify/contracts/bot';
import { offset } from './defense.js';

// Only explicit, complete timestamps qualify. Never infer a date from a receipt.
export function occurrence(text: string, settings: DefenseSettings, recordedAt: number): number | undefined {
  const match = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(Z|[+-]\d{2}:\d{2}))?$/.exec(text.normalize('NFKC').trim());
  if (!match) return;
  const [, year, month, day, hour, minute, second = '00', zone] = match;
  const date = [year, month, day].map(v => v!.padStart(2, '0')).join('-');
  const time = [hour, minute, second].map(v => v!.padStart(2, '0')).join(':');
  const local = Date.parse(date + 'T' + time + 'Z');
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== date + 'T' + time) return;
  const at = zone ? Date.parse(date + 'T' + time + zone) : local - offset(settings);
  if (at >= 0 && at <= recordedAt) return at;
}
