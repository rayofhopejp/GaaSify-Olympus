import { lines } from './persona.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import configSchema from '../schemas/v2/bot-config.schema.json' with { type: 'json' };
import classificationSchema from '../schemas/v2/mail-classification.schema.json' with { type: 'json' };
import shortcutSchema from '../schemas/v2/shortcut-event.schema.json' with { type: 'json' };
import jobSchema from '../schemas/v2/bot-job.schema.json' with { type: 'json' };
import defenseSchema from '../schemas/v2/defense.schema.json' with { type: 'json' };
import judgmentSchema from '../schemas/v2/judgment.schema.json' with { type: 'json' };
import mealEstimateSchema from '../schemas/v2/meal-estimate.schema.json' with { type: 'json' };
import weightReadingSchema from '../schemas/v2/weight-reading.schema.json' with { type: 'json' };
import exerciseEstimateSchema from '../schemas/v2/exercise-estimate.schema.json' with { type: 'json' };
import recordSummariesSchema from '../schemas/v2/record-summaries.schema.json' with { type: 'json' };
import chatSchema from '../schemas/v2/theia-chat.schema.json' with { type: 'json' };
import mealReportSchema from '../schemas/v2/meal-report.schema.json' with { type: 'json' };
import { ContractError, isTimestamp } from './index.js';

export type MailCategory = 'delivery' | 'purchase' | 'payment' | 'custom';
export const MAIL_MODEL = 'gpt-5.6-luna';
export const monthlyBudget = { ...configSchema.properties.monthlyBudgetUsd, initial: 80 };
const fullBodyLimit = configSchema.properties.maxBodyChars.maximum;
export const voiceLines = {
  record: 'ふふん！ おぬしの戒律に沿って年代記に残したぞ。',
  resolve: 'むむっ、今の願いと先の願い、どちらも聞かせてくれ。',
  reflect: lines.review,
  hold: 'むむっ、今の情報だけでは我にも分からないぞ。',
  silent: '',
} as const;
export interface BotRule { id: string; category: MailCategory; condition: string; enabled: boolean }
export interface DefenseSettings { hours: number; start: string; end: string; timezone: string }
export const defaultDefense: DefenseSettings = { hours: 1, start: '09:00', end: '21:00', timezone: 'UTC+09:00' };
export interface Judgment {
  score: number;
  reason: 'justified' | 'unclear' | 'excess' | 'serious';
  rationale: string;
}
export interface BotConfig {
  weightKg: number;
  meal: { kcal: number | null; cutoff: string; since: number };
  defense: DefenseSettings;
  clearing?: boolean;
  clearedAt?: number;
  schemaVersion: '2.0'; version: number; monitoringEnabled: boolean; notificationsEnabled: boolean;
  aiEnabled: boolean; monthlyBudgetUsd: number; monthlyCallLimit: number; maxBodyChars: number;
  warningIntervalHours: number;
  monitoringSince: number; notificationEpoch: number; shortcutEnabled: boolean; notificationFields: ('amountJPY' | 'category')[]; rules: BotRule[];
}
export interface ForeignAmount {
  currency: string;
  minorUnits: number;
}
export interface MailClassification {
  voice: keyof typeof voiceLines;
  verdict: 'match' | 'no_match' | 'abstain'; reasonCode: 'matched' | 'not_transaction' | 'insufficient_evidence';
  matches: { ruleId: string; amountJPY: number | null; foreignAmount: ForeignAmount | null; evidence: string; restaurant: string | null; transactionTime?: string | null;
    sourceKind?: 'order' | 'card' | null; merchant?: string | null }[];
}
export interface ShortcutEvent {
  schemaVersion: '2.0'; eventId: string; type: 'app.opened' | 'device.checkin';
  occurredAt: string; app: 'delivery' | 'game' | 'shopping' | 'other' | null;
}
export type BotCommand = import('./quest.js').QuestCommand | { action: 'clear-confirm'; requestedAt: number } | { action: 'help' } | { action: 'settings' } | { action: 'status' } | { action: 'pause' | 'resume' } |
  { action: 'meal-settings'; kcal: number; cutoff: string } | { action: 'meal-stop' } |
  { action: 'meal'; messageId: string; submittedAt: number; images: string[]; text: string } |
  { action: 'weigh-in'; messageId: string; submittedAt: number; images: string[]; text: string } |
  { action: 'exercise'; messageId: string; submittedAt: number; images: string[]; text: string } |
  { action: 'weight'; kg: number } |
  { action: 'rule-add'; id: string; category: MailCategory; condition: string } |
  { action: 'rule-remove'; id: string } |
  { action: 'notifications' | 'ai' | 'shortcut'; enabled: boolean } |
  { action: 'budget'; usd: number } | { action: 'fields'; value: 'amount' | 'category' | 'both' } |
  { action: 'warning-interval'; hours: number } | { action: 'defense'; settings: DefenseSettings } |
  { action: 'explain'; caseId: string; explanation: string; submittedAt: number };
