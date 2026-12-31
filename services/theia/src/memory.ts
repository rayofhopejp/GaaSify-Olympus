import { createHash, randomUUID } from 'node:crypto';
import type { ChatReply } from '@gaasify/contracts/bot';
import type { Condition, RecordValue, Write } from '@gaasify/ports/bot';

export interface MemoryItem {
  id: string;
  kind: 'profile' | 'summary';
  text: string;
  updatedAt: number;
  manual: boolean;
}
export type MemoryRow = MemoryItem | { deleted: true };
export interface MemoryData {
  profile?: string;
  summary?: string;
  pending?: MemoryItem[];
}
export const memoryPrefix = (key: string) => 'THEIAMEM#' + (key === 'THEIACHAT' ? 'personal' : 'shared') + '#';
export const maxMemoryLength = 160;
const maxContextLength = 900;
const maxContextItems = 12;

function memoryText(summary: string) {
  // Keep independent personal notes even if the model also returned a redundant statistic.
  return summary.split(/[\n。]+/).map(line => line.trim()).filter(line => line &&
    !/(?:\d[\d,.]*\s*(?:円|ドル|点|回|件|kcal|kg|METs|%|％|食)|合計|平均|設定値|目標カロリー|目標kcal|予算上限|裁定結果|https?:\/\/|@)/i.test(line.normalize('NFKC'))
  ).map(line => line.includes('誕生日') ? birthday(line) : line).filter(Boolean).join('\n');
}
function birthday(text: string) {
  const date = text.normalize('NFKC').match(/(?:\d{4}[年/-])?(\d{1,2})[月/-](\d{1,2})日?(?!\d)/);
  if (!date) return '';
  const month = Number(date[1]);
  const day = Number(date[2]);
  const check = new Date(Date.UTC(2000, month - 1, day));
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return '';
  return month + '/' + day + 'が誕生日';
}
function datedNotes(text: string, now: string) {
  const date = new Date(now.slice(0, 10) + 'T00:00:00Z');
  const month = date.getUTCFullYear() + '年' + (date.getUTCMonth() + 1) + '月';
  const day = (offset: number) => {
    const d = new Date(date.getTime() + offset * 86400000);
    return d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日';
  };
  return memoryText(text).split('\n').filter(line => !line.includes('誕生日')).map(line => line
    .replace(/^(\d{4}年\d{1,2}月(?:ごろ)?に)最近/, '$1')
    .replace(/^(?:最近|この間|先日|こないだ)(?:、|は|に)?/, month + 'ごろに')
    .replace(/^今日(?:、|は|に)?/, day(0) + 'に')
    .replace(/^昨日(?:、|は|に)?/, day(-1) + 'に')
    .replace(/^明日(?:、|は|に)?/, day(1) + 'に')
    .replace(/^今月(?:、|は|に)?/, month + 'に')).join('\n');
}
function item(kind: MemoryItem['kind'], text: string, updatedAt: number, manual: boolean): MemoryItem {
  return { id: randomUUID(), kind, text, updatedAt, manual };
}

export function readItems(key: string, data: MemoryData | undefined, stored: RecordValue<MemoryRow>[]) {
  const rows = stored.filter((row): row is RecordValue<MemoryItem> => !('deleted' in row.value));
  const pending = [...(data?.pending ?? [])];
  // Old rows have no creation dates. Preserve their order and give each line a stable ID.
  for (const kind of ['profile', 'summary'] as const) {
    const lines = (data?.[kind] ?? '').split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const text = line.trim();
      if (!text) continue;
      const id = createHash('sha256').update(JSON.stringify([key, kind, index, text])).digest('hex');
      pending.push({ id, kind, text, updatedAt: -index, manual: kind === 'profile' });
    }
  }
  const items = [...rows.map(r => r.value), ...pending].sort((a, b) => b.updatedAt - a.updatedAt);
  return { items, rows: stored };
}

export function texts(items: MemoryItem[], kind: MemoryItem['kind']) {
  return items.filter(note => note.kind === kind).map(note => note.text).join('\n');
}

// Japanese text often has no spaces. Match overlapping character pairs and prefer rare matches.
function pairs(text: string) {
  const chars = Array.from(text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, ''));
  const result = new Set<string>();
  for (let i = 1; i < chars.length; i++) result.add(chars[i - 1]! + chars[i]!);
  return result;
}

export function relatedNotes(items: MemoryItem[], question: string) {
  const terms = pairs(question);
  return items.map(note => ({ note, overlap: [...pairs(note.text)].filter(pair => terms.has(pair)).length }))
    .filter(item => item.overlap >= 2)
    .sort((a, b) => b.overlap - a.overlap)
    .slice(0, 3).map(item => Array.from(item.note.text).slice(0, maxMemoryLength).join(''));
}

