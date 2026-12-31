export class PlaybackError extends Error {
  constructor(readonly reason: 'network' | 'format' | 'expired' | 'limit' | 'blocked' | 'unavailable') {
    super('Playback failed');
  }
}

async function receivePcm(request: (signal: AbortSignal) => Promise<Response>, signal: AbortSignal) {
  let response: Response;
  try {
    response = await request(AbortSignal.any([signal, AbortSignal.timeout(15000)]));
  } catch (error) {
    if (error instanceof PlaybackError) throw error;
    throw new PlaybackError('network');
  }
  if (response.status === 410) throw new PlaybackError('expired');
  if (response.status === 429) throw new PlaybackError('limit');
  if (!response.ok) throw new PlaybackError('unavailable');
  if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'audio/pcm') {
    throw new PlaybackError('format');
  }
  const bytes = await response.arrayBuffer().catch(() => { throw new PlaybackError('network'); });
  const length = response.headers.get('content-length');
  if (length && Number(length) !== bytes.byteLength) throw new PlaybackError('network');
  if (!bytes.byteLength || bytes.byteLength > 1920000 || bytes.byteLength % 2) throw new PlaybackError('format');
  return bytes;
}

export class Voice {
  private context?: AudioContext;
  private source?: AudioBufferSourceNode | undefined;
  private analyser?: AnalyserNode;
  private gain?: GainNode;
  private music?: GainNode;
  private readonly samples = new Float32Array(1024);
  private pending?: AbortController | undefined;
  private previous?: { id: string; buffer: AudioBuffer } | undefined;
  private volume = 0.5;
  private interrupted: (() => void) | undefined;
  get busy() { return !!this.pending; }

  constructor(private readonly ended: () => void) {}

  async unlock() {
    if (!this.context) {
      const context = this.context = new AudioContext();
      this.analyser = context.createAnalyser();
      this.analyser.fftSize = this.samples.length;
      this.gain = context.createGain();
      this.gain.gain.value = this.volume;
      this.analyser.connect(this.gain).connect(context.destination);
    }
    if (this.context.state !== 'running') {
      const context = this.context;
      const resumed = await Promise.race([context.resume().then(() => true), new Promise<boolean>(resolve =>
        setTimeout(() => resolve(false), 1500))]);
      if (!resumed || context.state !== 'running') throw new Error('User gesture required');
    }
  }

  setVolume(value: number) {
    this.volume = Math.max(0, Math.min(1, value));
    if (this.gain) this.gain.gain.value = this.volume;
  }

  // Web Audio gain also works on phones where HTMLMediaElement.volume is read-only.
  connectMusic(element: HTMLAudioElement) {
    const context = this.context!;
    if (this.music) return;
    this.music = context.createGain();
    context.createMediaElementSource(element).connect(this.music).connect(context.destination);
  }

  async start(load: (context: AudioContext, signal: AbortSignal) => Promise<AudioBuffer>, id?: string, complete?: () => void, interrupted?: () => void) {
    this.stop();
    this.interrupted = interrupted;
    const controller = this.pending = new AbortController();
    try {
      await this.unlock();
      if (controller.signal.aborted) return;
      const context = this.context!;
      const buffer = id && this.previous?.id === id ? this.previous.buffer : await load(context, controller.signal);
      if (controller.signal.aborted) return;
      if (context.state !== 'running') await this.unlock();
      if (controller.signal.aborted) return;
      if (id) this.previous = { id, buffer };
      const source = this.source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(this.analyser!);
      source.onended = () => {
        if (this.source !== source) return;
        this.interrupted = undefined;
        this.stop();
        complete?.();
      };
      if (this.music) this.music.gain.value = 0.2;
      source.start();
    } catch (error) {
      if (!controller.signal.aborted) {
        this.stop();
        throw error instanceof PlaybackError ? error : new PlaybackError('blocked');
      }
    }
  }

  pcm(id: string, request: (signal: AbortSignal) => Promise<Response>, complete?: () => void, interrupted?: () => void,
    retry?: (signal: AbortSignal) => Promise<Response>) {
    return this.start(async (context, signal) => {
      const bytes = await receivePcm(request, signal).catch(error => {
        if (signal.aborted || !retry || !(error instanceof PlaybackError) || error.reason !== 'network') throw error;
        return receivePcm(retry, signal);
      });
      const view = new DataView(bytes);
      const buffer = context.createBuffer(1, bytes.byteLength / 2, 16000);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = view.getInt16(i * 2, true) / 32768;
      return buffer;
    }, id, complete, interrupted);
  }

  level = () => {
    if (!this.source || !this.analyser) return undefined;
    this.analyser.getFloatTimeDomainData(this.samples);
    let sum = 0;
    for (const value of this.samples) sum += value * value;
    return Math.sqrt(sum / this.samples.length);
  };

  stop() {
    if (this.music) this.music.gain.value = 1;
    this.pending?.abort();
    this.pending = undefined;
    if (this.source) {
      this.source.onended = null;
      this.source.stop();
      this.source.disconnect();
      this.source = undefined;
    }
    const interrupted = this.interrupted;
    this.interrupted = undefined;
    interrupted?.();
    this.ended();
  }

  clear() {
    this.stop();
    this.previous = undefined;
  }

  dispose() {
    this.clear();
    void this.context?.close();
  }
}
