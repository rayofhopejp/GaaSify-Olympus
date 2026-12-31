import { useState } from 'react';
import type { FormEvent } from 'react';
import type { BotRule } from '@gaasify/contracts/bot';
import { categories } from './model.js';
import { ChronicleSettings } from './chronicle-panel.js';
import { TalosUtterances } from './talos-utterances.js';
import { MuseSettings } from './muse-settings.js';
import { XPanel } from './x-panel.js';
import { MotionSetting } from './portrait.js';
import type { MemoryItem } from './memory.js';
import type { Settings } from './settings.js';

export interface SettingsData {
  scope: 'personal' | 'shared';
  settings: Settings;
  rules: BotRule[];
  version: number;
  items: MemoryItem[];
  memoryVersion: string;
}

export function SettingsPanel({ data, csrf, busy, error, close, save, loadMemory }: {
  data: SettingsData; csrf: string; busy: boolean; error: string; close: () => void;
  save: (path: string, body: unknown) => Promise<boolean>;
  loadMemory: (scope: 'personal' | 'shared') => Promise<boolean>;
}) {
  const [section, setSection] = useState<'settings' | 'rules' | 'memory' | 'muse' | 'utterances' | 'chronicle' | 'x'>(location.hash.startsWith('#x-guard-') ? 'x' : 'settings');
  const [editing, setEditing] = useState<BotRule>();
  const [mealEnabled, setMealEnabled] = useState(data.settings.meal.kcal !== null);
  const { scope } = data;
  const [operation, setOperation] = useState(() => crypto.randomUUID());
  const [message, setMessage] = useState('');
  const config = data.settings;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key));
    const fields = text('fields');
    const settings: Settings = {
      weightKg: Number(text('weightKg')),
      meal: { kcal: mealEnabled ? Number(text('kcal')) : null, cutoff: mealEnabled ? text('cutoff') : config.meal.cutoff },
      monthlyBudgetUsd: Number(text('budget')), warningIntervalHours: Number(text('warning')),
      monitoringEnabled: form.has('monitoring'), notificationsEnabled: form.has('notifications'),
      aiEnabled: form.has('ai'), shortcutEnabled: form.has('shortcut'),
      notificationFields: fields === 'both' ? ['amountJPY', 'category'] : [fields === 'amountJPY' ? 'amountJPY' : 'category'],
      defense: { hours: Number(text('hours')), start: text('start'), end: text('end'), timezone: text('timezone') },
    };
    if (settings.defense.start === settings.defense.end) {
      setMessage('起床時間帯の開始と終了を別の時刻にしてください。');
      return;
    }
    setMessage('');
    if (await save('settings', { settings, operation, version: data.version })) {
      setOperation(crypto.randomUUID());
      setMessage('設定を保存しました。変更があればDiscordに通知します。');
    }
  }
  async function saveRule(rule: unknown) {
    setMessage('');
    if (await save('settings', { rule, version: data.version, operation })) {
      setOperation(crypto.randomUUID());
      setEditing(undefined);
      setMessage('戒律を保存しました。変更内容はDiscordに公開されます。');
    }
  }
  function submitRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const id = editing!.id || String(form.get('id'));
    const condition = String(form.get('condition')).trim();
    if (!condition || (!editing!.id && data.rules.some(rule => rule.id === id))) {
      setMessage(condition ? 'このIDは登録済みです。別のIDを入力してください。' : '戒律の条件を入力してください。');
      return;
    }
    void saveRule({ action: editing!.id ? 'edit' : 'add', id, category: form.get('category'), condition,
      enabled: !editing!.id || form.has('enabled') });
  }
  return <main className="menu-page settings-panel" aria-label="設定">
    <div className="row"><h2>設定</h2><button onClick={close} aria-label="閉じる">×</button></div>
    <MotionSetting />
    <div className="tabs">
      {([
        ['settings', '📜', '契約（Bot設定）'], ['rules', '⚖️', '戒律'],
        ['utterances', '🔊', 'Talosに話してもらう'], ['muse', '🔗', 'Muse連携'],
        ['x', '🛡️', 'X投稿ガード'],
        ['memory', '💭', 'メモリ'], ['chronicle', '📖', '神の日誌'],
      ] as const).map(([id, icon, title]) => <button key={id} aria-pressed={section === id}
        onClick={() => { setSection(id); setMessage(''); }}><span aria-hidden="true">{icon}</span>{title}</button>)}
    </div>
    {section === 'chronicle' && <ChronicleSettings csrf={csrf} />}
    {section === 'utterances' && <TalosUtterances csrf={csrf} />}
    {section === 'muse' && <MuseSettings csrf={csrf} />}
    {section === 'x' && <XPanel csrf={csrf} />}
    <form hidden={section !== 'settings'} onSubmit={submit} onChange={() => { setOperation(crypto.randomUUID()); setMessage(''); }}>
      <fieldset disabled={busy}>
        <p className="hint">神との取り決めはいつでも変更できます。変更前後の値はDiscordのチャンネルに公開されます。</p>
        <h3>食事と運動</h3>
        <label className="check"><input type="checkbox" checked={mealEnabled} onChange={e => setMealEnabled(e.target.checked)} />食事記録を有効にする</label>
        <div className="row">
          <label>目標 kcal / 日<input name="kcal" type="number" min="1" max="100000" required disabled={!mealEnabled} defaultValue={config.meal.kcal ?? ''} /></label>
          <label>食事の切替時刻<input name="cutoff" type="time" required disabled={!mealEnabled} defaultValue={config.meal.cutoff} /></label>
        </div>
        <label>体重記録がない場合の計算用体重（kg）<input name="weightKg" type="number" min="1" max="500" step="any" inputMode="decimal" required defaultValue={config.weightKg} /></label>
        <h3>申し開きと起床時間帯</h3>
        <p className="hint">支出と食事の目標超過で、期限までに申し開きがない場合は見直し点10点です。食事の期限は起床時間帯にかかわらず1時間です。</p>
        <div className="row">
          <label>期限（時間）<input name="hours" type="number" min="1" max="168" required defaultValue={config.defense.hours} /></label>
          <label>タイムゾーン<input name="timezone" required pattern="UTC[+\\-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00)" defaultValue={config.defense.timezone} /></label>
        </div>
        <div className="row">
          <label>開始<input name="start" type="time" required defaultValue={config.defense.start} /></label>
          <label>終了<input name="end" type="time" required defaultValue={config.defense.end} /></label>
        </div>
        <h3>観測と通知</h3>
        <p className="hint">観測や通知は個別に止められます。停止しても年代記は残ります。メールの転送を止める場合はGmailでも設定してください。</p>
        <div className="settings-switches">
          <label className="check"><input name="monitoring" type="checkbox" defaultChecked={config.monitoringEnabled} />観測</label>
          <label className="check"><input name="ai" type="checkbox" defaultChecked={config.aiEnabled} />AI判定</label>
          <label className="check"><input name="notifications" type="checkbox" defaultChecked={config.notificationsEnabled} />通知</label>
          <label className="check"><input name="shortcut" type="checkbox" defaultChecked={config.shortcutEnabled} />ショートカット</label>
        </div>
        <div className="row">
          <label>AI月予算（USD）<input name="budget" type="number" min="1" max="100" required defaultValue={config.monthlyBudgetUsd} /></label>
          <label>警告間隔（時間）<input name="warning" type="number" min="1" max="24" required defaultValue={config.warningIntervalHours} /></label>
        </div>
        <label>支出の通知項目<select name="fields" defaultValue={config.notificationFields.length === 2 ? 'both' : config.notificationFields[0]}>
          <option value="both">金額と分類</option><option value="amountJPY">金額のみ</option><option value="category">分類のみ</option>
        </select></label>
        <button className="primary">設定を保存</button>
      </fieldset>
    </form>
    {section === 'rules' && <fieldset className="settings-rules" disabled={busy}>
      <p className="hint">叶えたい願いに合わせて、自分の戒律（生活ルール）を決めます。例えば旅行を楽しむため、出前の支出を振り返れます。転送メールから検知する取引の条件と変更内容はDiscordに公開されます。</p>
      {editing ? <form onSubmit={submitRule} onChange={() => { setOperation(crypto.randomUUID()); setMessage(''); }}>
        <h3>{editing.id ? '戒律を編集' : '戒律を追加'}</h3>
        <label>条件ID<input name="id" required readOnly={!!editing.id} defaultValue={editing.id}
          pattern="[a-z][a-z0-9\-]{0,39}" maxLength={40} placeholder="coffee" autoComplete="off" /></label>
        <small>英小文字で始め、英小文字・数字・ハイフンで40文字以内</small>
        <label>分類<select name="category" defaultValue={editing.category}>
          {(['delivery', 'purchase', 'payment', 'custom'] as const).map(key =>
            <option key={key} value={key}>{categories[key]}</option>)}
        </select></label>
        <label>判定条件<textarea name="condition" rows={5} required maxLength={1000} defaultValue={editing.condition}
          placeholder="カフェでの購入確定。広告やクーポンは除外（1,000文字以内）" /></label>
        {editing.id && <label className="check"><input name="enabled" type="checkbox" defaultChecked={editing.enabled} />この条件を使う</label>}
        <div className="row">
          <button type="button" onClick={() => { setEditing(undefined); setMessage(''); }}>キャンセル</button>
          <button className="primary">戒律を保存</button>
        </div>
      </form> : <>
        <div className="row">
          <small>{data.rules.length} / 10件</small>
          <button className="primary" disabled={data.rules.length >= 10} onClick={() => {
            setMessage('');
            setEditing({ id: '', category: 'custom', condition: '', enabled: true });
          }}>戒律を追加</button>
        </div>
        {data.rules.map(rule => <article key={rule.id}>
          <strong>{rule.id}</strong> <small>{categories[rule.category]}・{rule.enabled ? '有効' : '停止中'}</small>
          <p>{rule.condition}</p>
          <div className="row">
            <button onClick={() => { setMessage(''); setEditing(rule); }}>編集</button>
            <button onClick={() => {
              if (window.confirm(`戒律「${rule.id}」を解除しますか？`)) void saveRule({ action: 'remove', id: rule.id });
            }}>解除</button>
          </div>
        </article>)}
      </>}
    </fieldset>}
    {section === 'memory' && <div className="settings-memory">
      <div className="tabs">
        {(['personal', 'shared'] as const).map(target => <button key={target} disabled={busy}
          aria-pressed={scope === target} onClick={async () => {
            setMessage('');
            if (target !== scope) await loadMemory(target);
          }}>{target === 'personal' ? '個人' : '家族共有'}</button>)}
      </div>
      <MemoryList key={scope} data={data} busy={busy} save={save} />
    </div>}
    {error ? <p role="alert">{error}</p> : message && <p role="status">{message}</p>}
  </main>;
}

