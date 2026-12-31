import timing from './timing.json' with { type: 'json' };
import manifest from '../../../assets/gaasify-assets/talos/manifest.json' with { type: 'json' };

export type Pose = keyof typeof manifest.states;
export type Eyes = 'open' | 'half' | 'closed';
export type Mouth = 'closed' | 'small' | 'wide';
export type Frame = { pose: Pose; eyes: Eyes; mouth: Mouth; y: number };
export type Options = { blink: boolean; breathe: boolean; talk: boolean; speed: number; frequency: number };
export const poses = Object.keys(manifest.states) as Pose[];
export const size = manifest.width;
export const background = manifest.background;
export const defaults: Options = { blink: true, breathe: true, talk: true, speed: 1, frequency: 1 };
export const label = (pose: Pose) => manifest.states[pose].label;
export const atlas = (pose: Pose) => manifest.states[pose].atlas;
export const frames = (pose: Pose) => manifest.states[pose].frames;

export function still(pose: Pose): Frame {
  const state = manifest.states[pose];
  return { pose, eyes: state.defaultEyes as Eyes, mouth: state.defaultMouth as Mouth, y: 0 };
}

export function cell({ pose, eyes, mouth }: Frame) {
  return frames(pose).find(f => f.eyes === eyes && f.mouth === mouth)!.atlasCell;
}

// Amplitude is a normalized RMS level. Undefined means playback has stopped.
export function mouthAt(level: number): Mouth {
  return level < timing.mouthSmall ? 'closed' : level < timing.mouthWide ? 'small' : 'wide';
}

export class Motion {
  private base: Pose;
  private reaction?: { pose: Pose; until: number } | undefined;
  private time = 0;
  private entered = 0;
  private nextBlink = 0;
  private doubleBlink = false;
  private level: number | undefined;
  options = { ...defaults };

  constructor(pose: Pose = 'normal', private readonly random = Math.random) {
    this.base = pose;
    this.reset();
  }

  get pose() { return this.reaction?.pose ?? this.base; }

  setPose(pose: Pose) {
    if (pose === this.base && !this.reaction) return;
    this.base = pose;
    this.reaction = undefined;
    this.reset();
  }

  react(pose: Pose, durationMs: number) {
    this.reaction = { pose, until: this.time + durationMs };
    this.reset();
  }

  private reset() {
    this.entered = this.time;
    this.scheduleBlink();
  }

  private scheduleBlink() {
    this.nextBlink = this.time + (timing.blinkMin + this.random() * timing.blinkSpan) / this.options.frequency;
    this.doubleBlink = this.random() < timing.doubleProbability;
  }

  private eyes(defaultEyes: Eyes): Eyes {
    if (!this.options.blink || defaultEyes === 'closed') return defaultEyes;
    const elapsed = this.time - this.nextBlink;
    if (elapsed < 0) return defaultEyes;
    if (elapsed >= (this.doubleBlink ? 2 * timing.blinkDuration + timing.doubleGap : timing.blinkDuration)) {
      this.scheduleBlink();
      return defaultEyes;
    }
    const phase = elapsed >= timing.blinkDuration + timing.doubleGap ? elapsed - timing.blinkDuration - timing.doubleGap : elapsed;
    if (phase >= timing.blinkDuration) return defaultEyes;
    if (phase < timing.closedStart || phase >= timing.closedEnd) return 'half';
    return 'closed';
  }

  advance(milliseconds: number, amplitude?: number): Frame {
    this.time += milliseconds * this.options.speed;
    if (this.reaction && this.time >= this.reaction.until) {
      this.reaction = undefined;
      this.reset();
    }
    const frame = still(this.pose);
    const elapsed = this.time - this.entered;
    frame.eyes = this.eyes(frame.eyes);
    if (this.options.breathe) {
      const [period, range] = timing.poses[this.pose] as [number, number];
      const phase = elapsed * this.options.frequency * Math.PI * 2 / period;
      const bounce = this.pose === 'happy' && elapsed < timing.bounce ? 3 * Math.sin(Math.PI * elapsed / timing.bounce) : 0;
      frame.y = Math.round(range * Math.sin(phase) - bounce);
    }
    if (this.options.talk && amplitude !== undefined) {
      this.level = this.level === undefined ? amplitude : (1 - timing.smoothing) * this.level + timing.smoothing * amplitude;
      frame.mouth = mouthAt(this.level);
    } else {
      this.level = undefined;
    }
    return frame;
  }
}
