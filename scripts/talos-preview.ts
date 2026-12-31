import { portraitPath, talosRoot } from './assets.mjs';
import { createServer } from 'node:http';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { personaVersion } from '@gaasify/contracts/persona';
import profile from '../packages/contracts/src/persona.json' with { type: 'json' };
import { mockTalos } from './talos-mock.js';
import { conversationPath, prefix } from '../services/talos/src/protocol.js';
import { maxPhotoTurnBytes, photoPath } from '../services/talos/src/photo.js';
import { maxWavBytes } from '../services/talos/src/wav.js';
import { build } from 'esbuild';
import { atlas, frames, poses } from '../packages/animation/src/motion.js';

const live = process.argv.includes('--live');
const buildOnly = process.argv.includes('--build');
const built = process.argv.includes('--built');
const output = '.build/talos-simulator';
const file = buildOnly || built ? '' : process.env.TALOS_DEVICE_FILE || (live ? 'config/talos-preview.local.json' : '');
const port = live ? 4174 : 4173;
const bundle = built ? undefined : await build({ entryPoints: ['services/talos/src/app.tsx'], bundle: true, jsx: 'automatic',
  define: { __TALOS_REMOTE__: String(!!file) }, minify: true, write: false, outfile: 'app.js' });
const paths = new Map<string, [string, string]>([
  ['/', ['services/talos/src/index.html', 'text/html; charset=utf-8']],
  ['/capture.js', ['services/talos/src/capture.js', 'text/javascript']],
  ['/style.css', ['services/talos/src/style.css', 'text/css']],
  ['/img/gaasify.png', [portraitPath('gaasify'), 'image/png']],
]);
for (const pose of poses) {
  paths.set('/img/' + atlas(pose), [join(talosRoot, atlas(pose)), 'image/png']);
  for (const frame of frames(pose)) paths.set('/img/' + frame.rgb565, [join(talosRoot, frame.rgb565), 'application/octet-stream']);
}
const destination = (path: string) => join(output, path === '/' ? 'index.html' : path);
if (buildOnly) {
  await mkdir(output, { recursive: true });
  for (const [path, [source]] of paths) {
    const target = destination(path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
  }
  await writeFile(join(output, 'app.js'), bundle!.outputFiles[0]!.contents);
  const info = { personaVersion, sourceCommit: profile.sourceCommit, builtAt: new Date().toISOString() };
  await writeFile(join(output, 'build-info.json'), JSON.stringify(info, null, 2) + '\n');
  console.log('Talos simulator:', output, info);
  process.exit(0);
}
if (built) {
  const info = JSON.parse(await readFile(join(output, 'build-info.json'), 'utf8'));
  if (info.personaVersion !== personaVersion) throw new Error('Rebuild the simulator for the current persona');
  for (const [path, [, type]] of paths) paths.set(path, [destination(path), type]);
  paths.set('/app.js', [destination('/app.js'), 'text/javascript']);
  paths.set('/build-info.json', [destination('/build-info.json'), 'application/json']);
}
const local = file ? undefined : await mockTalos(process.argv.includes('--edit-demo'), process.env.TALOS_TEST_PCM_DIR);
const remote = file ? JSON.parse(await readFile(file, 'utf8')) : undefined;
if (remote && (!/^https:\/\/[a-zA-Z0-9.-]+$/.test(remote.url) || !/^[a-f0-9]{16}\.[a-f0-9]{64}$/.test(remote.token))) {
  throw new Error('Invalid device configuration');
}
createServer(async (req, res) => {
  const path = req.url ?? '';
  if (req.headers.host !== '127.0.0.1:' + port) return res.writeHead(403).end();
  if (path === '/preview/muse-events' && local && req.method === 'GET' && req.headers['x-talos'] === '1') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(await local.museEvents()));
    return;
  }
  if ((path === '/preview/discord' || path === '/preview/muse') && local) {
    if (req.method !== 'POST' || req.headers['x-talos'] !== '1') return res.writeHead(403).end();
    try {
      const result = path === '/preview/muse' ? await local.postMuse() : await local.postDiscord();
      res.writeHead(202, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
    } catch { res.writeHead(503).end(); }
    return;
  }
  const audio = /^\/api\/v1\/talos\/audio\/[0-9a-f-]{36}$/.test(path);
  const talk = path === photoPath || path === conversationPath || path === conversationPath + '/audio' || path === conversationPath + '/confirm';
  if (path === prefix + 'state' || path === prefix + 'events' || audio || talk) {
    if (req.headers['x-talos'] !== '1' || (req.method !== 'GET' && req.method !== 'POST') ||
        (req.method === 'GET') !== (path === prefix + 'state' || audio)) return res.writeHead(403).end();
    try {
      const chunks: Buffer[] = [];
      const limit = path === photoPath ? maxPhotoTurnBytes : path === conversationPath ? maxWavBytes : talk ? 4096 : 512;
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > limit) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const headers: Record<string, string> = {};
      for (const name of ['x-talos-voice', 'x-talos-muse', 'x-talos-busy', 'x-talos-audio-retry', 'x-talos-session', 'x-talos-turn', 'x-talos-speak', 'x-talos-confirm', 'content-type']) {
        const value = req.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }
      const result = remote ? await fetch(remote.url + path, {
        method: req.method, headers: { Authorization: 'Bearer ' + remote.token, 'content-type': 'application/json', ...headers },
        ...(body.length ? { body } : {}), signal: AbortSignal.timeout(talk ? 32000 : 15000), redirect: 'error',
      }) : await local!.send(path, body.length ? new Uint8Array(body) : undefined, headers);
      res.writeHead(result.status, { 'Content-Type': result.headers.get('content-type') ?? 'application/json', 'Cache-Control': 'no-store' });
      res.end(Buffer.from(await result.arrayBuffer()));
    } catch { res.writeHead(503).end(); }
    return;
  }
  const asset = paths.get(path);
  if (req.method !== 'GET' || (!asset && path !== '/app.js')) {
    res.writeHead(404).end();
    return;
  }
  try {
    const body = asset ? await readFile(asset[0]) : bundle!.outputFiles[0]!.contents;
    res.writeHead(200, { 'Content-Type': asset?.[1] ?? 'text/javascript', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
    res.end(body);
  } catch { res.writeHead(500).end(); }
}).listen(port, '127.0.0.1', () => console.log('GaaSify Talos http://127.0.0.1:' + port + '/ · ' + (remote ? 'remote API' : 'local API')));
