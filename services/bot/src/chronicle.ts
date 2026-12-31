import { randomUUID } from 'node:crypto';
import { reflection, sensitive } from '@gaasify/contracts/chronicle';
import type { ChronicleText } from '@gaasify/contracts/chronicle';
import type { BotNotifier, BotStore, Condition, RecordValue, ReflectionAI, TextMirror, Write } from '@gaasify/ports/bot';
import { DeliveryError } from '@gaasify/ports';
import type { BotConfig } from '@gaasify/contracts/bot';
import { offset } from './defense.js';
import type { MailBot } from './core.js';
import { readItems, relatedNotes, memoryPrefix, maxMemoryLength } from '../../theia/src/memory.js';
import type { MemoryData, MemoryRow, MemoryItem } from '../../theia/src/memory.js';

export const settingsKey = 'CHRONICLE#SETTINGS';
export const entryPrefix = 'CHRONICLE#ENTRY#';
const jobs = 'CHRONICLE#JOB#';
export const entryKey = (id: string) => entryPrefix + id;
export const jobKey = (id: string) => jobs + id;
export const defaults = { discord: true, slack: true, delayNight: true, digest: null };
export type Settings = Omit<typeof defaults, 'digest'> & { digest: string | null };
export type Channel = 'discord' | 'slack';
export const channels = ['discord', 'slack'] as const;
type Status = 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'uncertain';
type Task = { state: Status; until?: number };
export interface Journal extends ChronicleText {
  id: string;
  createdAt: number;
  reflection: string | null;
  generation: Task;
  discord: Task;
  slack: Task;
  notificationEpoch: number;
}
export function audit(at: number, id: string, action: string, result: string): Write {
  return { key: 'CHRONICLE#AUDIT#' + at + '#' + randomUUID(), value: { at, id, action, result } };
}
export type StoredEntry = Journal | { deleted: true };

export async function listEntries(store: BotStore, limit?: number) {
  const found: RecordValue<Journal>[] = [];
  let to = entryPrefix + '\uffff';
  do {
    const rows = await store.query<StoredEntry>(entryPrefix, { descending: true, to, ...(limit ? { limit: limit - found.length } : {}) });
    for (const row of rows) {
      if (!('deleted' in row.value)) found.push({ ...row, value: row.value });
    }
    if (!limit || rows.length === 0 || found.length === limit) break;
    to = rows.at(-1)!.key.slice(0, -1);
  } while (true);
  return found;
}

export function publicEntry(entry: Journal) {
  const { id, createdAt, title, summary, reflection, tags } = entry;
  return { id, createdAt, title, summary, reflection, tags };
}
export function display(row: RecordValue<Journal>, owner: boolean) {
  const entry = row.value;
  return { ...publicEntry(entry), links: entry.links, ...(owner ? {
    version: row.revision, generation: entry.generation.state, discord: entry.discord.state,
    slack: entry.slack.state,
  } : {}) };
}

export function queue(entry: Journal) {
  const active = [entry.generation, entry.discord, entry.slack].some(t => t.state === 'pending' || t.state === 'running');
  return active ? { key: jobKey(entry.id), value: { id: entry.id } } : undefined;
}
export function morning(at: number, config: BotConfig) {
  const zone = offset(config.defense);
  const local = at + zone;
  const midnight = Math.floor(local / 86400000) * 86400000;
  const hour = (local - midnight) / 3600000;
  if (hour >= 9 && hour < 21) return at;
  return midnight + (hour < 9 ? 9 : 33) * 3600000 - zone;
}

