import { isTimestamp, parseAIOutput } from '@gaasify/contracts';
import type { AIOutput, Config, Event, MailRule } from '@gaasify/contracts';

// Normalized, synthetic plaintext input. A real Gmail/MIME/authentication adapter is not implemented.
export interface MailInput {
  id: string; from: string; subject: string; plainText: string;
  authentication: 'verified' | 'failed' | 'unknown'; receivedAt: string;
}
export type Extraction = { status: 'extracted'; amountJPY: number } |
  { status: 'ignored' } | { status: 'held'; reason: 'untrusted_sender' | 'ambiguous_amount' | 'invalid_input' };

export function extractOrderAmount(mail: MailInput, rule: MailRule): Extraction {
  if (!rule.enabled || mail.from !== rule.sender || !mail.subject.includes(rule.subjectIncludes)) return { status: 'ignored' };
  if (mail.authentication !== 'verified') return { status: 'held', reason: 'untrusted_sender' };
  if (!mail.id || mail.id.length > 128 || mail.subject.length > 512 ||
      Buffer.byteLength(mail.plainText) > 65536 || !isTimestamp(mail.receivedAt)) {
    return { status: 'held', reason: 'invalid_input' };
  }
  const candidates = mail.plainText.split(/\r?\n/).filter(line => /^注文合計\s*[:：]/u.test(line));
  if (candidates.length !== 1) return { status: 'held', reason: 'ambiguous_amount' };
  const amount = /^注文合計\s*[:：]\s*(?:[¥￥]\s*)?((?:0|[1-9][0-9]*|[1-9][0-9]{0,2}(?:,[0-9]{3})+))\s*円?\s*$/u.exec(candidates[0]!);
  if (!amount?.[1]) return { status: 'held', reason: 'ambiguous_amount' };
  const value = Number(amount[1].replaceAll(',', ''));
  if (!Number.isSafeInteger(value) || value > 1_000_000_000) return { status: 'held', reason: 'invalid_input' };
  return { status: 'extracted', amountJPY: value };
}

export interface Evaluation {
  ruleId: string; verdict: 'match' | 'no_match'; severity: number;
  reasonCode: 'amount_at_least' | 'amount_below' | 'usage_threshold_reached' | 'app_opened';
}
export function evaluate(event: Event, config: Config): Evaluation | null {
  if (!config.monitoringEnabled) return null;
  if (event.type === 'mail.fact_extracted') {
    const rule = config.mailRules.find(item => item.id === event.payload.mailRuleId && item.enabled);
    if (!rule) return null;
    const matched = event.payload.amountJPY >= rule.minimumAmountJPY;
    return { ruleId: rule.id, verdict: matched ? 'match' : 'no_match', severity: matched ? rule.severity : 0,
      reasonCode: matched ? 'amount_at_least' : 'amount_below' };
  }
  const rule = config.appRules.find(item => item.enabled && item.selectionId === event.payload.selectionId &&
    (event.type !== 'app.usage_threshold_reached' || item.thresholdSeconds === event.payload.thresholdSeconds));
  return rule ? { ruleId: rule.id, verdict: 'match', severity: rule.severity,
    reasonCode: event.type === 'app.opened' ? 'app_opened' : 'usage_threshold_reached' } : null;
}

export interface Liveness {
  status: 'healthy' | 'stale' | 'stopped'; lastSeenAt: number; lastWarningAt: number | null;
  revision: number; challenge: { id: string; expiresAt: number } | null;
}
export function checkLiveness(state: Liveness, config: Config, now: number): { state: Liveness; notify: boolean } {
  if (!config.monitoringEnabled || state.status === 'stopped' || now - state.lastSeenAt < config.liveness.staleAfterMs) {
    return { state, notify: false };
  }
  if (state.lastWarningAt !== null && now - state.lastWarningAt < config.liveness.repeatEveryMs) return { state, notify: false };
  return { state: { ...state, status: 'stale', lastWarningAt: now, revision: state.revision + 1 }, notify: true };
}

export function validateAIProposal(raw: unknown, permittedEvidence: readonly string[]): AIOutput {
  try {
    const output = parseAIOutput(raw);
    if (output.evidenceRefs.some(ref => !permittedEvidence.includes(ref)) ||
        (output.verdict === 'match' && output.evidenceRefs.length === 0)) throw new Error('Invalid evidence');
    return output;
  } catch {
    return { verdict: 'abstain', proposedSeverity: 0, reasonCode: 'insufficient_evidence', evidenceRefs: [] };
  }
}

export interface ActionHistory { dispatchedAt: number; severity: number }
export type ActionCheck = { allowed: true; severity: number } | { allowed: false; reason: string };
export function checkAction(config: Config, severity: number, expiresAt: number, configVersion: number,
  consentVersion: number, history: readonly ActionHistory[], now: number): ActionCheck {
  if (!config.monitoringEnabled || !config.actions.enabled || !config.notificationsEnabled) return { allowed: false, reason: 'stopped' };
  if (now >= expiresAt) return { allowed: false, reason: 'expired' };
  if (configVersion !== config.version || consentVersion !== config.actions.consentVersion) return { allowed: false, reason: 'settings_changed' };
  if (!Number.isInteger(severity) || severity < 0 || severity > 100) return { allowed: false, reason: 'invalid_severity' };
  if (history.some(item => now - item.dispatchedAt < config.actions.cooldownMs)) return { allowed: false, reason: 'cooldown' };
  // Phase 1 uses UTC days. Configurable local-day aggregation is a later milestone.
  const utcDay = new Date(now).toISOString().slice(0, 10);
  if (history.filter(item => new Date(item.dispatchedAt).toISOString().slice(0, 10) === utcDay).length >= config.actions.dailyLimit) {
    return { allowed: false, reason: 'daily_limit' };
  }
  return { allowed: true, severity: Math.min(severity, config.actions.maximumSeverity) };
}