export function recall(items: MemoryItem[], question: string, recent: { question: string }[], shared: MemoryItem[] = []) {
  const current = pairs(question);
  const previous = pairs(recent.at(-1)?.question ?? '');
  const frequency = new Map<string, number>();
  const ranked = [...items, ...shared].map(note => {
    const matches = [...pairs(note.text)].filter(pair => current.has(pair) || previous.has(pair));
    for (const pair of matches) frequency.set(pair, (frequency.get(pair) ?? 0) + 1);
    return { note, matches };
  });
  const score = (matches: string[]) => matches.reduce((total, pair) =>
    total + (current.has(pair) ? 1 : 0.3) / Math.sqrt(frequency.get(pair)!), 0);
  const chosen = new Set<MemoryItem>();
  let remaining = maxContextLength;
  function include(note: MemoryItem) {
    const length = Array.from(note.text).length + 1;
    if (!chosen.has(note) && length <= remaining && chosen.size < maxContextItems) {
      chosen.add(note);
      remaining -= length;
    }
  }
  const sharedSet = new Set(shared);
  const ordered = ranked.sort((a, b) => score(b.matches) - score(a.matches));
  // Reserve room for one relevant shared note even with a full personal history.
  const firstShared = ordered.find(({ note, matches }) => sharedSet.has(note) && matches.length);
  if (firstShared) include(firstShared.note);
  for (const note of items.filter(n => n.kind === 'summary').slice(0, 2)) include(note);
  for (const note of items.filter(n => n.kind === 'profile').slice(0, 2)) include(note);
  for (const { note, matches } of ordered) {
    if (matches.length || !sharedSet.has(note)) include(note);
  }
  const selected = items.filter(note => chosen.has(note));
  return { profile: texts(selected, 'profile'), summary: texts(selected, 'summary'),
    sharedNotes: shared.filter(note => chosen.has(note)).map(note => note.text),
    topics: selected.filter(note => note.kind === 'summary') };
}

export function remember(items: MemoryItem[], topics: MemoryItem[], reply: ChatReply, question: string, now: string, at: number) {
  const forget = new Set(reply.forget.map(number => topics[number - 1]?.id));
  const retained = items.filter(note => note.manual || !forget.has(note.id));
  const seen = new Set(retained.map(note => note.text.normalize('NFKC')));
  const additions: MemoryItem[] = [];
  const timestamp = Math.max(at, (items[0]?.updatedAt ?? 0) + 1);
  const birth = question.includes('誕生日') ? birthday(question) : '';
  for (const kind of ['profile', 'summary'] as const) {
    const lines = kind === 'profile' ? [...memoryText(reply.profile).split('\n').filter(s => !s.includes('誕生日')), birth] :
      datedNotes(reply.summary, now).split('\n');
    for (const text of lines) {
      const normalized = text.normalize('NFKC');
      if (!text || seen.has(normalized) || Array.from(text).length > maxMemoryLength || additions.length >= 12) continue;
      additions.push(item(kind, text, timestamp, false));
      seen.add(normalized);
    }
  }
  return [...additions, ...retained];
}

export function changeItems(items: MemoryItem[], input: Record<string, unknown>, at: number) {
  const { action, id, text, kind } = input;
  const timestamp = Math.max(at, (items[0]?.updatedAt ?? 0) + 1);
  if (action === 'delete' && Object.keys(input).length === 3 && items.some(n => n.id === id)) {
    return items.filter(n => n.id !== id);
  }
  if (typeof text !== 'string' || !text.trim() || /[\r\n]/.test(text) || Array.from(text).length > maxMemoryLength) return;
  const clean = text.trim();
  if (items.some(n => n.id !== id && n.text.normalize('NFKC') === clean.normalize('NFKC'))) return;
  if (action === 'add' && id === undefined && Object.keys(input).length === 4 && (kind === 'profile' || kind === 'summary')) {
    return [item(kind, clean, timestamp, true), ...items];
  }
  const existing = items.find(n => n.id === id);
  if (action === 'edit' && kind === undefined && Object.keys(input).length === 4 && existing) {
    return [{ ...existing, text: clean, manual: true, updatedAt: timestamp }, ...items.filter(n => n.id !== id)];
  }
}

// The metadata CAS guards all item changes. Batch old lines into spare transaction slots.
export function memoryChanges(key: string, rows: RecordValue<MemoryRow>[], items: MemoryItem[]) {
  const previous = new Map(rows.map(row => [row.key, row]));
  const conditions: Condition[] = [];
  const writes: Write[] = [];
  const pending: MemoryItem[] = [];
  const keep = new Set(items.map(note => note.id));
  for (const row of rows) {
    if (!('deleted' in row.value) && !keep.has(row.value.id)) {
      conditions.push({ key: row.key, revision: row.revision });
      // Theia may overwrite owner records but cannot issue DeleteItem on this table.
      writes.push({ key: row.key, value: { deleted: true } });
    }
  }
  for (const note of items) {
    const itemKey = memoryPrefix(key) + note.id;
    const row = previous.get(itemKey);
    if (row?.value === note) continue;
    if (!row && writes.length >= 98) {
      pending.push(note);
      continue;
    }
    conditions.push({ key: itemKey, revision: row?.revision ?? null });
    writes.push({ key: itemKey, value: note });
  }
  return { conditions, writes, pending };
}
