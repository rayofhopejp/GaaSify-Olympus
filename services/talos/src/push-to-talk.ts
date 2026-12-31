import { packPhoto, photoPath } from './photo.js';
import { takePhoto } from './camera.js';
import { conversationPath } from './protocol.js';
import type { ConversationReply } from './protocol.js';
import { record } from './microphone.js';
import type { Recording } from './microphone.js';
import { inspectWav } from './wav.js';

export type Turn = {
  stage: 'idle' | 'capture' | 'photo' | 'permission' | 'recording' | 'thinking' | 'speaking' | 'error';
  photo?: string;
  analyzingPhoto?: boolean;
  question?: string;
  answer?: ConversationReply;
  error?: string;
  started?: number;
};

const errors: Record<string, string> = {
  silence: 'むむっ、声が聞き取れなかったぞ。もう一度聞かせてくれ。',
  invalid_image: 'むむっ、我にも写真が見えないぞ。撮り直してみよう。',
  invalid_audio: 'むむっ、録音が短いか、形式が合わないようだぞ。',
  recognition: 'むむっ、我には聞き取れなかった。もう一度話してくれ。',
  reply: 'むむっ、返事を用意できなかったぞ。少し待ってまた話そう。',
  ai_disabled: '今は会話が休止中だぞ。Theiaの観測とAI判定を確認してくれ。',
  budget: '今月のAI利用枠は使い切ったぞ。',
  limit: '音声認識の利用枠に達したぞ。',
  busy: 'むむっ、まだ考え中なのだ。少し待ってくれ。',
};

export class PushToTalk {
  private session = crypto.randomUUID();
  private pending: { id: string; turn: string } | undefined;
  private controller: AbortController | undefined;
  private recording: Recording | undefined;
  private result: Turn = { stage: 'idle' };

  constructor(private readonly update: (state: Turn) => void,
    private readonly play: (id: string, request: (signal: AbortSignal) => Promise<Response>) => void,
    private readonly capture = record, private readonly request = fetch.bind(globalThis),
    private readonly camera = takePhoto) {}

  private set(state: Turn) {
    this.result = state;
    this.update(state);
  }

  async shoot(facing: 'user' | 'environment' = 'environment') {
    if (this.controller) return;
    this.pending = undefined;
    const controller = this.controller = new AbortController();
    this.set({ stage: 'capture' });
    try {
      const photo = await this.camera(controller.signal, facing);
      if (controller.signal.aborted) return;
      this.release();
      this.set({ stage: 'photo', photo });
    } catch (error) {
      if (controller.signal.aborted) return;
      this.fail(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'カメラの使用許可が必要だぞ。' : 'なぬっ！？ 撮影できなかったぞ。カメラを確かめてくれ。');
    }
  }

  async start(speak: boolean) {
    if (this.controller) return;
    const controller = this.controller = new AbortController();
    const photo = this.result.photo ? { photo: this.result.photo } : {};
    this.set({ stage: 'permission', ...photo });
    try {
      const recording = await this.capture(controller.signal, () => void this.finish(speak));
      if (controller.signal.aborted) return recording.cancel();
      this.recording = recording;
      this.set({ stage: 'recording', started: Date.now(), ...photo });
    } catch (error) {
      if (controller.signal.aborted) return;
      this.fail(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'マイクの許可が必要だぞ。' : 'むむっ、マイクを起動できなかったぞ。');
    }
  }