export function messages(entry: Journal) {
  const header = '日誌:' + entry.title;
  const footer = [entry.reflection, ...entry.links, entry.tags.map(tag => '#' + tag).join(' ')].filter(Boolean).join('\n');
  // Both transports cap a message at 1900 UTF-16 units. Keep the whole entry in Theia.
  const available = 1900 - header.length - footer.length - 2;
  const text = entry.summary.length <= available ? entry.summary :
    entry.summary.slice(0, available - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
  return [header, text, footer].filter(Boolean).join('\n');
}

const sharedKey = 'THEIACHAT#SHARED';
export function journalNote(entry: Journal, config: BotConfig) {
  const date = new Date(entry.createdAt + offset(config.defense)).toISOString().slice(0, 10);
  const id = 'chronicle-' + entry.id;
  const text = Array.from(date + ' 日誌: ' + entry.title + '。' + entry.summary.replace(/\s+/g, ' '));
  const value: MemoryItem = { id, kind: 'profile', manual: false, updatedAt: entry.createdAt,
    text: text.length > maxMemoryLength ? text.slice(0, maxMemoryLength - 1).join('') + '…' : text.join('') };
  return { key: memoryPrefix(sharedKey) + id, value };
}

async function context(store: BotStore, entry: Journal) {
  const key = sharedKey;
  const [meta, rows] = await Promise.all([store.get<MemoryData>(key), store.query<MemoryRow>(memoryPrefix(key))]);
  if ((await store.get(key))?.revision !== meta?.revision) return [];
  const items = readItems(key, meta?.value, rows).items.filter(item => item.id !== 'chronicle-' + entry.id && !sensitive(item.text));
  return relatedNotes(items, entry.title + '\n' + entry.summary);
}

type Sender = { discord: BotNotifier; slack: TextMirror | undefined };
type Action = Channel | 'generation';
type Processing = { row: RecordValue<Journal>; config: RecordValue<BotConfig>; settings: RecordValue<Settings> | null };

async function next(bot: MailBot, id: string): Promise<Processing | undefined> {
  const [row, config, settings] = await Promise.all([
    bot.store.get<StoredEntry>(entryKey(id)), bot.configRecord(), bot.store.get<Settings>(settingsKey),
  ]);
  if (row && !('deleted' in row.value)) return { row: { ...row, value: row.value }, config, settings };
}

async function transition(bot: MailBot, current: Processing, action: Action, state: Status, comment?: string) {
  const { row, config, settings } = current;
  const at = bot.clock.now();
  const task: Task = state === 'running' ? { state, until: at + 180000 } : { state };
  const value = { ...row.value, [action]: task, ...(comment ? { reflection: comment } : {}) };
  const job = await bot.store.get(jobKey(value.id));
  if (!job) return false;
  const conditions: Condition[] = [row, config, { key: settingsKey, revision: settings?.revision ?? null }, job];
  const writes: Write[] = [{ key: row.key, value }, audit(at, value.id, action, state)];
  const pending = queue(value);
  if (pending) writes.push(pending);
  return bot.store.commit(conditions, writes, pending ? [] : [job.key]);
}

async function generate(bot: MailBot, item: Processing, ai: ReflectionAI) {
  const { title, summary } = item.row.value;
  const input = { title, summary, memory: await context(bot.store, item.row.value) };
  return bot.evaluate(item.config.value, ai.reflectionMicros(input), () => ai.reflect(input), raw => reflection(raw, input), 1);
}

async function processEntry(bot: MailBot, id: string, ai: ReflectionAI, sender: () => Promise<Sender>) {
  for (const action of ['generation', ...channels] as const) {
    const item = await next(bot, id);
    if (!item) return;
    const entry = item.row.value;
    const task = entry[action];
    const now = bot.clock.now();
    if (task.state === 'running') {
      if (task.until! > now) return;
      // A crashed sender may have reached the destination. Never replay it automatically.
      if (!await transition(bot, item, action, action === 'generation' ? 'failed' : 'uncertain')) return;
      continue;
    }
    if (task.state !== 'pending') continue;
    const config = item.config.value;
    const settings = item.settings?.value ?? defaults;
    if (action !== 'generation') {
      if (!settings[action] || !config.notificationsEnabled || entry.notificationEpoch !== config.notificationEpoch) {
        if (!await transition(bot, item, action, 'skipped')) return;
        continue;
      }
      if (settings.delayNight && morning(now, config) > now) return;
    }
    if (!await transition(bot, item, action, 'running')) return;
    const claimed = await next(bot, id);
    if (!claimed || claimed.row.revision !== item.row.revision + 1) return;
    let result: Status = 'failed';
    let comment: string | undefined;
    if (action === 'generation') {
      try {
        comment = await generate(bot, claimed, ai) ?? undefined;
        if (comment) result = 'done';
      } catch { /* The original journal remains available, including for manual regeneration. */ }
    } else {
      const transport = await sender().catch(() => undefined);
      if (transport && (action === 'discord' || transport.slack)) {
        try {
          const content = messages(entry);
          if (action === 'discord') await transport.discord.send('chronicle:' + id, content);
          else await transport.slack!.send(content);
          result = 'done';
        } catch (error) {
          result = error instanceof DeliveryError && (error.rejected || error.retryable) ? 'failed' : 'uncertain';
        }
      }
    }
    // The owner's settings may have changed while an external request was in flight.
    const current = await next(bot, id);
    if (!current || current.row.revision !== claimed.row.revision ||
        !await transition(bot, current, action, result, comment)) return;
  }
}

export async function deliverChronicles(bot: MailBot, ai: ReflectionAI, sender: () => Promise<Sender>) {
  const pending = await bot.store.query<{ id: string }>(jobs, {});
  if (!pending.length) return;
  const [settings, config] = await Promise.all([bot.store.get<Settings>(settingsKey), bot.config()]);
  const now = bot.clock.now();
  const night = (settings?.value ?? defaults).delayNight && morning(now, config) > now;
  let count = 0;
  for (const job of pending) {
    if (count === 5) break;
    const entry = await bot.store.get<StoredEntry>(entryKey(job.value.id));
    if (!entry || 'deleted' in entry.value) {
      await bot.store.commit([job], [], [job.key]);
      continue;
    }
    const journal = entry.value;
    if (night && journal.generation.state !== 'pending' &&
        !channels.some(c => journal[c].state === 'running')) continue;
    count++;
    await processEntry(bot, job.value.id, ai, sender);
  }
}
