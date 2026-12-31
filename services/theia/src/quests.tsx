import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { levels, xpPerLevel } from '@gaasify/contracts/quest';
import type { Change, Draft, Level, Proposal, QuestBoard, QuestNode } from '@gaasify/contracts/quest';
import { useVoice } from '../../speech/src/controls.js';
import { Goddess } from './portrait.js';
import { localTime } from './model.js';
import { questItems, questTree, tabs } from './quest-view.js';
import type { Tab } from './quest-view.js';

const names = { goal: '大願', project: 'プロジェクト', quest: '試練' };
const phases = { todo: '未着手', active: '進行中', done: '完了', postponed: '延期', cancelled: '取消' };
const repeat = { none: 'なし', daily: '毎日', weekly: '毎週', monthly: '毎月' };
type Editor = { kind: Level; node?: QuestNode; proposal?: Proposal; parentId?: string };
type Result = { blessing?: string; xp?: number; ticket?: string };
type Props = { csrf: string; owner: boolean; proposal?: Proposal; onExpired: () => void };

function QuestForm({ editor, board, save, cancel, busy }: {
  editor: Editor; board: QuestBoard; save: (change: Change) => void; cancel: () => void; busy: boolean;
}) {
  const { kind, node, proposal } = editor;
  const parents = board.nodes.filter(n => levels.indexOf(n.kind) === levels.indexOf(kind) - 1);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const draft: Draft = {
      kind, title: String(form.get('title')), description: String(form.get('description')),
      parentId: String(form.get('parent') ?? '') || null, due: String(form.get('due') ?? '') || null,
      phase: node?.phase === 'done' ? 'active' : form.get('phase') as Draft['phase'], visibility: form.get('visibility') as Draft['visibility'],
      repeat: (form.get('repeat') ?? node?.repeat ?? 'none') as Draft['repeat'], xp: Number(form.get('xp') ?? 10),
    };
    save({ action: 'save', id: node?.id ?? null, draft, origin: proposal ? 'ai' : 'manual' });
  }
  return <form onSubmit={submit}>
    <h3>{proposal ? '神託 · 試練の提案を確認' : names[kind] + (node ? 'を編集' : 'を作成')}</h3>
    <label>タイトル<input name="title" required maxLength={100} defaultValue={node?.title ?? proposal?.title} /></label>
    <label>説明<textarea name="description" rows={3} maxLength={1000} defaultValue={node?.description ?? proposal?.description} /></label>
    {kind !== 'goal' && <label>{names[levels[levels.indexOf(kind) - 1]!]}
      <select name="parent" defaultValue={node?.parentId ?? editor.parentId ?? ''}>
        <option value="">未設定</option>{parents.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
      </select>
    </label>}
    <div className="row">
      <label>期限<input name="due" type="date" min="1970-01-01" max="9998-12-31" defaultValue={node?.due ?? undefined} /></label>
      {node?.phase === 'done' ? <small>完了済み</small> : <label>状態<select name="phase" defaultValue={node?.phase ?? 'todo'}>
        {Object.entries(phases).filter(([key]) => key !== 'done').map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>}
    </div>
    <label>公開範囲<select name="visibility" defaultValue={node?.visibility ?? 'public'}>
      <option value="public">全公開</option><option value="private">本人のみ</option>
    </select></label>
    {kind === 'quest' && <div className="row">
      <label>完了時のXP<input type="number" name="xp" readOnly={node?.phase === 'done'} defaultValue={node?.xp ?? 10} min={1} max={1000} required /></label>
      <label>繰り返し<select name="repeat" disabled={node?.phase === 'done'} defaultValue={node?.repeat ?? 'none'}>
        {Object.entries(repeat).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
    </div>}
    <p className="hint">非公開の親がある場合は本人のみ。全公開の完了報告は家族に届きます。</p>
    <button className="primary" disabled={busy}>{proposal ? '確認して追加' : '保存する'}</button>
    <button type="button" disabled={busy} onClick={cancel}>戻る</button>
  </form>;
}

export function QuestPage({ owner, csrf, proposal, onExpired }: Props) {
  const [board, setBoard] = useState<QuestBoard>();
  const [tab, setTab] = useState<Tab>(proposal ? 'すべて' : '期限順');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [editor, setEditor] = useState<Editor | undefined>(proposal ? { kind: 'quest', proposal } : undefined);
  const [report, setReport] = useState<QuestNode>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Result>();
  const audio = useVoice('theia');
  const operation = useRef<{ key: string; signature: string } | undefined>(undefined);
  const headers = { 'X-Theia': '1', 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
  function play(ticket: string) {
    audio.play(ticket, signal => fetch('/api/speech', { method: 'POST', headers, signal, body: JSON.stringify({ ticket }) }));
  }
  async function request(change?: Change) {
    setError('');
    setBusy(true);
    let reveal: string | null = null;
    try {
      if (change && board) {
        const signature = JSON.stringify(change);
        if (operation.current?.signature !== signature) operation.current = { signature, key: crypto.randomUUID().replaceAll('-', '') };
        const voice = change.action === 'complete' && audio.enabled;
        if (voice) void audio.voice.unlock().catch(() => undefined);
        const response = await fetch('/api/quests' + (voice ? '?voice=on' : ''), {
          method: 'POST', headers, body: JSON.stringify({ ...change, operation: operation.current.key,
            schemaVersion: '2.0', epoch: board.epoch, revision: board.revision }),
        });
        if (response.status === 401) return onExpired();
        if (!response.ok) {
          if (response.status === 409) setError('記録が変更されたか、子項目が残っています。更新して確認してください。');
          else if (response.status === 400) setError('入力を確認してください。');
          else if (response.status === 403) setError('操作が許可されていません。本人用のアカウントでログインし直してください。');
          else setError('処理に失敗しました。更新してからもう一度お試しください。');
          return;
        }
        const updated: Result = await response.json();
        operation.current = undefined;
        setEditor(undefined);
        setReport(undefined);
        setResult(updated);
        if (voice && updated.ticket) play(updated.ticket);
        if (change.action === 'save' || change.action === 'complete') {
          setTab('すべて');
          reveal = change.action === 'save' ? change.draft.parentId : report?.parentId ?? null;
        }
      }
      const response = await fetch('/api/quests', { headers, cache: 'no-store' });
      if (response.status === 401) return onExpired();
      if (!response.ok) throw new Error();
      const data: QuestBoard = await response.json();
      setBoard(data);
      if (reveal) {
        const opened = new Set(expanded);
        while (reveal) {
          opened.add(reveal);
          reveal = data.nodes.find(n => n.id === reveal)?.parentId ?? null;
        }
        setExpanded(opened);
      }
    } catch { setError('通信に失敗しました。更新して確認してください。'); }
    finally { setBusy(false); }
  }
  useEffect(() => { void request(); }, []);
  useEffect(() => { window.scrollTo(0, 0); }, [editor, report]);
  const nodes = board?.nodes ?? [];
  const { byId, children, roots, progress } = questTree(nodes);
  const items = board ? questItems(board, tab) : [];
  const save = (change: Change) => { if (!busy) void request(change); };
  const reset = () => { setEditor(undefined); setReport(undefined); setError(''); };
  function renderNode(node: QuestNode, board: QuestBoard): ReactElement {
    const parent = node.parentId && byId.get(node.parentId);
    let ancestor = parent;
    let hidden = node.visibility === 'private';
    while (ancestor) {
      hidden ||= ancestor.visibility === 'private';
      ancestor = ancestor.parentId && byId.get(ancestor.parentId);
    }
    const status = progress(node);
    const nested = tab === 'すべて' ? children.get(node.id) : undefined;
    const open = expanded.has(node.id);
    const today = tab === '期限順' && node.due === board.today;
    const overdue = tab === '期限順' && node.due && node.due < board.today;
    const kind = node.kind;
    return <div key={node.id} className="quest-branch">
      <article className={today ? 'quest-item due-today' : 'quest-item'}>
        <small>{names[kind]} · {phases[node.phase]} · {hidden ? '本人のみ' : '全公開'}
          {node.origin === 'ai' ? ' · AI提案' : node.origin === 'repeat' ? ' · 繰り返し' : ''}</small>
        <h3>{nested ? <button className="quest-toggle" aria-expanded={open} onClick={() => {
          const next = new Set(expanded);
          if (open) next.delete(node.id);
          else next.add(node.id);
          setExpanded(next);
        }}>
          <span aria-hidden="true">{open ? '▾' : '▸'}</span> {node.title} <small>（{nested.length}件）</small>
        </button> : node.title}</h3>
        <small>作成 {localTime(node.createdAt, board.timezone).replace('T', ' ')} </small>
        {parent && tab !== 'すべて' && <small>↳ {parent.title}</small>}
        {node.description && <p>{node.description}</p>}
        {node.due && <small className="quest-due">
          {today ? <strong>本日が期限</strong> : overdue ? '期限超過' : '期限'} {node.due}
        </small>}
        {kind === 'quest' ? <small>{node.xp} XP · {repeat[node.repeat]}</small> :
          <small>完了 {status.done} / {status.count} 件</small>}
        {node.completedAt !== null && <p>完了 {localTime(node.completedAt, board.timezone)}<br />{node.report}</p>}
        {owner && <div className="actions">
          <button onClick={() => setEditor({ kind, node })}>編集</button>
          {kind !== 'quest' && <button onClick={() => setEditor({ kind: levels[levels.indexOf(kind) + 1]!, parentId: node.id })}>子項目を追加</button>}
          {kind === 'quest' && node.phase !== 'done' && node.phase !== 'cancelled' &&
            <button className="primary" onClick={() => setReport(node)}>完了報告</button>}
          {node.phase === 'done' && <button onClick={() => {
            if (confirm('完了を取り消してXPを戻しますか？')) save({ action: 'reopen', id: node.id });
          }}>完了を取消</button>}
          <button onClick={() => {
            const details = [`「${node.title}」を削除しますか？`, '獲得済みのXPと祝福の履歴は残ります。'];
            if (node.repeat !== 'none') details.push('今後の繰り返しは止まります。');
            if (node.successor) details.push('未編集の次回分も一緒に削除します。');
            if (confirm(details.join('\n'))) save({ action: 'delete', id: node.id });
          }}>削除</button>
        </div>}
      </article>
      {nested && open && <div className="quest-children">{nested.map(child => renderNode(child, board))}</div>}
    </div>;
  }
  return <main className="wrap quests" aria-labelledby="quest-title">
    <div className="row intro"><div className="intro-title"><Goddess expression={result?.blessing ? 'happy' : busy ? 'thinking' : 'normal'} level={audio.voice.level} />
      <h1 id="quest-title">加護と試練</h1></div>
      {!editor && !report && <button disabled={busy} onClick={() => void request()}>更新</button>}
    </div>
    {board && <>
      <div className="row quest-level"><b>Lv. {board.level} · {board.xp} XP</b>
        <small>次まで {xpPerLevel - board.xp % xpPerLevel} XP</small></div>
      <p className="hint">XPは達成の記録です。試練は願いに合わせて調整、延期、取消ができます。休息も選べます。</p>
      <progress className="quest-xp" aria-label="次のレベルまでのXP" max={xpPerLevel} value={board.xp % xpPerLevel} />
      {owner && audio.controls}
      {result?.blessing && <section className="quest-blessing" role="status"><strong>+{result.xp} XP</strong> {result.blessing}
        {audio.enabled && result.ticket && <button onClick={() => play(result.ticket!)}>再生</button>}</section>}
      {audio.error && <p role="alert">{audio.error}</p>}
      {editor ? <QuestForm editor={editor} board={board} save={save} cancel={reset} busy={busy} /> :
        report ? <form onSubmit={event => {
          event.preventDefault();
          save({ action: 'complete', id: report.id, report: String(new FormData(event.currentTarget).get('report')) });
        }}>
          <h3>{report.title} · +{report.xp} XP</h3>
          <label>完了報告<textarea name="report" required maxLength={1000} rows={4} /></label>
          <p className="hint">公開試練は報告本文も家族に公開します。</p>
          <button className="primary" disabled={busy}>完了を確定</button><button type="button" onClick={reset}>戻る</button>
        </form> : <>
          <div className="tabs">{tabs.map(name => <button key={name} aria-pressed={tab === name}
            onClick={() => setTab(name)}>{name}</button>)}</div>
          {owner && <div className="actions">{levels.map(kind => <button key={kind} onClick={() =>
            setEditor({ kind })}>＋{names[kind]}</button>)}</div>}
          <p className="hint">{board.today} · {board.timezone} · {items.length}件</p>
          {!items.length && <p className="hint">{tab === '期限順' ? '期限のある未完了の項目はありません。期限なしの試練は「未達成」で確認できます。' : '該当する項目はありません。'}</p>}
          <div className={tab === 'すべて' ? 'quest-tree' : 'quest-list'}>
            {(tab === 'すべて' ? roots : items).map(node => renderNode(node, board))}
          </div>
          {owner && <details><summary>通知設定</summary>
            <p className="hint">Botの通知が停止中は、完了通知と朝の提案も停止します。</p>
            <label className="check"><input type="checkbox" checked={board.notifications} disabled={busy}
              onChange={e => save({ action: 'settings', notifications: e.target.checked, morning: board.morning })} />試練の通知を送る</label>
            <label className="check"><input type="checkbox" checked={board.morning} disabled={busy || !board.notifications}
              onChange={e => save({ action: 'settings', notifications: board.notifications, morning: e.target.checked })} />朝の提案を受け取る（{board.wake}）</label>
          </details>}
        </>}
    </>}
    {error && <p role="alert">{error}</p>}
  </main>;
}
