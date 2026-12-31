import { portraitPath } from './assets.mjs';
import { mkdir } from 'node:fs/promises';
import sharp from 'sharp';
import { portraits } from '../packages/contracts/src/expressions.ts';

const target = process.argv[2];
if (target !== 'bot' && target !== 'theia') throw new Error('Expected bot or theia');
const folder = '.build/' + target + '/img';
await mkdir(folder, { recursive: true });
for (const name of Object.keys(portraits)) {
  if (target === 'bot' && (name === 'gaasify' || name === 'thinking')) continue;
  const file = name + '.png';
  await sharp(portraitPath(name)).resize(target === 'bot' ? 192 : 384).png().toFile(folder + '/' + file);
}
