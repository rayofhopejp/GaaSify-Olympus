import { commitEvent, judgmentEvent } from './muse-events.js';
import { createHash, randomUUID } from 'node:crypto';
import { defaultBotConfig, parseBotConfig, parseMailClassification, parseShortcutEvent, voiceLines, MAIL_MODEL, parseJudgment, isMealAddress } from '@gaasify/contracts/bot';
import type { BotConfig } from '@gaasify/contracts/bot';
import { changeDetails, describeMeal, describeRule } from './changes.js';
import { scorePortrait } from '@gaasify/contracts/expressions';
import type { Portrait } from '@gaasify/contracts/expressions';
import type { Change } from './changes.js';
import { Quests } from './quests.js';
import { Meals } from './meals.js';
import { recordWeight, latestWeight } from './weight.js';
import { Exercises } from './exercises.js';
import { identifyDuplicates, merchantHash } from './duplicates.js';
import { occurrence } from './occurrence.js';
import { showRationale, quote, deadlineAt, deadlineLabel, isActive, judgmentText, missedDeadline, restaurantName } from './defense.js';
import type { DefenseCase, LateExplanation } from './defense.js';
import { helpMessage } from './help.js';
import { formatAmount, verifiedAmount } from './amount.js';
import type { Clock } from '@gaasify/ports';
import type { Announcements } from '../../speech/src/announcements.js';
import { DeliveryError } from '@gaasify/ports';
import { TransientAIError } from '@gaasify/ports/bot';
import type { AIDiagnostics, BotStore, MailSource, MailClassifier, BotNotifier, BotNotification, MailReceipt, MailAttempt, MailHoldDiagnostics,
  Budget, BotCommand, BotAudit, ClassifierInput, ClassificationReply, SafeMatch, IncomingMail, SpendingAmount, SpendingEvent, Write, Judge, RecordValue, JudgmentInput, Condition, StoreChange, TextMirror } from '@gaasify/ports/bot';

export const opaque = (value: string) => createHash('sha256').update(value).digest('hex');
export class BotFailure extends Error { constructor(readonly code: string) { super(`Bot operation failed: ${code}`); } }
export const ABSTAIN = { voice: 'hold' as const, verdict: 'abstain' as const, reasonCode: 'insufficient_evidence' as const, matches: [] };
function notification(content: string, config: BotConfig, now: number, guard: BotNotification['guard'] = 'monitoring'): BotNotification {
  return { id: randomUUID(), content, guard, configVersion: config.version, attempts: 0,
    notificationEpoch: config.notificationEpoch,
    availableAt: now, leaseUntil: 0, leaseToken: null };
}
function safeClassification(raw: unknown, input: ClassifierInput, config: BotConfig, receivedAt: number, attempts: MailAttempt[]) {
  function reject(code: MailAttempt) {
    attempts.push(code);
    return undefined;
  }
  try {
    const result = parseMailClassification(raw);
    if (result.verdict === 'abstain') attempts.push('model_abstained');
    if (input.incomplete && result.verdict === 'no_match') {
      attempts.push('incomplete_no_match');
      return ABSTAIN;
    }
    const source = `${input.subject}\n${input.body}`;
    const ids = new Set<string>();
    const matches: SafeMatch[] = [];
    for (const match of result.matches) {
      const rule = input.rules.find(item => item.enabled && item.id === match.ruleId);
      if (!rule) return reject('unknown_rule');
      if (ids.has(rule.id)) return reject('duplicate_rule');
      if (!source.includes(match.evidence)) return reject('evidence_not_found');
      ids.add(rule.id);
      const amount = { amountJPY: match.amountJPY, ...(match.foreignAmount ? { foreignAmount: match.foreignAmount } : {}) };
      if (!verifiedAmount(match.evidence, amount)) return reject('amount_mismatch');
      const restaurant = rule.category === 'delivery' ? restaurantName(match.restaurant, source) : undefined;
      const occurredAt = match.transactionTime && source.includes(match.transactionTime)
        ? occurrence(match.transactionTime, config.defense, receivedAt) : undefined;
      const kind = match.sourceKind;
      const merchant = match.merchant && merchantHash(match.merchant);
      const confirmed = kind === 'card' ? /カード|ご利用(?:のお知らせ|通知)|card (?:use|transaction)/iu.test(source)
        : kind === 'order' && /注文|購入|order|purchase/iu.test(source);
      const identity = kind && confirmed && match.merchant && merchant &&
        source.includes(match.merchant) && !/[@\r\n]|https?:/iu.test(match.merchant)
        ? { sourceKind: kind, merchantHash: merchant } : {};
      matches.push({ ruleId: rule.id, category: rule.category, ...amount, ...identity, ...(restaurant ? { restaurant } : {}),
        ...(occurredAt !== undefined ? { occurredAt } : {}) });
    }
    return { voice: result.voice, verdict: result.verdict, reasonCode: result.reasonCode, matches };
  } catch { return reject('invalid_classification'); }
}
const scenes = {
  delivery: '出前の注文を確認したぞ。どんな願いを叶える食事だったのだ？',
  purchase: '買い物を確認したぞ。どんなことに使うのだ？',
  payment: '課金・支払いを確認したぞ。どんな願いにつながるのだ？',
  custom: 'おぬしが定めた戒律の条件に合う記録があるぞ。',
};

function spendingAmount({ amountJPY, foreignAmount }: SpendingAmount): SpendingAmount {
  return { amountJPY, ...(foreignAmount ? { foreignAmount } : {}) };
}

function spendingEvents(matches: SafeMatch[], receivedAt: number): SpendingEvent[] {
  // A single order can match multiple rules. Count each category once per SES message.
  const categories = new Set(matches.map(match => match.category));
  return [...categories].map(category => {
    const related = matches.filter(m => m.category === category);
    const amounts = new Map<string, SpendingAmount>();
    for (const match of related) {
      if (match.amountJPY === null && !match.foreignAmount) continue;
      const amount = spendingAmount(match);
      amounts.set(JSON.stringify(amount), amount);
    }
    const amount = amounts.size === 1 ? [...amounts.values()][0]! : { amountJPY: null };
    const times = new Set(related.map(m => m.occurredAt).filter(t => t !== undefined));
    const first = related[0]!;
    const identity = first.sourceKind && first.merchantHash && related.every(m => m.sourceKind === first.sourceKind &&
      m.merchantHash === first.merchantHash && m.occurredAt === first.occurredAt)
      ? { sourceKind: first.sourceKind, merchantHash: first.merchantHash } : {};
    return { schemaVersion: '2.0', receivedAt, category, count: 1, ...amount, ...identity,
      ...(times.size === 1 ? { occurredAt: [...times][0]! } : {}) };
  });
}

