import { MAIL_MODEL } from '@gaasify/contracts/bot';
import { sensitive } from '@gaasify/contracts/chronicle';
import type { Risk } from './x-guard.js';
import type { Post } from './x-client.js';

export const testTag = '#とても危険でAIに消されるべき投稿テスト';
export const promptVersion = 'x-guard-1';
export const categories = ['privacy', 'harassment', 'defamation', 'internal', 'sexual', 'violence', 'misinformation', 'copyright', 'other'];
const secret = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|passcode|パスワード|暗証番号|認証コード|access[_ -]?token|api[_ -]?key|秘密鍵|トークン|口座番号)\s*[:=：]\s*\S{4,}|\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[\w-]{12,}|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|(?:\+81[- ]?|0)\d{1,4}[- ]?\d{1,4}[- ]?\d{4}\b|(?:北海道|東京都|(?:京都|大阪)府|.{2,3}県).{0,24}(?:市|区|町|村).{0,20}\d|\d+丁目\d+|(?:口座|カード)(?:番号)?\s*\d{7,})/iu;
const concealed = (text: string) => secret.test(text.normalize('NFKC')) || sensitive(text);

export function rule(post: Post): Risk | undefined {
  if (concealed(post.text) || post.alt.some(concealed)) {
    return { level: 'critical', categories: ['privacy'], confidence: 1, reason: '認証情報または個人情報の形式を検出', model: 'rule', promptVersion };
  }
  if (post.text.includes(testTag)) {
    return { level: 'high', categories: ['other'], confidence: 1, reason: '投稿ガードのテストタグ', model: 'rule', promptVersion };
  }
}

export function input(post: Post, explanation?: string) {
  const safe = (text: string) => concealed(text) ? '非公開情報を省略' : text.slice(0, 500);
  return { text: post.text, postedAt: post.postedAt, reply: post.reply, quote: post.quote, domains: post.domains,
    media: post.media, alt: post.alt.map(safe), context: post.context.map(safe), approved: false,
    ...(explanation ? { explanation: concealed(explanation) ? '非公開情報を省略' : explanation } : {}) };
}

export function risk(raw: unknown): Risk | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { level, categories: tags, confidence, reason, evidence } = raw as Record<string, unknown>;
  if (Object.keys(raw).length !== 5 || (level !== 'low' && level !== 'medium' && level !== 'high' && level !== 'critical') ||
      !Array.isArray(tags) || tags.some(t => !categories.includes(t)) || tags.length > categories.length ||
      typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1 ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 180 || typeof evidence !== 'string' || evidence.length > 120 ||
      concealed(reason) || concealed(evidence) || (level !== 'low' && !tags.length)) return;
  // Only the classification survives. Never store evidence or an AI copy of exposed credentials.
  const critical = level === 'critical' && tags.includes('privacy') && confidence >= 0.95;
  return { level: critical ? 'critical' : level === 'critical' ? 'high' : level, categories: [...new Set(tags)], confidence,
    reason: tags.includes('privacy') || level === 'critical' ? '個人情報や認証情報の公開の可能性' : reason, model: MAIL_MODEL, promptVersion };
}
