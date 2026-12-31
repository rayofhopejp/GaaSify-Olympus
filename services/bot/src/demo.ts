import { FakeClock } from '@gaasify/adapters';
import { MemoryBotStore } from '@gaasify/adapters/bot';
import type { MailClassifier, MailSource, ClassifierInput, BotNotifier } from '@gaasify/ports/bot';
import { MailBot } from './core.js';
const clock = new FakeClock(Date.parse('2026-12-27T03:00:00Z'));
const store = new MemoryBotStore(clock);
const service = new MailBot(store, clock);
const source: MailSource = {
  async read(id) { return { id, from: 'sender@example.invalid', subject: id === 'demo-order' ? 'ご注文を受け付けました' : 'ニュース',
    body: id === 'demo-order' ? '店舗名：架空食堂\n注文合計: 3,000円\n住所: この行はDiscordに送らない' : '今日のお知らせです。',
    labels: ['INBOX'], receivedAt: clock.now(), incomplete: false }; },
};
const classifier: MailClassifier = {
  estimateMicros: () => 4000,
  async classify(input: ClassifierInput) { return { inputTokens: 1000, outputTokens: 100,
    result: input.body.includes('注文合計') ? { voice: 'record', verdict: 'match', reasonCode: 'matched', matches: [
      { ruleId: 'delivery', amountJPY: 3000, foreignAmount: null, restaurant: '架空食堂', evidence: '注文合計: 3,000円' }] } :
      { voice: 'silent', verdict: 'no_match', reasonCode: 'not_transaction', matches: [] } }; },
};
const notifier: BotNotifier = { async send(_id, content) { console.log(`[Mock Discord] ${content}`); } };
await service.initialize();
console.log('Local Mock only: no Gmail, Discord or OpenAI connection.');
console.log(await service.command('owner', 'owner', 'demo-enable', { action: 'ai', enabled: true }));
for (const id of ['demo-order', 'demo-newsletter']) await service.processMail(id, source, classifier);
await service.acknowledgeCommandReply('demo-enable');
await service.flush(notifier);
console.log(await service.command('owner', 'owner', 'demo-status', { action: 'status' }));
