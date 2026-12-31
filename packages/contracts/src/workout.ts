// The clock accepts monotonic milliseconds. No browser, display or network dependencies.
export const activities = { エアロバイク: 5, 散歩: 3, ダンス: 5, その他: 3 } as const;
export type Activity = keyof typeof activities;
export type Intensity = { mets: number; basis: string };

// 2024 Adult Compendium of Physical Activities. Use the nearest level-walking band.
export function walkingIntensity(note: string, minutes: number): Intensity | undefined {
  const text = note.normalize('NFKC').toLowerCase();
  const distances = [...text.matchAll(/(\d+(?:\.\d+)?)\s*(?:km|キロ(?:メートル)?)/g)];
  if (distances.length !== 1 || /坂|登|山|階段|走|荷物|傾斜|雪|砂|自転車|バイク|目標|予定|未満|以上|以下|残り|時速|\/h|分(?:ごと|あたり)/.test(text)) return;
  const km = Number(distances[0]![1]);
  const speed = km * 60 / minutes;
  if (speed < 0.5 || speed > 8.9) return;
  const mph = speed / 1.609344;
  const bands = [[2, 2.3], [2.45, 2.8], [2.65, 3], [3.45, 3.8], [3.95, 4.8], [4.45, 5.5], [4.95, 7]] as const;
  const mets = bands.find(([end]) => mph < end)?.[1] ?? 8.5;
  return { mets, basis: `約${km}km ÷ ${minutes}分 ＝ 時速約${Number(speed.toFixed(1))}km。平地を歩いた場合の目安です。` };
}
export const cheers = [
  'おおっ！ 始めたな、おぬし！',
  'ふふん、我も一緒だぞ！',
  'いいぞ！ おぬしの調子でな！',
  'その一歩、我は好きだぞ！',
  '力を抜いて楽しむがよい！',
  'うむ、いい調子なのだ！',
  'おぬしのリズムでいこう！',
  'ふふん！ ここが舞台だぞ！',
  '我もつい弾んでしまうぞ！',
  '休みたいときは休むがよい！',
  'おおっ、よくやっておるぞ！',
  '今日のこの時間、いいものだな！',
] as const;
export const defaults = { interval: 270, firstInterval: 5, fixed: true };
export type Timing = typeof defaults;
export type Cue = { kind: 'fixed'; index: number } | { kind: 'context'; seconds: number };
export function fixedSeconds(seconds: number, initial: number, random: number) {
  const average = Math.min(120, initial * (1 + Math.min(seconds, 300) / 60));
  return Math.round(average * (0.8 + random * 0.4));
}

export class WorkoutClock {
  private elapsed = 0;
  private started: number | undefined;
  private nextFixed: number;
  private nextContext: number;
  private order: number[] = [];
  private last?: number;
  private stopped = false;
  pauses = 0;
  constructor(private readonly timing: Timing, private readonly random = Math.random) {
    this.nextFixed = fixedSeconds(0, timing.firstInterval, random());
    this.nextContext = timing.interval;
  }
  private nextCheer() {
    if (!this.order.length) {
      this.order = cheers.map((_, index) => index);
      for (let i = this.order.length - 1; i > 0; i--) {
        const j = Math.floor(this.random() * (i + 1));
        [this.order[i], this.order[j]] = [this.order[j]!, this.order[i]!];
      }
      if (this.order.at(-1) === this.last) this.order.unshift(this.order.pop()!);
    }
    return this.last = this.order.pop()!;
  }
  resume(now: number) {
    if (!this.stopped && this.started === undefined) this.started = now;
  }
  seconds(now: number) {
    return Math.floor((this.elapsed + (this.started === undefined ? 0 : now - this.started)) / 1000);
  }
  pause(now: number) {
    if (this.started === undefined) return;
    this.elapsed += now - this.started;
    this.started = undefined;
    this.pauses++;
  }
  stop(now: number) {
    if (this.started !== undefined) this.elapsed += now - this.started;
    this.started = undefined;
    this.stopped = true;
  }
  tick(now: number): Cue | undefined {
    if (this.started === undefined) return;
    const seconds = this.seconds(now);
    if (seconds >= this.nextContext) {
      this.nextContext = seconds + this.timing.interval;
      this.nextFixed = seconds + fixedSeconds(seconds, this.timing.firstInterval, this.random());
      return { kind: 'context', seconds };
    }
    if (this.timing.fixed && seconds >= this.nextFixed && seconds < 1800) {
      this.nextFixed = seconds + fixedSeconds(seconds, this.timing.firstInterval, this.random());
      return { kind: 'fixed', index: this.nextCheer() };
    }
    return;
  }
}

export interface CoachInput {
  activity: Activity;
  custom?: string;
  seconds: number;
  pauses: number;
  loops: number;
  final: boolean;
  previous: string[];
  image?: string;
}
export const coachSchema = {
  type: 'object', additionalProperties: false, required: ['reply', 'expression'],
  properties: { reply: { type: 'string' }, expression: { type: 'string', enum: ['happy', 'encourage', 'normal'] } },
};
export const maxCheerLength = 70;
