import { atlas, poses } from '../../../packages/animation/src/motion.js';
import { portraits } from '@gaasify/contracts/expressions';

export const assets = new Map<string, [string, string]>([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/capture.js', ['capture.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
for (const name of Object.keys(portraits)) {
  const file = 'img/' + name + '.png';
  assets.set('/' + file, [file, 'image/png']);
}
for (const pose of poses) {
  const file = 'img/' + atlas(pose);
  assets.set('/' + file, [file, 'image/png']);
}
