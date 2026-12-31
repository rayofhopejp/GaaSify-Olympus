import { randomUUID } from 'node:crypto';
import type { BotStore, ClassificationReply, Condition, RecordValue, Write } from '@gaasify/ports/bot';
import { DeliveryError } from '@gaasify/ports';
import { MailBot } from './core.js';
import { commitEvent } from './muse-events.js';
import { XError } from './x-client.js';
import type { Post, XClient } from './x-client.js';
import { XGuard, xCase, xApproved, xJob, xHash, availableClaims, saveClaims, condition, eventFor, hashText, closed, expired, active, bodyExpired } from './x-guard.js';
import type { GuardCase, Settings, Claim, Delivery } from './x-guard.js';
import { input, risk, rule } from './x-risk.js';

type Row = RecordValue<GuardCase>;
type Config = RecordValue<Settings>;
type Cursor = { generation: number; since?: string; start: number };
type Services = {
  x: Pick<XClient, 'page' | 'exists' | 'remove' | 'exchange' | 'vault'>;
  classify: (data: object) => Promise<ClassificationReply>;
  discord: (key: string) => Promise<void>;
  slack?: (id: string) => Promise<void>;
};
const leaseKey = 'XLEASE';
const cursorKey = 'XCURSOR';
const limit = 50;
const delivery = (key: string): Delivery => ({ state: 'waiting', key });
const order = (a: Post, b: Post) => a.id.length - b.id.length || a.id.localeCompare(b.id);
const code = (error: unknown) => error instanceof XError ? error.code : 'unavailable';

export class XWorker extends XGuard {
  private readonly bot: MailBot;
  constructor(store: BotStore, private readonly services: Services, now = Date.now) {
    super(store, now);
    this.bot = new MailBot(store, { now });
  }

  private async fail(config: Config, error: unknown, item?: Row) {
    const at = this.now();
    const status = code(error);
    const authError = ['auth_error', 'account_mismatch', 'configuration'].includes(status) || config.value.auth === 'refreshing';
    const next: Settings = { ...config.value, error: authError ? 'auth_error' : status, failures: (config.value.failures ?? 0) + 1 };
    if (authError) {
      next.auth = 'auth_error';
      next.enabled = false;
      next.generation++;
      delete next.lockUntil;
      delete next.retryAt;
      const event = item ? eventFor('x_guard_auth_error', item.value, 'auth_error') :
        { type: 'x_guard_auth_error' as const, level: null, caseId: null, deadline: null, result: 'auth_error' };
      const guards = [condition(config)];
      const writes: Write[] = [{ key: config.key, value: next }];
      if (item) {
        guards.push(condition(item));
        writes.push({ key: item.key, value: closed({ ...item.value, error: 'auth_error' }, 'auth_error', at) });
      }
      await commitEvent(this.store, this.now, guards, writes, event);
    } else {
      next.retryAt = error instanceof XError && error.retryAt ? error.retryAt : at + 60000;
      await this.store.commit([condition(config)], [{ key: config.key, value: next }]);
    }
  }

  private async tokens(config: Config) {
    const { x } = this.services;
    const tokens = await x.vault.tokens(config.value.tokenVersion!);
    if (tokens.expiresAt > this.now() + 120000) return { config, token: tokens.accessToken };
    const refreshing: Settings = { ...config.value, auth: 'refreshing', lockUntil: this.now() + 60000 };
    if (!await this.store.commit([condition(config)], [{ key: config.key, value: refreshing }])) return;
    const locked = { ...config, value: refreshing, revision: config.revision + 1 };
    try {
      const tokenVersion = await x.exchange({ refreshToken: tokens.refreshToken });
      const next: Settings = { ...config.value, auth: 'ready', tokenVersion };
      if (!await this.store.commit([condition(locked)], [{ key: config.key, value: next }])) return;
      return { config: { ...config, revision: locked.revision + 1, value: next }, token: (await x.vault.tokens(tokenVersion)).accessToken };
    } catch (error) {
      // The old refresh token might already have been consumed. Never replay it.
      await this.fail(locked, error);
    }
  }

