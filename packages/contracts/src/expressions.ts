export type SpeechPose = 'normal' | 'happy' | 'review' | 'encourage';

export const portraits = {
  gaasify: 'GaaSifyちゃん',
  idle: 'おすわりするGaaSifyちゃん',
  angry: 'ぷくっと怒るGaaSifyちゃん',
  thinking: '考え中のGaaSifyちゃん',
  happy: '大喜びするGaaSifyちゃん',
  encourage: '優しく励ますGaaSifyちゃん',
} as const;

export type Portrait = keyof typeof portraits;

export function scorePortrait(outcome: 'reward' | 'penalty' | 'neutral', points: number): Exclude<Portrait, 'gaasify' | 'thinking'> {
  if (outcome === 'neutral') return 'idle';
  if (outcome === 'reward' && points >= 30) return 'happy';
  if (outcome === 'penalty' && points >= 30) return 'angry';
  return 'encourage';
}
