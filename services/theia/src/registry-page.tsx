import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import type { Thing, Container } from './registry-data.js';

type Box = Container & { revision: number; count: number };
type Item = Omit<Thing, 'container'> & { container: Box | null; revision: number; ownPlace: string; blockedBy?: 'registry_ai' | 'ai' | 'monitoring' };
type Board = { items: Item[]; boxes?: Box[]; epoch: number; ai: boolean; aiRevision: number };
type Request = (path: string, body?: object) => Promise<Response>;
const time = (at: number | null) => at ? new Date(at).toLocaleString('ja-JP') : '未確認';
const notice = '番号は末尾4桁まで。暗証番号、パスワード、住所、バーコードは入力しないでください。';
const label = (box: Pick<Box, 'code' | 'emoji'>) => box.emoji + ' ' + box.code;
const states = { queued: '生成待ち', processing: '生成中', failed: '生成に失敗', ready: '', manual: '' };
const blocked = { registry_ai: '写真からの自動生成がOFF', ai: 'AI判定がOFF', monitoring: '観測がOFF' };
const failures = { photo: '写真を読み取れませんでした', budget: '予算または設定を確認してください',
  invalid_metadata: '生成結果が入力条件を満たしませんでした', refused: '画像の解析が拒否されました',
  incomplete: '生成結果が不完全でした', rate_limited: 'AIの利用回数が一時的に上限に達しました',
  provider: 'AIへの接続に失敗しました', timeout: 'AIからの応答が時間内に届きませんでした', unavailable: '生成を確認できませんでした' };

async function encode(file: File) {
  const image = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 2560 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.92, 0.82, 0.7]) {
      const data = canvas.toDataURL('image/jpeg', quality);
      if (data.length <= 3400000) return data;
    }
    throw new Error();
  } finally { image.close(); }
}

function Photo({ id, target, request }: { id: string; target: string; request: Request }) {
  const [src, setSrc] = useState('');
  const [full, setFull] = useState(false);
  useEffect(() => {
    let active = true;
    request('/photo?target=' + target + '&photoId=' + id + (full ? '&size=full' : ''))
      .then(response => response.ok ? response.json() : null)
      .then(result => { if (active) setSrc(result?.data ?? ''); })
      .catch(() => { if (active) setSrc(''); });
    return () => { active = false; };
  }, [id, target, full, request]);
  return src ? <button className={full ? 'registry-photo full' : 'registry-photo'} onClick={() => setFull(!full)}
    aria-label={full ? '写真を縮小' : '写真を拡大'}><img src={src} alt="登録写真" /></button> : null;
}

function BoxChoice({ boxes, initial = '', required = false }: { boxes: Box[]; initial?: string; required?: boolean }) {
  return <label>コンテナ<select name="container" defaultValue={initial} required={required}>
    <option value="">{required ? '選択してください' : 'コンテナなし'}</option>
    {boxes.filter(b => !b.archived || b.code === initial).map(b => <option key={b.code} value={b.code}>{label(b)} {b.nickname} {b.place}</option>)}
  </select></label>;
}

