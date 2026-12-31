import { parseRecordSummaries } from '@gaasify/contracts/bot';
import type { BotStore, RecordSummaryAI, RecordValue, SummaryInput } from '@gaasify/ports/bot';
import type { MailBot } from './core.js';
import type { DefenseCase, LateExplanation } from './defense.js';

const progressKey = 'SUMMARYSCAN';
const prefix = 'SUMMARYJOB#';
const batchSize = 10;
interface Progress { scanned: boolean; leaseUntil: number; failures: number }
interface Meal { state: string; message: string; summary?: string }
type Source = Meal | DefenseCase | LateExplanation;

function input(row: RecordValue<Source>): SummaryInput | undefined {
  const value = row.value;
  if (value.summary) return;
  if ('message' in value) {
    if (value.state === 'done' && value.message?.trim()) return { kind: 'meal', message: value.message };
    return;
  }
  if (row.key.startsWith('CASE#') && (!('sourceKey' in value) || !value.sourceKey?.startsWith('SPEND#') || value.state === 'reviewing')) return;
  if (value.explanation?.trim()) return { kind: 'spend', message: value.explanation };
}

async function historical(store: BotStore) {
  const [meals, cases, late] = await Promise.all([
    store.query<Meal>('MEAL#'), store.query<DefenseCase>('CASE#'), store.query<LateExplanation>('LATE#'),
  ]);
  const linked = new Set(cases.filter(row => row.value.sourceKey?.startsWith('SPEND#')).map(row => row.value.id));
  return [...meals, ...cases, ...late.filter(row => linked.has(row.key.slice(5)))];
}

// Only the first pass scans old records. Subsequent submissions enqueue a key, never a copy of the explanation.
export async function summarizeRecords(bot: MailBot, ai: RecordSummaryAI) {
  const { store } = bot;
  const config = await bot.configRecord();
  if (!config.value.aiEnabled || !config.value.monitoringEnabled) return;
  const now = bot.clock.now();
  const previous = await store.get<Progress>(progressKey);
  const progress = previous?.value ?? { scanned: false, leaseUntil: 0, failures: 0 };
  if (progress.leaseUntil > now) return;
  const jobs = (await store.query(prefix)).slice(0, batchSize);
  if (progress.scanned && !jobs.length) return;
  const queued = await Promise.all(jobs.map(job => store.get<Source>(job.key.slice(prefix.length))));
  const rows = new Map<string, RecordValue<Source>>();
  for (const row of queued) if (row) rows.set(row.key, row);
  if (!progress.scanned) {
    for (const row of await historical(store)) if (!rows.has(row.key)) rows.set(row.key, row);
  }
  const candidates = [...rows.values()].filter(row => input(row));
  const batch = candidates.slice(0, batchSize);
  const messages = batch.map(row => input(row)!);
  const lock = { key: progressKey, revision: previous?.revision ?? null };
  const guard = { key: config.key, revision: config.revision };
  const finished = { scanned: candidates.length <= batchSize, leaseUntil: 0, failures: 0 };
  const jobChecks = jobs.map(({ key, revision }) => ({ key, revision }));
  const deletes = jobs.map(job => job.key);
  if (!batch.length) {
    await store.commit([guard, lock, ...jobChecks], [{ key: progressKey, value: finished }], deletes);
    return;
  }
  const claimed = { ...progress, leaseUntil: now + 180000 };
  if (!await store.commit([guard, lock], [{ key: progressKey, value: claimed }])) return;
  const lease = { key: progressKey, revision: (lock.revision ?? 0) + 1 };
  let summaries: string[] | null | undefined;
  try {
    summaries = await bot.evaluate(config.value, ai.summaryMicros(messages), () => ai.summarizeRecords(messages),
      raw => parseRecordSummaries(raw, messages.length));
  } catch { /* Provider errors must not expose the source text. */ }
  if (!summaries) {
    const failures = progress.failures + (summaries === null ? 0 : 1);
    const retry = { ...progress, failures: failures % 3, leaseUntil: now + (failures >= 3 ? 86400000 : 3600000) };
    await store.commit([guard, lease], [{ key: progressKey, value: retry }]);
    return;
  }
  const checks = batch.map(({ key, revision }) => ({ key, revision }));
  const writes = batch.map((row, index) => ({ key: row.key, value: { ...row.value, summary: summaries![index] } }));
  await store.commit([guard, lease, ...jobChecks, ...checks], [...writes, { key: progressKey, value: finished }], deletes);
}
