import { useEffect, useState } from 'react';
import type { VoiceOptions } from '../../talos/src/muse-lines.js';

type Status = { talos: VoiceOptions & { version: number; queueSize: number }; enabled: boolean; writeEnabled: boolean; hasKey: boolean; version: number; lastAccessAt: number | null; accessCount24h: number };
type Action = 'enable' | 'disable' | 'issue' | 'revoke' | 'enable_write' | 'disable_write' | 'talos' | 'clear_talos' |
  'enable_registry' | 'disable_registry' | 'enable_registry_photos' | 'disable_registry_photos' |
  'enable_x_read' | 'disable_x_read' | 'enable_x_write' | 'disable_x_write';

export function MuseSettings({ csrf }: { csrf: string }) {
  const [status, setStatus] = useState<Status & { registry?: boolean; registryPhotos?: boolean; xRead?: boolean; xWrite?: boolean }>();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function request(action?: Action, options?: VoiceOptions) {
    setBusy(true);
    setMessage('');
    try {
      const headers = { 'X-Theia': '1', 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };
      if (action && status) {
        const response = await fetch('/api/muse-settings', { method: 'POST', headers, cache: 'no-store',
          body: JSON.stringify({ action, version: action === 'talos' || action === 'clear_talos' ? status.talos.version : status.version,
            ...(options ? { options } : {}) }) });
        if (!response.ok) {
          setMessage('変更を確認できません。最新の設定を確認してください。');
        } else {
          const result = await response.json();
          setKey(result.key ?? '');
          setMessage('設定を変更しました。');
        }
      }
      const response = await fetch('/api/muse-settings', { headers, cache: 'no-store' });
      if (!response.ok) throw new Error();
      setStatus(await response.json());
    } catch {
      setStatus(undefined);
      setMessage('通信を確認して再読み込みしてください。発行したキーが見えない場合は再発行してください。');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void request(); }, []);
  useEffect(() => {
    const hide = () => setKey('');
    window.addEventListener('pagehide', hide);
    return () => window.removeEventListener('pagehide', hide);
  }, []);

  return <section className="muse-settings">
    <h3>Muse連携</h3>
    <p className="hint">家族公開の範囲で、集計・試練・イベント・神の日誌・申し開き待ちの案件を読み取れます。個別の生活記録、過去の申し開き本文、メモリは共有しません。</p>
    {status && <fieldset disabled={busy}>
      <div className="row">
        <strong>連携 {status.enabled ? 'ON' : 'OFF'}</strong>
        <button onClick={() => request(status.enabled ? 'disable' : 'enable')}>
          {status.enabled ? '連携を停止' : '連携を有効化'}</button>
      </div>
      <div className="row">
        <strong>書き込み {status.writeEnabled ? 'ON' : 'OFF'}</strong>
        <button disabled={!status.enabled || !status.hasKey} onClick={() => {
          if (status.writeEnabled) void request('disable_write');
          else if (window.confirm('このキーで試練・申し開き・食事・運動・体重の提案と確定を許可しますか？ 確定した内容は家族に公開されます。')) void request('enable_write');
        }}>{status.writeEnabled ? '書き込みを停止' : '書き込みを有効化'}</button>
      </div>
      <p className="hint">本人がチャットで確認した後にMuseが確定を送信します。キーを持つ接続先に確定権限を与えます。停止すると未確定の提案は失効します。</p>
      <p className="hint">停止すると読み取りを拒否します。再開時も同じキーを使えます。失効や再発行で古いキーは使えなくなります。</p>
      <div className="row">
        <button onClick={() => {
          if (!status.hasKey || window.confirm('古いAPIキーは直ちに失効します。再発行しますか？')) void request('issue');
        }}>{status.hasKey ? 'APIキーを再発行' : 'APIキーを発行'}</button>
        {status.hasKey && <button onClick={() => {
          if (window.confirm('APIキーを失効しますか？')) void request('revoke');
        }}>APIキーを失効</button>}
      </div>
      <h3>コンテナ登録簿</h3>
      <p className="hint">本人限定のキャプション、メモ、保管場所もMuseに渡ります。写真の参照は別に許可できます。登録と変更には書き込み許可も必要です。</p>
      <div className="row wrap">
        <button disabled={!status.enabled || !status.hasKey} onClick={() => {
          if (status.registry || window.confirm('本人限定の情報も含め、登録簿の参照を許可しますか？')) void request(status.registry ? 'disable_registry' : 'enable_registry');
        }}>登録簿の参照 {status.registry ? 'ON · 停止' : 'OFF · 許可'}</button>
        <button disabled={!status.registry} onClick={() => {
          if (status.registryPhotos || window.confirm('家族非公開の写真もMuseから参照できるようにしますか？')) void request(status.registryPhotos ? 'disable_registry_photos' : 'enable_registry_photos');
        }}>写真の参照 {status.registryPhotos ? 'ON · 停止' : 'OFF · 許可'}</button>
      </div>
      <h3>X投稿ガード</h3>
      <p className="hint">本人のMuseだけで利用してください。参照を許可すると投稿本文と判定理由を読めます。書き込みは承認済みの登録と本人の決定に使います。</p>
      <div className="row wrap">
        <button disabled={!status.enabled || !status.hasKey} onClick={() => {
          if (status.xRead || window.confirm('本人限定の投稿と理由をMuseに渡しますか？')) void request(status.xRead ? 'disable_x_read' : 'enable_x_read');
        }}>X投稿ガードの参照 {status.xRead ? 'ON · 停止' : 'OFF · 許可'}</button>
        <button disabled={!status.xRead} onClick={() => {
          if (status.xWrite || window.confirm('承認済みの登録と、本人が承認した保持・申し開き・削除の確定を許可しますか？')) void request(status.xWrite ? 'disable_x_write' : 'enable_x_write');
        }}>X投稿ガードの書き込み {status.xWrite ? 'ON · 停止' : 'OFF · 許可'}</button>
      </div>
      <h3>Talos発話</h3>
      <p className="hint">このキーを持つ接続先は自由文を送れます。台詞はElevenLabsに送られ、接続中の全端末で周囲の人にも聞こえます。時間帯による制限はありません。静かにしたいときは「Talosに話してもらう」でお休みにしてください。</p>
      <form key={status.talos.version} onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void request('talos', { enabled: form.has('enabled'), blessing: form.has('blessing'),
          quest_completed: form.has('quest_completed'), overflow: form.get('overflow') === 'reject' ? 'reject' : 'display' });
      }}>
        <label className="check"><input name="enabled" type="checkbox" disabled={!status.enabled || !status.hasKey}
          defaultChecked={status.talos.enabled} />Talos発話を許可する</label>
        <label className="check"><input name="blessing" type="checkbox" defaultChecked={status.talos.blessing} />定型の祝福</label>
        <label className="check"><input name="quest_completed" type="checkbox" defaultChecked={status.talos.quest_completed} />定型の試練完了のお祝い</label>
        <label>月間音声上限に達したとき<select name="overflow" defaultValue={status.talos.overflow}>
          <option value="display">表情と文字だけを表示</option><option value="reject">提案を拒否</option>
        </select></label>
        <div className="row wrap"><button>発話設定を保存</button>
          <button type="button" onClick={() => void request('clear_talos')}>キューを空にする（待機中 {status.talos.queueSize}件）</button>
        </div>
      </form>
      <p>最終アクセス {status.lastAccessAt === null ? 'なし' : new Date(status.lastAccessAt).toLocaleString('ja-JP')}</p>
      <p>直近24時間のアクセス {status.accessCount24h}件（失敗を含む）</p>
    </fieldset>}
    {key && <div>
      <p>このキーは一度だけ表示します。Museの安全な入力欄に直接貼り付けてください。</p>
      <code>{key}</code>
      <button onClick={() => setKey('')}>キーを隠す</button>
    </div>}
    {message && <p role="status">{message}</p>}
    <button disabled={busy} onClick={() => request()}>最新の状態を確認</button>
  </section>;
}
