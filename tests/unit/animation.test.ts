import { talosRoot } from '../../scripts/assets.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import sharp from 'sharp';
import { atlas, cell, frames, Motion, mouthAt, poses, size, still } from '../../packages/animation/src/motion.js';
import { Voice, PlaybackError } from '../../packages/animation/src/voice.js';
import { renderer } from '../../packages/animation/src/browser.js';
import { decode565 } from '../../services/talos/src/display.js';
import { parseState } from '../../services/talos/src/input.js';

test('all 10 poses map the 9 eye and mouth combinations to matching PNG and RGB565 assets', () => {
  assert.equal(size, 240);
  assert.equal(poses.length, 10);
  for (const pose of poses) {
    const sheet = readFileSync(talosRoot + '/' + atlas(pose));
    assert.equal(sheet.readUInt32BE(16), 720);
    assert.equal(sheet.readUInt32BE(20), 720);
    assert.equal(frames(pose).length, 9);
    assert.ok(cell(still(pose)));
    for (const [y, eyes] of (['open', 'half', 'closed'] as const).entries()) {
      for (const [x, mouth] of (['closed', 'small', 'wide'] as const).entries()) {
        assert.deepEqual(cell({ pose, eyes, mouth, y: 0 }), [x, y]);
        const frame = frames(pose).find(f => f.eyes === eyes && f.mouth === mouth)!;
        assert.equal(statSync(talosRoot + '/' + frame.rgb565).size, 115200);
        assert.ok(statSync(talosRoot + '/' + frame.png).isFile());
      }
    }
  }
});

test('Theia builds the official atlas layout without altering visible RGBA pixels', async () => {
  for (const pose of poses) {
    const expected = await sharp(talosRoot + '/' + atlas(pose)).raw().toBuffer();
    const actual = await sharp('.build/theia/img/' + atlas(pose)).raw().toBuffer();
    assert.equal(actual.length, expected.length);
    for (let i = 0; i < actual.length; i += 4) {
      if (expected[i + 3] === 0 && actual[i + 3] === 0) continue;
      if (actual.readUInt32LE(i) !== expected.readUInt32LE(i)) assert.fail(pose + ' pixel ' + i / 4);
    }
  }
});

test('randomized blinks restore the pose default without disturbing speech', () => {
  const motion = new Motion('normal', () => 0);
  assert.equal(motion.advance(2100).eyes, 'half');
  assert.equal(motion.advance(100).eyes, 'half');
  assert.deepEqual(motion.advance(50, 0.3).mouth, 'wide');
  assert.equal(motion.advance(0, 0.3).eyes, 'closed');
  assert.equal(motion.advance(100).eyes, 'half');
  assert.equal(motion.advance(50).eyes, 'half');
  assert.equal(motion.advance(140).eyes, 'closed');
  assert.deepEqual(motion.advance(150), { ...still('normal'), y: -2 });
  const single = new Motion('listen', () => 0.5);
  assert.equal(single.advance(2250).eyes, 'open');
  assert.equal(single.advance(1650).eyes, 'closed');
  assert.equal(single.advance(300).eyes, 'open');
});

test('half-open poses never open fully through single or double blinks', () => {
  for (const pose of poses.filter(name => still(name).eyes === 'half')) {
    for (const random of [0, 0.5]) {
      const motion = new Motion(pose, () => random);
      const states = Array.from({ length: 450 }, () => motion.advance(10).eyes);
      assert.ok(states.includes('closed'), pose);
      assert.ok(!states.includes('open'), pose);
      assert.equal(states.at(-1), 'half');
    }
  }
});

