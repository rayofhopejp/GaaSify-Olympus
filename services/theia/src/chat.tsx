import { useEffect, useRef, useState } from 'react';
import type { Bounds, History, Period } from './model.js';
import type { Answer } from './questions.js';
import { lines } from '@gaasify/contracts/persona';
import { useVoice } from '../../speech/src/controls.js';
import { Playback } from '../../talos/src/protocol.js';
import { Simulator } from '../../talos/src/simulator.js';
import { useMotion, Goddess } from './portrait.js';
import { prepareImage } from './chat-upload.js';

const examples = ['昼食におにぎり2個を記録して', '今週の裁定と祝福は？', '今月の出前はいくら？', '食事の目標は何kcal？', '残っている試練は？', '今日の試練を提案して'];

interface Props {
  history: History & { csrf: string };
  bounds: Bounds;
  period: Period;
  onExpired: () => void;
  onUpdated: () => Promise<boolean>;
  onProposal: (proposal: import('@gaasify/contracts/quest').Proposal) => void;
}
interface ChatResult { version: string; answer?: Answer; error?: string }

export function RecordChat({ history, bounds, period, onExpired, onProposal, onUpdated }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const [turns, setTurns] = useState<{ question: string; images: string[]; answer: Answer }[]>([]);
  const [images, setImages] = useState<string[]>([]);
  const [version, setVersion] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const pending = useRef<AbortController>(null);
  const audio = useVoice('theia');
  const [talos, setTalos] = useState(false);
  const [playback] = useState(() => new Playback());
  const animate = useMotion();
  function speak(answer: Answer) {
    if (!answer.ticket) return audio.setError(answer.speechNotice ?? '音声をONにしてから新しい質問を送ってください。');
    audio.play(answer.ticket, signal => fetch('/api/speech', {
      method: 'POST', cache: 'no-store', signal,
      headers: { 'X-Theia': '1', 'Content-Type': 'application/json', 'X-CSRF-Token': history.csrf },
      body: JSON.stringify({ ticket: answer.ticket }),
    }));
  }
  const [draft, setDraft] = useState('');
  const [scope, setScope] = useState<'personal' | 'shared'>('personal');
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [turns]);
  useEffect(() => () => pending.current?.abort(), []);
  async function attach(files: File[]) {
    if (!files.length) return;
    if (files.length + images.length > 3) {
      setError('画像は3枚まで添付できます。');
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setCapturing(true);
    setBusy(true);
    setError('');
    try {
      const prepared = await Promise.all(files.map(prepareImage));
      if (!controller.signal.aborted) setImages(previous => [...previous, ...prepared]);
    } catch {
      if (!controller.signal.aborted) setError('画像を開けません。25MB以内のJPEGやPNGでお試しください。');
    } finally {
      setCapturing(false);
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  async function exchange(question?: string, target = scope) {
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    const recent = turns.slice(-3).map(turn => ({ question: turn.question, reply: turn.answer.reply ?? '' }));
    if (question !== undefined) {
      audio.voice.stop();
      audio.setError('');
      if (audio.enabled) void audio.voice.unlock().catch(() => undefined);
    }
    const body = question !== undefined ? { version, question, images, voice: audio.enabled, period, start: bounds.start, end: bounds.end, recent } : undefined;
    try {
      const response = await fetch('/api/chat?scope=' + target, {
        method: body ? 'POST' : 'GET', cache: 'no-store', signal: controller.signal,
        headers: { 'X-Theia': '1', 'Content-Type': 'application/json', 'X-CSRF-Token': history.csrf },
        body: JSON.stringify(body),
      });
      const result: ChatResult = await response.json();
      if (controller.signal.aborted) return;
      if (response.status === 401) return onExpired();
      if (!response.ok) {
        setError(result.error || '通信に失敗しました。');
        setVersion(undefined);
        return;
      }
      setVersion(result.version);
      if (question !== undefined && result.answer) {
        const answer = result.answer;
        setConfirmation('');
        setTurns(previous => [...previous, { question, images, answer }].slice(-20));
        setImages([]);
        setDraft('');
        if (audio.enabled && answer.ticket) speak(answer);
      }
    } catch {
      if (!controller.signal.aborted) {
        setError('通信に失敗しました。もう一度読み込んでください。');
        setVersion(undefined);
      }
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
        input.current?.focus();
      }
    }
  }
  function send(value: string) {
    if ((value.trim() || images.length) && version && !busy) void exchange(value.trim());
  }
  async function finishChange(id: string, action: 'confirm' | 'cancel') {
    setBusy(true);
    setConfirmation('');
    try {
      const response = await fetch('/api/chat/' + action, {
        method: 'POST', headers: { 'X-Theia': '1', 'Content-Type': 'application/json', 'X-CSRF-Token': history.csrf },
        body: JSON.stringify({ id }),
      });
      if (response.status === 401) return onExpired();
      const result = await response.json();
      setConfirmation(response.ok ? result.reply : result.error);
    } catch {
      setConfirmation('通信が切れました。記録を確認してください。');
    } finally {
      if (action === 'confirm') await onUpdated();
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="primary chat-launch" onClick={() => {
      setScope('personal');
      void exchange(undefined, 'personal');
      dialog.current?.showModal();
      input.current?.focus();
    }}>✦ GaaSifyちゃんと話す</button>
    <dialog ref={dialog} className={talos ? "chat talos" : "chat"} aria-label={talos ? "GaaSify Talos" : undefined} aria-labelledby={talos ? undefined : "chat-title"} onClose={() => {
      if (talos) void onUpdated();
      setTalos(false);
      audio.voice.clear();
      audio.setError('');
      setTurns([]);
      setConfirmation('');
      setImages([]);
      setDraft('');
      pending.current?.abort();
      setBusy(false);
      setVersion(undefined);
      setError('');
    }}>
      {talos ? <Simulator remote audio={audio} embedded={{ playback, csrf: history.csrf, animate, onExpired, onClose: () => {
        setTalos(false);
        void exchange(undefined, 'personal');
        void onUpdated();
      } }} /> : <>
      <div className="row chat-head">
        <Goddess level={audio.voice.level} expression={error ? 'error' : capturing ? 'capture' : busy ? 'thinking' :
          audio.playing ? turns.find(t => t.answer.ticket === audio.playing)?.answer.expression ?? 'normal' : 'normal'} /><h2 id="chat-title">GaaSifyちゃんと話す</h2>
        {scope === 'personal' && <button disabled={busy} onClick={() => {
          audio.voice.clear();
          audio.setError('');
          if (audio.enabled) void audio.voice.unlock().catch(() => audio.setError('音声をONにし直してください。'));
          setTalos(true);
        }}>Talos</button>}
        <button aria-label="チャットを閉じる" onClick={() => dialog.current?.close()}>×</button>
      </div>
      <div className="tabs chat-scope">
        {(['personal', 'shared'] as const).map(target => <button key={target} disabled={busy}
          aria-pressed={scope === target} onClick={() => {
            if (target === scope) return;
            audio.voice.clear();
            audio.setError('');
            setTurns([]);
            setImages([]);
            setDraft('');
            setVersion(undefined);
            setScope(target);
            void exchange(undefined, target);
          }}>{target === 'personal' ? '個人' : '家族共有'}</button>)}
      </div>
      {audio.controls}
      {audio.enabled && <small className="voice-status" role="status">{audio.error || '読み上げる返答をElevenLabsに送信します。'}</small>}
      <div className="chat-log" ref={log} role="log" aria-live="polite">
        {turns.length === 0 && <>
          <p>{lines.normal}</p>
          <small>神託は選べる助言です。訂正や神への献策も歓迎します。</small>
          <small>会話と添付画像はOpenAIに送信されます。{scope === 'personal' ? '要点は自分のアカウントだけに残ります。' : '要点は家族全員が参照できます。'}</small>
          <small>「覚えないで」と添えると、その発言からメモリを更新しません。</small>
          <div className="chat-examples">{examples.filter(q => scope === 'personal' || !q.includes('記録して')).map(q => <button key={q} disabled={busy || !version} onClick={() => send(q)}>{q}</button>)}</div>
        </>}
        {turns.map(({ question, images, answer }, i) => <div className="chat-turn" key={i}>
          <div className="chat-user">{images.map((image, index) => <img key={index} src={image} alt={'添付画像 ' + (index + 1)} />)}
            {question && <p>{question}</p>}</div>
          {answer.notice && <small>{answer.notice}</small>}
          <p className="chat-answer">{answer.text}</p>
          {answer.change && i === turns.length - 1 && <div className="defense">
            <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{answer.change.text}</p>
            {confirmation ? <p role="status">{confirmation}</p> : <div className="row">
              <button disabled={busy} onClick={() => void finishChange(answer.change!.id, 'confirm')}>変更を確定</button>
              <button disabled={busy} onClick={() => void finishChange(answer.change!.id, 'cancel')}>取り消す</button>
              <small>有効期限 2分</small>
            </div>}
          </div>}
          {answer.proposal && <button type="button" onClick={() => {
            dialog.current?.close();
            onProposal(answer.proposal!);
          }}>候補を確認 · {answer.proposal.title}</button>}
          {audio.enabled && (answer.ticket ? <button type="button" onClick={() =>
            audio.playing === answer.ticket ? audio.voice.stop() : speak(answer)}>
            {audio.playing === answer.ticket ? '停止' : audio.last === answer.ticket ? '再再生' : '再生'}
          </button> : <small role="status">{answer.speechNotice ?? '音声をONにしてから新しい質問を送ってください。'}</small>)}
        </div>)}
      </div>
      {error && <div className="chat-memory" role="alert">{error}<button onClick={() => void exchange()}>再読込</button></div>}
      {images.length > 0 && <div className="chat-previews">
        {images.map((image, index) => <button key={index} disabled={busy} aria-label={'画像' + (index + 1) + 'を外す'}
          onClick={() => setImages(images.filter((_, i) => i !== index))}><img src={image} alt="" /><span>×</span></button>)}
      </div>}
      <form className="chat-form" onSubmit={event => { event.preventDefault(); send(draft); }}>
        <input hidden ref={picker} type="file" accept="image/*" multiple onChange={event => {
          void attach(Array.from(event.target.files ?? []));
          event.target.value = '';
        }} />
        <button type="button" disabled={busy || images.length >= 3} aria-label="画像を添付" onClick={() => picker.current?.click()}>画像</button>
        <input ref={input} aria-label="GaaSifyちゃんへのメッセージ" autoComplete="off" maxLength={500} placeholder="話しかける…"
          value={draft} onChange={event => setDraft(event.target.value)} />
        <button className="primary" disabled={(!draft.trim() && !images.length) || busy || !version}>{busy ? '通信中' : '送信'}</button>
      </form>
      </>}
    </dialog>
  </>;
}