  private async classify(post: Post, config: Config, explanation?: string) {
    const dayKey = 'XCOUNT#' + new Date(this.now()).toISOString().slice(0, 10);
    const count = await this.store.get<number>(dayKey);
    if ((count?.value ?? 0) >= limit) return { error: 'daily_limit' };
    if (!await this.store.commit([condition(config), { key: dayKey, revision: count?.revision ?? null }],
      [{ key: dayKey, value: (count?.value ?? 0) + 1 }])) return { error: 'conflict' };
    const deterministic = rule(post);
    if (deterministic && (!explanation || deterministic.level === 'critical')) return { risk: deterministic };
    const data = input(post, explanation);
    const estimate = Math.ceil((Buffer.byteLength(JSON.stringify(data)) + 8192) * 0.2 + 2048 * 1.2);
    try {
      const result = await this.bot.evaluate(await this.bot.config(), estimate, () => this.services.classify(data), risk, 1);
      if (result === null) return { error: 'budget_or_disabled' };
      if (!result) return { error: 'review_pending' };
      return { risk: result };
    } catch {
      return { error: 'review_pending' };
    }
  }

  private async inspect(post: Post, config: Config, token: string) {
    const key = xCase(post.id);
    const row = await this.store.get<GuardCase>(key);
    if (row && (row.value.state !== 'pending_review' || expired(row.value, config.value))) return true;
    if (row && (row.value.retryAt ?? 0) > this.now()) return false;
    const hash = hashText(post.text);
    const [approved, stored] = await Promise.all([this.store.get<{ hashPaired?: boolean }>(xApproved(post.id)), this.store.get<Claim[]>(xHash(hash))]);
    const now = this.now();
    const claims = availableClaims(stored, now);
    const item: GuardCase = { caseId: row?.value.caseId ?? randomUUID(), postId: post.id, hash,
      postedAt: post.postedAt, detectedAt: now, generation: config.value.generation, state: 'pending_review', mediaUnchecked: post.media };
    const guards: Condition[] = [condition(config), { key, revision: row?.revision ?? null },
      { key: xApproved(post.id), revision: approved?.revision ?? null }, { key: xHash(hash), revision: stored?.revision ?? null }];
    const deletes: string[] = [];
    const writes: Write[] = [];
    if (approved || claims.length) {
      if (!approved?.value.hashPaired) claims.shift();
      item.state = 'approved_exempt';
      item.completedAt = now;
    } else {
      const result = await this.classify(post, config);
      if (!result.risk) {
        item.error = result.error;
        item.retryAt = now + 60000;
      } else {
        const classification = result.risk;
        item.risk = classification;
        if (classification.level === 'low' || classification.confidence < config.value.threshold) {
          item.state = 'low';
        } else if (config.value.mode === 'shadow' || (classification.level === 'critical' && config.value.mode !== 'auto_delete')) {
          item.state = 'observed';
        } else if (classification.level === 'critical') {
          item.state = 'delete_requested';
          item.deleteAt = now;
        } else {
          item.state = 'open';
          item.text = post.text;
          item.mentionAt = now;
          if (config.value.mode === 'auto_delete') item.deleteAt = now + 3600000;
          item.discord = delivery(item.caseId + ':discord');
          if (config.value.slackConfigured && config.value.slackId) item.slack = delivery(item.caseId + ':slack');
        }
      }
    }
    if (stored) saveClaims(stored.key, claims, writes, deletes);
    const event = item.risk && item.state !== 'low' ? eventFor('x_guard_case_opened', item, item.state) : undefined;
    if (!row && item.state !== 'low') writes.push({ key: 'XID#' + item.caseId, value: post.id });
    if (active(item) && !row) writes.push({ key: xJob(post.id), value: { postId: post.id } });
    if (!active(item) && row) {
      const job = await this.store.get(xJob(post.id));
      if (job) {
        guards.push(condition(job));
        deletes.push(job.key);
      }
    }
    writes.push({ key, value: item });
    const committed = await commitEvent(this.store, this.now, guards, writes, event, deletes);
    if (committed && item.state !== 'pending_review' && active(item)) {
      await this.process({ key, value: item, revision: (row?.revision ?? 0) + 1 }, config, token);
    }
    return committed && item.state !== 'pending_review';
  }

  private async scan(config: Config, token: string) {
    const cursor = await this.store.get<Cursor>(cursorKey);
    const baseline = cursor?.value.generation !== config.value.generation;
    const start = baseline ? this.now() : cursor.value.start;
    const since = baseline ? undefined : cursor.value.since;
    const posts: Post[] = [];
    let next: string | undefined;
    do {
      const page = await this.services.x.page(token, since, next, baseline ? undefined : start);
      posts.push(...page.posts);
      next = page.next;
      if (baseline) break;
      if (next && posts.length >= 100) throw new XError('unavailable');
    } while (next);
    posts.sort(order);
    let complete = true;
    if (!baseline) {
      for (const post of posts) {
        if (since && order(post, { ...post, id: since }) <= 0) continue;
        if (!await this.inspect(post, config, token)) complete = false;
        if ((await this.settings()).revision !== config.revision) return;
      }
    }
    if (!complete) return;
    const latest = posts.at(-1)?.id ?? since;
    const value: Cursor = { generation: config.value.generation, start, ...(latest ? { since: latest } : {}) };
    const nextConfig = { ...config.value, lastCheck: this.now() };
    delete nextConfig.error;
    delete nextConfig.failures;
    delete nextConfig.retryAt;
    await this.store.commit([condition(config), { key: cursorKey, revision: cursor?.revision ?? null }],
      [{ key: cursorKey, value }, { key: config.key, value: nextConfig }]);
  }

