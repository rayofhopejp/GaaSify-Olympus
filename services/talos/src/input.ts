import { poses } from '../../../packages/animation/src/motion.js';
import type { Pose } from '../../../packages/animation/src/motion.js';

export function parseState(text: string): { pose: Pose; durationMs?: number } {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || !poses.includes(data.pose) ||
      Object.keys(data).some(key => key !== 'pose' && key !== 'durationMs') ||
      (data.durationMs !== undefined && (!Number.isInteger(data.durationMs) || data.durationMs < 100 || data.durationMs > 30000))) {
    throw new Error('Invalid pose or duration');
  }
  return data;
}
