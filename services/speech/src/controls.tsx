import { useEffect, useRef, useState } from 'react';
import { PlaybackError, Voice } from '../../../packages/animation/src/voice.js';

const playbackMessages = {
  network: '音声の受信が途切れました。通信を確認してください。',
  format: '音声データを読み取れませんでした。',
  expired: 'この音声の再生期限が切れました。',
  limit: '音声の利用上限に達しました。',
  blocked: '音声を再生できません。音声をOFFにしてから、もう一度ONにしてください。',
  unavailable: '音声を取得できませんでした。',
};

function preference(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function save(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* The in-memory setting still works. */ }
}

export function useVoice(name: string) {
  const [on, enable] = useState(() => preference(name + '.voice') === 'on');
  const [volume, setVolume] = useState(() => {
    const stored = Number(preference(name + '.volume') ?? 50);
    return Number.isInteger(stored) && stored >= 0 && stored <= 100 ? stored : 50;
  });
  const [playing, setPlaying] = useState('');
  const [error, setError] = useState('');
  const [last, setLast] = useState('');
  const [voice] = useState(() => new Voice(() => setPlaying('')));
  const enabled = on && volume > 0;
  const active = useRef(enabled);
  useEffect(() => {
    voice.setVolume(volume / 100);
  }, [voice, volume]);
  useEffect(() => () => voice.dispose(), [voice]);

  function toggle(on: boolean) {
    active.current = on && volume > 0;
    enable(on);
    save(name + '.voice', on ? 'on' : 'off');
    setError('');
    if (active.current) void voice.unlock().catch(() => setError('再生ボタンを押して音声を開始してください。'));
    else voice.clear();
  }
  function play(id: string, request: (signal: AbortSignal) => Promise<Response>, complete?: () => void, interrupted?: () => void,
    retry?: (signal: AbortSignal) => Promise<Response>) {
    if (!active.current) return;
    setError('');
    setLast(id);
    const result = voice.pcm(id, request, complete, interrupted, retry);
    setPlaying(id);
    void result.catch(error => setError(playbackMessages[error instanceof PlaybackError ? error.reason : 'blocked']));
  }
  const controls = <div className="voice-controls">
    <button type="button" aria-pressed={on} onClick={() => toggle(!on)}>音声 {on ? 'ON' : 'OFF'}</button>
    <label>音量<input aria-label="音量" type="range" min="0" max="100" value={volume} onChange={event => {
      const value = Number(event.target.value);
      active.current = on && value > 0;
      if (!value) voice.clear();
      if (active.current && !volume) void voice.unlock().catch(() => setError('再生ボタンを押して音声を開始してください。'));
      setVolume(value);
      save(name + '.volume', String(value));
    }} />{volume}%</label>
    {playing && <button type="button" onClick={() => voice.stop()}>停止</button>}
  </div>;
  return { voice, controls, enabled, toggle, volume, play, playing, last, error, setError };
}