function Upload({ boxes, initial, save }: { boxes: Box[]; initial: string; save: (body: object, refresh?: boolean) => Promise<boolean> }) {
  const [files, setFiles] = useState<File[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [count, setCount] = useState(0);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState('');
  function choose(next: FileList) {
    if (busy) return;
    setFiles(Array.from(next));
    setOpen(true);
    setFailed(false);
    setResult('');
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const container = form.get('container');
    if (busy) return;
    setBusy(true);
    setCount(0);
    const retry: File[] = [];
    for (const [index, file] of files.entries()) {
      try {
        const ok = await save({ action: 'photo', photo: await encode(file), container, pending: form.has('pending') }, false);
        if (!ok) retry.push(file);
      } catch { retry.push(file); }
      setCount(index + 1);
    }
    setResult((files.length - retry.length) + '枚を登録・確認しました。' + (retry.length ? ' 再試行する写真を残しました。' : ''));
    setFailed(!!retry.length);
    setFiles(retry);
    setBusy(false);
    if (!retry.length) setOpen(false);
    await save({});
  }
  const picker = <label className="registry-drop" onDragOver={event => event.preventDefault()} onDrop={event => {
    event.preventDefault();
    choose(event.dataTransfer.files);
  }}>写真を選択、またはここにドロップ
        <input type="file" accept="image/*" multiple onChange={event => {
          if (event.target.files) choose(event.target.files);
        }} />
      </label>;
  return <>
    {!open && <div className="registry-form">{picker}
      {failed && <button onClick={() => setOpen(true)}>失敗した写真を確認</button>}
      <p role="status">{result}</p>
    </div>}
    {open && <RegistryDialog title="写真から物を登録" busy={busy} close={() => setOpen(false)}>
    <form className="registry-form" onSubmit={submit}>
    <fieldset disabled={busy}>
      {picker}
      <BoxChoice boxes={boxes} initial={initial} required={files.length > 1} />
      {files.length === 1 && <label className="check"><input type="checkbox" name="pending" />未対応</label>}
      <button className="primary" disabled={!files.length}>{failed ? '失敗した写真だけ再試行' : files.length === 1 ? '写真を登録' : '全部このコンテナに入れる'}（{files.length}枚）</button>
    </fieldset>
    <p role="status">{busy ? count + ' / ' + files.length + '枚' : result}</p>
    {failed && <p>{files.map(f => f.name).join('、')}</p>}
    </form>
    </RegistryDialog>}
  </>;
}

function Labels({ box, request, print }: { box: Box; request: Request; print: boolean }) {
  const [copies, setCopies] = useState(3);
  const [error, setError] = useState(false);
  const link = location.origin + '/#registry/' + box.code;
  async function download() {
    try {
      const response = await request('/label?container=' + box.code);
      if (!response.ok || response.headers.get('Content-Type') !== 'application/pdf') throw new Error();
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = box.code + '.pdf';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setError(false);
    } catch { setError(true); }
  }
  return <details open={print}>
    <summary>ラベルを印刷</summary>
    <div className="row wrap"><button className="primary" onClick={download}>A4 PDFを保存（3枚）</button>
      <label>枚数<select value={copies} onChange={event => setCopies(Number(event.target.value))}>
      {[1, 2, 3, 4, 5, 6].map(n => <option key={n}>{n}</option>)}</select></label>
      <button onClick={() => window.print()}>A4で印刷</button>
    </div>
    {error && <p role="alert">PDFを取得できませんでした。印刷画面から保存できます。</p>}
    <div className="registry-labels">{Array.from({ length: copies }, (_, i) => <div key={i} className="registry-label">
      <span style={{ backgroundColor: box.color }} /><strong>{label(box)}</strong>
      <QRCodeSVG size={94} value={link} marginSize={4} title={box.code + 'を開く'} />
    </div>)}</div>
  </details>;
}

function RegistryDialog({ title, busy, close, children }: { title: string; busy: boolean; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="registry-dialog" aria-label={title} onCancel={event => {
    event.preventDefault();
    if (!busy) close();
  }}>
    <div className="row"><h2>{title}</h2><button type="button" disabled={busy} onClick={close}>閉じる</button></div>
    {children}
  </dialog>;
}

function EditForm({ box, item, boxes, save, close, createBox: isBox }: { box?: Box | undefined; item?: Item | undefined; boxes: Box[]; createBox: boolean;
  save: (body: object) => Promise<boolean>; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const operation = useRef(crypto.randomUUID());
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const get = (key: string) => String(data.get(key) ?? '');
    const words = (key: string) => get(key).split(/[、,\s]+/).filter(Boolean);
    const file = data.get('photo') as File | null;
    setBusy(true);
    try {
      const value = isBox ? { nickname: get('nickname'), place: get('place'), note: get('note'), archived: data.has('archived'),
        confirmed: data.has('confirmed') } : { name: get('name'), tags: words('tags'), keywords: words('keywords'), caption: get('caption'),
        memo: get('memo'), container: get('container'), place: get('place'), position: get('position'), pending: data.has('pending'),
        publicCaption: data.has('publicCaption'), publicPhotos: data.has('publicPhotos'), publicMemo: data.has('publicMemo'), confirmed: data.has('confirmed') };
      const ok = await save({ action: isBox ? 'box' : item ? 'edit' : 'manual', id: box?.code ?? item?.id, revision: box?.revision ?? item?.revision,
        operation: operation.current, value, ...(file?.size ? { photo: await encode(file) } : {}) });
      if (ok) close();
      else setError('保存できませんでした。入力内容と最新の記録を確認してください。');
    } catch { setError('写真を読み込めませんでした。'); }
    finally { setBusy(false); }
  }
  const title = isBox ? box ? 'コンテナを編集' : 'コンテナを登録' : item ? '物を編集・移動' : '写真なしで登録';
  return <RegistryDialog title={title} busy={busy} close={close}>
    <form className="registry-form" onSubmit={submit}>
    <fieldset disabled={busy}>
      <p className="hint">{notice}</p>
      {isBox ? <>
        <label>愛称<input name="nickname" defaultValue={box?.nickname} maxLength={80} /></label>
        <label>置き場所<input name="place" defaultValue={box?.place} maxLength={120} /></label>
        <label>写真<input type="file" name="photo" accept="image/*" /></label>
        <label>メモ<textarea name="note" defaultValue={box?.note} maxLength={500} /></label>
        {box && <label className="check"><input name="archived" type="checkbox" defaultChecked={box.archived} />アーカイブ</label>}
      </> : <>
        <label>名前<input name="name" defaultValue={item?.name} maxLength={100} /></label>
        <label>キャプション<textarea name="caption" defaultValue={item?.caption} maxLength={600} /></label>
        <label>タグ（読点区切り）<input name="tags" defaultValue={item?.tags.join('、')} /></label>
        <label>検索語（読点区切り）<input name="keywords" defaultValue={item?.keywords.join('、')} /></label>
        <BoxChoice boxes={boxes} initial={item?.container?.code ?? ''} />
        <label>保管場所<input name="place" defaultValue={item?.ownPlace} maxLength={120} /></label>
        <details><summary>コンテナ内の位置</summary><input name="position" aria-label="コンテナ内の位置" defaultValue={item?.position} maxLength={120} /></details>
        <label>自由メモ<textarea name="memo" defaultValue={item?.memo} maxLength={500} /></label>
        <label className="check"><input name="pending" type="checkbox" defaultChecked={item?.pending} />未対応</label>
        <h3>家族に公開</h3>
        <label className="check"><input name="publicCaption" type="checkbox" defaultChecked={item?.publicCaption ?? true} />名前・キャプション・コンテナ識別子</label>
        <label className="check"><input name="publicPhotos" type="checkbox" defaultChecked={item?.publicPhotos} />写真</label>
        <label className="check"><input name="publicMemo" type="checkbox" defaultChecked={item?.publicMemo} />自由メモ</label>
      </>}
      <label className="check"><input type="checkbox" name="confirmed" />今、所在を確認した</label>
      <button className="primary">保存</button>
    </fieldset>
    {error && <p role="alert">{error}</p>}
    </form>
  </RegistryDialog>;
}

function DeleteConfirmation({ item, box, request, save, close }: { item?: Item; box?: Box; request: Request; save: (body: object) => Promise<boolean>; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function remove() {
    setBusy(true);
    const ok = await save(item ? { action: 'delete', id: item.id, revision: item.revision, boxRevision: item.container?.revision ?? null } :
      { action: 'delete_box', id: box!.code, revision: box!.revision });
    if (ok) close();
    else { setBusy(false); setFailed(true); }
  }
  return <dialog ref={dialog} className="registry-delete" aria-labelledby="remove-title" onCancel={event => {
    event.preventDefault();
    if (!busy) close();
  }}>
    <h2 id="remove-title">{item ? 'この物' : 'このコンテナ'}を削除しますか？</h2>
    {item ? <>
    <p>{item.name || '名称未設定'} {item.pending && ' · 未対応'}</p>
    <p>{item.caption || 'キャプション未設定'}</p>
    <p>{item.container && label(item.container)} {item.container?.nickname} {item.place} {item.position}
      {!item.container && !item.place && '所在不明'}</p>
    <p className="hint">{item.id}</p>
    <div className="registry-photos">{item.photos.map(id => <Photo key={id} id={id} target={item.id} request={request} />)}</div>
    <p>物の記録と写真{item.photos.length}枚を削除します。元に戻せません。</p>
    </> : box && <>
      <p>{label(box)} {box.nickname} {box.place}</p>
      {box.photo && <Photo id={box.photo} target={box.code} request={request} />}
      <p>空のコンテナとその写真を削除します。元に戻せません。番号は再利用されません。</p>
    </>}
    {failed && <p role="alert">削除を確認できませんでした。閉じてから一覧を更新してください。</p>}
    <div className="row wrap">
      <button autoFocus disabled={busy} onClick={close}>キャンセル</button>
      <button className="registry-danger" disabled={busy || failed} onClick={remove}>削除を確定</button>
    </div>
  </dialog>;
}

function Result({ item, request, owner, save, edit }: { item: Item; request: Request; owner: boolean;
  save: (body: object) => Promise<boolean>; edit: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [deleting, setDeleting] = useState<Item>();
  const action = (action: string) => save({ action, id: item.id, revision: item.revision });
  return <article className="registry-result">
    {item.photos.length > 0 && <div className="registry-photos">{item.photos.map(id => <Photo key={id} id={id} target={item.id} request={request} />)}</div>}
    <div>
      <h2>{item.name || (owner ? item.blockedBy ? blocked[item.blockedBy] : states[item.state] : '') || '名称未設定'} {item.pending && ' · 未対応'}</h2>
      <p>{item.caption}</p>
      <p className="registry-where">{item.container ? label(item.container) : owner && !item.place ? '所在不明' : ''} {item.place} {item.position}</p>
      {owner && <p className="hint">最終確認 {time(item.confirmedAt)} {item.missing && ' · 前回は見つからず'}</p>}
      {item.memo && <p>{item.memo}</p>}
      {owner && <>
        {item.state === 'failed' && item.failure && <p className="hint">{failures[item.failure]}</p>}
        <p className="hint">{item.tags.join(' · ')} {item.name && states[item.state]}</p>
        <div className="row wrap">
          <button onClick={edit}>編集・移動</button>
          {item.container && !item.missing && <button onClick={() => action('missing')}>このコンテナには無かった</button>}
          {!!item.photos.length && !['queued', 'processing'].includes(item.state) && <button onClick={() => action('retry')}>再生成</button>}
          {item.state === 'processing' && Date.now() - (item.startedAt ?? 0) > 60000 && <button onClick={() => action('retry')}>再生成</button>}
          <label>写真を追加<input type="file" accept="image/*" disabled={busy} onChange={async event => {
            const file = event.target.files?.[0];
            if (!file) return;
            setBusy(true);
            try { setFailed(!await save({ action: 'append', id: item.id, revision: item.revision, photo: await encode(file) })); }
            catch { setFailed(true); }
            finally { setBusy(false); }
          }} /></label>
        </div>
        {failed && <p role="alert">追加できませんでした。</p>}
        <button className="registry-danger" onClick={() => setDeleting(item)}>物を削除</button>
        {deleting && <DeleteConfirmation item={deleting} request={request} save={save} close={() => setDeleting(undefined)} />}
      </>}
    </div>
  </article>;
}

export function RegistryPage({ route, owner, csrf, expired }: { route: string; owner: boolean; csrf: string; expired: () => void }) {
  const [board, setBoard] = useState<Board>();
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<'box' | 'manual' | Item | Box>();
  const [archive, setArchive] = useState(false);
  const [deletingBox, setDeletingBox] = useState<Box>();
  const [boxQuery, setBoxQuery] = useState('');
  const request = useRef<Request>(async (path, body) => {
    const response = await fetch('/api/registry' + path, { method: body ? 'POST' : 'GET', cache: 'no-store',
      headers: { 'X-Theia': '1', 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.status === 401) expired();
    return response;
  }).current;
  const serial = useRef(0);
  async function load() {
    const index = ++serial.current;
    try {
      const response = await request('?q=' + encodeURIComponent(query) + (pending ? '&pending=true' : ''));
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (index === serial.current) { setBoard(result); setError(''); }
    } catch { if (index === serial.current) setError('検索できませんでした。入力や接続を確認してください。'); }
  }
  useEffect(() => {
    setEditing(undefined);
    setDeletingBox(undefined);
    setQuery('');
    setPending(false);
  }, [route]);
  useEffect(() => {
    const timer = setTimeout(load, query ? 180 : 0);
    return () => clearTimeout(timer);
  }, [query, pending, route]);
  const waiting = board?.ai && board.items.some(item => (item.state === 'queued' && !item.blockedBy) || item.state === 'processing');
  useEffect(() => {
    if (!waiting || editing) return;
    const timer = setInterval(load, 15000);
    return () => clearInterval(timer);
  }, [waiting, editing, query, pending]);

  async function save(body: object, refresh = true) {
    try {
      if (Object.keys(body).length) {
        const response = await request('', { epoch: board?.epoch, ...body });
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (result.code && editing === 'box') location.hash = 'registry/' + result.code;
        if (result.deleted && result.container) location.hash = 'registry';
      }
      if (refresh) await load();
      return true;
    } catch { setError('保存を確認できませんでした。入力内容と最新の記録を確認してください。'); return false; }
  }
  const boxes = board?.boxes ?? [];
  const [, page, subpage] = route.split('/');
  const managingItems = page === 'items';
  const code = managingItems ? subpage : page;
  const box = boxes.find(b => b.code === code);
  const editingBox = typeof editing === 'object' && 'code' in editing ? editing : undefined;
  const editingItem = typeof editing === 'object' && 'id' in editing ? editing : undefined;
  const boxTerm = boxQuery.normalize('NFKC').trim().toLowerCase();
  const visibleBoxes = boxes.filter(b => (archive || !b.archived) &&
    [b.code, b.emoji, b.nickname, b.place].some(value => value.toLowerCase().includes(boxTerm)));
  const items = board?.items.filter(item => !code || item.container?.code === code) ?? [];
  const title = managingItems ? '物品管理' : 'コンテナ管理';
  return <main className="wrap registry">
    <h1>{title}</h1>
    {owner && <nav className="registry-nav" aria-label="コンテナ登録簿">
      <button aria-current={!managingItems ? 'page' : undefined} onClick={() => { location.hash = 'registry'; }}>コンテナ管理</button>
      <button aria-current={managingItems ? 'page' : undefined} onClick={() => { location.hash = 'registry/items'; }}>物品管理</button>
    </nav>}
    {error && <p role="alert">{error}</p>}
    {code && <button onClick={() => { location.hash = managingItems ? 'registry/items' : 'registry'; }}>{managingItems ? 'すべての物品へ' : 'コンテナ一覧へ'}</button>}
    {(!owner && (!managingItems || code) || code && board && !box) ? <p>このコンテナは表示できません。</p> : board && <>
      {!managingItems && owner && <section>
        {box ? <>
          <h2 className="registry-where">{label(box)} {box.nickname} {box.archived && ' · アーカイブ'}</h2>
          <p>{box.place} {box.note}</p><p className="hint">最終確認 {time(box.confirmedAt)}</p>
          {box.photo && <Photo target={box.code} id={box.photo} request={request} />}
          <div className="row wrap">
            <button onClick={() => setEditing(box)}>コンテナを編集</button>
            <button onClick={() => { location.hash = 'registry/items/' + box.code; }}>中身を見る（{box.count}件）</button>
          </div>
          <Labels box={box} request={request} print={subpage === 'print'} />
          {box.count > 0 ? <p className="hint">中身を移動するとコンテナを削除できます。</p> :
            <button className="registry-danger" onClick={() => setDeletingBox(box)}>コンテナを削除</button>}
          {deletingBox && <DeleteConfirmation box={deletingBox} request={request} save={save} close={() => setDeletingBox(undefined)} />}
        </> : <>
          <div className="row wrap">
            <button className="primary" onClick={() => setEditing('box')}>＋ コンテナを登録</button>
            <input type="search" aria-label="コンテナを検索" placeholder="番号、愛称、置き場所" value={boxQuery} onChange={e => setBoxQuery(e.target.value)} />
            <label className="check"><input type="checkbox" checked={archive} onChange={e => setArchive(e.target.checked)} />アーカイブも表示</label>
          </div>
          <div className="registry-boxes">{visibleBoxes.map(b => <article key={b.code}>
            <span style={{ backgroundColor: b.color }} />
            <button className="registry-box-name" onClick={() => { location.hash = 'registry/' + b.code; }}>
              <strong>{label(b)} {b.nickname}</strong>{b.place || '置き場所未設定'} {b.archived && ' · アーカイブ'}
            </button>
            <div className="registry-box-actions">
              <button onClick={() => setEditing(b)}>編集</button>
              <button onClick={() => { location.hash = 'registry/' + b.code + '/print'; }}>ラベル</button>
              <button onClick={() => { location.hash = 'registry/items/' + b.code; }}>中身（{b.count}件）</button>
            </div>
          </article>)}</div>
          {!visibleBoxes.length && <p className="hint">該当するコンテナはありません。</p>}
        </>}
        {editing && <EditForm key={editingBox?.code ?? 'new'} box={editingBox}
          createBox boxes={boxes} save={save} close={() => setEditing(undefined)} />}
      </section>}
      {managingItems && owner && <section>
        <div className="row wrap">
          {box && <h2>{label(box)} {box.nickname}</h2>}
          <button onClick={() => setEditing('manual')}>写真なしで登録</button>
        </div>
        {editing && <EditForm key={editingItem?.id ?? 'manual'} item={editingItem} createBox={false} boxes={boxes} save={save} close={() => setEditing(undefined)} />}
        {!box?.archived && <Upload key={route} boxes={boxes} initial={box?.code ?? ''} save={save} />}
        <details><summary>写真からの自動生成 {board.ai ? 'ON' : 'OFF'}</summary>
          <p>登録写真をOpenAIへ送ります。番号などが写っている場合も画像を送信します。通常の不正利用監視ログは最大30日です。AI判定・観測がONのときに共通予算を使います。</p>
          <button onClick={() => {
            if (board.ai || window.confirm('登録済みの生成待ち写真と今後の写真をOpenAIに送って、名前・タグ・キャプション・検索語を生成しますか？')) {
              void save({ action: 'ai', revision: board.aiRevision, value: !board.ai });
            }
          }}>{board.ai ? '自動生成を停止' : '自動生成を許可'}</button>
        </details>
      </section>}
      {managingItems && <section>
        <div className="row wrap"><input type="search" placeholder="名前、タグ、C-07など" aria-label="物を検索" value={query}
          onChange={event => setQuery(event.target.value)} />
          {owner && <label className="check"><input type="checkbox" checked={pending} onChange={e => setPending(e.target.checked)} />未対応のみ</label>}
          <button onClick={load}>更新</button>
        </div>
        {items.length === 0 && <p className="hint">該当する物はありません。</p>}
        {items.map(item => <Result key={item.id} item={{ ...item, container: boxes.find(b => b.code === item.container?.code) ?? item.container }} request={request} owner={owner} save={save}
          edit={() => setEditing(item)} />)}
      </section>}
    </>}
  </main>;
}
