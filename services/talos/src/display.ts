import { loadAtlas, paintAtlas, renderer } from '../../../packages/animation/src/browser.js';
import { background, cell, frames, size } from '../../../packages/animation/src/motion.js';
import type { Frame, Pose } from '../../../packages/animation/src/motion.js';

export function decode565(bytes: ArrayBuffer) {
  if (bytes.byteLength !== size * size * 2) throw new Error('Invalid RGB565 size');
  const view = new DataView(bytes);
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const value = view.getUint16(i * 2, true);
    const red = value >> 11;
    const green = (value >> 5) & 63;
    const blue = value & 31;
    pixels[i * 4] = (red << 3) | (red >> 2);
    pixels[i * 4 + 1] = (green << 2) | (green >> 4);
    pixels[i * 4 + 2] = (blue << 3) | (blue >> 2);
    pixels[i * 4 + 3] = 255;
  }
  return pixels;
}

async function loadRaw(pose: Pose) {
  const result = await Promise.all(frames(pose).map(async frame => {
    const response = await fetch('/img/' + frame.rgb565);
    if (!response.ok) throw new Error('RGB565 unavailable');
    return new ImageData(decode565(await response.arrayBuffer()), size, size);
  }));
  return result;
}

function drawSleepMarks(ctx: CanvasRenderingContext2D, y: number) {
  ctx.save();
  ctx.fillStyle = '#d4bcff';
  ctx.font = 'bold 13px sans-serif';
  ctx.fillText('z', 178, 80 + y);
  ctx.font = 'bold 17px sans-serif';
  ctx.fillText('z', 189, 67 + y);
  ctx.font = 'bold 23px sans-serif';
  ctx.fillText('Z', 202, 53 + y);
  ctx.restore();
}

export function display(canvas: HTMLCanvasElement, raw: boolean, failed: () => void) {
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = background;
  if (raw) return renderer(loadRaw, (images, frame) => {
    const [x, y] = cell(frame);
    ctx.fillRect(0, 0, size, size);
    ctx.putImageData(images[y! * 3 + x!]!, 0, frame.y);
    if (frame.pose === 'sleep') drawSleepMarks(ctx, frame.y);
  }, failed);
  return renderer(loadAtlas, (image, frame: Frame) => {
    paintAtlas(ctx, image, frame, frame.y);
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillRect(0, 0, size, size);
    ctx.globalCompositeOperation = 'source-over';
    if (frame.pose === 'sleep') drawSleepMarks(ctx, frame.y);
  }, failed);
}
