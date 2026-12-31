import type { BotStore, ClassificationReply, Condition, RecordValue } from '@gaasify/ports/bot';
import { RemoteFailure } from '@gaasify/adapters/bot';
import { MailBot } from '../../bot/src/core.js';
import { aiKey, generatedDescription, imageData, itemKey } from './registry-data.js';
import type { Thing } from './registry-data.js';
import { finishErasure } from './registry.js';

type Describe = (image: string) => Promise<ClassificationReply>;
const guard = ({ key, revision }: RecordValue<unknown>): Condition => ({ key, revision });

async function processOne(store: BotStore, job: RecordValue<string>, describe: Describe, now: () => number) {
  const bot = new MailBot(store, { now });
  const [config, enabled, item] = await Promise.all([bot.configRecord(), store.get<boolean>(aiKey), store.get<Thing>(itemKey(job.value))]);
  if (!enabled?.value || !config.value.aiEnabled || !config.value.monitoringEnabled || !item || item.value.state !== 'queued') return;
  const working: Thing = { ...item.value, state: 'processing', startedAt: now() };
  delete working.failure;
  const checks = [guard(config), guard(enabled), guard(item), guard(job)];
  // Theia can conditionally update the owner's ledger, but cannot delete ledger rows.
  if (!await store.commit(checks, [{ key: item.key, value: working }, { key: job.key, value: null }])) return;
  const claimed = { key: item.key, revision: item.revision + 1 };
  let next: Thing = { ...working, state: 'failed', failure: 'photo' };
  try {
    const image = await imageData(store, working.photos[0]!, true);
    next.failure = 'budget';
    // Charge the existing monthly budget once, including a conservative high-detail image allowance.
    const result = await bot.evaluate(config.value, 10000, async () => {
      if (!await store.commit([guard(enabled), guard(config), claimed], [])) throw new Error('Cancelled');
      next.failure = 'provider';
      const reply = await describe(image);
      if (reply.refused) next.failure = 'refused';
      else if (reply.incompleteOutput) next.failure = 'incomplete';
      return reply;
    }, raw => {
      next.failure = 'invalid_metadata';
      const value = generatedDescription(raw);
      return value.name && value.caption && value.tags.length ? value : undefined;
    }, 1);
    if (result) next = { ...working, ...result, state: 'ready' };
  } catch (error) {
    // Never record the response or exception text, which can contain sensitive data.
    if (error instanceof RemoteFailure) next.failure = error.status === 429 ? 'rate_limited' : 'provider';
    if (error instanceof Error && error.name === 'TimeoutError') next.failure = 'timeout';
  }
  if (await store.commit([claimed], [{ key: item.key, value: next }])) return;
  // A concurrent flag change or move can advance the record without editing its description.
  const latest = await store.get<Thing>(item.key);
  if (latest?.value.state !== 'processing' || latest.value.startedAt !== working.startedAt) return;
  const details = { name: next.name, caption: next.caption, tags: next.tags, keywords: next.keywords };
  await store.commit([guard(latest)], [{ key: latest.key, value: { ...latest.value, ...details, state: next.state,
    ...(next.failure ? { failure: next.failure } : {}) } }]);
}

export async function processCaptions(store: BotStore, describe: Describe, now = Date.now) {
  const erasures = await store.query('CAPTION#ERASE#', { keysOnly: true });
  for (const row of erasures) await finishErasure(store, row.key.slice('CAPTION#ERASE#'.length));
  if (!(await store.get<boolean>(aiKey))?.value) return;
  const jobs = (await store.query<string | null>('CAPTION#'))
    .filter((row): row is RecordValue<string> => typeof row.value === 'string');
  if (!jobs.length) return;
  const config = await new MailBot(store, { now }).configRecord();
  if (!config.value.aiEnabled || !config.value.monitoringEnabled) return;
  const batch = jobs.slice(0, 4);
  await Promise.all(batch.map(job => processOne(store, job, describe, now)));
  if (jobs.length > batch.length && !(await store.get<string | null>(batch[0]!.key))?.value) {
    // Enabling AI after a bulk upload can leave more work than fits in one invocation.
    const wake = await store.get('REGISTRYWAKE');
    await store.commit([{ key: 'REGISTRYWAKE', revision: wake?.revision ?? null }], [{ key: 'REGISTRYWAKE', value: now() }]);
  }
}
