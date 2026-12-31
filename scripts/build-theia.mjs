import { buildAtlases } from './build-atlases.mjs';
import { build } from 'esbuild';
import { copyFile, rm } from 'node:fs/promises';
import { icons } from '@iconify-json/noto';
import symbols from '../services/theia/src/registry-icons.json' with { type: 'json' };

const outdir = '.build/theia';
// Only the twelve printable symbols belong in the Lambda package.
const labelIcons = {
  name: 'label-icons',
  setup(builder) {
    builder.onLoad({ filter: /@iconify-json\/noto\/index\.m?js$/ }, () => ({
      contents: 'export const icons = ' + JSON.stringify({
        icons: Object.fromEntries(Object.values(symbols).map(name => [name, icons.icons[name]])),
      }),
      loader: 'js',
    }));
  },
};
await build({ entryPoints: ['services/theia/src/lambda.ts'], bundle: true, platform: 'node', target: 'node22', format: 'cjs',
  external: ['sharp'], plugins: [labelIcons], outdir });
await build({ entryPoints: ['services/theia/src/app.tsx'], bundle: true, minify: true, jsx: 'automatic', outdir });
for (const file of ['index.html', 'style.css']) await copyFile('services/theia/src/' + file, outdir + '/' + file);
await copyFile('services/talos/src/capture.js', outdir + '/capture.js');
await buildAtlases(outdir + '/img');
await rm(outdir + '/chan.png', { force: true });