  private async mention(row: Row, channel: 'discord' | 'slack', config: Config) {
    const delivery = row.value[channel];
    if (!delivery || (delivery.state !== 'waiting' && delivery.state !== 'sending') ||
        (delivery.retryAt ?? 0) > this.now()) return;
    const claimed: GuardCase = { ...row.value, [channel]: { ...delivery, state: 'sending' } };
    if (!await this.update(row, claimed, config, undefined, [], [{ key: xHash(row.value.hash), revision: null }])) return;
    const current = { ...row, revision: row.revision + 1, value: claimed };
    let sent: Delivery = { key: delivery.key, state: 'unknown', at: this.now() };
    if (delivery.state === 'waiting') {
      try {
        if (channel === 'discord') await this.services.discord(delivery.key);
        else await this.services.slack!(config.value.slackId);
        sent.state = 'sent';
      } catch (error) {
        if (error instanceof DeliveryError) {
          if (error.retryable) sent = { ...sent, state: 'waiting', retryAt: this.now() + Math.max(1000, error.retryAfterMs) };
          else if (error.rejected) sent.state = 'rejected';
        }
      }
    }
    const next: GuardCase = { ...claimed, [channel]: sent };
    const mentioned = next.state === 'open' && ['sent', 'unknown'].includes(sent.state);
    if (mentioned) next.state = 'mentioned';
    await this.update(current, next, config, mentioned ? eventFor('x_guard_mentioned', next, sent.state) : undefined);
  }

  private async recheck(row: Row, config: Config) {
    const item = row.value;
    if (!item.text || !item.explanation || (item.retryAt ?? 0) > this.now()) return;
    const post: Post = { id: item.postId, text: item.text, postedAt: item.postedAt, media: item.mediaUnchecked,
      reply: false, quote: false, domains: [], context: [], alt: [] };
    const result = await this.classify(post, config, item.explanation);
    if (!result.risk) {
      await this.update(row, { ...item, error: result.error, retryAt: this.now() + 60000 }, config);
      return;
    }
    const next: GuardCase = { ...item, risk: result.risk };
    delete next.error;
    delete next.explanation;
    delete next.retryAt;
    if (result.risk.level === 'low') {
      await this.update(row, closed(next, 'kept', this.now()), config, eventFor('x_guard_kept', next, 'rechecked'));
    } else if (result.risk.level === 'critical') {
      await this.update(row, closed(next, config.value.mode === 'auto_delete' ? 'delete_requested' : 'observed', this.now()), config);
    } else {
      await this.update(row, { ...next, state: 'awaiting_decision' }, config);
    }
  }

  private async remove(row: Row, config: Config, token: string) {
    const item = row.value;
    const now = this.now();
    const uncertain = item.state === 'deleting' || item.state === 'delete_unknown';
    if (config.value.mode !== 'auto_delete' || (item.retryAt ?? 0) > now ||
      (!uncertain && item.state !== 'delete_requested' && (!item.deleteAt || now < item.deleteAt))) return;
    const approved = await this.store.get(xApproved(item.postId));
    if (approved) {
      await this.update(row, closed(item, 'approved_exempt', now), config);
      return;
    }
    let current = row;
    let claimed = item;
    try {
      const currentPost = await this.services.x.exists(token, item.postId, item.hash);
      if (currentPost === 'changed') {
        await this.update(current, closed({ ...claimed, error: 'post_changed' }, 'observed', this.now()), config);
        return;
      }
      if (!currentPost) {
        await this.update(current, closed(claimed, 'already_deleted', this.now()), config, eventFor('x_guard_deleted', claimed, 'already_deleted'));
        return;
      }
      claimed = { ...item, state: 'deleting', requestedAt: this.now(), attempts: (item.attempts ?? 0) + 1 };
      if (!await this.update(row, claimed, config, undefined, [], [
        { key: xApproved(item.postId), revision: null }, { key: xHash(item.hash), revision: null },
      ])) return;
      current = { ...row, value: claimed, revision: row.revision + 1 };
      if ((await this.settings()).revision !== config.revision || (await this.store.get(row.key))?.revision !== current.revision) return;
      if (await this.store.get(xApproved(item.postId)) || await this.store.get(xHash(item.hash))) return;
      const result = await this.services.x.remove(token, item.postId);
      await this.update(current, closed(claimed, result, this.now()), config, eventFor('x_guard_deleted', claimed, result));
    } catch (error) {
      if (['auth_error', 'account_mismatch', 'configuration'].includes(code(error))) {
        await this.fail(config, error, current);
        return;
      }
      const retryAt = error instanceof XError && error.retryAt ? error.retryAt : this.now() + 60000;
      await this.update(current, { ...claimed, state: claimed.state === 'deleting' ? 'delete_unknown' : claimed.state, error: code(error), retryAt }, config);
      if (code(error) === 'rate_limited') await this.fail(config, error);
    }
  }