  async finish(speak: boolean) {
    if (!this.recording || !this.controller) return;
    const { signal } = this.controller;
    const bytes = this.recording.finish();
    this.recording = undefined;
    const seconds = inspectWav(bytes);
    if (typeof seconds !== 'number') return this.fail(errors[seconds]!);
    const photo = this.result.photo;
    let body = new Uint8Array(bytes);
    if (photo) {
      try {
        const encoded = atob(photo.slice('data:image/jpeg;base64,'.length));
        body = packPhoto(bytes, Uint8Array.from(encoded, char => char.charCodeAt(0)));
      } catch { return this.fail(errors.invalid_image!); }
    }
    this.set({ stage: 'thinking', analyzingPhoto: !!photo });
    const headers = { 'X-Talos': '1', 'X-Talos-Session': this.session, 'X-Talos-Turn': crypto.randomUUID() };
    const confirmation = photo ? undefined : this.pending?.id;
    this.pending = undefined;
    try {
      const response = await this.request(photo ? photoPath : conversationPath, {
        method: 'POST', headers: { ...headers, 'Content-Type': photo ? 'application/octet-stream' : 'audio/wav',
          ...(confirmation ? { 'X-Talos-Confirm': confirmation } : {}), ...(speak ? { 'X-Talos-Speak': '1' } : {}) },
        body, cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(34000)]),
      });
      const data = await response.json() as ConversationReply & { error?: string };
      if (signal.aborted) return;
      if (!response.ok) {
        if (data.question) this.result = { ...this.result, question: data.question };
        return this.fail(errors[data.error ?? ''] ?? 'むむっ、会話を続けられなかったぞ。');
      }
      if (!data.question || !data.reply || !['normal', 'happy', 'review', 'encourage'].includes(data.expression)) {
        return this.fail('むむっ、返答を読み取れなかったぞ。');
      }
      if (data.change) this.pending = { id: data.change.id, turn: headers['X-Talos-Turn'] };
      this.set({ stage: 'speaking', answer: data, question: data.question });
      if (!speak) return;
      if (!data.ticket) return this.fail('むむっ、声を届けられなかったぞ。文字で読んでくれ。');
      this.play(headers['X-Talos-Turn'], playback => this.request(conversationPath + '/audio', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket: data.ticket }), cache: 'no-store',
        signal: AbortSignal.any([signal, playback, AbortSignal.timeout(20000)]),
      }));
    } catch {
      if (!signal.aborted) this.fail('通信が途切れました。接続を確認してください。');
    }
  }

  async confirm() {
    if (!this.pending || !['idle', 'error'].includes(this.result.stage)) return;
    const { id, turn } = this.pending;
    this.pending = undefined;
    const controller = new AbortController();
    this.controller = controller;
    this.set({ stage: 'thinking' });
    try {
      const response = await this.request(conversationPath + '/confirm', {
        method: 'POST', headers: { 'X-Talos': '1', 'X-Talos-Session': this.session, 'X-Talos-Turn': turn,
          'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      });
      const answer = await response.json() as ConversationReply;
      if (controller.signal.aborted) return;
      if (!response.ok) return this.fail('むむっ、保存できたか分からないぞ。記録を確かめてくれ。');
      this.set({ stage: 'idle', question: answer.question, answer });
      this.release();
    } catch {
      if (!controller.signal.aborted) this.fail('なぬっ！？ 通信が切れたぞ。記録を確かめてくれ。');
    }
  }

  private release() {
    this.recording?.cancel();
    this.controller?.abort();
    this.controller = undefined;
    this.recording = undefined;
  }

  end() {
    this.release();
    this.set({ ...this.result, stage: 'idle' });
  }

  cancelRecording() {
    if (this.result.photo || ['capture', 'permission', 'recording'].includes(this.result.stage)) this.cancel();
  }

  cancel() {
    this.pending = undefined;
    this.release();
    this.set({ stage: 'idle' });
  }

  fail(error: string) {
    this.release();
    const { answer, question } = this.result;
    this.set({ stage: 'error', error, ...(answer ? { answer } : {}), ...(question ? { question } : {}) });
  }

  disconnect() {
    this.session = crypto.randomUUID();
    if (this.controller || this.pending || this.result.photo) {
      this.pending = undefined;
      this.result = { stage: 'idle' };
      this.fail('通信が途切れました。接続を確認してください。');
    }
  }
}
