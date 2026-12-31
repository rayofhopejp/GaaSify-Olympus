import timing from './polling.json' with { type: 'json' };
import { Polling } from './polling.js';
import { Playback, prefix, validState } from './protocol.js';
import type { DeviceEvent, DeviceState } from './protocol.js';

interface Callbacks {
  apply: (state: NonNullable<ReturnType<Playback['apply']>>, now: number, connection: string) => void;
  offline: () => void;
  sleeping?(sleeping: boolean): void;
  busy?(): boolean;
  listening?(ready: boolean): void;
  utterance?(cue: NonNullable<DeviceState['museSpeech']>, connection: string, now: number): void;
}

export class DeviceClient {
  private readonly controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private pending: DeviceEvent | undefined;
  private running = false;
  private voice = '';
  private lastUtterance = '';
  private readonly polling = new Polling();
  private refreshRequested = false;
  private limited = false;
  private retryAt = 0;
  private touchedAt = 0;
  private interrupted = false;
  private talking = false;
  private asleep = false;

  setTalking(active: boolean) {
    if (this.talking === active) return;
    this.talking = active;
    if (active) this.polling.activate(Date.now());
    else this.refresh();
  }

  setVoice(enabled: boolean) {
    this.voice = enabled ? crypto.randomUUID().replaceAll('-', '') : this.voice ? 'off' : '';
    this.callbacks.listening?.(false);
    this.refresh();
  }
  constructor(private readonly callbacks: Callbacks, private readonly request: typeof fetch = fetch.bind(globalThis),
    private readonly playback = new Playback()) {}

  start() { this.refresh(); }
  stop() {
    this.controller.abort();
    this.playback.offline();
    clearTimeout(this.timer);
  }

  setSleep(sleeping: boolean) {
    this.pending = { type: sleeping ? 'sleep' : 'wake', eventId: crypto.randomUUID() };
    this.touchedAt = Date.now();
    this.activate();
  }

  touch() {
    if (!this.pending) {
      this.pending = { type: 'touch', eventId: crypto.randomUUID() };
      this.touchedAt = Date.now();
    }
    this.activate();
  }

  activate() {
    this.polling.activate(Date.now());
    this.refresh();
  }

  refresh() {
    if (this.controller.signal.aborted || Date.now() < this.retryAt) return;
    if (this.running) {
      this.refreshRequested = true;
      return;
    }
    clearTimeout(this.timer);
    void this.poll();
  }

  // A transient browser network loss may happen entirely between state requests.
  networkLost() {
    if (this.controller.signal.aborted) return;
    this.interrupted = this.running;
    this.invalidate();
    this.refresh();
  }

  private invalidate() {
    if (this.voice && this.voice !== 'off') this.voice = crypto.randomUUID().replaceAll('-', '');
    this.callbacks.listening?.(false);
    this.playback.offline();
    this.callbacks.offline();
  }

  async spoke(id: string, connection: string, interrupted = false) {
    if (connection !== this.voice || this.controller.signal.aborted) return;
    const event: DeviceEvent = { type: interrupted ? 'interrupted' : 'spoke', eventId: id };
    try { await this.send(event); }
    catch {
      // A lost response must only retry the receipt, never the audio.
      if (this.voice === connection && !this.controller.signal.aborted) await this.send(event).catch(() => undefined);
    }
  }

  private async send(event?: DeviceEvent) {
    const response = await this.request(prefix + (event ? 'events' : 'state'), {
      method: event ? 'POST' : 'GET', headers: { 'X-Talos': '1', 'Content-Type': 'application/json',
        ...(!event && (this.talking || this.callbacks.busy?.()) ? { 'X-Talos-Busy': '1' } : {}),
        ...(!event && this.callbacks.utterance ? { 'X-Talos-Muse': '1' } : {}),
        ...((!event || event.type === 'spoke' || event.type === 'interrupted') && this.voice ? { 'X-Talos-Voice': this.voice } : {}) },
      ...(event ? { body: JSON.stringify(event) } : {}), cache: 'no-store', redirect: 'error',
      signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(8000)]),
    });
    if (response.status === 429 || response.status === 401 || response.status === 403) this.limited = true;
    if (!response.ok) throw new Error('unavailable');
    return response.json();
  }

  private async poll() {
    this.running = true;
    this.interrupted = false;
    this.refreshRequested = false;
    this.limited = false;
    this.retryAt = 0;
    let retry = timing.maxRetryMs;
    try {
      if (this.pending && Date.now() - this.touchedAt > timing.interactiveWindowMs) this.pending = undefined;
      if (this.pending) {
        const pending = this.pending;
        await this.send(pending);
        if (this.pending === pending) this.pending = undefined;
      }
      const start = performance.now();
      const connection = this.voice;
      const state: DeviceState = await this.send();
      if (this.interrupted) throw new Error('disconnected');
      if (connection === 'off' && this.voice === 'off') this.voice = '';
      if (!validState(state)) throw new Error('invalid_state');
      if (this.controller.signal.aborted) return;
      const now = state.serverTime + performance.now() - start;
      this.callbacks.listening?.(!!this.voice && connection === this.voice);
      if (this.asleep !== !!state.sleeping) {
        this.asleep = !!state.sleeping;
        this.callbacks.sleeping?.(this.asleep);
        this.playback.offline();
      }
      const busy = this.talking || this.callbacks.busy?.();
      const next = busy ? undefined : this.playback.apply(state, now);
      if (next) this.callbacks.apply(next, now, connection === this.voice ? connection : '');
      const cue = state.museSpeech;
      if (!busy && !this.asleep && connection && connection === this.voice && cue && cue.id !== this.lastUtterance && cue.expiresAt > now) {
        this.lastUtterance = cue.id;
        this.polling.activate(Date.now());
        this.callbacks.utterance?.(cue, connection, now);
      }
      retry = this.polling.success(Date.now(), !!this.voice);
      if (this.refreshRequested || this.pending || (connection !== this.voice && this.voice)) retry = 0;
    } catch {
      if (this.controller.signal.aborted) return;
      if (!this.interrupted) this.invalidate();
      retry = this.polling.failure(this.limited);
      this.retryAt = Date.now() + retry;
    } finally {
      this.running = false;
      if (!this.controller.signal.aborted) this.timer = setTimeout(() => void this.poll(), retry);
    }
  }
}