  private async process(row: Row, config: Config, token: string) {
    const item = row.value;
    if (item.state === 'pending_review') return;
    const stored = await this.store.get<Claim[]>(xHash(item.hash));
    if (stored) {
      const claims = availableClaims(stored, this.now());
      const exempt = claims.length > 0;
      if (exempt) claims.shift();
      const writes: Write[] = [];
      const deletes: string[] = [];
      saveClaims(stored.key, claims, writes, deletes);
      const guards = [condition(row), condition(config), condition(stored)];
      if (exempt) {
        const job = await this.store.get(xJob(item.postId));
        if (job) {
          guards.push(condition(job));
          deletes.push(job.key);
        }
        writes.push({ key: row.key, value: closed(item, 'approved_exempt', this.now()) });
      }
      if (!await this.store.commit(guards, writes, deletes) || exempt) return;
    }
    if (item.state === 'recheck') return this.recheck(row, config);
    if (['open', 'mentioned'].includes(item.state) && (!item.deleteAt || this.now() < item.deleteAt)) {
      await this.mention(row, 'discord', config);
      const current = await this.store.get<GuardCase>(row.key);
      if (current && ['open', 'mentioned'].includes(current.value.state)) await this.mention(current, 'slack', config);
    } else await this.remove(row, config, token);
  }

  private async jobs(config: Config, token?: string) {
    for (const job of await this.store.query<{ postId: string }>('XJOB#')) {
      const row = await this.store.get<GuardCase>(xCase(job.value.postId));
      if (!row || !active(row.value)) {
        await this.store.commit([condition(job)], [], [job.key]);
        continue;
      }
      if (expired(row.value, config.value)) {
        await this.update(row, closed(row.value, config.value.auth === 'auth_error' ? 'auth_error' : 'expired_disabled', this.now()), config);
        continue;
      }
      if (row.value.text && bodyExpired(row.value, this.now())) {
        const state = row.value.deleteAt || ['delete_requested', 'deleting', 'delete_unknown'].includes(row.value.state) ? row.value.state : 'observed';
        await this.update(row, closed(row.value, state, this.now()), config);
        continue;
      }
      if (!token || (await this.settings()).revision !== config.revision) continue;
      await this.process(row, config, token);
    }
  }

  async tick() {
    let config = await this.settings();
    if (!config.revision) return;
    const now = this.now();
    if (['refreshing', 'authorizing'].includes(config.value.auth) && (config.value.lockUntil ?? 0) <= now) {
      await this.fail(config, new XError('auth_error'));
      return;
    }
    if (!config.value.enabled || config.value.auth !== 'ready') return this.jobs(config);
    if ((config.value.retryAt ?? 0) > now) return this.jobs(config);
    const lease = await this.store.get<number>(leaseKey);
    if ((lease?.value ?? 0) > now || !await this.store.commit([condition(config), { key: leaseKey, revision: lease?.revision ?? null }],
      [{ key: leaseKey, value: now + 60000 }])) return;
    try {
      const access = await this.tokens(config);
      if (!access) return;
      config = access.config;
      if (config.value.slackConfigured !== !!this.services.slack) {
        const next = { ...config.value, slackConfigured: !!this.services.slack };
        if (!await this.store.commit([condition(config)], [{ key: config.key, value: next }])) return;
        config = { ...config, value: next, revision: config.revision + 1 };
      }
      await this.jobs(config, access.token);
      if ((await this.settings()).revision !== config.revision) return;
      await this.scan(config, access.token);
    } catch (error) {
      await this.fail(config, error);
    }
  }
}
