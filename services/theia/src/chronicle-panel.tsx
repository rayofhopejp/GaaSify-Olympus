import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { display } from '../../bot/src/chronicle.js';
import { localTime } from './model.js';

type Entry = ReturnType<typeof display>;
type Settings = { version: number; hasKey: boolean; discord: boolean; slack: boolean; delayNight: boolean };

async function request(path: string, csrf: string, body?: object) {
  const response = await fetch('/api/' + path, { cache: 'no-store', method: body ? 'POST' : 'GET',
    headers: { 'X-Theia': '1', 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw new Error();
  return response.json();
}

export function ChronicleSettings({ csrf }: { csrf: string }) {
  const [settings, setSettings] = useState<Settings>();
  const [key, setKey] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function load(body?: object) {
    setBusy(true);
    setMessage('');
    try {
      if (body) {
        setKey('');
        const result = await request('chronicle-settings', csrf, { ...body, version: settings?.version });
        setKey(result.key ?? '');
        setMessage('設定を更新しました。');
      }
      setSettings(await request('chronicle-settings', csrf));
    } catch {
      setMessage('設定を確認できません。最新の状態を読み直してください。');
    } finally { setBusy(false); }
  }
  useEffect(() => {
    void load();
    const clear = () => setKey('');
    window.addEventListener('pagehide', clear);
    return () => window.removeEventListener('pagehide', clear);
  }, [csrf]);

  return <section className="muse-settings">
    <h3>神の日誌</h3>
    <p>Codex専用キーで開発記録を追加できます。本文と感想は家族とMuseに公開されます。日誌の要約は共有メモリに自動で追加されます。</p>
    {settings && <fieldset disabled={busy}>
      <div className="row wrap">
        <button onClick={() => {
          if (!settings.hasKey || window.confirm('現在のキーを失効させて再発行しますか？')) void load({ action: 'issue' });
        }}>{settings.hasKey ? 'キーを再発行' : 'キーを発行'}</button>
        <button disabled={!settings.hasKey} onClick={() => void load({ action: 'revoke' })}>キーを失効</button>
      </div>
      <form key={settings.version} onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void load({ action: 'save', discord: data.has('discord'), slack: data.has('slack'), delayNight: data.has('delayNight') });
      }}>
        <label className="check"><input name="discord" type="checkbox" defaultChecked={settings.discord} />Discordへ投稿</label>
        <label className="check"><input name="slack" type="checkbox" defaultChecked={settings.slack} />Slackへ投稿（Webhook登録時）</label>
        <label className="check"><input name="delayNight" type="checkbox" defaultChecked={settings.delayNight} />21:00〜09:00は朝まで保留</label>
        <p className="hint">時刻はTheiaの設定に従います。全体の通知を停止中も日誌は保存されます。</p>
        <button>投稿設定を保存</button>
      </form>
    </fieldset>}
    {key && <><p>一度だけ表示します。安全な保管庫に保存してください。</p><code>{key}</code>
      <button onClick={() => setKey('')}>キーを隠す</button></>}
    {message && <p role="status">{message}</p>}
    <button disabled={busy} onClick={() => void load()}>再読み込み</button>
  </section>;
}

const statuses = { pending: '待機中', running: '処理中', done: '完了', failed: '失敗', skipped: '対象外', uncertain: '配信結果が不明' };
function EditEntry({ entry, save }: { entry: Entry; save: (body: object) => void }) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const lines = (key: string) => String(data.get(key)).split('\n').map(s => s.trim()).filter(Boolean);
    save({ action: 'edit', title: data.get('title'), summary: data.get('summary'), tags: lines('tags'), links: lines('links') });
  }
  return <form onSubmit={submit}>
    <label>タイトル<input name="title" required maxLength={100} defaultValue={entry.title} /></label>
    <label>要約<textarea name="summary" required rows={6} maxLength={2000} defaultValue={entry.summary} /></label>
    <label>タグ（1行に1つ）<textarea name="tags" defaultValue={entry.tags.join('\n')} /></label>
    <label>リンク（1行に1つ）<textarea name="links" defaultValue={entry.links.join('\n')} /></label>
    <button>変更を保存</button>
  </form>;
}

export function ChroniclePanel({ csrf, zone, close }: { csrf: string; zone: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [entries, setEntries] = useState<Entry[]>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function load(body?: object) {
    setBusy(true);
    setMessage('');
    try {
      if (body) await request('chronicle', csrf, body);
      const data = await request('chronicle', csrf);
      setEntries(data.entries);
      if (body) setMessage('保存しました。');
    } catch { setMessage('内容を確認し、最新の日誌を読み直してください。'); }
    finally { setBusy(false); }
  }
  useEffect(() => { dialog.current?.showModal(); void load(); }, [csrf]);
  return <dialog className="chronicle" ref={dialog} onCancel={close}>
    <div className="row"><h2>神の日誌</h2><button onClick={close}>閉じる</button></div>
    <button disabled={busy} onClick={() => void load()}>更新</button>
    {message && <p role="status">{message}</p>}
    {entries?.length === 0 && <p>開発の日誌はまだありません。</p>}
    {entries?.map(entry => {
      const save = (body: object) => void load({ id: entry.id, version: entry.version, ...body });
      const running = [entry.generation, entry.discord, entry.slack].includes('running');
      return <details key={entry.id}>
        <summary><time>{localTime(entry.createdAt, zone).slice(0, 16).replace('T', ' ')}</time>{entry.title}</summary>
        <p className="defense">{entry.summary}</p>
        {entry.reflection && <blockquote>{entry.reflection}</blockquote>}
        <p>{entry.tags.map(tag => '#' + tag).join(' ')}</p>
        {entry.links.map(link => <p key={link}><a href={link} target="_blank" rel="noopener noreferrer">{link}</a></p>)}
        {entry.version !== undefined && <fieldset disabled={busy || running} key={entry.version}>
          <p className="hint">感想 {statuses[entry.generation!]} · Discord {statuses[entry.discord!]} · Slack {statuses[entry.slack!]}</p>
          <div className="row wrap">
            {entry.generation === 'failed' && <button onClick={() => save({ action: 'regenerate' })}>感想を再生成</button>}
            {(['discord', 'slack'] as const).map(channel => entry[channel] === 'failed' &&
              <button key={channel} onClick={() => save({ action: 'retry', channel })}>{channel === 'discord' ? 'Discord' : 'Slack'}に再投稿</button>)}
          </div>
          <details><summary>編集</summary>
            <p className="hint">タイトルや要約を変えると感想を作り直します。投稿済みの内容は変わりません。</p>
            <EditEntry entry={entry} save={save} />
          </details>
          <button onClick={() => {
            if (window.confirm('この日誌を削除しますか？ 投稿済みの通知と共有メモリは残ります。')) save({ action: 'delete' });
          }}>日誌を削除</button>
        </fieldset>}
      </details>;
    })}
  </dialog>;
}