export type BotJob = { schemaVersion: '2.0' } & ({ kind: 'ses-mail'; messageId: string; receivedAt: number } |
  { kind: 'command'; interactionId: string; token: string; command: BotCommand; expiresAt: number } |
  { kind: 'shortcut'; event: ShortcutEvent });
const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addSchema(defenseSchema);
const judgmentValidator = ajv.compile<Judgment>(judgmentSchema);
export interface MealEstimate { kcal: number | null; message: string; summary: string }
export interface MealReport { score: number; message: string }
export const rewardRules = {
  exercise: { moderate: 4, vigorous: 6, lightRate: 1.5, moderateRate: 1.875, vigorousRate: 2.25 },
  meal: { day: 30, week: 60, month: 90 },
} as const;

export function exerciseReward(minutes: number, mets: number) {
  const { moderate, vigorous, lightRate, moderateRate, vigorousRate } = rewardRules.exercise;
  const rate = mets >= vigorous ? vigorousRate : mets >= moderate ? moderateRate : lightRate;
  return Math.min(100, Math.max(1, Math.round(minutes * rate)));
}

export function mealReward(period: 'day' | 'week' | 'month', date: string, completedDays: number) {
  const days = period === 'day' ? 1 : period === 'week' ? 7 :
    new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 0)).getUTCDate();
  return Math.round(rewardRules.meal[period] * completedDays / days);
}
const estimateValidator = ajv.compile<MealEstimate>(mealEstimateSchema);
const reportValidator = ajv.compile<MealReport>(mealReportSchema);
export { mealEstimateSchema, mealReportSchema, recordSummariesSchema };
export { exerciseEstimateSchema, weightReadingSchema };
export interface ExerciseEstimate {
  summary: string;
  minutes: number | null;
  mets: number | null;
  score: number | null;
  message: string;
}
const exerciseValidator = ajv.compile<ExerciseEstimate>(exerciseEstimateSchema);
export function parseExerciseEstimate(raw: unknown): ExerciseEstimate | undefined {
  if (!exerciseValidator(raw) || !validSummary(raw.summary) || !raw.message.trim() || !isMealAddress(raw.message)) return;
  if ((raw.minutes === null) !== (raw.mets === null) || (raw.minutes === null) !== (raw.score === null)) return;
  return raw;
}
export { chatSchema };
export interface ChatReply {
  addition?: import('./chat-edit.js').ChatAddition | null;
  edit?: import('./chat-edit.js').ChatEdit | null;
  proposal?: import('./quest.js').Proposal | null;
  expression?: import('./expressions.js').SpeechPose;
  reply: string;
  profile: string;
  summary: string;
  forget: number[];
  lookup: string;
}
const chatValidator = ajv.compile<ChatReply>(chatSchema);
// A narrow last line of defence for explicit coercion in generated text.
export function coercive(text: string): boolean {
  return /人間失格|お[前ぬし]+は怠け者|見捨てるぞ|服従せよ|愛さないぞ|罰として|食事を抜け|絶食しろ/.test(text.normalize('NFKC'));
}

