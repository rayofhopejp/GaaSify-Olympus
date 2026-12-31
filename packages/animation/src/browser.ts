import { atlas, cell, size } from './motion.js';
import type { Frame, Motion, Pose } from './motion.js';

const atlases = new Map<Pose, Promise<HTMLImageElement>>();

export function loadAtlas(pose: Pose) {
  const cached = atlases.get(pose);
  if (cached) return cached;
  const image = new Image();
  image.src = '/img/' + atlas(pose);
  const ready = image.decode().then(() => image).catch(error => {
    atlases.delete(pose);
    throw error;
  });
  atlases.set(pose, ready);
  return ready;
}

// Keep the last complete frame on screen during decoding. Ignore superseded requests.
export function renderer<T>(load: (pose: Pose) => Promise<T>, draw: (source: T, frame: Frame) => void,
  failed: () => void) {
  let requested: Pose | undefined;
  let source: T | undefined;
  let latest: Frame;
  let version = 0;
  function show(frame: Frame) {
    latest = frame;
    if (frame.pose !== requested) {
      requested = frame.pose;
      source = undefined;
      const request = ++version;
      load(frame.pose).then(data => {
        if (request !== version) return;
        source = data;
        draw(data, latest);
      }).catch(() => { if (request === version) failed(); });
    } else if (source) draw(source, frame);
  }
  return { show, dispose() { version++; requested = undefined; source = undefined; } };
}

export function paintAtlas(ctx: CanvasRenderingContext2D, image: HTMLImageElement, frame: Frame, y = 0) {
  const [column, row] = cell(frame);
  ctx.clearRect(0, 0, size, size);
  ctx.drawImage(image, column! * size, row! * size, size, size, 0, y, size, size);
}

// Single clock for all active views. Stop timers when all views are paused.
const viewers = new Set<(ms: number) => void>();
let timer: number | undefined;
let previous = 0;
function tick() {
  const now = performance.now();
  const elapsed = Math.min(150, now - previous);
  previous = now;
  if (!document.hidden) for (const view of viewers) view(elapsed);
}

export function play(motion: Motion, draw: (frame: Frame) => void, amplitude?: () => number | undefined) {
  let last: Frame | undefined;
  const update = (ms: number) => {
    const frame = motion.advance(ms, amplitude?.());
    if (last && frame.pose === last.pose && frame.eyes === last.eyes && frame.mouth === last.mouth && frame.y === last.y) return;
    last = frame;
    draw(frame);
  };
  update(0);
  viewers.add(update);
  if (timer === undefined) {
    previous = performance.now();
    timer = window.setInterval(tick, 50);
  }
  return () => {
    viewers.delete(update);
    if (!viewers.size) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
}