test('sleep, independent switches and temporary reactions respect the clock', () => {
  const motion = new Motion('sleep', () => 0);
  for (let i = 0; i < 200; i++) assert.equal(motion.advance(50).eyes, 'closed');
  motion.react('happy', 1000);
  assert.equal(motion.advance(300).pose, 'happy');
  assert.equal(motion.advance(700).pose, 'sleep');
  motion.react('thinking', 1000);
  motion.setPose('listen');
  assert.equal(motion.advance(1200).pose, 'listen');
  motion.options = { blink: false, breathe: false, talk: false, speed: 1, frequency: 1 };
  assert.deepEqual(motion.advance(3000, 0.5), still('listen'));
  motion.options.talk = true;
  assert.equal(motion.advance(0, 0.5).mouth, 'wide');
  assert.deepEqual(motion.advance(0), still('listen'));
  assert.deepEqual([0, 0.05, 0.2].map(mouthAt), ['closed', 'small', 'wide']);
  motion.options.speed = 2;
  motion.react('capture', 1000);
  assert.equal(motion.advance(500).pose, 'listen');
});

test('a stale image cannot replace the latest decoded pose', async () => {
  const images = new Map<string, (value: string) => void>();
  const drawn: string[] = [];
  const view = renderer<string>(pose => new Promise(resolve => images.set(pose, resolve)),
    (image, frame) => drawn.push(image + ':' + frame.mouth), assert.fail);
  view.show(still('happy'));
  view.show(still('listen'));
  view.show({ ...still('listen'), mouth: 'small' });
  images.get('listen')!('listen');
  images.get('happy')!('happy');
  await Promise.resolve();
  assert.deepEqual(drawn, ['listen:small']);
  view.dispose();
});

test('RGB565 decoding is little endian and validates byte length', () => {
  const data = new ArrayBuffer(115200);
  new Uint8Array(data).set([0, 248, 224, 7, 31, 0]);
  assert.deepEqual(Array.from(decode565(data).slice(0, 12)), [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]);
  assert.throws(() => decode565(new ArrayBuffer(2)));
});

test('simulated API only accepts known poses and bounded reaction times', () => {
  assert.deepEqual(parseState('{"pose":"review","durationMs":2000}'), { pose: 'review', durationMs: 2000 });
  for (const input of ['null', '{"pose":"unknown"}', '{"pose":"sleep","durationMs":-1}', '{"pose":"happy","url":"x"}']) {
    assert.throws(() => parseState(input));
  }
});

test('PCM recovery retries a truncated transfer before starting playback and respects cancellation', async t => {
  let starts = 0;
  let downloads = 0;
  let retries = 0;
  const gains: { gain: { value: number } }[] = [];
  const context = {
    state: 'running',
    createAnalyser: () => ({ connect: () => ({ connect() {} }) }),
    createGain: () => {
      const gain = { gain: { value: 1 }, connect() {} };
      gains.push(gain);
      return gain;
    },
    createMediaElementSource: () => ({ connect: () => ({ connect() {} }) }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(2) }),
    createBufferSource: () => ({ connect() {}, start() { starts++; }, stop() {}, disconnect() {} }),
    close() {},
  };
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: class { constructor() { return context; } } });
  const voice = new Voice(() => {});
  await voice.unlock();
  voice.connectMusic({} as HTMLAudioElement);
  t.after(() => { voice.dispose(); Reflect.deleteProperty(globalThis, 'AudioContext'); });
  const retry = async () => {
    retries++;
    return new Response(new Uint8Array(4), { headers: { 'Content-Type': 'audio/pcm; rate=16000' } });
  };
  await voice.pcm('first', async () => {
    downloads++;
    return new Response(new Uint8Array(2), { headers: { 'Content-Type': 'audio/pcm', 'Content-Length': '4' } });
  }, undefined, undefined, retry);
  assert.deepEqual([downloads, retries, starts], [1, 1, 1]);
  assert.equal(gains[1]?.gain.value, 0.2);
  voice.stop();
  assert.equal(gains[1]?.gain.value, 1);
  await assert.rejects(voice.pcm('expired', async () => new Response(null, { status: 410 }), undefined, undefined, retry),
    (e: unknown) => e instanceof PlaybackError && e.reason === 'expired');
  await voice.pcm('cancelled', async () => { voice.stop(); throw new Error(); }, undefined, undefined, retry);
  assert.deepEqual([downloads, retries, starts], [1, 1, 1]);
});
