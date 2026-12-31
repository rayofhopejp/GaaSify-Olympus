import type { DefenseSettings, Judgment, MailCategory } from '@gaasify/contracts/bot';
import type { BotConfig } from '@gaasify/contracts/bot';
import type { SpendingAmount } from '@gaasify/ports/bot';
import { formatAmount } from './amount.js';

export const missedDeadline: Judgment = {
  score: 10,
  reason: 'unclear',
  rationale: 'むむっ！ おぬし、申し開きの時間が過ぎておるぞ！ 我はまだ事情が分からぬのだ！',
};

export interface DefenseCase extends SpendingAmount {
  summary?: string;
  direct?: boolean;
  sourceKey?: string;
  schemaVersion: '2.0';
  id: string;
  category: MailCategory | 'meal';
  meal?: { date: string; kcal: number; target: number };
  openedAt: number;
  deadline: number;
  notificationEpoch: number;
  monitoringSince: number;
  state: 'sending' | 'open' | 'queued' | 'reviewing' | 'closed' | 'held' | 'cancelled';
  cancelledByExclusion?: true;
  submittedAt?: number;
  explanation?: string;
  interaction?: string;
  judgment?: Judgment;
  reviewStartedAt?: number;
  detectedLocal: string;
  deadlineLocal: string;
  decidedAt?: number;
}

export interface LateExplanation {
  summary?: string;
  schemaVersion: '2.0';
  submittedAt: number;
  explanation: string;
  interaction: string;
}

export function quote(text: string): string {
  // Keep user input inside one literal block even if it contains a closing fence.
  return '```\n' + text.replaceAll('`', '｀').replace(/[\u202A-\u202E\u2066-\u2069]/g, '') + '\n```';
}

export function minutes(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

export function offset(settings: DefenseSettings): number {
  const sign = settings.timezone[3] === '-' ? -1 : 1;
  return sign * minutes(settings.timezone.slice(4)) * 60000;
}

export function deadlineAt(openedAt: number, settings: DefenseSettings): number {
  const due = openedAt + settings.hours * 3600000;
  const local = new Date(due + offset(settings));
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  const start = minutes(settings.start);
  const end = minutes(settings.end);
  const awake = start < end ? minute >= start && minute < end : minute >= start || minute < end;
  if (awake) return due;
  const nextStart = (start - minute + 1440) % 1440;
  return due + nextStart * 60000 - local.getUTCSeconds() * 1000 - local.getUTCMilliseconds();
}

export function deadlineLabel(deadline: number, settings: DefenseSettings): string {
  const local = new Date(deadline + offset(settings)).toISOString();
  return `${local.slice(0, 10)} ${local.slice(11, 19)} ${settings.timezone}`;
}

export function isActive(item: DefenseCase, config: BotConfig): boolean {
  return (!item.meal || config.meal.kcal !== null) && config.monitoringEnabled && config.aiEnabled && config.notificationsEnabled &&
    item.notificationEpoch === config.notificationEpoch && item.monitoringSince === config.monitoringSince;
}

export function showRationale(item: DefenseCase, config: BotConfig) {
  return item.meal || (config.notificationFields.includes('category') && config.notificationFields.includes('amountJPY'));
}

export function judgmentText(item: DefenseCase, judgment: NonNullable<DefenseCase['judgment']>, config: BotConfig): string {
  if (!item.explanation) {
    return `**裁定 · 申し開きの期限切れ**（${item.id.slice(0, 8)}）\n${judgment.rationale}\n**見直し点 ${judgment.score}/100**\nTheiaで裁定を訂正できるぞ。`;
  }
  const labels = { delivery: '出前', purchase: '買い物', payment: '課金・支払い', custom: '指定条件', meal: '食事' };
  const facts = [config.notificationFields.includes('category') ? labels[item.category] : '支出'];
  if (item.meal) {
    facts[0] = `食事 ${item.meal.date}・推定${item.meal.kcal} kcal / 目標${item.meal.target} kcal`;
  } else if (config.notificationFields.includes('amountJPY')) {
    facts.push(formatAmount(item));
  }
  // The judge sees both facts even when the owner hides one from the channel.
  const rationale = showRationale(item, config)
    ? `\n**裁定理由**\n${quote(judgment.rationale)}` : '';
  const title = judgment.score === 0 ? '裁定 · 見直し不要' : '裁定 · 見直しの提案';
  const subject = item.summary && item.direct && config.notificationFields.includes('category') ? '\n' + quote(item.summary) : '';
  const explanation = `\n**申し開き**\n${quote(item.explanation)}`;
  return `**${title}**\n${facts.join('・')}（${item.id.slice(0, 8)}）${subject}${explanation}${rationale}\n**見直し点 ${judgment.score}/100**\nTheiaで裁定を訂正できるぞ。`;
}

export function restaurantName(value: string | null, source: string): string | undefined {
  if (!value || !source.includes(value)) return;
  const name = value.normalize('NFKC').trim();
  if (!/^[\p{L}\p{N} \u30fb&'()!ー-]{1,48}$/u.test(name) || /\d{5}|https?|discord|@|住所|電話|様|[0-9]丁目|注文番号|[0-9]円/i.test(name)) return;
  if (/^(?:Uber Eats|Rocket Now|出前館|Wolt)$/i.test(name)) return;
  // Only expose a name that appears as a merchant, never arbitrary quoted prose.
  const lines = source.split(/\r?\n/).map(line => line.normalize('NFKC').trim());
  const labeled = /^(?:店舗名|店名|レストラン名|レストラン|店舗|飲食店|restaurant|store name)\s*:?\s*/i;
  const confirmed = lines.some((line, i) => {
    if (labeled.test(line) && line.replace(labeled, '') === name) return true;
    if (line === name && labeled.test(lines[i - 1] ?? '') && !lines[i - 1]!.replace(labeled, '')) return true;
    return ['からのご注文', 'でのご注文', 'での注文', 'からの注文', 'へのご注文'].some(suffix => line.startsWith(name + suffix));
  });
  return confirmed ? name : undefined;
}
