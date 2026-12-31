import timing from './polling.json' with { type: 'json' };

export class Polling {
  private activeUntil = 0;
  private retryMs = timing.initialRetryMs;

  activate(now: number) {
    this.activeUntil = now + timing.interactiveWindowMs;
  }

  success(now: number, listening: boolean) {
    this.retryMs = timing.initialRetryMs;
    if (now < this.activeUntil) return timing.interactiveMs;
    return listening ? timing.listeningMs : timing.quietMs;
  }

  failure(limited: boolean, random = Math.random()) {
    const ceiling = limited ? timing.maxRetryMs : this.retryMs;
    this.retryMs = Math.min(timing.maxRetryMs, ceiling * 2);
    // Equal jitter prevents a burst of synchronized retries after a shared outage.
    return limited ? ceiling : Math.floor(ceiling * (0.5 + random / 2));
  }
}
