import { Ajv2020 } from 'ajv/dist/2020.js';
import eventSchema from '../schemas/v1/event.schema.json' with { type: 'json' };
import configSchema from '../schemas/v1/config.schema.json' with { type: 'json' };
import aiSchema from '../schemas/v1/ai-output.schema.json' with { type: 'json' };

export interface MailRule {
  id: string; enabled: boolean; sender: string; subjectIncludes: string;
  allowedFields: ['amountJPY']; minimumAmountJPY: number; severity: number;
}
export interface AppRule {
  id: string; enabled: boolean; selectionId: string; thresholdSeconds: number; severity: number;
}
export interface Config {
  ownerId: string; version: number; monitoringEnabled: boolean; notificationsEnabled: boolean;
  mailRules: MailRule[]; appRules: AppRule[];
  actions: {
    enabled: boolean; mode: 'manual' | 'automatic'; maximumSeverity: number;
    cooldownMs: number; dailyLimit: number; consentVersion: number;
  };
  liveness: { staleAfterMs: number; repeatEveryMs: number };
}
interface BaseEvent {
  schemaVersion: '1.0'; eventId: string; subjectId: string; deviceId: string;
  occurredAt: string; configVersion: number; correlationId: string;
}
export type MailEvent = BaseEvent & {
  type: 'mail.fact_extracted'; source: 'gmail.poll';
  payload: { mailRef: string; extractorVersion: 'synthetic-order-v1'; mailRuleId: string; amountJPY: number };
};
export type AppOpenedEvent = BaseEvent & {
  type: 'app.opened'; source: 'ios.shortcut'; payload: { selectionId: string; automationId: string };
};
export type UsageEvent = BaseEvent & {
  type: 'app.usage_threshold_reached'; source: 'ios.device_activity';
  payload: { selectionId: string; intervalId: string; thresholdSeconds: number };
};
export type Event = MailEvent | AppOpenedEvent | UsageEvent;
export interface AIOutput {
  verdict: 'match' | 'no_match' | 'abstain'; proposedSeverity: number;
  reasonCode: 'condition_met' | 'condition_not_met' | 'insufficient_evidence'; evidenceRefs: string[];
}

export function isTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) &&
    instant.toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'));
}

const ajv = new Ajv2020({ strict: true, allErrors: true, coerceTypes: false });
ajv.addFormat('utc-timestamp', { type: 'string', validate: isTimestamp });
const validateEvent = ajv.compile<Event>(eventSchema);
const validateConfig = ajv.compile<Config>(configSchema);
const validateAI = ajv.compile<AIOutput>(aiSchema);

export class ContractError extends Error {
  constructor(readonly contract: string) { super(`Invalid ${contract}`); }
}

// Never include validation values or external content in errors/logs.
export function parseEvent(input: unknown): Event {
  if (!validateEvent(input)) throw new ContractError('event v1');
  return structuredClone(input);
}
export function parseConfig(input: unknown): Config {
  if (!validateConfig(input)) throw new ContractError('config v1');
  const ids = [...input.mailRules, ...input.appRules].map(rule => rule.id);
  if (new Set(ids).size !== ids.length) throw new ContractError('unique rule IDs');
  return structuredClone(input);
}
export function parseAIOutput(input: unknown): AIOutput {
  if (!validateAI(input)) throw new ContractError('AI output v1');
  const consistent = input.verdict === 'match' ? input.reasonCode === 'condition_met' :
    input.proposedSeverity === 0 && input.reasonCode ===
      (input.verdict === 'abstain' ? 'insufficient_evidence' : 'condition_not_met');
  if (!consistent) throw new ContractError('AI verdict consistency');
  return structuredClone(input);
}