function MemoryList({ data, busy, save }: {
  data: SettingsData; busy: boolean; save: (path: string, body: unknown) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<Pick<MemoryItem, 'id' | 'text' | 'kind'>>();
  const [removed, setRemoved] = useState<MemoryItem>();
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(30);
  const query = search.trim().normalize('NFKC').toLowerCase();
  const items = data.items.filter(item => item.text.normalize('NFKC').toLowerCase().includes(query));
  const persist = (change: object) => save('memory?scope=' + data.scope, { version: data.memoryVersion, ...change });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !draft.text.trim() || busy) return;
    const text = draft.text.trim();
    const change = draft.id ? { action: 'edit', id: draft.id, text } : { action: 'add', kind: draft.kind, text };
    if (await persist(change)) {
      setDraft(undefined);
      setRemoved(undefined);
      setSearch('');
    }
  }
  async function remove(item: MemoryItem) {
    if (await persist({ action: 'delete', id: item.id })) setRemoved(item);
  }
  const editor = draft && <form onSubmit={submit}>
    <label>{draft.id ? 'メモリを編集' : '新しいメモリ'}
      <textarea autoFocus rows={3} required maxLength={160} value={draft.text} disabled={busy}
        onChange={e => setDraft({ ...draft, text: e.target.value.replace(/[\r\n]+/g, ' ') })} />
    </label>
    <div className="row"><button className="primary" disabled={busy || !draft.text.trim()}>保存する</button>
      <button type="button" disabled={busy} onClick={() => setDraft(undefined)}>キャンセル</button></div>
  </form>;
  return <>
    <p className="hint">{data.scope === 'personal' ? '本人だけが参照します。' : '家族全員が参照できます。'}女神は話題に合う記憶を選びます。</p>
    <div className="row"><strong>{data.items.length}件</strong>
      <button className="primary" disabled={busy || !!draft} onClick={() => setDraft({ id: '', kind: 'profile', text: '' })}>＋ メモリを追加</button></div>
    {draft && !draft.id && editor}
    {removed && <div className="row" role="status">削除しました
      <button disabled={busy || !!draft} onClick={async () => {
        if (await persist({ action: 'add', kind: removed.kind, text: removed.text })) setRemoved(undefined);
      }}>元に戻す</button></div>}
    {data.items.length > 0 && <label>メモリを検索<input type="search" value={search} disabled={!!draft}
      onChange={e => { setSearch(e.target.value); setLimit(30); }} /></label>}
    {!items.length && <p className="hint">{query ? '一致するメモリはありません。' : 'メモリはまだありません。'}</p>}
    {items.slice(0, limit).map(item => <article key={item.id}>
      <small>{item.kind === 'profile' ? '長期メモリ' : '会話の記憶'}{item.manual ? ' · 手動' : item.id.startsWith('chronicle-') ? ' · 神の日誌' : ''}</small>
      {draft?.id === item.id ? editor : <>
        <p>{item.text}</p>
        <div className="row">
          <button disabled={busy || !!draft} onClick={() => setDraft(item)}>編集</button>
          <button disabled={busy || !!draft} onClick={() => void remove(item)}>削除</button>
        </div>
      </>}
    </article>)}
    {items.length > limit && <button onClick={() => setLimit(limit + 30)}>さらに表示</button>}
  </>;
}
