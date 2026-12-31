import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { BotStore, Write } from '@gaasify/ports/bot';
import { InvalidEdit } from './history.js';
import { object, uuid } from './muse-validation.js';

export type Container = {
  code: string; emoji: string; color: string; nickname: string; place: string; note: string;
  confirmedAt: number | null; archived: boolean; photo: string | null;
};
export type Description = { name: string; tags: string[]; caption: string; keywords: string[] };
export type Thing = Description & {
  id: string; container: string | null; place: string; position: string; memo: string;
  publicCaption: boolean; publicPhotos: boolean; publicMemo: boolean; pending: boolean;
  createdAt: number; confirmedAt: number | null; missing: boolean; photos: string[];
  state: 'queued' | 'processing' | 'failed' | 'ready' | 'manual'; startedAt?: number;
  failure?: 'photo' | 'budget' | 'invalid_metadata' | 'refused' | 'incomplete' | 'rate_limited' | 'provider' | 'timeout' | 'unavailable';
};
export type Move = { at: number; container: string | null; place: string; position: string; missing: boolean };
export type Photo = { id: string; hash: string; data: string };
export const maxPhotoLength = 3400000;
export const maxBatch = 10;
export const maxBatchLength = 3500000;
export const boxKey = (code: string) => 'BOX#' + code;
export const itemKey = (id: string) => 'THING#' + id;
export const photoKey = (id: string) => 'PICTURE#' + id + '#';
export const workKey = (id: string) => 'CAPTION#' + id;
export const sequenceKey = 'BOXCOUNT';
export const aiKey = 'REGISTRYAI';
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const emptyDescription = { name: '', tags: [], caption: '', keywords: [] };
export const visibility = { publicCaption: true, publicPhotos: false, publicMemo: false };
export const marked = (box: Container) => box.emoji + ' ' + box.code;
export const check = (ok: unknown) => { if (!ok) throw new InvalidEdit(); };
export function identifier(value: unknown) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new InvalidEdit();
  return value.toLowerCase();
}
export function code(value: unknown) {
  if (typeof value !== 'string' || !/^C-\d{2,10}$/.test(value)) throw new InvalidEdit();
  return value;
}
export function flag(value: unknown) {
  if (typeof value !== 'boolean') throw new InvalidEdit();
  return value;
}
export function field(value: unknown, max = 500) {
  if (typeof value !== 'string' || value.length > max) throw new InvalidEdit();
  const normalized = value.normalize('NFKC').trim();
  // Reject whole fields. Never echo the input or persist a partially redacted OCR transcript.
  check(!/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(normalized));
  check(!/(?:暗証|パスワード|password|passcode|\bpin\b|セキュリティコード|\bcvv\b|\bcvc\b|バーコード|barcode|住所|郵便番号|〒|番地|配送先|https?:|@|\b[A-Z]{2}\d{2}[A-Z0-9]{8,})/iu.test(normalized));
  const withoutDates = normalized.replace(/\b(?:19|20)\d{2}[-/]\d{1,2}[-/]\d{1,2}\b/g, '日付');
  check(!/(?:北海道|東京都|(?:京都|大阪)府|.{2,3}県).{0,32}(?:市|区|町|村|郡)|(?:市|区|町|村|郡).{0,16}\d|\d+丁目|\d+番\d*号|\d{1,4}[-ー]\d{1,4}[-ー]\d/iu.test(withoutDates));
  check(!/\d(?:[\s.\-ー・/,:()_*]*\d){4,}/u.test(withoutDates));
  check(!/(?:口座|カード|会員|番号|認証|コード|暗号|鍵|キー)\s*(?:番号)?\s*[:=]?\s*\d{3,}/u.test(withoutDates));
  return normalized;
}
export function description(value: unknown): Description {
  const p = object(value, ['name', 'tags', 'caption', 'keywords']);
  const words = (raw: unknown) => {
    if (!Array.isArray(raw) || raw.length > 30) throw new InvalidEdit();
    return [...new Set(raw.map(v => field(v, 40)).filter(Boolean))];
  };
  const result = { name: field(p.name, 100), caption: field(p.caption, 600), tags: words(p.tags), keywords: words(p.keywords) };
  field([result.name, result.caption, ...result.tags, ...result.keywords].join(' '), 3300);
  return result;
}

// Only model output may discard unsafe fragments. Manual edits remain all-or-nothing.
export function generatedDescription(value: unknown): Description {
  const p = object(value, ['name', 'tags', 'caption', 'keywords']);
  const safe = (input: unknown, max: number) => {
    try { return field(input, max); }
    catch (error) {
      if (error instanceof InvalidEdit) return '';
      throw error;
    }
  };
  const words = (input: unknown) => {
    if (!Array.isArray(input) || input.length > 30) throw new InvalidEdit();
    return input.map(word => safe(word, 40)).filter(Boolean);
  };
  const tags = words(p.tags);
  const keywords = words(p.keywords);
  const name = safe(p.name, 100) || tags[0] || '';
  // A safe name and tags can still identify the object if the caption was rejected.
  const caption = safe(p.caption, 600) || (tags.length && name ? [name, ...tags.filter(tag => tag !== name)].join('・') : '');
  return description({ name, tags, caption, keywords });
}

export async function photo(raw: unknown): Promise<Photo> {
  if (typeof raw !== 'string' || raw.length > maxPhotoLength) throw new InvalidEdit();
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(raw);
  if (!match) throw new InvalidEdit();
  const bytes = Buffer.from(match[2]!, 'base64');
  check(bytes.toString('base64') === match[2]);
  try {
    const image = sharp(bytes, { limitInputPixels: 40000000, failOn: 'error', pages: 1 });
    check((await image.metadata()).format === match[1]);
    const data = (await image.rotate().resize(2560, 2560, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#fff' }).jpeg({ quality: 90 }).toBuffer()).toString('base64');
    check(data.length <= maxPhotoLength);
    return { id: randomUUID(), hash: digest(data), data };
  } catch { throw new InvalidEdit(); }
}

// Keep large bytes out of list, search and audit rows. One transaction publishes all chunks.
export function chunks(image: Photo, prefix = photoKey(image.id), ttl?: number): Write[] {
  const parts = image.data.match(/.{1,320000}/g)!;
  return parts.map((value, index) => ({ key: prefix + String(index).padStart(3, '0'), value, ...(ttl ? { ttl } : {}) }));
}
export async function bytes(store: BotStore, prefix: string) {
  const rows = await store.query<string>(prefix, { limit: 12 });
  const data = rows.map(row => row.value).join('');
  check(data && data.length <= maxPhotoLength);
  return data;
}
export async function imageData(store: BotStore, id: string, full: boolean) {
  const data = await bytes(store, photoKey(id));
  if (full) return 'data:image/jpeg;base64,' + data;
  const thumb = await sharp(Buffer.from(data, 'base64')).resize(320, 320, { fit: 'inside', withoutEnlargement: true }).jpeg().toBuffer();
  return 'data:image/jpeg;base64,' + thumb.toString('base64');
}
