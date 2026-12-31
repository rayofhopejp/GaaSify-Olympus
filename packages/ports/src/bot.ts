import type { Portrait } from '@gaasify/contracts/expressions';
import type { BotConfig, BotRule, MailCategory, ForeignAmount } from '@gaasify/contracts/bot';
import type { BotJob } from '@gaasify/contracts/bot';
export type { BotJob, BotCommand } from '@gaasify/contracts/bot';
export interface RecordValue<T> { key: string; revision: number; value: T }
export interface Condition { key: string; revision: number | null }
export interface Write { key: string; value: unknown; ttl?: number }
export interface StoreChange {
  store: BotStore;
  conditions: Condition[];
  writes: Write[];
  deletes?: string[];
}
export interface KeyRange {
  keysOnly?: boolean;
  from?: string;
  to?: string;
  limit?: number;
  descending?: boolean;
}
export interface BotStore {
  get<T>(key: string): Promise<RecordValue<T> | null>;
  query<T>(prefix: string, range?: KeyRange): Promise<RecordValue<T>[]>;
  commit(conditions: Condition[], writes: Write[], deletes?: string[], extra?: StoreChange[]): Promise<boolean>;
}
export interface IncomingMail {
  id: string; from: string; subject: string; body: string; receivedAt: number;
  labels: string[]; incomplete: boolean;
}
export interface MailSource {
  read(id: string): Promise<IncomingMail | null>;
}
export interface ClassifierInput { subject: string; from: string; body: string; incomplete: boolean; rules: BotRule[] }
export interface ClassificationReply {
  result: unknown;
  inputTokens: number;
  outputTokens: number;
  incompleteOutput?: boolean;
  outputIssue?: 'invalid_json' | 'truncated' | 'missing_output';
  refused?: boolean;
}
export class TransientAIError extends Error {
  constructor() { super('Temporary AI service failure'); }
}
export interface MailClassifier {
  estimateMicros(input: ClassifierInput): number;
  classify(input: ClassifierInput): Promise<ClassificationReply>;
}
export interface SpendingAmount { amountJPY: number | null; foreignAmount?: ForeignAmount }
export type JudgmentInput = (SpendingAmount & { category: MailCategory } |
  { category: 'meal'; date: string; kcal: number; target: number }) & (
  { explanation: string } | { explanation: null; detectedAt: string; deadline: string; elapsedMinutes: number }
);
export interface MealInput { text: string; images: string[] }
export interface WeightAI {
  weightMicros(images: string[]): number;
  readWeight(images: string[]): Promise<ClassificationReply>;
}
export interface WeightRecord {
  note?: string;
  submittedAt: number;
  occurredAt: number;
  value: number;
}
export interface ExerciseInput extends MealInput { weightKg: number }
export interface ExerciseAI {
  estimateMicros(input: ExerciseInput): number;
  exercise(input: ExerciseInput): Promise<ClassificationReply>;
}
export interface ExerciseRecord {
  note?: string;
  submittedAt: number;
  occurredAt?: number;
  weightKg: number;
  minutes: number;
  mets: number;
  kcal: number;
  score: number;
  summary: string;
  message: string;
  state: 'done';
}
export interface ReportInput {
  period: 'day' | 'week' | 'month';
  outcome: 'penalty' | 'reward';
  rewardScore?: number;
  days: { date: string; count: number; kcal: number; target: number }[];
}
export interface MealAI {
  estimateMicros(input: MealInput | ReportInput): number;
  estimate(input: MealInput): Promise<ClassificationReply>;
  report(input: ReportInput): Promise<ClassificationReply>;
}
export interface SummaryInput { kind: 'meal' | 'spend'; message: string }
export interface ChatInput {
  sharedNotes?: string[];
  aspirations?: string[];
  allowAddition?: boolean;
  targets?: import('@gaasify/contracts/chat-edit').ChatTarget[];
  now: string;
  question: string;
  images: string[];
  settings: Pick<BotConfig, 'weightKg' | 'defense' | 'monitoringEnabled' | 'notificationsEnabled' | 'monthlyBudgetUsd' | 'notificationFields'> & {
    meal: Pick<BotConfig['meal'], 'kcal' | 'cutoff'>;
    rules: Pick<BotRule, 'category' | 'condition'>[];
  };
  summary: string;
  profile: string;
  topic: string;
  recent: { question: string; reply: string }[];
  facts: string;
}
export interface ReflectionAI {
  reflectionMicros(input: import('@gaasify/contracts/chronicle').ReflectionInput): number;
  reflect(input: import('@gaasify/contracts/chronicle').ReflectionInput): Promise<ClassificationReply>;
}
export interface ChatAI {
  workoutEstimate?: ExerciseAI;
  coach?(input: import('@gaasify/contracts/workout').CoachInput): Promise<ClassificationReply>;
  chatMicros(input: ChatInput): number;
  chat(input: ChatInput): Promise<ClassificationReply>;
}
export interface RecordSummaryAI {
  summaryMicros(messages: SummaryInput[]): number;
  summarizeRecords(messages: SummaryInput[]): Promise<ClassificationReply>;
}
export interface Judge {
  estimateMicros(input: JudgmentInput): number;
  judge(input: JudgmentInput): Promise<ClassificationReply>;
}
export interface BotNotification {
  quest?: { id: string; epoch: number; completion: string | null };
  speech?: { text: string; pose: import('@gaasify/contracts/expressions').SpeechPose };
  caseId?: string;
  actionRequired?: boolean;
  portrait?: Portrait;
  id: string; content: string; guard: 'audit' | 'monitoring' | 'warning' | 'meal' | 'exercise' | 'quest'; configVersion: number;
  notificationEpoch: number;
  attempts: number; availableAt: number; leaseUntil: number; leaseToken: string | null;
}
export interface BotNotifier { send(id: string, content: string, caseId?: string, actionRequired?: boolean, portrait?: Portrait): Promise<void> }
export interface TextMirror {
  readonly destination: string;
  send(content: string, portrait?: Portrait): Promise<void>;
}
export interface SafeMatch extends SpendingAmount {
  ruleId: string; category: MailCategory; restaurant?: string; occurredAt?: number;
  sourceKind?: 'order' | 'card'; merchantHash?: string;
}
export interface SpendingEvent extends SpendingAmount {
  title?: string;
  note?: string;
  sourceKind?: 'order' | 'card' | 'moneyforward';
  merchantHash?: string;
  duplicateOf?: string;
  occurredAt?: number;
  schemaVersion: '2.0';
  receivedAt: number;
  category: MailCategory;
  count: 1;
}
export type AIOutputIssue = 'provider_refused' | 'provider_transient_error' | 'incomplete_output' |
  'truncated' | 'invalid_json' | 'missing_output';
