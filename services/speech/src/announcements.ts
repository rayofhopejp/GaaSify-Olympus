import type { BotStore, StoreChange } from '@gaasify/ports/bot';
import timing from '../../talos/src/polling.json' with { type: 'json' };
import type { Source } from './tts.js';

type Line = Source & { id: string; publishedAt: number; expiresAt: number };
type Listener = { connection: string; seen: number };
const active = (listener: Listener, now: number) => listener.seen + timing.leaseMs > now;
const inbox = 'APOLLO#INBOX';
const lifetime = 600000;
export const maxAnnouncements = 5;

// The publisher has access only to the announcements partition. A single
// delivery survives disconnection and is imported into the Talos queue once.
export class Announcements {
  constructor(private readonly store: BotStore, private readonly now = Date.now) {}

  async publish(id: string, source: Source) {
    if (!source.text.trim() || Array.from(source.text).length > 300) return;
    const publishedAt = this.now();
    const expiresAt = publishedAt + lifetime;
    const receipt = 'APOLLO#RECEIPT#' + id;
    for (let attempt = 0; attempt < 3; attempt++) {
      const [item, previous] = await Promise.all([this.store.get<Line[]>(inbox), this.store.get(receipt)]);
      if (previous) return;
      const pending = (item?.value ?? []).filter(line => line.expiresAt > publishedAt);
      if (pending.length >= maxAnnouncements) return;
      pending.push({ ...source, id, publishedAt, expiresAt });
      const ttl = Math.ceil(expiresAt / 1000);
      if (await this.store.commit([{ key: inbox, revision: item?.revision ?? null }, { key: receipt, revision: null }],
        [{ key: inbox, value: pending, ttl }, { key: receipt, value: { expiresAt }, ttl }])) return;
    }
    throw new Error('Announcement conflict');
  }

  async incoming(): Promise<{ lines: Line[]; change: StoreChange } | undefined> {
    const item = await this.store.get<Line[]>(inbox);
    if (!item?.value.length) return;
    const now = this.now();
    // Keep the revision across drains so a stale poll cannot consume a later publication.
    return { lines: item.value.filter(line => line.expiresAt > now), change: { store: this.store,
      conditions: [{ key: item.key, revision: item.revision }], writes: [{ key: item.key, value: [] }] } };
  }

  async listen(device: string, connection: string) {
    const key = 'LISTEN#' + device;
    const seen = this.now();
    for (let attempt = 0; attempt < 3; attempt++) {
      const item = await this.store.get<Listener>(key);
      if (await this.store.commit([{ key, revision: item?.revision ?? null }],
        [{ key, value: { seen, connection }, ttl: Math.ceil((seen + timing.leaseMs) / 1000) }])) return;
    }
    throw new Error('Listener update conflict');
  }

  async disconnect(device: string) {
    const key = 'LISTEN#' + device;
    const item = await this.store.get<Listener>(key);
    if (item && !await this.store.commit([{ key, revision: item.revision }], [], [key])) {
      throw new Error('Listener disconnect conflict');
    }
  }

  async connected(device: string, connection: string) {
    const item = await this.store.get<Listener>('LISTEN#' + device);
    return !!item && item.value.connection === connection && active(item.value, this.now());
  }
}
