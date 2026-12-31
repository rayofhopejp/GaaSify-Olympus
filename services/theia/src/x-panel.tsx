import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { XGuard } from '../../bot/src/x-guard.js';

type Status = Awaited<ReturnType<XGuard['list']>> & { username: string | null };
const modes = { shadow: '記録だけ', notify_only: '通知のみ', auto_delete: '自動削除' };
const results = { ready: '連携済み', unlinked: '未連携', auth_error: '再認可が必要です', authorizing: '認可中', refreshing: '更新中' };
const states = { open: '申し開き待ち', mentioned: '通知処理済み', kept: '保持', delete_requested: '削除待ち', deleted: '削除済み',
  already_deleted: '削除を確認', approved_exempt: '承認済み', auth_error: '認可エラー', expired_disabled: '停止により終了',
  pending_review: '再判定待ち', recheck: '申し開きを再判定中', awaiting_decision: '本人の決定待ち', deleting: '削除処理中',
  delete_unknown: '削除結果の確認待ち', low: '低リスク', observed: '記録のみ' };
const time = (value?: number) => value ? new Date(value).toLocaleString('ja-JP') : '—';

export function XPanel({ csrf }: { csrf: string }) {
  const [data, setData] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(location.hash === '#x-guard-account_mismatch' ? '対象のXアカウントが一致しません。' : '');
  async function request(body?: object, authorize = false) {
    setBusy(true);
    try {
      const headers = { 'Content-Type': 'application/json', 'X-Theia': '1', 'X-CSRF-Token': csrf };
      const path = '/api/x-guard' + (authorize ? '/authorize' : '');
      const response = await fetch(path, { headers, cache: 'no-store', ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (authorize) {
        location.assign(result.url);
        return;
      }
      if (body) {
        setMessage('保存しました。');
        await request();
      } else setData(result);
    } catch {
      setMessage('設定を確認できません。再読み込みしてください。');
    } finally { setBusy(false); }
  }
  useEffect(() => { void request(); }, []);
  const settings = data?.settings;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const mode = form.get('mode');
    const enabled = form.has('enabled');
    if (enabled && mode === 'auto_delete' && !window.confirm('危険な個人情報は直ちに、ほかの対象は検知から1時間後に削除します。自動削除を許可しますか？')) return;
    if (enabled && mode === 'notify_only' && !window.confirm('家族用Discordと設定済みのSlackに本人宛てのメンションを送ります。')) return;
    void request({ version: data!.version, enabled, mode, threshold: Number(form.get('threshold')), slackId: form.get('slackId') });
  }
  return <section>
    <h3>X投稿ガード {data?.username && '· @' + data.username}</h3>
    {data && settings && <>
      {!data.username && <p>対象のXアカウントが未設定です。</p>}
      <p>{results[settings.auth]} · {settings.enabled ? '稼働中' : '停止中'} · 最終確認 {time(settings.lastCheck)}</p>
      {settings.error && <p role="alert">{settings.error} {settings.failures && '（連続 ' + settings.failures + ' 回）'}
        {settings.retryAt && ' · 次の確認 ' + time(settings.retryAt)}</p>}
      <p>家族用Slack Webhook {settings.slackConfigured === undefined ? '未確認' : settings.slackConfigured ? '設定済み' : '未設定'} · 本人ID {settings.slackId ? '設定済み' : '未設定'}</p>
      <div className="row wrap">
        <button disabled={busy || settings.enabled || !data.username} onClick={() => void request({}, true)}>Xを認可・再認可</button>
        {settings.enabled && <button disabled={busy} onClick={() => void request({ version: data.version, enabled: false,
          mode: settings.mode, threshold: settings.threshold, slackId: settings.slackId })}>今すぐ停止</button>}
        <button disabled={busy} onClick={() => void request()}>更新</button>
      </div>
      <form key={data.version} onSubmit={submit}>
        <fieldset disabled={busy}>
          <label className="check"><input type="checkbox" name="enabled" disabled={settings.auth !== 'ready'} defaultChecked={settings.enabled} />新しい投稿を確認する</label>
          <label>動作<select name="mode" defaultValue={settings.mode}>{Object.entries(modes).map(([key, title]) =>
            <option key={key} value={key}>{title}</option>)}</select></label>
          <label>案件化する信頼度<input type="number" min="0.1" max="1" step="0.01" name="threshold" defaultValue={settings.threshold} required /></label>
          <label>Slackの本人ID<input name="slackId" pattern="[UW][A-Z0-9]{8,20}" defaultValue={settings.slackId} /></label>
          <p className="hint">未承認の投稿はOpenAIで判定します。まず数日間「記録だけ」で確認してください。停止やモード変更で未処理の案件は終了します。</p>
          <button>保存</button>
        </fieldset>
      </form>
      <h3>案件履歴</h3>
      {data.cases.map(item => <details key={item.caseId}>
        <summary>{time(item.postedAt)} · {states[item.state]} · {item.risk?.level} {item.risk?.categories.join(' / ')}</summary>
        <p>{item.text}</p>
        <p>{item.risk?.reason} {item.mediaUnchecked && '画像・動画の内容は未判定'}</p>
        <p>検知 {time(item.detectedAt)} · 削除予定 {time(item.deleteAt)} · 削除要求 {time(item.requestedAt)} · 終了 {time(item.completedAt)}</p>
        <p>Discord {item.discord?.state} {time(item.discord?.at)} · Slack {item.slack?.state} {time(item.slack?.at)}</p>
        <p>{item.error} {item.decision} {item.explained && '申し開きあり'}</p>
        {item.text && <a href={item.link} target="_blank" rel="noreferrer">Xで確認</a>}
      </details>)}
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}
