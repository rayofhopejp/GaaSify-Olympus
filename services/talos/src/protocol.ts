import { poses } from '../../../packages/animation/src/motion.js';
import type { Options, Pose } from '../../../packages/animation/src/motion.js';

export const conversationPath = '/api/v1/talos/conversation';
export interface ConversationReply {
  change?: import('@gaasify/contracts/chat-edit').ChatPreview;
  question: string;
  text: string;
  reply: string;
  expression: 'normal' | 'happy' | 'review' | 'encourage';
  ticket?: string;
}
export const touchPose = 'happy' as const;
export const prefix = '/api/v1/talos/';
export const browserPrefix = '/api/talos/';
export type DeviceEvent = { eventId: string; type: 'touch' | 'heartbeat' | 'spoke' | 'interrupted' | 'sleep' | 'wake' };
export type Instruction = { id: string; expiresAt: number };
export type DeviceState = {
  sleeping?: boolean;
  dashboard?: { points: number | null; quests: number; title: string };
  revision: number;
  serverTime: number;
  pose: Pose;
  animation: Options;
  reaction: (Instruction & { pose: Pose }) | null;
  museSpeech?: Instruction & { pose: Pose; text: string };
  speech: (Instruction & { text: string }) | null;
};

export function validState(state: DeviceState) {
  const valid = (value: Instruction | null) => value === null ||
    (typeof value?.id === 'string' && value.id.length === 36 && Number.isSafeInteger(value.expiresAt));
  const options = state?.animation;
  return (state?.sleeping === undefined || typeof state.sleeping === 'boolean') && Number.isSafeInteger(state?.revision) && state.revision > 0 && Number.isSafeInteger(state.serverTime) &&
    poses.includes(state.pose) && options && [options.blink, options.breathe, options.talk].every(v => typeof v === 'boolean') &&
    [options.speed, options.frequency].every(v => typeof v === 'number' && v >= 0.5 && v <= 2) &&
    (!state.museSpeech || (valid(state.museSpeech) && poses.includes(state.museSpeech.pose) &&
      typeof state.museSpeech.text === 'string' && Array.from(state.museSpeech.text).length <= 80 &&
      new TextEncoder().encode(state.museSpeech.text).length <= 255)) &&
    valid(state.reaction) && (!state.reaction || poses.includes(state.reaction.pose)) &&
    valid(state.speech) && (!state.speech || typeof state.speech.text === 'string' && state.speech.text.length <= 80);
}

export class Playback {
  private revision = 0;
  private reaction = '';
  private speech = '';

  apply(state: DeviceState, now: number) {
    if (state.revision <= this.revision) return;
    this.revision = state.revision;
    const reaction = state.reaction && state.reaction.id !== this.reaction && state.reaction.expiresAt > now ? state.reaction : null;
    const speech = state.speech && state.speech.id !== this.speech && state.speech.expiresAt > now ? state.speech : null;
    if (reaction) this.reaction = reaction.id;
    if (speech) this.speech = speech.id;
    return { pose: state.pose, animation: state.animation, reaction, speech };
  }

  offline() { this.revision = 0; }
}
