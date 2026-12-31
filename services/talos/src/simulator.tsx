import { personaVersion } from '@gaasify/contracts/persona';
import { useEffect, useRef, useState } from 'react';
import { defaults, label, Motion, poses, size } from '../../../packages/animation/src/motion.js';
import type { Options, Pose } from '../../../packages/animation/src/motion.js';
import { loadAtlas, play } from '../../../packages/animation/src/browser.js';
import { PlaybackError } from '../../../packages/animation/src/voice.js';
import { display } from './display.js';
import { sample } from './audio.js';
import type { useVoice } from '../../speech/src/controls.js';
import { Playback, browserPrefix, prefix, touchPose } from './protocol.js';
import { PushToTalk } from './push-to-talk.js';
import type { Turn } from './push-to-talk.js';
import { maxSeconds } from './wav.js';
import { DeviceClient } from './client.js';
import { parseState } from './input.js';

function ScreenLock() {
  const [locked, setLocked] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const lock = useRef<WakeLockSentinel | null>(null);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; void lock.current?.release(); };
  }, []);
  if (!navigator.wakeLock) return null;
  async function toggle() {
    if (lock.current) return lock.current.release();
    setUnavailable(false);
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (!active.current) return sentinel.release();
      lock.current = sentinel;
      setLocked(true);
      sentinel.addEventListener('release', () => {
        lock.current = null;
        setLocked(false);
      }, { once: true });
    } catch { setUnavailable(true); }
  }
  return <button aria-pressed={locked} onClick={() => void toggle()}>
    {locked ? '点灯中' : unavailable ? '点灯不可' : '常時点灯'}
  </button>;
}

type Embedded = { playback: Playback; csrf: string; animate: boolean; onClose: () => void; onExpired: () => void };
type Props = { audio: ReturnType<typeof useVoice>; remote: boolean; embedded?: Embedded };

const switches = { blink: '瞬き', breathe: '呼吸', talk: '口パク' } as const;
const eyes = { open: '開眼', half: '半閉眼', closed: '閉眼' };
const mouths = { closed: '閉じる', small: '小', wide: '大' };