export interface AIDiagnostics {
  attempts: AIOutputIssue[];
  limit?: 'monthly_budget' | 'monthly_calls' | 'settings_changed';
}
export type MailAttempt = AIOutputIssue | 'model_abstained' | 'invalid_classification' |
  'unknown_rule' | 'duplicate_rule' | 'evidence_not_found' | 'amount_mismatch' | 'incomplete_no_match';
export interface MailHoldDiagnostics {
  incomplete: boolean;
  attempts: MailAttempt[];
  limit?: 'body_chars' | 'input_bytes' | 'monthly_budget' | 'monthly_calls' | 'settings_changed' | 'no_enabled_rules';
  warning: 'queued' | 'suppressed_interval' | 'disabled' | 'conflict' | 'not_requested';
}
export interface MailReceipt {
  schemaVersion: '2.0'; modelId: string; promptVersion: 'mail-classifier-v1' | 'mail-classifier-v2' | 'mail-classifier-v3' | 'mail-classifier-v4' | 'mail-classifier-v5' | 'mail-classifier-v6';
  voice?: import('@gaasify/contracts/bot').MailClassification['voice'];
  state: 'processing' | 'done'; leaseUntil: number; claim: string;
  verdict: 'match' | 'no_match' | 'abstain' | 'skipped' | null;
  reasonCode: string; matches: SafeMatch[]; configVersion: number; at: number;
  receivedAt?: number; senderDomain?: string;
  holdDiagnostics?: MailHoldDiagnostics;
}
export interface Budget { chatImages?: number; reservedMicros: number; calls: number; actualInputTokens: number; actualOutputTokens: number }
export interface JobQueue { send(job: BotJob): Promise<void> }
export interface BotIdentity { ownerId: string; guildId: string; channelId: string; applicationId: string }
export interface BotAudit { schemaVersion: '2.0'; version: number; actor: string; action: string; at: number; config: BotConfig }
