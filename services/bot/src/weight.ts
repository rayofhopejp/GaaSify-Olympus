import { createHash } from 'node:crypto';
import type { BotCommand, BotStore, WeightAI, WeightRecord, Write } from '@gaasify/ports/bot';
import type { MailBot } from './core.js';
import { offset } from './defense.js';
import type { BotConfig } from '@gaasify/contracts/bot';
import type { Measurement } from './measurements.js';
import { markActivity, measurements as readMeasurements } from './measurements.js';
import { occurrence } from './occurrence.js';

type Submission = Extract<BotCommand, { action: 'weigh-in' }>;
const hash = (id: string) => createHash('sha256').update(id).digest('hex');

async function measurements(store: BotStore, at: number) {
  const items = await readMeasurements(store, 'weight', at);
  const date = (item: Measurement) => item.occurredAt ?? item.recordedAt;
  return items.filter((item): item is Measurement & { value: number } => item.value !== null)
    .sort((a, b) => date(b) - date(a) || b.recordedAt - a.recordedAt);
}

export async function measuredWeight(store: BotStore, at: number) {
  const [latest] = await measurements(store, at);
  return latest ? latest.value / 100 : undefined;
}

export async function latestWeight(store: BotStore, at: number, fallback: number): Promise<number> {
  return await measuredWeight(store, at) ?? fallback;
}

export interface WeightDay {
  date: string;
  last: string | null;
  score: number;
  message: string;
  remind: boolean;
}

export async function weightDay(store: BotStore, config: BotConfig, date: string, now: number): Promise<WeightDay> {
  const zone = offset(config.defense);
  const local = (at: number) => new Date(at + zone).toISOString().slice(0, 10);
  const [items, days] = await Promise.all([measurements(store, now), store.query<WeightDay>('WEIGHTDAY#')]);
  const measuredOn = (item: Measurement) => local(item.occurredAt ?? item.recordedAt);
  const latest = items.find(item => measuredOn(item) <= date);
  const last = latest ? measuredOn(latest) : null;
  if (latest && last === date) {
    return { date, last, score: 0, message: `体重：測定済み（${latest.value / 100} kg）`, remind: false };
  }
  // Start counting at the first daily check when there is no measurement history.
  const first = days.reduce((oldest, row) => row.value.date < oldest ? row.value.date : oldest, date);
  const missing = (Date.parse(date) - Date.parse(last ?? first)) / 86400000 + (last ? 0 : 1);
  const sustained = missing === 10;
  const remind = !items.some(item => measuredOn(item) === local(now));
  const reminder = remind ? '今日は体重を測りたいなら、無理のない時に奉告してくれ。' : '今日は奉告を受け取ったぞ！';
  const message = `前日の体重報告がない。 ${reminder}` + (sustained ? `\n体重の未報告が${missing}日続いた。通知が負担なら設定を見直そう。` : '');
  return { date, last, score: 0, message, remind };
}

export function kgValue(kg: number): number | undefined {
  const value = Math.round(kg * 100);
  if (kg >= 1 && kg <= 500 && value / 100 === kg) return value;
}

function parseImage(raw: unknown): number | null | undefined {
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== 1 || !('kg' in raw)) return;
  return raw.kg === null ? null : typeof raw.kg === 'number' ? kgValue(raw.kg) : undefined;
}

export async function recordWeight(bot: MailBot, command: Submission, ai: WeightAI, load: (urls: string[]) => Promise<string[]>) {
  const { store } = bot;
  const key = 'WEIGHT#' + hash(command.messageId);
  const { value: config, revision } = await bot.configRecord();
  const { submittedAt } = command;
  if (!config.monitoringEnabled || submittedAt < config.monitoringSince || submittedAt <= (config.clearedAt ?? -1)) {
    return '体重記録は停止中だ。観測設定を確認してね。';
  }
  const lines = command.text.normalize('NFKC').split(/\r?\n/);
  const dates = lines.filter(line => /^体重日時\s*:/.test(line.trim()));
  const occurredAt = dates.length ? occurrence(dates[0]!.slice(dates[0]!.indexOf(':') + 1), config.defense, submittedAt) : submittedAt;
  if (dates.length > 1 || occurredAt === undefined) return '体重日時は「体重日時: 2026-12-28 07:30」の形式で指定してね。';
  const text = lines.filter(line => !dates.includes(line)).join(' ').trim();
  const matches = [...text.matchAll(/(?<![\d.,+\-])(\d+(?:\.\d+)?)\s*(?:kg|キロ(?:グラム)?)(?![a-z])/gi)];
  const plain = /^(?:体重\s*[:=]?\s*)?(\d+(?:\.\d+)?)$/.exec(text);
  const kg = matches.length === 1 ? matches[0]![1] : plain?.[1];
  let value = kg ? kgValue(Number(kg)) : undefined;
  if (matches.length > 1 || (kg && !value) || (!kg && !command.images.length)) {
    return '体重を1つだけ、1〜500 kgの小数第2位までで書いてね。例: 72.4 kg';
  }
  if (await store.get(key)) return 'この投稿は既に受け付けた。';
  const lock = { key: 'CONFIG', revision };
  if (!value) {
    if (!config.aiEnabled) return '画像の読み取りにはAI判定が必要だ。体重を数字で書いてね。';
    if (!await store.commit([lock, { key, revision: null }], [{ key, value: { submittedAt, state: 'pending' } }])) {
      return 'この投稿は既に受け付けたか、設定が変更された。';
    }
    try {
      const images = await load(command.images);
      if (images.length === command.images.length) {
        value = await bot.evaluate(config, ai.weightMicros(images), () => ai.readWeight(images), parseImage) ?? undefined;
      }
    } catch { /* Never store the image or provider error. */ }
    if (!value) {
      await store.commit([{ key, revision: 1 }], [{ key, value: { submittedAt, state: 'failed' } }]);
      return '体重を読み取れなかった。新しい投稿に「72.4 kg」のように数字で書いてね。';
    }
  }
  const record: WeightRecord = { submittedAt, occurredAt, value };
  const conditions = [lock, { key, revision: kg ? null : 1 }];
  const writes: Write[] = [{ key, value: record }];
  await markActivity(store, bot.clock.now(), conditions, writes);
  const saved = await store.commit(conditions, writes);
  if (!saved) return '保存できなかった。Theiaで確認し、必要なら新しい投稿で試してね。';
  return `体重 ${value / 100} kg を記録したぞ。Theiaの「体重」で確認・訂正できる。`;
}
