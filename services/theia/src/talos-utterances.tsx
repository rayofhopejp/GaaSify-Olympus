import { useEffect, useRef, useState } from 'react';
import { poses, label } from '../../../packages/animation/src/motion.js';

const endpoint = '/api/talos-utterances';
const priority = { reminder: 'リマインド', blessing: '祝福', monologue: '独り言' };
const states = { queued: '受付済み', held: 'お休み中・保留', played: '再生完了', interrupted: '中断',
  expired: '期限切れ', failed: '失敗', unknown: '再生結果不明' };
type Entry = {
  utteranceId: string; priority: keyof typeof priority; status: keyof typeof states;
  expiresAt: number; preparing: boolean; cancellable: boolean; source: string; length: number;
};
type Quota = { limit: number; remaining: number };
type Status = { sleeping: boolean; online: boolean; entries: Entry[];
  sendQuota: Quota & { nextAt: number | null }; voiceQuota: Quota | null };

export function TalosUtterances({ csrf }: { csrf: string }) {
  const [status, setStatus] = useState<Status>();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const requestId = useRef(crypto.randomUUID());
  const bytes = new TextEncoder().encode(text).length;
  const length = Array.from(text).length;
  const entries = status?.entries ?? [];
  const latest = entries[0];
  const headers = { 'X-Theia': '1', 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch(endpoint, { headers, cache: 'no-store' });
        if (!response.ok) throw new Error();
        const next = await response.json();
        if (!stopped) setStatus(next);
      } catch {
        if (!stopped) setStatus(undefined);
      }
      if (!stopped) timer = setTimeout(refresh, 3000);
    }
    void refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }, [csrf, busy]);

  async function send(body: object, clear = false) {
    setBusy(true);
    setMessage('');
    try {
      const result = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
      if (!result.ok) {
        setMessage(result.status === 400 ? '文字数と内容を確認してください。URL・連絡先・改行・音声タグは使えません。' :
          result.status === 409 && clear ? '待機中の台詞がいっぱいです。再生を待つか、発話履歴から取り消してください。' :
          result.status === 429 ? '送信上限に達しました。しばらく待ってください。' : '最新の状態を確認してください。');
        return;
      }
      if (clear) {
        setText('');
        requestId.current = crypto.randomUUID();
      }
      setMessage('受け付けました。');
    } catch {
      setMessage('通信を確認してください。同じ内容で再送できます。');
    } finally { setBusy(false); }
  }

  return <section className="muse-settings">
    <h3>Talosに話してもらう</h3>
    <p className="hint">接続中の全端末で周囲の人にも聞こえます。台詞はそのままElevenLabsに送られます。</p>
    <fieldset disabled={busy || !status} onChange={() => { requestId.current = crypto.randomUUID(); }}>
      <div className="row wrap">
        <strong>{status ? status.sleeping ? 'お休み中' : status.online ? '接続中' : 'オフライン' : '状態を確認中'}</strong>
        <button type="button" aria-pressed={status?.sleeping} onClick={() => send({ sleeping: !status?.sleeping })}>
          {status?.sleeping ? '起こす' : 'おやすみ'}
        </button>
      </div>
      <p className="hint">お休み中は期限内のリマインドだけを保留します。祝福と独り言は破棄します。</p>
      {status?.sendQuota && <div className="row wrap">
        <span>送信（直近60分） 残り <strong>{status.sendQuota.remaining} / {status.sendQuota.limit}件</strong></span>
        <span>音声合成（今月・UTC） {status.voiceQuota ?
          <>残り <strong>{status.voiceQuota.remaining.toLocaleString('ja-JP')} / {status.voiceQuota.limit.toLocaleString('ja-JP')}文字</strong></> :
          '取得できません'}</span>
        {status.sendQuota.nextAt !== null && <span>次の送信は {new Date(status.sendQuota.nextAt).toLocaleTimeString('ja-JP')} から</span>}
      </div>}
      <form onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void send({ requestId: requestId.current, text, pose: form.get('pose'), priority: form.get('priority'),
          expiresInSeconds: Number(form.get('expiry')) }, true);
      }}>
        <label>台詞<textarea rows={3} value={text} onChange={event => setText(event.target.value)} required /></label>
        <small>{length} / 80文字　{bytes} / 255バイト</small>
        <div className="row wrap">
          <label>表情<select name="pose" defaultValue="normal">{poses.map(p => <option key={p} value={p}>{label(p)}</option>)}</select></label>
          <label>優先度<select name="priority">{Object.entries(priority).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label>期限<select name="expiry" defaultValue="600">{[1, 5, 10, 30, 60].map(m => <option key={m} value={m * 60}>{m}分</option>)}</select></label>
        </div>
        <button disabled={!text.trim() || length > 80 || bytes > 255}>送信</button>
      </form>
      {message && <p role="status">{message}</p>}
      {latest && <details className="utterance-log">
        <summary>発話履歴（{entries.length}件）　<strong>{latest.preparing ? '音声準備中' : states[latest.status]}</strong></summary>
        {entries.map(entry => <div className="row wrap" key={entry.utteranceId}>
          <span>{entry.source === 'manual' ? 'Theia' : 'Muse'}　{priority[entry.priority]}　{entry.length}文字</span>
          <strong>{entry.preparing ? '音声準備中' : states[entry.status]}</strong>
          <span>期限 {new Date(entry.expiresAt).toLocaleTimeString('ja-JP')}</span>
          {entry.cancellable && <button onClick={() => send({ cancel: entry.utteranceId })}>取消</button>}
        </div>)}
      </details>}
    </fieldset>
  </section>;
}
