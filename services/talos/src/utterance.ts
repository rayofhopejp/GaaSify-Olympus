import { uuid } from '@gaasify/contracts/chronicle';
import { poses } from '../../../packages/animation/src/motion.js';
import type { Pose } from '../../../packages/animation/src/motion.js';

export const priorities = { reminder: 3, blessing: 2, monologue: 1 };
export type Priority = keyof typeof priorities;
export type Status = 'queued' | 'held' | 'played' | 'interrupted' | 'expired' | 'failed' | 'unknown';
export type SourceName = 'manual' | 'muse' | 'legacy' | 'apollo' | 'touch' | 'connection';
export const external = (line: Line) => line.source === 'muse' || line.source === 'legacy';
export const local = (line: Line) => line.source === 'touch' || line.source === 'connection';
// Conversation and capture hold the device busy. They never preempt an active clip.
// Touch is interactive. Apollo and other blessings share the same rank.
export function rank(line: Line) {
  return line.source === 'touch' ? 5 : priorities[line.priority];
}
export type Target = { device: string; connection: string; stage: 'waiting' | 'preparing' | 'ready' | Status; until: number;
  retryUntil?: number };
export type Line = {
  id: string; source: SourceName; priority: Priority; length: number; pose: Pose; expiresAt: number;
  publishedAt?: number; kind?: 'blessing' | 'quest_completed'; status: Status; targets: Target[]; cacheKey?: string;
};

const forbidden = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>[\]{}@]|(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|sms|data|file|https?|ftp):|www\.|(?:\d{1,3}\.){3}\d{1,3}|(?:[\p{L}\d-]+\.)+[a-z]{2,}(?:\b|\/)|(?:\d[ \-().]*){10,})/iu;

export function parseUtterance(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['requestId', 'text', 'pose', 'priority', 'expiresInSeconds'].includes(k))) return;
  const { requestId, text, pose = 'normal', priority, expiresInSeconds = 600 } = value as Record<string, unknown>;
  if (typeof requestId !== 'string' || !uuid.test(requestId) || typeof text !== 'string' || !text.trim() ||
      Array.from(text).length > 80 || new TextEncoder().encode(text).length > 255 || forbidden.test(text.normalize('NFKC')) ||
      !poses.includes(pose as Pose) || typeof priority !== 'string' || !Object.hasOwn(priorities, priority) ||
      typeof expiresInSeconds !== 'number' || !Number.isInteger(expiresInSeconds) || expiresInSeconds < 60 || expiresInSeconds > 3600) return;
  return { requestId: requestId.toLowerCase(), text, pose: pose as Pose, priority: priority as Priority, expiresInSeconds };
}

export const active = (target: Target) => target.stage === 'preparing' || target.stage === 'ready';
export const waiting = (line: Line) => !line.targets.length || line.targets.some(t => t.stage === 'waiting');
export const live = (line: Line) => line.status === 'queued' || line.status === 'held';

export function settle(line: Line, at: number, sleeping: boolean, discard = false) {
  if (!live(line)) return;
  if (discard || (sleeping && line.priority !== 'reminder')) line.status = 'interrupted';
  else if (sleeping) line.status = 'held';
  else line.status = 'queued';
  for (const target of line.targets) {
    if (active(target) && (sleeping || discard)) target.stage = 'interrupted';
    else if (active(target) && target.until <= at) target.stage = 'unknown';
    else if (target.stage === 'waiting' && at >= line.expiresAt) target.stage = 'expired';
  }
  if (line.status === 'interrupted') return;
  if ((waiting(line) && at < line.expiresAt) || line.targets.some(active)) return;
  const stages = line.targets.map(t => t.stage);
  line.status = stages.includes('failed') ? 'failed' : stages.includes('interrupted') ? 'interrupted' :
    stages.includes('unknown') ? 'unknown' : stages.includes('expired') || !stages.length ? 'expired' : 'played';
}

export function result(line: Line) {
  return { utteranceId: line.id, status: line.status, expiresAt: line.expiresAt };
}

export function entry(line: Line) {
  return { ...result(line), source: line.source, priority: line.priority, length: line.length,
    preparing: line.targets.some(t => t.stage === 'preparing'), cancellable: live(line) && !line.targets.some(active) };
}
