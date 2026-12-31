import { readFile } from 'node:fs/promises';
import { parseChronicle, safeChronicle, uuid } from '@gaasify/contracts/chronicle';

// Accept a prepared local entry. Retrying the same file preserves its clientEntryId.
async function submit() {
  const file = process.argv[2];
  if (!file?.endsWith('.local.json') || process.argv.length !== 3) throw new Error();
  const { clientEntryId, ...fields } = JSON.parse(await readFile(file, 'utf8'));
  const data = parseChronicle(fields);
  if (!data || !safeChronicle(data) || typeof clientEntryId !== 'string' || !uuid.test(clientEntryId)) {
    console.error('日誌の項目、識別子、公開してよい内容かを確認してください。');
    return false;
  }
  const { url, key } = JSON.parse(await readFile('config/chronicle.local.json', 'utf8'));
  if (typeof url !== 'string' || !/^https:\/\/[a-z0-9.-]+\/?$/i.test(url) ||
      typeof key !== 'string' || !/^[0-9a-f]{64}$/i.test(key)) throw new Error();
  const result = await fetch(new URL('/api/v1/chronicle/entries', url), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ clientEntryId, ...data }),
  });
  if (!result.ok) {
    const wait = Number(result.headers.get('Retry-After'));
    console.error('日誌の受付に失敗しました。HTTP ' + result.status + (wait > 0 ? ' / 再試行まで ' + wait + ' 秒' : ''));
    return false;
  }
  const { id, status } = await result.json();
  if (typeof id !== 'string' || !/^\d{13}-[a-f0-9-]{36}$/.test(id) || !['accepted', 'deleted'].includes(status)) throw new Error();
  console.log(id, status);
  return status === 'accepted';
}

try {
  if (!await submit()) process.exitCode = 1;
} catch {
  console.error('日誌の入力ファイル、接続設定、通信状態を確認してください。再送時は同じファイルを使います。');
  process.exitCode = 1;
}
