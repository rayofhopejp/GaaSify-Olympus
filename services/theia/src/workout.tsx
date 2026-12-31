import { useEffect, useRef, useState } from 'react';
import { activities, cheers, defaults, WorkoutClock } from '@gaasify/contracts/workout';
import type { Activity, CoachInput, Intensity, Timing } from '@gaasify/contracts/workout';
import { personaVersion } from '@gaasify/contracts/persona';
import { Voice } from '../../../packages/animation/src/voice.js';
import { frame, openCamera } from '../../talos/src/camera.js';
import type { Facing } from '../../talos/src/camera.js';
import { record } from '../../talos/src/microphone.js';
import type { Recording } from '../../talos/src/microphone.js';
import { inspectWav } from '../../talos/src/wav.js';
import { Goddess } from './portrait.js';
import type { Registration } from './model.js';

type Phase = 'ready' | 'running' | 'paused' | 'finished' | 'saved';
type Reply = { reply: string; expression: 'happy' | 'normal' | 'encourage'; ticket?: string };
const talos = { 'X-Talos': '1' };
const formatTime = (seconds: number) => [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
const settingKey = 'theia.workout.timing';
function loadTiming(): Timing {
  try {
    const value = JSON.parse(localStorage.getItem(settingKey) ?? 'null');
    if (value && typeof value.fixed === 'boolean' && Number.isInteger(value.interval) && value.interval >= 120 &&
        value.interval <= 600 && Number.isInteger(value.firstInterval) && value.firstInterval >= 5 && value.firstInterval <= 60) {
      // The first version saved its default even if the user never opened the interval settings.
      const firstInterval = !value.version && value.firstInterval === 15 ? defaults.firstInterval : value.firstInterval;
      return { interval: value.interval, firstInterval, fixed: value.fixed };
    }
  } catch { /* Storage may be unavailable in private browsing. */ }
  return defaults;
}

function Dictation({ headers, append, silence }: { headers: Record<string, string>; append: (text: string) => void; silence: () => void }) {
  const [status, setStatus] = useState('');
  const controller = useRef<AbortController | undefined>(undefined);
  const mic = useRef<Recording | undefined>(undefined);
  useEffect(() => () => controller.current?.abort(), []);
  function cancel() {
    controller.current?.abort();
    controller.current = undefined;
    mic.current = undefined;
    setStatus('');
  }
  async function finish() {
    if (!mic.current || !controller.current) return;
    const { signal } = controller.current;
    const wav = mic.current.finish();
    mic.current = undefined;
    setStatus('文字起こし中');
    try {
      if (typeof inspectWav(wav) !== 'number') throw new Error();
      const result = await fetch('/api/talos/conversation/memo', { signal, method: 'POST', body: new Uint8Array(wav),
        headers: { ...headers, ...talos, 'Content-Type': 'audio/wav', 'X-Talos-Session': crypto.randomUUID(), 'X-Talos-Turn': crypto.randomUUID() } });
      if (!result.ok) throw new Error();
      const { text } = await result.json();
      if (!signal.aborted) { append(text); cancel(); }
    } catch {
      if (!signal.aborted) { cancel(); setStatus('聞き取れませんでした。もう一度話すか、入力してください。'); }
    }
  }
  async function start() {
    silence();
    const { signal } = controller.current = new AbortController();
    setStatus('マイクの許可を待っています');
    try {
      const recording = await record(signal, () => void finish());
      if (!signal.aborted) { mic.current = recording; setStatus('録音中 · 最長15秒'); }
    } catch {
      if (!signal.aborted) { cancel(); setStatus('マイクの許可を確認してください。'); }
    }
  }
  return <div className="workout-dictation">
    <button type="button" disabled={!!controller.current && !mic.current} onClick={() => void (mic.current ? finish() : start())}>
      {mic.current ? '録音終了' : 'メモを音声入力'}
    </button>
    {controller.current && <button type="button" onClick={cancel}>取消</button>}
    {status && <small role="status">{status}</small>}
  </div>;
}

type Props = { canLeave: React.RefObject<(() => boolean) | null>; csrf: string; epoch: number; close: () => void; updated: () => void; expired: () => void };
export function Workout({ csrf, epoch, close, updated, expired, canLeave }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const music = useRef<HTMLAudioElement>(null);
  const [voice] = useState(() => new Voice(() => {}));
  const [phase, setPhase] = useState<Phase>('ready');
  const [activity, setActivity] = useState<Activity>('エアロバイク');
  const [custom, setCustom] = useState('');
  const title = activity === 'その他' ? custom.trim() : activity;
  const [timing, setTiming] = useState(loadTiming);
  const [file, setFile] = useState<File>();
  const [camera, setCamera] = useState(false);
  const [facing, setFacing] = useState<Facing>('user');
  const [preview, setPreview] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const [sound, setSound] = useState(true);
  const [sleeping, setSleeping] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [message, setMessage] = useState('おぬしの好きな運動を選ぶがよい！');
  const [pose, setPose] = useState<Reply['expression']>('normal');
  const [notice, setNotice] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [operation] = useState(() => crypto.randomUUID());
  const clock = useRef<WorkoutClock | undefined>(undefined);
  const started = useRef(0);
  const loops = useRef(0);
  const previous = useRef<string[]>([]);
  const clips = useRef(new Map<number, ArrayBuffer>());
  const pending = useRef<AbortController | undefined>(undefined);
  const running = phase === 'running';
  const active = running || phase === 'paused';
  const headers = { 'X-Theia': '1', 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };
  useEffect(() => {
    const visibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      pending.current?.abort();
      voice.dispose();
    };
  }, [voice]);
  useEffect(() => {
    if (!running || !visible || !navigator.wakeLock) return;
    let released = false;
    let lock: WakeLockSentinel | undefined;
    void navigator.wakeLock.request('screen').then(held => {
      if (released) void held.release();
      else lock = held;
    }).catch(() => setNotice('画面を開いたままにしてください。'));
    return () => { released = true; void lock?.release(); };
  }, [running, visible]);
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(/\.mp3$/i.test(file.name) ? file.slice(0, file.size, 'audio/mpeg') : file);
    const player = music.current!;
    player.src = url;
    return () => {
      player.pause();
      player.removeAttribute('src');
      URL.revokeObjectURL(url);
    };
  }, [file]);

  function selectMusic(selected?: File) {
    if (!selected) return;
    if (!selected.type.startsWith('audio/') && !/\.(mp3|m4a|aac|wav|ogg|flac|opus)$/i.test(selected.name)) {
      setNotice('MP3などの音声ファイルを選んでください。');
      return;
    }
    setNotice('');
    setFile(selected);
  }

  function interrupt() {
    pending.current?.abort();
    pending.current = undefined;
    voice.clear();
  }
  async function awake(signal: AbortSignal) {
    const response = await fetch('/api/workout/status', { headers, signal, cache: 'no-store' });
    if (response.status === 401) expired();
    if (!response.ok) throw new Error();
    const { sleeping } = await response.json();
    signal.throwIfAborted();
    setSleeping(sleeping);
    if (sleeping) interrupt();
    return !sleeping;
  }
  useEffect(() => {
    if (!running && phase !== 'finished' && phase !== 'saved') return;
    const controller = new AbortController();
    let checking = false;
    const check = async () => {
      if (checking) return;
      checking = true;
      try { await awake(controller.signal); }
      catch { if (!controller.signal.aborted) interrupt(); }
      finally { checking = false; }
    };
    void check();
    const timer = setInterval(() => { if (voice.busy || (running && !document.hidden)) void check(); }, 5000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [phase]);

  useEffect(() => {
    if (!camera || !running || sleeping || !visible) return;
    const controller = new AbortController();
    void openCamera(video.current!, controller.signal, facing).then(() => {
      if (!controller.signal.aborted) setPreview(true);
    }).catch(() => {
      if (!controller.signal.aborted) { setCamera(false); setNotice('カメラを使えません。音声とタイマーで続けます。'); }
    });
    return () => { controller.abort(); setPreview(false); };
  }, [camera, facing, running, sleeping, visible]);

  useEffect(() => {
    if (!running || !timing.fixed || !sound || sleeping) return;
    const controller = new AbortController();
    const prepare = async () => {
      for (let i = 0; i < cheers.length; i++) {
        if (clips.current.has(i)) continue;
        const response = await fetch('/api/talos/audio/workout-' + i, {
          signal: controller.signal, headers: { ...headers, ...talos, 'X-Talos-Prepare': '1', 'X-Talos-Persona': personaVersion },
        });
        if (!response.ok) throw new Error();
        clips.current.set(i, await response.arrayBuffer());
      }
    };
    void prepare().catch(() => { if (!controller.signal.aborted) setNotice('定型音声の取得に失敗しました。応援を文字で表示します。'); });
    return () => controller.abort();
  }, [running, timing.fixed, sound, sleeping]);

  async function encourage(final: boolean, index?: number) {
    if (sleeping || (!final && pending.current)) return;
    interrupt();
    const controller = pending.current = new AbortController();
    const { signal } = controller;
    const elapsed = clock.current!.seconds(performance.now());
    try {
      if (!await awake(signal)) return;
      let line: Reply;
      if (index !== undefined) line = { reply: cheers[index]!, expression: 'happy' };
      else {
        const input: CoachInput = { activity, ...(activity === 'その他' && title ? { custom: title } : {}), final, seconds: elapsed, loops: loops.current,
          pauses: clock.current!.pauses, previous: previous.current };
        if (!final && !document.hidden && preview && video.current?.srcObject) {
          try { input.image = frame(video.current); }
          catch { setNotice('写真を撮れなかったため、時間をもとに応援します。'); }
        }
        const response = await fetch('/api/workout/coach' + (sound ? '?voice=on' : ''), {
          method: 'POST', headers, signal, body: JSON.stringify(input),
        });
        if (response.status === 401) expired();
        if (response.status === 410) { setSleeping(true); interrupt(); return; }
        if (!response.ok) throw new Error();
        line = await response.json();
        signal.throwIfAborted();
        previous.current = [...previous.current, line.reply].slice(-4);
      }
      setMessage(line.reply);
      setPose(line.expression);
      if (!sound) return;
      const clip = index === undefined ? undefined : clips.current.get(index);
      if (!clip && !line.ticket) { setNotice('音声を準備できませんでした。'); return; }
      await voice.pcm(crypto.randomUUID(), async playback => {
        if (clip) return new Response(clip, { headers: { 'Content-Type': 'audio/pcm' } });
        return fetch('/api/workout/speech', { headers, method: 'POST', body: JSON.stringify({ ticket: line.ticket }), signal: playback });
      });
    } catch {
      if (!signal.aborted) {
        setNotice(final ? '最後の一言を生成できませんでした。記録は保存できます。' : '応援を取得できませんでした。運動の計測は続けられます。');
        if (final) setMessage((title || activity) + 'を' + formatTime(elapsed) + '。おぬし、よくやったぞ！');
      }
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      const now = performance.now();
      const elapsed = clock.current!.seconds(now);
      setSeconds(elapsed);
      if (elapsed >= 86400) { finish(); return; }
      const cue = clock.current!.tick(now);
      if (!cue || sleeping || document.hidden) return;
      if (cue.kind === 'context') void encourage(false);
      else if (!voice.busy) void encourage(false, cue.index);
    }, 250);
    return () => clearInterval(timer);
  }, [running, activity, title, preview, sleeping, sound]);

  function start() {
    setNotice('');
    if (!clock.current) {
      clock.current = new WorkoutClock(timing);
      started.current = Date.now();
      try { localStorage.setItem(settingKey, JSON.stringify({ ...timing, version: 2 })); } catch { /* Optional preferences. */ }
    }
    clock.current.resume(performance.now());
    void voice.unlock().catch(() => setNotice('音声を再生できません。音声を再度オンにしてください。'));
    if (file) {
      voice.connectMusic(music.current!);
      void music.current!.play().catch(() => setNotice('音楽を再生できません。ファイルを確認してください。'));
    }
    setPhase('running');
    setMessage('ふふん！ おぬしの時間だぞ！');
  }
  function pause() {
    clock.current!.pause(performance.now());
    interrupt();
    music.current?.pause();
    setPhase('paused');
    setMessage('ひと休みだな。ゆっくりでよいぞ。');
  }
  function finish() {
    clock.current!.stop(performance.now());
    setSeconds(clock.current!.seconds(performance.now()));
    interrupt();
    music.current?.pause();
    setCamera(false);
    setPhase('finished');
    setMessage('おおっ、ここまでだな！');
    void encourage(true);
  }
  const minutes = Math.max(0.1, Math.min(1440, Math.round(seconds / 6) / 10));
  const [mets, setMets] = useState('');
  const [basis, setBasis] = useState('');
  function resetEstimate() {
    if (basis) setMets('');
    setBasis('');
  }
  function changeNote(value: string) {
    setNote(value);
    resetEstimate();
  }
  async function save() {
    const strength = Number(mets);
    if (!title || !seconds || (mets && (!Number.isFinite(strength) || strength < 1 || strength > 30))) {
      setNotice('種目・時間・運動強度を確認してください。');
      return;
    }
    setSaving(true);
    setNotice('');
    try {
      if (!mets) {
        const result = await fetch('/api/workout/intensity', { method: 'POST', headers, body: JSON.stringify({ activity, title, minutes, note }) });
        if (result.status === 401) return expired();
        if (!result.ok) { setNotice('強度を推定できませんでした。数値を入力してください。'); return; }
        const estimate: Intensity = await result.json();
        setMets(String(estimate.mets));
        setBasis(estimate.basis);
        return;
      }
      const payload: Registration = { record: { schemaVersion: '2.0', epoch, operation, id: '', revision: 0,
        category: 'exercise', currency: 'kcal', value: null, occurredAt: started.current, title, note, excluded: null },
        explanation: '', exercise: { minutes, mets: strength } };
      const response = await fetch('/api/records', { method: 'POST', headers, body: JSON.stringify(payload) });
      if (response.status === 401) return expired();
      if (!response.ok) { setNotice((await response.json()).error ?? '保存できませんでした。'); return; }
      setPhase('saved');
      updated();
    } catch { setNotice('通信に失敗しました。同じ内容でもう一度保存してください。'); }
    finally { setSaving(false); }
  }
  function mayLeave() {
    return !saving && (!active && phase !== 'finished' || confirm('記録せずに運動応援を閉じますか？'));
  }
  useEffect(() => {
    canLeave.current = mayLeave;
    return () => { canLeave.current = null; };
  });
  function leave() {
    if (!mayLeave()) return;
    close();
  }
  const selector = <><label>運動の種類<select value={activity} onChange={e => {
    const kind = e.target.value as Activity;
    setActivity(kind);
    setMets('');
    setBasis('');
  }}>{Object.keys(activities).map(name => <option key={name}>{name}</option>)}</select></label>
    {activity === 'その他' && <label>種目<input required value={custom} placeholder="例：ジョギング" maxLength={60}
      onChange={e => { setCustom(e.target.value); resetEstimate(); }} /></label>}
  </>;
  return <main className="menu-page workout" aria-label="運動応援">
    <div className="row"><h2>運動応援</h2><button disabled={saving} onClick={leave}>閉じる</button></div>
    <audio ref={music} onError={() => {
      if (file) { setFile(undefined); setNotice('音楽を読み込めません。別の音声ファイルを選んでください。'); }
    }} onEnded={() => {
      loops.current++;
      if (clock.current && running) void music.current!.play().catch(() => setNotice('音楽を再開できませんでした。'));
    }} />
    <div className="workout-stage">
      <video ref={video} className={facing === 'user' ? 'front' : ''} muted playsInline hidden={!preview} />
      <Goddess expression={sleeping ? 'sleep' : phase === 'paused' ? 'idle' : pose} level={voice.level} />
      {preview && <span className="workout-camera">● 撮影中 · {facing === 'user' ? '内' : '外'}カメラ</span>}
    </div>
    {phase !== 'ready' && <div className="workout-clock"><strong>{formatTime(seconds)}</strong>
      <small>{title || activity} · 休憩 {clock.current!.pauses}回</small></div>}
    <p className="workout-line" aria-live="polite">{sleeping ? '我はお休み中なのだ……' : message}</p>
    {notice && <p role="alert">{notice}</p>}
    {phase === 'ready' && <>
      {selector}
      <label>音楽（任意・端末内でリピート）
        <input type="file" aria-label="音楽ファイルを選択" onChange={e => { selectMusic(e.target.files?.[0]); e.target.value = ''; }} />
      </label>
      {file ? <div className="row"><small>{file.name}</small><button onClick={() => setFile(undefined)}>解除</button></div> :
        <small>iPhoneでは「ファイルを選択」からMP3などを選んでください。</small>}
      <details><summary>応援の間隔</summary>
        <label>状況応援<select value={timing.interval} onChange={e => setTiming({ ...timing, interval: Number(e.target.value) })}>
          {[120, 180, 240, 270, 300, 420, 600].map(n => <option key={n} value={n}>{formatTime(n)} ごと</option>)}
        </select></label>
        <label className="check"><input type="checkbox" checked={timing.fixed} onChange={e => setTiming({ ...timing, fixed: e.target.checked })} />定型応援</label>
        <label>開始直後の間隔<select disabled={!timing.fixed} value={timing.firstInterval}
          onChange={e => setTiming({ ...timing, firstInterval: Number(e.target.value) })}>
          {[5, 10, 15, 20, 30, 60].map(n => <option key={n} value={n}>約{n}秒</option>)}
        </select></label>
        <small>少しずつ間隔を広げ、30分で定型応援を終了します。</small>
      </details>
    </>}
    {(phase === 'ready' || active) && <>
      <div className="workout-options">
        <button aria-pressed={sound} onClick={() => {
          if (sound) interrupt();
          else void voice.unlock().catch(() => setNotice('音声の再生に失敗しました。'));
          setSound(!sound);
        }}>音声 {sound ? 'ON' : 'OFF'}</button>
        <button aria-pressed={camera} onClick={() => { if (camera) interrupt(); setCamera(!camera); }}>カメラ {camera ? 'ON' : 'OFF'}</button>
        {camera && <button onClick={() => setFacing(facing === 'user' ? 'environment' : 'user')}>{facing === 'user' ? '内' : '外'}カメラ · 切替</button>}
      </div>
      {camera && <small>状況応援のときだけ写真をOpenAIへ送ります。画像は保存しません。</small>}
      {phase === 'ready' && <small>画面を開いたまま使ってください。応援はAIと音声の利用枠を使います。</small>}
      <div className="workout-actions">
        {running ? <button className="primary" onClick={pause}>一時停止</button> :
          <button className="primary" disabled={!title} onClick={start}>{active ? '再開' : '運動を始める'}</button>}
        {active && <button onClick={finish}>運動終了</button>}
      </div>
      {phase === 'paused' && selector}
    </>}
    {phase === 'finished' && <form onSubmit={e => { e.preventDefault(); void save(); }}>
      {selector}
      <label>メモ（任意）<textarea maxLength={1000} rows={2} value={note} placeholder="例：5kmくらい歩いた！" onChange={e => changeNote(e.target.value)} /></label>
      <Dictation headers={headers} silence={interrupt} append={text => changeNote((note ? note + '\n' + text : text).slice(0, 1000))} />
      <label>運動強度（METs）<input type="number" min="1" max="30" step="0.1" value={mets} placeholder="空欄ならメモと時間から推定"
        onChange={e => { setMets(e.target.value); setBasis(''); }} /></label>
      {basis && <p role="status">{mets} METs · {basis}</p>}
      <p className="hint">{minutes}分を記録します。種目・時間・推定消費・祝福は家族に公開されます。</p>
      <button className="primary" disabled={saving || !seconds}>{mets ? '運動を記録する' : '強度を推定する'}</button>
    </form>}
    {phase === 'saved' && <p role="status">年代記に記録しました。</p>}
  </main>;
}
