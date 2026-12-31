import { validDate } from './history.js';

export class ProposalError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code); }
}
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const day = 86400000;
export const invalid = () => { throw new ProposalError('invalid_payload'); };
export function object(value: unknown, fields: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !fields.includes(k))) {
    throw new ProposalError('invalid_payload');
  }
  return value as Record<string, unknown>;
}
export function text(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > max ||
      /[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]|(?:注文番号|注文ID|配送先|住所|メール本文|商品名|order\s*(?:id|number))\s*[:：#]|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}|\d{3}-\d{4}|https?:\/\//iu.test(value.normalize('NFKC'))) {
    throw new ProposalError('invalid_payload');
  }
  return value.trim();
}
export function numeric(value: unknown, min: number, max: number, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new ProposalError('invalid_payload');
  }
  return value;
}
export function dateTime(value: unknown, now: number, earliest = now - day) {
  if (value === undefined) return now;
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)
      && validDate(value.slice(0, 10))) value = Date.parse(value);
  return numeric(value, earliest, now, true);
}
