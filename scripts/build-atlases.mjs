import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { talosRoot } from './assets.mjs';

export async function buildAtlases(output) {
  const manifest = JSON.parse(await readFile(join(talosRoot, 'manifest.json'), 'utf8'));
  const { width, height } = manifest;
  const raw = { width: width * manifest.mouths.length, height: height * manifest.eyes.length, channels: 4 };
  const stride = width * raw.channels;
  for (const pose of Object.values(manifest.states)) {
    const target = join(output, pose.atlas);
    await mkdir(dirname(target), { recursive: true });
    const sheet = Buffer.alloc(raw.width * raw.height * raw.channels);
    for (const { png, atlasCell: [x, y] } of pose.frames) {
      const { data, info } = await sharp(join(talosRoot, png)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (info.width !== width || info.height !== height) throw new Error('Invalid frame: ' + png);
      // Copy RGBA rows directly to preserve the original colors at translucent edges.
      for (let row = 0; row < height; row++) {
        const offset = ((y * height + row) * raw.width + x * width) * raw.channels;
        data.copy(sheet, offset, row * stride, (row + 1) * stride);
      }
    }
    await sharp(sheet, { raw }).png().toFile(target);
  }
}