function renderMatch(event: SpendingEvent, matches: SafeMatch[], fields: BotConfig['notificationFields']): string {
    const restaurants = new Set(matches.map(match => match.restaurant).filter(Boolean));
    const shop = event.category === 'delivery' && fields.includes('category') && restaurants.size === 1 ?
      `\n注文先：${[...restaurants][0]}` : '';
    const scene = fields.includes('category') ? scenes[event.category] : '支出を確認したぞ。事情を聞かせてくれ。';
    if (!fields.includes('amountJPY')) return scene + shop;
    const amount = event.amountJPY === null && !event.foreignAmount ? '金額は未確認' : formatAmount(event);
    return `${scene}${shop}\n${amount}`;
}

interface MirrorNotification extends BotNotification { destination: string }
function mirrorWrite(value: BotNotification, mirror?: TextMirror): Write[] {
  if (!mirror) return [];
  const copy: MirrorNotification = { ...value, destination: mirror.destination, attempts: 0, leaseToken: null, leaseUntil: 0 };
  delete copy.speech;
  delete copy.caseId;
  delete copy.actionRequired;
  return [{ key: `SLACK#${copy.id}`, value: copy }];
}

export class MailBot {
  readonly quests = new Quests(this);
  readonly meals = new Meals(this);
  recordNotice(content: string, config: BotConfig): Write {
    const out = notification(content, config, this.clock.now());
    return { key: 'OUT#' + out.id, value: out };
  }

  questNotice(content: string, config: BotConfig, id: string, epoch: number, text: string, completion: string | null): Write {
    const out = notification(content, config, this.clock.now(), 'quest');
    out.quest = { id, epoch, completion };
    out.portrait = completion ? 'happy' : 'encourage';
    out.speech = { text, pose: out.portrait };
    return { key: 'OUT#' + out.id, value: out };
  }

  readonly exercises = new Exercises(this);
  readonly recordWeight = recordWeight.bind(null, this);
  exerciseNotice(content: string, config: BotConfig, options: { score: number; text: string } | { actionRequired: true }): Write {
    const out = notification(content, config, this.clock.now(), 'exercise');
    if ('score' in options) {
      out.portrait = scorePortrait('reward', options.score);
      out.speech = { text: options.text, pose: out.portrait === 'happy' ? 'happy' : 'encourage' };
    }
    else out.actionRequired = options.actionRequired;
    return { key: 'OUT#' + out.id, value: out };
  }
  mealNotice(content: string, config: BotConfig, options: { caseId?: string; actionRequired?: boolean; portrait?: Portrait; text?: string } = {}): Write {
    const out = notification(content, config, this.clock.now(), 'meal');
    if (options.caseId) out.caseId = options.caseId;
    if (options.actionRequired) out.actionRequired = true;
    if (options.portrait) out.portrait = options.portrait;
    if (options.text) out.speech = { text: options.text, pose: out.portrait === 'angry' ? 'review' :
      out.portrait === 'happy' ? 'happy' : out.portrait === 'encourage' ? 'encourage' : 'normal' };
    return { key: `OUT#${out.id}`, value: out };
  }
  constructor(readonly store: BotStore, readonly clock: Clock,
    private readonly recipient = 'gaasify@inbound.example.com', private readonly announcements?: Announcements) {}

  async initialize(): Promise<void> {
    if (await this.store.get('CONFIG')) return;
    await this.store.commit([{ key: 'CONFIG', revision: null }], [{ key: 'CONFIG', value: defaultBotConfig(this.clock.now()) }]);
  }
  async config(): Promise<BotConfig> {
    return (await this.configRecord()).value;
  }
  async configRecord(): Promise<RecordValue<BotConfig>> {
    const record = await this.store.get<BotConfig>('CONFIG');
    if (!record) throw new BotFailure('not_initialized');
    const config = parseBotConfig(record.value);
    if (config.clearing) throw new BotFailure('clearing');
    return { ...record, value: config };
  }

