import type { MailReceipt, RecordValue } from '@gaasify/ports/bot';
import { MailBot, opaque } from '../../bot/src/core.js';
import { isActive } from '../../bot/src/defense.js';
import type { DefenseCase } from '../../bot/src/defense.js';
import { Conflict } from './history.js';
import type { Records } from './history.js';

export async function defenseCases(records: Records, now: number) {
  const { store } = records;
  const bot = new MailBot(store, { now: () => now });
  const { revision, value: config } = await bot.configRecord();
  const [cases, late] = await Promise.all([store.query<DefenseCase>('CASE#'), store.query('LATE#')]);
  const used = new Set(late.map(item => item.key.slice(5)));
  const publicCases = [];
  const eligible = new Map<string, RecordValue<DefenseCase>>();
  for (const row of cases) {
    const item = row.value;
    if (!isActive(item, config) || item.explanation || used.has(item.id) || item.openedAt > now) continue;
    const expired = item.deadline <= now;
    if (item.state !== 'open' && !(expired && ['held', 'closed'].includes(item.state))) continue;
    if (item.sourceKey && (await store.get<{ excluded: string | null }>('THEIA#' + opaque(item.sourceKey)))?.value.excluded) continue;
    const category = item.meal || config.notificationFields.includes('category') ? item.category : 'spend';
    const currency = item.foreignAmount?.currency ?? 'JPY';
    const amount = item.foreignAmount ? item.foreignAmount.minorUnits / (currency === 'KRW' ? 1 : 100) : item.amountJPY;
    const show = !item.meal && config.notificationFields.includes('amountJPY');
    const mailId = item.sourceKey?.split('#')[2];
    let restaurant: string | undefined;
    if (category === 'delivery' && mailId && /^[a-f0-9]{64}$/.test(mailId)) {
      const receipt = await store.get<MailReceipt>('MAIL#' + mailId);
      const names = new Set(receipt?.value.matches?.filter(m => m.category === 'delivery').map(m => m.restaurant).filter(Boolean));
      if (names.size === 1) restaurant = [...names][0];
    }
    eligible.set(item.id, row);
    publicCases.push({ caseId: item.id, category, deadline: item.deadline, status: expired ? 'late' : 'open',
      ...(restaurant ? { restaurant } : {}), ...(show ? { amount, currency: amount === null ? null : currency } : {}) });
  }
  if ((await store.get('CONFIG'))?.revision !== revision) throw new Conflict();
  return { revision, eligible, cases: publicCases.sort((a, b) => a.deadline - b.deadline || a.caseId.localeCompare(b.caseId)) };
}