export function parseChatReply(raw: unknown): ChatReply | undefined {
  if (!chatValidator(raw) || !raw.reply.trim() || coercive(raw.reply)) return;
  if ([raw.addition, raw.edit, raw.proposal].filter(Boolean).length > 1) return;
  return { ...(raw.addition ? { addition: raw.addition } : {}), ...(raw.edit ? { edit: raw.edit } : {}), ...(raw.proposal?.title.trim() ? { proposal: { title: raw.proposal.title.trim(), description: raw.proposal.description.trim() } } : {}), expression: raw.expression ?? 'normal', reply: raw.reply.trim(), profile: raw.profile.trim(), summary: raw.summary.trim(), forget: raw.forget, lookup: raw.lookup.trim() };
}
const summariesValidator = ajv.compile<{ items: { index: number; summary: string }[] }>(recordSummariesSchema);
function validSummary(text: string) {
  return !!text.trim() && !/(?:推定|記録|完食|食べた|表示|カロリー|kcal|[。！？!\n]|(?:^|&)\s*&|&\s*$|を\s*(?:&|$))/i.test(text);
}
export function parseRecordSummaries(raw: unknown, count: number): string[] | undefined {
  if (!summariesValidator(raw) || raw.items.length !== count) return;
  const titles = new Map(raw.items.map(item => [item.index, item.summary.trim()]));
  const result = Array.from({ length: count }, (_, index) => titles.get(index) ?? '');
  if (result.every(validSummary)) return result;
  return undefined;
}
export function isMealAddress(message: string): boolean {
  // Reject a broadcast greeting or a formal announcement before publication.
  return !coercive(message) && !/(?:皆[さ様]ま|皆様|ご家族の方々|申し上げます|ございま[すし]|[でま]す[。！!？?]?$)/u.test(message.trim());
}
export function parseMealEstimate(raw: unknown): MealEstimate | undefined {
  if (estimateValidator(raw) && validSummary(raw.summary) && raw.message.trim() && isMealAddress(raw.message)) return raw;
  return undefined;
}
export function parseMealReport(raw: unknown): MealReport | undefined {
  if (reportValidator(raw) && raw.message.trim() && isMealAddress(raw.message)) return raw;
  return undefined;
}
ajv.addFormat('utc-timestamp', { type: 'string', validate: isTimestamp });
ajv.addFormat('rfc3339-timestamp', { type: 'string', validate: (value: string) => {
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?)(Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  return !!parts && isTimestamp(`${parts[1]}Z`) && Number.isFinite(Date.parse(value)) &&
    (parts[2] === 'Z' || (Number(parts[3]) <= 23 && Number(parts[4]) <= 59));
} });
const configValidator = ajv.compile<BotConfig>(configSchema);
const classificationValidator = ajv.compile<MailClassification>(classificationSchema);
const shortcutValidator = ajv.compile<ShortcutEvent>(shortcutSchema);
const jobValidator = ajv.compile<BotJob>(jobSchema);
export { classificationSchema, judgmentSchema };
export function parseJudgment(input: unknown): Judgment {
  if (!judgmentValidator(input)) throw new ContractError('judgment');
  const reason = input.score === 0 ? 'justified' : input.score < 40 ? 'unclear' : input.score < 80 ? 'excess' : 'serious';
  const rationale = input.rationale.trim();
  if (input.reason !== reason || !rationale || coercive(rationale) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(rationale)
    || /[@<>`]|https?:|www\./i.test(rationale.normalize('NFKC'))) {
    throw new ContractError('judgment');
  }
  return { ...input, rationale };
}
export function parseBotConfig(input: unknown): BotConfig {
  const normalized = structuredClone(input);
  if (normalized && typeof normalized === 'object') Reflect.deleteProperty(normalized, 'gmailAccounts');
  if (normalized && typeof normalized === 'object' && !Object.hasOwn(normalized, 'weightKg')) {
    Object.assign(normalized, { weightKg: 100 });
  }
  if (normalized && typeof normalized === 'object' && !Object.hasOwn(normalized, 'meal')) {
    Object.assign(normalized, { meal: { kcal: null, cutoff: '06:00', since: 0 } });
  }
  if (normalized && typeof normalized === 'object' && !Object.hasOwn(normalized, 'defense')) {
    Object.assign(normalized, { defense: structuredClone(defaultDefense) });
  }
  if (!configValidator(normalized) || normalized.defense.start === normalized.defense.end ||
      new Set(normalized.rules.map(rule => rule.id)).size !== normalized.rules.length) {
    throw new ContractError('bot config v2');
  }
  // Upgrade the old built-in limit while preserving any smaller custom limit.
  if (normalized.maxBodyChars === 30000) normalized.maxBodyChars = fullBodyLimit;
  return normalized;
}
export function parseMailClassification(input: unknown): MailClassification {
  if (!classificationValidator(input)) throw new ContractError('mail classification v2');
  const consistent = input.verdict === 'match' ? input.reasonCode === 'matched' && input.matches.length > 0 :
    input.matches.length === 0 && input.reasonCode === (input.verdict === 'no_match' ? 'not_transaction' : 'insufficient_evidence');
  const voiceMatches = input.verdict === 'match' ? !['silent', 'hold'].includes(input.voice) :
    input.voice === (input.verdict === 'abstain' ? 'hold' : 'silent');
  if (!consistent || !voiceMatches || input.matches.some(match => match.amountJPY !== null && match.foreignAmount !== null)) {
    throw new ContractError('classification consistency');
  }
  return structuredClone(input);
}
export function parseShortcutEvent(input: unknown): ShortcutEvent {
  if (!shortcutValidator(input) || (input.type === 'app.opened' && input.app === null) ||
    (input.type === 'device.checkin' && input.app !== null)) throw new ContractError('shortcut v2');
  return structuredClone(input);
}
export function parseBotJob(input: unknown): BotJob {
  if (!jobValidator(input)) throw new ContractError('bot job v2');
  if (input.kind === 'command' && input.command.action === 'defense' && input.command.settings.start === input.command.settings.end) {
    throw new ContractError('wake window');
  }
  if (input.kind === 'shortcut') parseShortcutEvent(input.event);
  if (input.kind === 'command' && (input.command.action === 'meal' || input.command.action === 'exercise' || input.command.action === 'weigh-in') &&
      !input.command.images.length && !input.command.text.trim()) {
    throw new ContractError('empty activity');
  }
  return structuredClone(input);
}
export function defaultBotConfig(now: number): BotConfig {
  return parseBotConfig({ schemaVersion: '2.0', version: 1, monitoringEnabled: true, notificationsEnabled: true,
    aiEnabled: false, monthlyBudgetUsd: monthlyBudget.initial, monthlyCallLimit: 10000, maxBodyChars: fullBodyLimit, warningIntervalHours: 3,
    monitoringSince: now, notificationEpoch: 1, shortcutEnabled: false, notificationFields: ['amountJPY', 'category'], rules: [
      { id: 'delivery', category: 'delivery', enabled: true, condition: 'Uber Eats、Rocket Now等の出前・フードデリバリーの注文確定。広告やクーポンだけのメールは除外。' },
      { id: 'purchase', category: 'purchase', enabled: true, condition: 'Amazon等の商品の購入・注文確定。発送案内だけの重複連絡、広告、注文取消は除外。' },
      { id: 'payment', category: 'payment', enabled: true, condition: 'ゲーム内課金、アプリ課金、デジタルコンテンツ購入、サブスクリプションの支払・更新。無料案内は除外。' },
    ] });
}