export function Simulator({ audio, remote, embedded }: Props) {
  const request: typeof fetch = (path, init) => {
    if (!embedded) return fetch(path, init);
    const headers = new Headers(init?.headers);
    headers.set('X-Theia', '1');
    headers.set('X-CSRF-Token', embedded.csrf);
    return fetch(String(path).replace(prefix, browserPrefix), { ...init, headers }).then(response => {
      if (response.status === 401) embedded.onExpired();
      return response;
    });
  };
  const canvas = useRef<HTMLCanvasElement>(null);
  const status = useRef<HTMLSpanElement>(null);
  const [motion] = useState(() => new Motion());
  const [options, setOptions] = useState<Options>({ ...defaults });
  const [raw, setRaw] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [demo, setDemo] = useState(false);
  const [features, setFeatures] = useState({ touch: true, mic: true, camera: true });
  const [connected, setConnected] = useState(!!embedded);
  const [connection, setConnection] = useState('');
  const [sleeping, setSleeping] = useState(false);
  const [frontCamera, setFrontCamera] = useState(false);
  const [listening, setListening] = useState(false);
  const [speech, setSpeech] = useState('');
  useEffect(() => {
    if (connected || !speech) return;
    const timer = setTimeout(() => setSpeech(''), 1800);
    return () => clearTimeout(timer);
  }, [connected, speech]);
  const client = useRef<DeviceClient | undefined>(undefined);
  const [pose, setPose] = useState<Pose>('normal');
  const [playing, setPlaying] = useState(false);
  const { voice } = audio;
  const [turn, setTurn] = useState<Turn>({ stage: 'idle' });
  const [elapsed, setElapsed] = useState(0);
  const [talk] = useState(() => new PushToTalk(state => {
    setTurn(state);
    const active = state.stage !== 'idle' && state.stage !== 'error';
    client.current?.setTalking(active);
    const next: Pose = state.stage === 'error' ? 'error' : state.stage === 'speaking' ? state.answer!.expression :
      state.stage === 'capture' || state.stage === 'photo' ? 'capture' : state.stage === 'recording' ? 'listen' : state.stage === 'thinking' ? 'thinking' : 'idle';
    setPose(next);
    motion.setPose(next);
  }, audio.play, undefined, request));
  const talking = !['idle', 'error'].includes(turn.stage);
  useEffect(() => {
    if (turn.stage !== 'recording') return;
    setElapsed(0);
    const timer = setInterval(() => setElapsed(Math.min(maxSeconds, Math.floor((Date.now() - turn.started!) / 1000))), 200);
    return () => clearInterval(timer);
  }, [turn]);
  useEffect(() => {
    if (turn.stage !== 'speaking' || audio.playing) return;
    if (audio.error) return talk.fail('むむっ、声を届けられなかったぞ。文字で読んでくれ。');
    const timer = setTimeout(() => talk.end(), turn.answer?.ticket ? 0 : 3000);
    return () => clearTimeout(timer);
  }, [turn, audio.playing, audio.error, talk]);
  useEffect(() => { client.current?.setVoice(audio.enabled); }, [audio.enabled]);
  const [message, setMessage] = useState('');
  const [input, setInput] = useState('{"pose":"happy","durationMs":1800}');

  useEffect(() => {
    for (const name of poses) void loadAtlas(name).catch(() => setMessage('画像を読み込めませんでした。'));
    return () => voice.clear();
  }, [voice]);

  useEffect(() => {
    motion.options = embedded?.animate === false ? { ...options, blink: false, breathe: false, talk: false } : options;
  }, [motion, options, embedded?.animate]);

  const showingPhoto = !!turn.photo;
  useEffect(() => {
    if (showingPhoto) {
      if (status.current) status.current.textContent = '写真プレビュー';
      return;
    }
    const view = display(canvas.current!, raw, () => setMessage('表示データを読み込めませんでした。'));
    const stop = play(motion, frame => {
      view.show(frame);
      const next = label(frame.pose) + ' · ' + eyes[frame.eyes] + ' · 口 ' + mouths[frame.mouth];
      if (status.current && status.current.textContent !== next) status.current.textContent = next;
    }, () => voice.level());
    return () => { stop(); view.dispose(); };
  }, [motion, raw, voice, showingPhoto]);

  useEffect(() => {
    if (!connected) return;
    setDemo(false);
    let basePose: Pose = 'idle';
    let speechTimer: ReturnType<typeof setTimeout>;
    const device = new DeviceClient({
      listening: setListening,
      busy: () => voice.busy,
      sleeping(asleep) {
        setSleeping(asleep);
        if (asleep) {
          voice.clear();
          talk.cancel();
          clearTimeout(speechTimer);
          setSpeech('');
          motion.setPose('sleep');
        }
      },
      apply(state, now) {
        setConnection('接続中');
        basePose = state.pose;
        setPose(state.pose);
        setOptions(state.animation);
        motion.setPose(state.pose);
        if (state.reaction) motion.react(state.reaction.pose, (state.reaction.expiresAt - now) * state.animation.speed);
        if (state.speech) {
          setSpeech(state.speech.text);
          clearTimeout(speechTimer);
          speechTimer = setTimeout(() => setSpeech(''), state.speech.expiresAt - now);
        }
      },
      utterance(cue, session, now) {
        let displayOnly = false;
        const deadline = performance.now() + cue.expiresAt - now;
        const download = async (signal: AbortSignal, retry = false) => {
          if (performance.now() >= deadline) throw new PlaybackError('expired');
          const response = await request(prefix + 'audio/' + cue.id, {
            signal, cache: 'no-store', headers: { 'X-Talos': '1', 'X-Talos-Muse': '1', 'X-Talos-Voice': session,
              ...(retry ? { 'X-Talos-Audio-Retry': '1' } : {}) },
          });
          if (signal.aborted || performance.now() >= deadline) throw new PlaybackError('expired');
          if (response.status === 200 || response.status === 204) {
            motion.react(cue.pose, response.status === 204 ? 8000 : 90000);
            setSpeech(cue.text);
            clearTimeout(speechTimer);
            if (response.status === 204) {
              displayOnly = true;
              speechTimer = setTimeout(() => setSpeech(''), 8000);
              voice.stop();
            }
          }
          return response;
        };
        audio.play(cue.id, download, () => {
          motion.setPose(basePose);
          setSpeech('');
          void device.spoke(cue.id, session).then(() => device.refresh());
        }, () => {
          if (displayOnly) return;
          if (motion.pose === cue.pose) motion.setPose(basePose);
          setSpeech('');
          void device.spoke(cue.id, session, true);
        }, signal => download(signal, true));
      },
      offline() {
        voice.stop();
        talk.disconnect();
        setConnection('通信断・再接続中');
        setSpeech('');
        if (motion.pose !== 'error' && motion.pose !== 'sleep') {
          setPose('idle');
          motion.setPose('idle');
        }
      },
    }, request, embedded?.playback);
    client.current = device;
    const lost = () => device.networkLost();
    const stopRecording = () => {
      if (!document.hidden) return;
      if (embedded) {
        voice.clear();
        talk.cancel();
        device.stop();
        setConnected(false);
        setConnection('一時停止');
      } else talk.cancelRecording();
    };
    window.addEventListener('offline', lost);
    document.addEventListener('visibilitychange', stopRecording);
    device.setVoice(audio.enabled);
    return () => {
      window.removeEventListener('offline', lost);
      document.removeEventListener('visibilitychange', stopRecording);
      device.stop();
      if (embedded) {
        void request(prefix + 'state', { method: 'GET', headers: { 'X-Talos': '1', 'X-Talos-Voice': 'off' },
          keepalive: true, cache: 'no-store' }).catch(() => undefined);
      }
      client.current = undefined;
      talk.cancel();
      talk.disconnect();
      voice.clear();
      clearTimeout(speechTimer);
      setSleeping(false);
      setListening(false);
      setSpeech('');
    };
  }, [connected, motion, talk, voice, embedded?.playback]);

  useEffect(() => {
    if (!demo) return;
    let index = poses.indexOf(pose);
    const timer = window.setInterval(() => {
      index = (index + 1) % poses.length;
      const next = poses[index]!;
      motion.setPose(next);
      setPose(next);
      setSpeech('');
    }, 4000);
    return () => window.clearInterval(timer);
  }, [demo, motion]);

  function select(next: Pose, durationMs?: number) {
    setMessage('');
    setConnected(false);
    setSpeech('');
    setDemo(false);
    if (durationMs) motion.react(next, durationMs);
    else {
      setPose(next);
      motion.setPose(next);
    }
  }

  async function postDiscord(muse = false) {
    setMessage('');
    try {
      const result = await fetch(muse ? '/preview/muse' : '/preview/discord', { method: 'POST', headers: { 'X-Talos': '1' } });
      if (!result.ok) throw new Error('mock');
      client.current?.activate();
    } catch { setMessage('模擬通知を送れませんでした。'); }
  }

  function shutter() {
    audio.setError('');
    setSpeech('');
    void talk.shoot(frontCamera ? 'user' : 'environment');
  }

  function microphone() {
    if (turn.stage === 'recording') {
      void talk.finish(audio.enabled);
      return;
    }
    if (talking && turn.stage !== 'photo') return;
    audio.setError('');
    setSpeech('');
    if (audio.enabled) void voice.unlock().catch(() => undefined);
    void talk.start(audio.enabled);
  }

  function connect() {
    setMessage('');
    setSpeech('');
    setConnection('接続中…');
    if (!connected && audio.enabled) void voice.unlock().catch(() => audio.setError('音声をONにし直してください。'));
    setConnected(!connected);
  }

  async function speak(file?: File) {
    setMessage('');
    try {
      const start = voice.start(async context => file ? context.decodeAudioData(await file.arrayBuffer()) : sample(context));
      setPlaying(true);
      await start;
    } catch {
      voice.stop();
      setMessage('音声を再生できません。別のファイルを選んでください。');
    }
  }

  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const longPressed = useRef(false);
  useEffect(() => () => clearTimeout(press.current), []);
  const screen = <button className="screen" style={sleeping ? { filter: 'brightness(.8)' } : undefined} disabled={talking || !features.touch} onPointerDown={() => {
    longPressed.current = false;
    if (!connected) return;
    press.current = setTimeout(() => {
      longPressed.current = true;
      if (!sleeping) voice.clear();
      client.current?.setSleep(!sleeping);
    }, 800);
  }} onPointerUp={() => clearTimeout(press.current)} onPointerLeave={() => clearTimeout(press.current)}
    onPointerCancel={() => clearTimeout(press.current)} onContextMenu={e => e.preventDefault()} onClick={event => {
    if ((event.detail && longPressed.current) || sleeping) return;
    if (connected) {
      if (!voice.busy) motion.react(touchPose, 1800);
      client.current?.touch();
    } else {
      select(touchPose, 1800);
    }
  }} title={connected ? '長押しでお休み・起床' : undefined}
    aria-label={showingPhoto ? '写真プレビュー' : sleeping ? 'GaaSifyちゃんはお休み中。長押しで起床' : '画面にタッチ'}>
    <canvas ref={canvas} width={size} height={size} aria-hidden={showingPhoto} />
    {turn.photo && <img className="photo-preview" src={turn.photo} alt="送信前の写真" />}
  </button>;
  const conversation = <>
      <div className="audio">
        <button className="shutter" disabled={!features.camera || voice.busy || sleeping || !connected || connection !== '接続中' || (talking && turn.stage !== 'photo')}
          onClick={shutter}>{turn.photo ? '撮り直す' : '神の眼 · 撮影'}</button>
        <button className="mic" aria-pressed={turn.stage === 'recording'}
          disabled={!features.mic || voice.busy || sleeping || !connected || connection !== '接続中' || (talking && turn.stage !== 'recording' && turn.stage !== 'photo')}
          onClick={microphone}>
          {turn.stage === 'recording' ? '録音終了・送信' : 'マイクで話す'}
        </button>
        {talking && <button onClick={() => { voice.stop(); talk.cancel(); }}>取消</button>}
      </div>
      <button type="button" disabled={talking} onClick={() => setFrontCamera(!frontCamera)}>
        {frontCamera ? '内カメラ' : '外カメラ'} · 切替
      </button>
      <p className="listen-state" role="status">
        {turn.stage === 'capture' ? 'カメラで撮影中…' :
          turn.stage === 'photo' ? '写真を確認して、マイクで話してください。' :
          turn.stage === 'permission' ? 'マイクの許可を待っています…' :
          turn.stage === 'recording' ? '録音中 ' + elapsed + ' / ' + maxSeconds + '秒' :
          turn.stage === 'thinking' ? '応答を準備中…' :
          turn.stage === 'speaking' ? 'GaaSifyの神託' : !connected ? 'APIに接続してからマイクを押してください。' :
          '1回押して録音開始、もう1回で送信。最長15秒です。'}
      </p>
      {turn.question && <p className="turn-text"><b>あなた</b> {turn.question}</p>}
      {turn.answer && <p className="turn-text"><b>GaaSifyちゃん</b> {turn.answer.text}</p>}
      {turn.answer?.change && !talking && <div>
        <p className="turn-text" style={{ whiteSpace: 'pre-wrap' }}>{turn.answer.change.text}</p>
        <p>2分以内にボタンかマイクで「確定」</p>
        <button disabled={!connected} onClick={() => void talk.confirm()}>確定</button>
        <button onClick={() => talk.cancel()}>取り消す</button>
      </div>}
      {turn.error && <p role="alert">{turn.error}</p>}
    </>;
  const feedback = <>
      {audio.enabled && audio.error && <p role="alert">{audio.error}</p>}
      {speech && <p>{speech}</p>}
    </>;
  if (embedded) return <section className="talos-mode" aria-label="Talos">
    <div className="row talos-top">
      <button onClick={embedded.onClose}>チャットに戻る</button>
      {connected && <ScreenLock />}
      <span role="status">{sleeping ? 'お休み中' : !connected ? '一時停止' : connection !== '接続中' ? connection || '接続中…' :
        !audio.enabled ? '音声オフ' : listening ? 'Discord受信中' : '音声を接続中…'}</span>
    </div>
    <div className="talos-face">{screen}</div>
    <div className="talos-panel">
      {connected ? conversation : <button className="primary" onClick={connect}>受信を再開</button>}
      {audio.controls}
      {feedback}
      {message && <p role="alert">{message}</p>}
    </div>
  </section>;
  return <main>
    <header>
      <div className="brand"><img src="/img/gaasify.png" alt="" />GaaSify Talos</div>
      <button className="demo" aria-pressed={demo} onClick={() => { setConnected(false); setSpeech(''); setDemo(!demo); }}>{demo ? 'デモを停止' : '自動デモ'}</button>
    </header>
    <section className="stage" aria-label="試作機">
      <div className={'device' + (zoom ? ' zoom' : '')}>
        <div className="hardware"><i className="lens" /><i className="sensor" /><i className="speaker" /></div>
        {screen}
        <div className="case-label">TALOS</div>
      </div>
      <div className="readout"><span ref={status} /> <span>{size} × {size} · {personaVersion}</span></div>
      <p>{showingPhoto ? '写真を見ながら話す' : sleeping ? '画面を長押しして起こす' : '画面をタッチして反応を確認'}</p>
      <div className="display-options">
        <button aria-pressed={!zoom} onClick={() => setZoom(false)}>等倍</button>
        <button aria-pressed={zoom} onClick={() => setZoom(true)}>拡大</button>
        <button aria-pressed={!raw} onClick={() => setRaw(false)}>PNG</button>
        <button aria-pressed={raw} onClick={() => setRaw(true)}>RGB565</button>
      </div>
    </section>
    <section className="controls" aria-label="シミュレーター操作">
      <h2>GaaSifyちゃんと話す</h2>
      {conversation}
      <h2>{remote ? 'Discordの通知を受信' : 'Discordの模擬通知'}</h2>
      {audio.controls}
      <div className="audio">
        <button aria-pressed={connected} onClick={connect}>{connected ? '切断' : 'APIに接続'}</button>
        {connected && <span role="status">{connection}</span>}
        {!remote && <button disabled={sleeping || !listening || !audio.enabled || (!!audio.playing && !talking)}
          onClick={() => void postDiscord()}>模擬通知を送る</button>}
        {!remote && <button disabled={sleeping || !listening || !audio.enabled || !!audio.playing || talking}
          onClick={() => void postDiscord(true)}>Museの祝福を試す</button>}
      </div>
      <p className="listen-state" role="status">
        {sleeping ? 'お休み中' : audio.volume === 0 ? '音量を上げてください。' : !audio.enabled ? '音声 OFF を押して音声を有効にしてください。' :
          !connected ? 'APIに接続すると、通知の台詞を読み上げます。' :
          !listening ? '音声の接続を確認中…' :
          remote ? '受信準備完了。Discordで自分の投稿から「運動を記録」を選んでください。' :
            '受信準備完了。模擬通知ではテスト音声が流れます。'}
      </p>
      {feedback}
      <h2>ポーズ</h2>
      <div className="poses">{poses.map(name => <button key={name} aria-pressed={pose === name}
        onClick={() => select(name)}>{label(name)}</button>)}</div>
      <h2>入力機能</h2>
      <div className="switches">
        {(['touch', 'mic', 'camera'] as const).map(key => <label key={key}>
          <input type="checkbox" checked={features[key]} disabled={talking}
            onChange={event => setFeatures({ ...features, [key]: event.target.checked })} />
          {({ touch: 'タッチ', mic: 'マイク', camera: 'カメラ' })[key]}
        </label>)}
      </div>
      <h2>アニメーション</h2>
      <div className="switches">{(Object.keys(switches) as (keyof typeof switches)[]).map(key =>
        <label key={key}><input type="checkbox" checked={options[key]}
          onChange={event => setOptions({ ...options, [key]: event.target.checked })} />{switches[key]}</label>)}</div>
      {(['speed', 'frequency'] as const).map(key => <label className="slider" key={key}>
        {key === 'speed' ? '速度' : '瞬き・呼吸の頻度'}
        <input type="range" min="0.5" max="2" step="0.1" value={options[key]}
          onChange={event => setOptions({ ...options, [key]: Number(event.target.value) })} />
        <output>{options[key].toFixed(1)}×</output>
      </label>)}
      <h2>音声</h2>
      <div className="audio">
        <button disabled={talking || sleeping || !!audio.playing} onClick={() => playing ? voice.stop() : void speak()}>{playing ? '停止' : 'サンプル再生'}</button>
        <label className="file">音声ファイル<input type="file" accept="audio/*" disabled={playing || talking || sleeping || !!audio.playing}
          onChange={event => {
            const file = event.target.files?.[0];
            if (file) void speak(file);
            event.target.value = '';
          }} /></label>
      </div>
      <h2>API受信テスト</h2>
      <form onSubmit={event => {
        event.preventDefault();
        try {
          const state = parseState(input);
          select(state.pose, state.durationMs);
        } catch { setMessage('ポーズIDと表示時間（100〜30,000 ms）を確認してください。'); }
      }}>
        <textarea aria-label="受信するJSON" rows={2} value={input} spellCheck={false} onChange={event => setInput(event.target.value)} />
        <button type="submit">受信</button>
      </form>
      {message && <p role="alert">{message}</p>}
    </section>
  </main>;
}
