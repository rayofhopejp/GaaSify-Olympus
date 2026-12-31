import { buildAtlases } from './build-atlases.mjs';
import { build } from 'esbuild';
import { copyFile, rm } from 'node:fs/promises';

const outdir = '.build/theia';
await build({ entryPoints: ['services/theia/src/lambda.ts'], bundle: true, platform: 'node', target: 'node22', format: 'cjs', external: ['sharp'], outdir });
await build({ entryPoints: ['services/theia/src/app.tsx'], bundle: true, minify: true, jsx: 'automatic', outdir });
for (const file of ['index.html', 'style.css']) await copyFile('services/theia/src/' + file, outdir + '/' + file);
await copyFile('services/talos/src/capture.js', outdir + '/capture.js');
await buildAtlases(outdir + '/img');
await rm(outdir + '/chan.png', { force: true });
