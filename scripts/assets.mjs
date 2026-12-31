import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import profile from '../packages/contracts/src/persona.json' with { type: 'json' };

const root = resolve(import.meta.dirname, '..');
const relativePath = 'assets/gaasify-assets';
const assetsRoot = join(root, relativePath);
export const talosRoot = join(assetsRoot, 'talos');
const help = 'GaaSify-assets を取得してください。git submodule update --init --recursive を実行します。';

export function portraitPath(name) {
  if (name === 'gaasify') return join(assetsRoot, 'icons', 'gaasify.png');
  return join(assetsRoot, 'portraits', (name === 'angry' ? 'review' : name) + '.png');
}

const runGit = promisify(execFile);
async function git(...args) {
  return (await runGit('git', args, { cwd: root, encoding: 'utf8' })).stdout.trim();
}

async function checkAssets() {
  if (!existsSync(join(assetsRoot, '.git')) || !existsSync(join(talosRoot, 'manifest.json')) ||
      !existsSync(portraitPath('gaasify'))) {
    throw new Error(help);
  }
  if (await git('-C', assetsRoot, 'rev-parse', 'HEAD') !== profile.sourceCommit ||
      await git('-C', assetsRoot, 'status', '--porcelain')) {
    throw new Error('Assetsの版または作業ツリーを確認してください。期待するコミット ' + profile.sourceCommit);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.includes('--fetch')) {
    await git('submodule', 'update', '--init', '--recursive', '--', relativePath);
  }
  await checkAssets();
}