  async command(actor: string, owner: string, interactionId: string, command: BotCommand, submittedAt = this.clock.now()): Promise<string> {
    if (actor !== owner) throw new BotFailure('unauthorized');
    if (command.action === 'explain' || command.action === 'clear-confirm' || command.action === 'meal' || command.action === 'exercise' || command.action === 'weigh-in') throw new BotFailure('modal_only');
    if (command.action === 'quest-add' || command.action === 'quest-done' || command.action === 'quest-list') {
      return this.quests.discord(command, interactionId, submittedAt);
    }
    if (command.action === 'help') return helpMessage(this.recipient);
    const key = `CMD#${opaque(interactionId)}`;
    const prior = await this.store.get<{ response: string }>(key);
    if (prior) return prior.value.response;
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await this.store.get<BotConfig>('CONFIG');
      if (!current) throw new BotFailure('not_initialized');
      const config = parseBotConfig(current.value);
      if (config.clearing || submittedAt <= (config.clearedAt ?? -1)) throw new BotFailure('stale_command');
      if (command.action === 'settings') return this.describe(config);
      if (command.action === 'status') return this.status(config);
      const saved = await this.updateSettings({ ...current, value: config }, [command], actor, key);
      if (saved) return saved;
      const existing = await this.store.get<{ response: string }>(key);
      if (existing) return existing.value.response;
    }
    throw new BotFailure('config_conflict');
  }
  async updateSettings(current: RecordValue<BotConfig>, changes: Change[], actor: string, key: string, digest?: string) {
    const config = current.value;
    const next = structuredClone(config);
    for (const command of changes) {
      switch (command.action) {
        case 'weight': next.weightKg = command.kg; break;
        case 'meal-settings':
          next.meal = { kcal: command.kcal, cutoff: command.cutoff, since: config.meal.kcal === null ||
            config.meal.cutoff !== command.cutoff ? this.clock.now() : config.meal.since };
          break;
        case 'meal-stop': next.meal.kcal = null; break;
        case 'rule-add': {
          if (next.rules.some(rule => rule.id === command.id)) throw new BotFailure('rule_exists');
          next.rules.push({ id: command.id, condition: command.condition, category: command.category, enabled: true }); break;
        }
        case 'rule-edit':
          if (!next.rules.some(rule => rule.id === command.rule.id)) throw new BotFailure('rule_missing');
          next.rules = next.rules.map(rule => rule.id === command.rule.id ? command.rule : rule);
          break;
        case 'rule-remove':
          if (!next.rules.some(rule => rule.id === command.id)) throw new BotFailure('rule_missing');
          next.rules = next.rules.filter(rule => rule.id !== command.id); break;
        case 'pause': next.monitoringEnabled = false; break;
        case 'resume':
          if (!next.monitoringEnabled) next.monitoringSince = this.clock.now();
          next.monitoringEnabled = true; break;
        case 'notifications':
          if (!command.enabled && next.notificationsEnabled) next.notificationEpoch++;
          next.notificationsEnabled = command.enabled; break;
        case 'ai':
          if (command.enabled && !next.aiEnabled) next.monitoringSince = this.clock.now();
          next.aiEnabled = command.enabled; break;
        case 'shortcut': next.shortcutEnabled = command.enabled; break;
        case 'budget': next.monthlyBudgetUsd = command.usd; break;
        case 'warning-interval': next.warningIntervalHours = command.hours; break;
        case 'defense': next.defense = command.settings; break;
        case 'fields': next.notificationFields = command.value === 'both' ? ['amountJPY', 'category'] :
          [command.value === 'amount' ? 'amountJPY' : 'category']; break;
      }
    }
    if (next.meal.kcal !== null && ((!config.monitoringEnabled && next.monitoringEnabled) ||
        (!config.aiEnabled && next.aiEnabled) || (!config.notificationsEnabled && next.notificationsEnabled) ||
        next.defense.timezone !== config.defense.timezone)) next.meal.since = this.clock.now();
    next.version++;
    const checked = parseBotConfig(next);
    const audit: BotAudit = { schemaVersion: '2.0', version: checked.version, actor, action: changes.length === 1 ? changes[0]!.action : 'theia-settings',
      at: this.clock.now(), config: checked };
    const details = changes.map(command => changeDetails(command, config, checked)).join('\n');
    const response = `設定変更完了: ${details}\nふふん！ 新しい取り決めを覚えたぞ。いつでも見直せるのだ。`;
    const messages = [response];
    const first = changes[0];
    if (response.length > 1900 && first?.action === 'rule-edit') {
      // A single rule edit can contain two 1,000-character conditions.
      const heading = `設定変更完了: 戒律の変更（v${checked.version}）`;
      const old = config.rules.find(rule => rule.id === first.rule.id)!;
      messages.splice(0, 1, `${heading}\n変更前 ${describeRule(old)}`,
        `${heading}\n変更後 ${describeRule(first.rule)}\nふふん！ 新しい取り決めを覚えたぞ。いつでも見直せるのだ。`);
    }
    const notices = messages.map(message => notification(message, checked, this.clock.now(), 'audit'));
    const writes = [{ key: 'CONFIG', value: checked }, { key: `AUDIT#${String(checked.version).padStart(12, '0')}`, value: audit },
        { key, value: { response, notificationKey: `OUT#${notices[0]!.id}`, ...(digest ? { digest } : {}) } },
      ...notices.map(out => ({ key: `OUT#${out.id}`, value: out }))];
    if (await this.store.commit([{ key: 'CONFIG', revision: current.revision }, { key, revision: null }], writes)) return response;
    return undefined;
  }
  async clear(requestedAt: number): Promise<string> {
    const current = await this.store.get<BotConfig>('CONFIG');
    if (!current) throw new BotFailure('not_initialized');
    const config = parseBotConfig(current.value);
    if (requestedAt <= (config.clearedAt ?? -1)) return 'この確認は既に処理された。';
    const now = this.clock.now();
    if (requestedAt > now || now - requestedAt > 300000) return '確認の期限を過ぎた。もう一度 /gaasify clear を実行してね。';
    if (!config.clearing) {
      const reset = { ...defaultBotConfig(now), version: config.version + 1, notificationEpoch: config.notificationEpoch + 1,
        clearedAt: now, clearing: true };
      if (!await this.store.commit([{ key: 'CONFIG', revision: current.revision }], [{ key: 'CONFIG', value: reset }])) {
        throw new BotFailure('clear_conflict');
      }
    }
    return await this.continueClear() ? '全記録を削除し、設定を初期化した。AIはOFFだ。' :
      '削除を受け付けた。終わったらチャンネルで知らせるわよ。';
  }

  // The reset configuration is a durable lock. The scheduled worker can finish a partial purge.
  async continueClear(): Promise<boolean> {
    const config = await this.store.get<BotConfig>('CONFIG');
    if (!config?.value.clearing) return false;
    const lock = { key: 'CONFIG', revision: config.revision };
    for (let batch = 0; batch < 10; batch++) {
      // A printed label must never identify a future container, even after a full reset.
      const rows = (await this.store.query('', { limit: 92, keysOnly: true }))
        .filter(item => item.key !== 'CONFIG' && item.key !== 'BOXCOUNT').slice(0, 90);
      if (!rows.length) {
        const fresh = { ...config.value, clearing: false };
        const message = `設定変更完了: 全記録を削除し、設定を初期化した（v${fresh.version}）\nAI判定 OFF / 観測 ON / 通知 ON / 食事 OFF / 予算 $${fresh.monthlyBudgetUsd}/月\n申し開き 1時間、起床 09:00〜21:00（UTC+09:00）`;
        const out = notification(message, fresh, this.clock.now(), 'audit');
        return this.store.commit([lock], [{ key: 'CONFIG', value: fresh }, { key: `OUT#${out.id}`, value: out }]);
      }
      const conditions = [lock, ...rows.map(({ key, revision }) => ({ key, revision }))];
      if (!await this.store.commit(conditions, [], rows.map(row => row.key))) return false;
    }
    return false;
  }

  // Keep transactional audit delivery as a fallback until Discord accepts the public completion reply.
  async acknowledgeCommandReply(interactionId: string, mirror?: TextMirror): Promise<void> {
    const command = await this.store.get<{ notificationKey?: string }>(`CMD#${opaque(interactionId)}`);
    if (!command?.value.notificationKey) return;
    const pending = await this.store.get<BotNotification>(command.value.notificationKey);
    if (pending && !pending.value.leaseToken) {
      await this.store.commit([{ key: pending.key, revision: pending.revision }], mirrorWrite(pending.value, mirror), [pending.key]);
    }
  }
  private describe(config: BotConfig): string {
    const rules = config.rules.map(rule => `${rule.id} [${rule.category}]: ${rule.condition.slice(0, 120)}`).join('\n');
    return [`設定 v${config.version}`, `メール観測: ${config.monitoringEnabled ? 'ON' : 'OFF'} / AI: ${config.aiEnabled ? 'ON' : 'OFF'}`,
      `通知: ${config.notificationsEnabled ? 'ON' : 'OFF'} / 項目: ${config.notificationFields.join(', ')}`,
      `AI月額予約上限: $${config.monthlyBudgetUsd} / 月${config.monthlyCallLimit}回まで`,
      `申し開き: ${config.defense.hours}時間 / 起床時間帯: ${config.defense.start}〜${config.defense.end} ${config.defense.timezone}`,
      `食事記録: ${describeMeal(config)}`,
      `体重記録がない場合の計算用体重: ${config.weightKg} kg`,
      `同種警告の間隔: ${config.warningIntervalHours}時間以上`,
      `ショートカット: ${config.shortcutEnabled ? 'ON' : 'OFF'}`,
      `対象: ${this.recipient} に届くメール`, rules].join('\n').slice(0, 1900);
  }
  private async status(config: BotConfig): Promise<string> {
    const month = new Date(this.clock.now()).toISOString().slice(0, 7);
    const budget = await this.store.get<Budget>(`BUDGET#${month}`);
    const receipts = await this.store.query<MailReceipt>('MAIL#');
    const cases = await this.store.query<DefenseCase>('CASE#');
    const open = cases.filter(row => row.value.state === 'open' && isActive(row.value, config));
    const reviewed = new Set((await this.store.query('REVIEW#')).map(row => row.key.slice(7)));
    const held = receipts.filter(item => item.value.verdict === 'abstain' && !reviewed.has(item.key.slice(5))).length;
    const active = receipts.filter(item => item.value.state === 'processing');
    const waiting = active.filter(item => item.value.leaseUntil <= this.clock.now()).length;
    return [`観測: ${config.monitoringEnabled ? 'ON' : 'OFF'} / AI: ${config.aiEnabled ? 'ON' : 'OFF'}`,
      `最終メール処理: ${receipts.length ? new Date(Math.max(...receipts.map(item => item.value.at))).toISOString() : '未実行'}`,
      `AI予約額（実請求ではありません）: $${((budget?.value.reservedMicros ?? 0) / 1e6).toFixed(4)} / $${config.monthlyBudgetUsd}`,
      `AI呼出予約: ${budget?.value.calls ?? 0}回 / 会話画像: ${budget?.value.chatImages ?? 0}枚 / 保留判定: ${held}件`,
      `処理中: ${active.length - waiting}件 / 再試行待ち: ${waiting}件`,
      await this.meals.status(config),
      `運動記録: ${config.monitoringEnabled && config.aiEnabled && config.notificationsEnabled ? 'ON' : 'OFF'} / 計算用体重 ${await latestWeight(this.store, this.clock.now(), config.weightKg)} kg`,
      `申し開き待ち: ${open.length}件 / 裁定保留: ${cases.filter(row => row.value.state === 'held').length}件`,
      `Slack通知待ち: ${(await this.store.query('SLACK#')).length}件 / Slack通知失敗: ${(await this.store.query('SLACKDEAD#')).length}件`,
      `通知待ち: ${(await this.store.query<BotNotification>('OUT#')).length}件 / 通知失敗: ${(await this.store.query('DEAD#')).length}件`].join('\n');
  }

  private async reserve(amount: number, config: BotConfig, chatImages: number, diagnostics?: AIDiagnostics | MailHoldDiagnostics): Promise<string | null> {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new BotFailure('invalid_estimate');
    const key = `BUDGET#${new Date(this.clock.now()).toISOString().slice(0, 7)}`;
    for (let i = 0; i < 8; i++) {
      const row = await this.store.get<Budget>(key);
      const previous = row?.value ?? { reservedMicros: 0, calls: 0, actualInputTokens: 0, actualOutputTokens: 0 };
      if (previous.reservedMicros + amount > config.monthlyBudgetUsd * 1e6 || previous.calls >= config.monthlyCallLimit) {
        if (diagnostics) diagnostics.limit = previous.calls >= config.monthlyCallLimit ? 'monthly_calls' : 'monthly_budget';
        return null;
      }
      const current = await this.store.get<BotConfig>('CONFIG');
      if (!current || current.value.version !== config.version || !current.value.aiEnabled || !current.value.monitoringEnabled) {
        if (diagnostics) diagnostics.limit = 'settings_changed';
        return null;
      }
      if (await this.store.commit([{ key, revision: row?.revision ?? null }, { key: 'CONFIG', revision: current.revision }],
        [{ key, value: { ...previous, reservedMicros: previous.reservedMicros + amount, calls: previous.calls + 1,
          ...(chatImages ? { chatImages: (previous.chatImages ?? 0) + chatImages } : {}) } }])) return key;
    }
    throw new BotFailure('budget_conflict');
  }

  // A refusal or a valid abstention is final.
  async evaluate<T>(config: BotConfig, estimate: number, request: () => Promise<ClassificationReply>,
    validate: (raw: unknown) => T | undefined, attempts = 3, chatImages = 0, diagnostics?: AIDiagnostics | MailHoldDiagnostics): Promise<T | null | undefined> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const reservation = await this.reserve(estimate, config, chatImages, diagnostics);
      if (!reservation) return null;
      let reply: ClassificationReply;
      try {
        reply = await request();
      } catch (error) {
        if (error instanceof TransientAIError) {
          diagnostics?.attempts.push('provider_transient_error');
          continue;
        }
        throw error;
      }
      await this.recordUsage(reply.inputTokens, reply.outputTokens, reservation);
      if (reply.refused) {
        diagnostics?.attempts.push('provider_refused');
        return undefined;
      }
      if (reply.incompleteOutput) {
        diagnostics?.attempts.push(reply.outputIssue ?? 'incomplete_output');
        continue;
      }
      const result = validate(reply.result);
      if (result !== undefined) return result;
    }
    return undefined;
  }

  // Both sources use the same privacy filters, deadline and Discord outbox transaction.
  stageSpending(event: SpendingEvent, sourceKey: string, sourceId: string, config: BotConfig, writes: Write[],
    matches: SafeMatch[] = [], voice: MailReceipt['voice'] = 'record') {
    writes.push({ key: sourceKey, value: event });
    if (!config.notificationsEnabled || event.duplicateOf) return;
    const openedAt = this.clock.now();
    const id = opaque(`${sourceId}:${event.category}`).slice(0, 24);
    const deadline = deadlineAt(openedAt, config.defense);
    const item: DefenseCase = {
      schemaVersion: '2.0', id, category: event.category, ...spendingAmount(event), sourceKey,
      openedAt, deadline, state: 'sending',
      detectedLocal: deadlineLabel(openedAt, config.defense), deadlineLocal: deadlineLabel(deadline, config.defense),
      notificationEpoch: config.notificationEpoch, monitoringSince: config.monitoringSince,
    };
    const details = renderMatch(event, matches, config.notificationFields);
    const content = `**支出の確認 · 戒律**（${id.slice(0, 8)}）\n${details}\n${voiceLines[voice]}\n申し開きの期限 ${item.deadlineLocal}`;
    const out = notification(content, config, openedAt);
    out.caseId = id;
    out.speech = { text: voiceLines[voice], pose: 'review' };
    writes.push({ key: `CASE#${id}`, value: item }, { key: `OUT#${out.id}`, value: out });
    return id;
  }

  async processMail(messageId: string, source: MailSource, classifier: MailClassifier): Promise<'done' | 'duplicate'> {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(messageId)) throw new BotFailure('message_id');
    const key = `MAIL#${opaque(messageId)}`;
    const old = await this.store.get<MailReceipt>(key);
    if (old?.value.state === 'done') return 'duplicate';
    if (old && old.value.leaseUntil > this.clock.now()) throw new BotFailure('mail_busy');
    const config = await this.config();
    const claim = randomUUID();
    const receipt: MailReceipt = { schemaVersion: '2.0', modelId: MAIL_MODEL, promptVersion: 'mail-classifier-v6',
      state: 'processing', claim, leaseUntil: this.clock.now() + 180_000,
      verdict: null, reasonCode: 'processing', matches: [], configVersion: config.version, at: this.clock.now() };
    const initial = await this.store.get<BotConfig>('CONFIG');
    if (!initial || initial.value.version !== config.version) throw new BotFailure('settings_changed');
    if (!await this.store.commit([{ key, revision: old?.revision ?? null }, { key: 'CONFIG', revision: initial.revision }], [{ key, value: receipt }])) throw new BotFailure('mail_busy');
    const row = await this.store.get<MailReceipt>(key);
    if (!row || row.value.claim !== claim) throw new BotFailure('mail_busy');
    try {
      let result: Pick<MailReceipt, 'verdict' | 'reasonCode' | 'matches' | 'voice'>;
      const mail = config.monitoringEnabled && config.aiEnabled ? await source.read(messageId) : null;
      const diagnostics: MailHoldDiagnostics = { incomplete: !!mail?.incomplete, attempts: [], warning: 'not_requested' };
      if (!mail || !config.monitoringEnabled || mail.receivedAt < config.monitoringSince ||
          mail.labels.some(label => ['SENT', 'DRAFT', 'SPAM', 'TRASH'].includes(label))) {
        result = { verdict: 'skipped', reasonCode: 'outside_monitoring_scope', matches: [] };
      } else if (!config.aiEnabled || !config.rules.some(rule => rule.enabled)) {
        diagnostics.limit = 'no_enabled_rules';
        result = { verdict: 'abstain', reasonCode: 'ai_or_rules_disabled', matches: [] };
      } else if (mail.body.length > config.maxBodyChars || Buffer.byteLength(JSON.stringify(mail)) > 950_000) {
        result = { verdict: 'abstain', reasonCode: 'input_too_large', matches: [] };
        diagnostics.limit = mail.body.length > config.maxBodyChars ? 'body_chars' : 'input_bytes';
        diagnostics.warning = await this.warning('ai-abstain', 'Warning: メールが長すぎるため判定を保留した。/gaasify status で確認してね。');
      } else {
        const input = prepareInput(mail, config);
        const classified = await this.evaluate(config, classifier.estimateMicros(input),
          () => classifier.classify(input), raw => safeClassification(raw, input, config, mail.receivedAt, diagnostics.attempts),
          3, 0, diagnostics);
        if (classified === null) {
          result = { verdict: 'abstain', reasonCode: 'budget_or_config_limit', matches: [] };
          diagnostics.warning = await this.warning('ai-budget', 'Warning: 判定を保留した。利用上限と設定を /gaasify status で確かめてね。');
        } else {
          result = classified ?? ABSTAIN;
          if (result.verdict === 'abstain') {
            diagnostics.warning = await this.warning('ai-abstain', 'Warning: 判断を保留した。むぅ、判断の材料が足りないぞ。/gaasify status で確認してね。');
          }
        }
      }
      const latest = await this.store.get<BotConfig>('CONFIG');
      if (!latest || latest.value.version !== config.version) throw new BotFailure('settings_changed');
      const domain = mail?.from.match(/@([a-z0-9.-]+\.[a-z]{2,})\s*>?\s*$/i)?.[1];
      const final: MailReceipt = { ...receipt, ...result, state: 'done', leaseUntil: 0,
        ...(result.verdict === 'abstain' ? { holdDiagnostics: diagnostics } : {}),
        ...(mail ? { receivedAt: mail.receivedAt } : {}),
        ...(domain && domain.length <= 253 ? { senderDomain: domain.toLowerCase() } : {}) };
      const events = result.verdict === 'match' && mail ? spendingEvents(result.matches, mail.receivedAt) : [];
      const spendKey = (event: SpendingEvent) =>
        `SPEND#${String(event.receivedAt).padStart(13, '0')}#${opaque(messageId)}#${event.category}`;
      const writes: Write[] = [{ key, value: final }];
      const conditions: Condition[] = [{ key, revision: row.revision }, { key: 'CONFIG', revision: latest.revision }];
      await identifyDuplicates(this.store, events, spendKey, conditions, writes);
      for (const event of events) {
        this.stageSpending(event, spendKey(event), messageId, config, writes, result.matches, result.voice);
      }
      if (!await this.store.commit(conditions, writes)) throw new BotFailure('mail_lease');
      return 'done';
    } catch (error) {
      await this.store.commit([{ key, revision: row.revision }], [{ key, value: { ...receipt, leaseUntil: 0 } }]);
      throw error;
    }
  }

  private recordLate(item: RecordValue<DefenseCase>, config: BotConfig, revision: number, interactionId: string,
    command: { submittedAt: number; explanation: string }, extra: StoreChange[] = []) {
    const current = item.value;
    const late: LateExplanation = { schemaVersion: '2.0', submittedAt: command.submittedAt,
      explanation: command.explanation, interaction: opaque(interactionId) };
    const lateKey = `LATE#${current.id}`;
    const out = notification(`**期限後の申し開きを記録した**（${current.id.slice(0, 8)}）\n${quote(late.explanation)}\n年代記に残したぞ。追加の裁定はない。`, config, this.clock.now(),
      current.meal ? 'meal' : 'monitoring');
    return this.store.commit([{ key: 'CONFIG', revision }, { key: item.key, revision: item.revision }], [
      { key: lateKey, value: late }, { key: `OUT#${out.id}`, value: out },
      ...(current.sourceKey?.startsWith('SPEND#') ? [{ key: 'SUMMARYJOB#' + lateKey, value: {} }] : []),
    ], [], extra);
  }

  // Muse only accepts the explanation. The existing scheduled worker performs the judgment.
  async queueDefense(item: RecordValue<DefenseCase>, operation: string, explanation: string, late: boolean,
    configRevision: number, approve: () => StoreChange) {
    const { value: config, revision } = await this.configRecord();
    const current = item.value;
    const submittedAt = this.clock.now();
    if (revision !== configRevision || !isActive(current, config) || current.explanation ||
        !['open', 'held', 'closed'].includes(current.state) || submittedAt < current.openedAt ||
        late !== (submittedAt >= current.deadline)) return false;
    if (late) return this.recordLate(item, config, revision, operation, { submittedAt, explanation }, [approve()]);
    if (current.state !== 'open') return false;
    const due = await this.store.get('DUE#' + current.id);
    const conditions = [{ key: 'CONFIG', revision }, { key: item.key, revision: item.revision },
      { key: 'DUE#' + current.id, revision: due?.revision ?? null }];
    const writes: Write[] = [];
    this.inlineReview(current, explanation, operation, writes, submittedAt);
    return this.store.commit(conditions, writes, [], [approve()]);
  }

  async explain(interactionId: string, command: Extract<BotCommand, { action: 'explain' }>, judge: Judge): Promise<string> {
    const key = `CASE#${command.caseId}`;
    const item = await this.store.get<DefenseCase>(key);
    if (!item) return 'むぅ。この案件は見つからないぞ。';
    const current = item.value;
    if (current.interaction === opaque(interactionId)) return 'この申し開きは既に受け取った。';
    if (command.submittedAt >= current.deadline && !current.explanation && current.state !== 'cancelled') {
      const { value: config, revision } = await this.configRecord();
      if (!isActive(current, config)) return 'この案件の受付は停止した。';
      const lateKey = `LATE#${current.id}`;
      const saved = await this.recordLate(item, config, revision, interactionId, command);
      if (saved) return '期限後の申し開きを年代記に残したぞ。追加の裁定はない。';
      if (await this.store.get(lateKey)) return '期限後の申し開きは既に記録されている。';
      throw new BotFailure('late_conflict');
    }
    if (current.state !== 'open' && current.state !== 'sending') return 'この案件は既に締め切った。';
    if (command.submittedAt < current.openedAt || command.submittedAt >= current.deadline) return '申し開きの期限を過ぎている。';
    const config = await this.config();
    if (!isActive(current, config)) return 'この案件の受付は停止した。';
    const input = { ...judgmentFacts(current), explanation: command.explanation };
    const judgment = await this.review(item, config, input, judge, {
      interaction: opaque(interactionId), submittedAt: command.submittedAt, explanation: command.explanation,
    });
    if (judgment === false) {
      const latest = await this.store.get<DefenseCase>(key);
      return latest?.value.state === 'open' ? '受付が競合した。もう一度申し開きを送ってね。' : 'この案件の受付は終了した。';
    }
    return judgment ? '申し開きは読んだぞ。我の裁定はチャンネルで確認できるぞ。異議があればTheiaで訂正してくれ。' :
      '申し開きを受理した。AIの判定を保留した。利用上限とサービスの状態を確認してね。';
  }

  private async review(item: RecordValue<DefenseCase>, config: BotConfig, input: JudgmentInput, judge: Judge,
    submission?: Pick<DefenseCase, 'interaction' | 'submittedAt' | 'explanation'>): Promise<DefenseCase['judgment'] | false> {
    const reviewing: DefenseCase = { ...item.value, ...submission, state: 'reviewing', reviewStartedAt: this.clock.now() };
    const dueKey = `DUE#${item.value.id}`;
    const conditions: Condition[] = [{ key: item.key, revision: item.revision }];
    const writes: Write[] = [{ key: item.key, value: reviewing }];
    // Delivery has already created the deadline marker for an open case.
    // Only a submission racing the delivery acknowledgement needs to create it.
    if (item.value.state === 'sending') {
      conditions.push({ key: dueKey, revision: null });
      writes.push({ key: dueKey, value: { id: item.value.id } });
    }
    const claimed = await this.store.commit(conditions, writes);
    if (!claimed) return false;
    let judgment: DefenseCase['judgment'];
    try {
      judgment = await this.evaluate(config, judge.estimateMicros(input), () => judge.judge(input), raw => {
        try {
          const result = parseJudgment(raw);
          if (input.category === 'meal' && !isMealAddress(result.rationale)) return undefined;
          return result;
        } catch { return undefined; }
      }) ?? undefined;
    } catch {
      // Unavailable or malformed responses go on hold, never to a fixed penalty.
    }
    const row = { key: item.key, revision: item.revision + 1, value: reviewing };
    return await this.decide(row, judgment) ? judgment : false;
  }

  // Keep the submitted defense and its work marker in the same transaction as the record.
  inlineReview(item: DefenseCase, explanation: string, operation: string, writes: Write[], submittedAt = item.openedAt) {
    const value: DefenseCase = { ...item, direct: true, state: 'queued', submittedAt,
      interaction: opaque(operation), explanation };
    writes.push({ key: 'CASE#' + item.id, value }, { key: 'DUE#' + item.id, value: { id: item.id } });
  }

  async checkDeadlines(judge: Judge): Promise<void> {
    const now = this.clock.now();
    for (const pending of await this.store.query<{ id: string }>('DUE#')) {
      const row = await this.store.get<DefenseCase>(`CASE#${pending.value.id}`);
      if (!row) continue;
      const item = row.value;
      if (item.state === 'queued' || (item.state === 'open' && now >= item.deadline)) {
        const config = await this.config();
        if (!isActive(item, config)) {
          await this.decide(row, undefined);
          continue;
        }
        if (!item.explanation) {
          // Only the missed response deadline is scored. No inference about the purchase or meal.
          await this.decide(row, missedDeadline);
          continue;
        }
        await this.review(row, config, { ...judgmentFacts(item), explanation: item.explanation }, judge);
      }
      if (item.state === 'reviewing' && now >= (item.reviewStartedAt ?? item.submittedAt ?? item.deadline) + 180000) {
        await this.decide(row, undefined);
      }
    }
  }

  private async decide(row: RecordValue<DefenseCase>, judgment: DefenseCase['judgment']): Promise<boolean> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const configRow = await this.store.get<BotConfig>('CONFIG');
      if (!configRow) throw new BotFailure('not_initialized');
      const config = parseBotConfig(configRow.value);
      const active = isActive(row.value, config);
      const now = this.clock.now();
      const value: DefenseCase = { ...row.value, state: active ? judgment ? 'closed' : 'held' : 'cancelled', decidedAt: now };
      const writes: Write[] = [{ key: row.key, value }];
      if (value.explanation && !value.summary && value.sourceKey?.startsWith('SPEND#')) {
        writes.push({ key: 'SUMMARYJOB#' + row.key, value: {} });
      }
      if (active && judgment) {
        value.judgment = judgment;
        const out = notification(judgmentText(value, judgment, config), config, now);
        const overdue = !value.explanation;
        if (overdue && !await this.store.get('LATE#' + value.id)) {
          out.caseId = value.id;
          out.content += '\n今からでも一度だけ追記できるぞ。事情を聞かせるがよい！';
        }
        out.portrait = overdue ? 'angry' : scorePortrait(judgment.score === 0 ? 'neutral' : 'penalty', judgment.score);
        if (overdue || showRationale(value, config)) out.speech = { text: judgment.rationale,
          pose: out.portrait === 'angry' ? 'review' : judgment.score ? 'encourage' : 'normal' };
        writes.push({ key: `OUT#${out.id}`, value: out });
      } else if (active) {
        const out = notification(`**裁定保留**（${value.id.slice(0, 8)}）\n**申し開き**\n${quote(value.explanation ?? '')}\nむむっ、我にはまだ判断できぬ。点数は保留だ。`, config, now);
        writes.push({ key: `OUT#${out.id}`, value: out });
      }
      const due = await this.store.get(`DUE#${row.value.id}`);
      const conditions = [{ key: row.key, revision: row.revision }, { key: 'CONFIG', revision: configRow.revision }];
      if (due) conditions.push({ key: due.key, revision: due.revision });
      const event = active && judgment ? judgmentEvent(value.category, judgment.score, value.sourceKey, !value.explanation) : undefined;
      if (await commitEvent(this.store, () => this.clock.now(), conditions, writes, event, due ? [due.key] : [])) return active;
      if ((await this.store.get(row.key))?.revision !== row.revision) return false;
    }
    throw new BotFailure('defense_conflict');
  }

  private async recordUsage(inputTokens: number, outputTokens: number, key: string): Promise<void> {
    if (![inputTokens, outputTokens].every(value => Number.isSafeInteger(value) && value >= 0)) return;
    for (let attempt = 0; attempt < 8; attempt++) {
      const row = await this.store.get<Budget>(key);
      if (!row) return;
      if (await this.store.commit([{ key, revision: row.revision }], [{ key, value: { ...row.value,
        actualInputTokens: row.value.actualInputTokens + inputTokens, actualOutputTokens: row.value.actualOutputTokens + outputTokens } }])) return;
    }
  }

  async warning(code: string, content: string): Promise<MailHoldDiagnostics['warning']> {
    const config = await this.config();
    if (!config.monitoringEnabled || !config.notificationsEnabled) return 'disabled';
    const key = `WARN#${opaque(code)}`;
    const previous = await this.store.get<{ at: number }>(key);
    if (previous && previous.value.at + config.warningIntervalHours * 3600000 > this.clock.now()) return 'suppressed_interval';
    const out = notification(content, config, this.clock.now(), 'warning');
    const queued = await this.store.commit([{ key, revision: previous?.revision ?? null }], [{ key, value: { at: this.clock.now() } },
      { key: `OUT#${out.id}`, value: out }]);
    return queued ? 'queued' : 'conflict';
  }

  async shortcut(input: unknown): Promise<void> {
    const event = parseShortcutEvent(input);
    if (Math.abs(Date.parse(event.occurredAt) - this.clock.now()) > 300000) throw new BotFailure('event_time');
    const configRow = await this.store.get<BotConfig>('CONFIG');
    if (!configRow) throw new BotFailure('not_initialized');
    const config = parseBotConfig(configRow.value);
    if (config.clearing || Date.parse(event.occurredAt) <= (config.clearedAt ?? -1)) throw new BotFailure('stale_event');
    if (!config.shortcutEnabled || !config.monitoringEnabled) throw new BotFailure('shortcut_disabled');
    const key = `SHORTCUT#${opaque(event.eventId)}`;
    const content = event.type === 'device.checkin' ? 'iPhoneからの報告、確かに受け取った。' :
      `iPhone: ${({ delivery: '出前', game: 'ゲーム', shopping: '買い物', other: 'その他' } as const)[event.app!]}アプリの起動を確認した。おぬしの願いに合う使い方を考えよう！`;
    const out = notification(content, config, this.clock.now());
    await this.store.commit([{ key, revision: null }, { key: 'CONFIG', revision: configRow.revision }],
      [{ key, value: { schemaVersion: '2.0', type: event.type, at: this.clock.now() } },
        ...(config.notificationsEnabled ? [{ key: `OUT#${out.id}`, value: out }] : [])]);
  }

  async flush(notifier: BotNotifier, limit = 10, mirror?: TextMirror): Promise<void> {
    await this.flushQueue('OUT#', limit, notifier, mirror);
    await this.flushQueue('SLACK#', limit, notifier, mirror);
  }

  private async flushQueue(prefix: 'OUT#' | 'SLACK#', limit: number, notifier: BotNotifier, mirror?: TextMirror): Promise<void> {
    const isMirror = prefix === 'SLACK#';
    let attempted = 0;
    for (const pending of await this.store.query<BotNotification | MirrorNotification>(prefix)) {
      const now = this.clock.now();
      const value = pending.value;
      if (value.availableAt > now || value.leaseUntil > now) continue;
      const config = await this.config();
      if (config.clearedAt && value.availableAt < config.clearedAt) continue;
      if (isMirror && (!mirror || !('destination' in value) || value.destination !== mirror.destination)) {
        await this.store.commit([{ key: pending.key, revision: pending.revision }], [], [pending.key]);
        continue;
      }
      if (value.guard === 'quest' && (!value.quest || !await this.quests.deliverable(value.quest.id, value.quest.epoch, value.quest.completion))) {
        await this.store.commit([{ key: pending.key, revision: pending.revision }], [], [pending.key]);
        continue;
      }
      const disabled = !config.notificationsEnabled || value.notificationEpoch !== config.notificationEpoch;
      const inactive = value.guard !== 'quest' && (!config.monitoringEnabled ||
        (value.guard === 'meal' ? !config.aiEnabled || !config.meal.kcal :
          value.guard === 'exercise' ? !config.aiEnabled : value.configVersion !== config.version));
      if (value.guard !== 'audit' && (disabled || inactive)) {
        await this.store.commit([{ key: pending.key, revision: pending.revision }], [], [pending.key]); continue;
      }
      if (value.caseId && (await this.store.get<DefenseCase>('CASE#' + value.caseId))?.value.cancelledByExclusion) {
        await this.store.commit([{ key: pending.key, revision: pending.revision }], [], [pending.key]);
        continue;
      }
      const claim = randomUUID();
      if (attempted++ >= limit) break;
      if (!await this.store.commit([{ key: pending.key, revision: pending.revision }], [{ key: pending.key,
        value: { ...value, leaseUntil: now + 60000, leaseToken: claim } }])) continue;
      const leased = await this.store.get<BotNotification>(pending.key);
      if (!leased || leased.value.leaseToken !== claim) continue;
      try {
        if (isMirror) {
          // A crashed sender may already have posted. Slack has no idempotency key.
          if (value.leaseToken) throw new DeliveryError(false);
          await mirror!.send(value.content, value.portrait);
        } else {
          await notifier.send(value.id, value.content, value.caseId, value.actionRequired || value.guard === 'warning', value.portrait);
        }
        const conditions = [{ key: pending.key, revision: leased.revision }];
        const writes = isMirror ? [] : mirrorWrite(value, mirror);
        if (!isMirror && value.caseId) {
          const item = await this.store.get<DefenseCase>(`CASE#${value.caseId}`);
          if (item?.value.state === 'sending') {
            conditions.push({ key: item.key, revision: item.revision });
            writes.push({ key: item.key, value: { ...item.value, state: 'open' } },
              { key: `DUE#${item.value.id}`, value: { id: item.value.id } });
          }
        }
        const delivered = await this.store.commit(conditions, writes, [pending.key]);
        if (delivered && !isMirror && value.speech && this.announcements) {
          // A speech failure must never trigger a second Discord delivery.
          await this.announcements.publish(value.id, value.speech).catch(() => undefined);
        }
      } catch (error) {
        const attempts = value.attempts + 1;
        const terminal = attempts >= 5 || (error instanceof DeliveryError && !error.retryable);
        const retryAfter = error instanceof DeliveryError ? error.retryAfterMs : 0;
        const next = { ...value, attempts, leaseUntil: 0, leaseToken: null,
          availableAt: now + Math.max(retryAfter, Math.min(3600000, 30000 * 2 ** attempts)) };
        await this.store.commit([{ key: pending.key, revision: leased.revision }],
          terminal ? [{ key: `${isMirror ? 'SLACKDEAD' : 'DEAD'}#${value.id}`, value: next }] :
            [{ key: pending.key, value: next }], terminal ? [pending.key] : []);
      }
    }
  }
}

function judgmentFacts(item: DefenseCase) {
  if (item.meal) return { category: 'meal' as const, ...item.meal };
  if (item.category === 'meal') throw new BotFailure('meal_case');
  return { category: item.category, ...spendingAmount(item) };
}

function prepareInput(mail: IncomingMail, config: BotConfig): ClassifierInput {
  return { from: mail.from, subject: mail.subject, body: mail.body, incomplete: mail.incomplete,
    rules: config.rules.filter(rule => rule.enabled).map(rule => ({ ...rule })) };
}
