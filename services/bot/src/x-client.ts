import { createHash, randomUUID } from 'node:crypto';
import { GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { hashText, postId } from './x-guard.js';

export const callbackPath = '/api/x-guard/callback';
export const scopes = 'tweet.read tweet.write users.read offline.access';
export type TokenPair = { accessToken: string; refreshToken: string; expiresAt: number };
export type Client = { clientId: string; clientSecret: string };
export type Post = {
  id: string; text: string; postedAt: number; reply: boolean; quote: boolean; domains: string[];
  media: boolean; alt: string[]; context: string[];
};
export type Page = { posts: Post[]; next?: string };
export class XError extends Error {
  constructor(readonly code: 'auth_error' | 'rate_limited' | 'unavailable' | 'account_mismatch' | 'configuration',
    readonly retryAt = 0) { super(code); }
}

export interface Vault {
  client(): Promise<Client>;
  tokens(version: string): Promise<TokenPair>;
  save(tokens: TokenPair): Promise<string>;
}

export class XSecrets implements Vault {
  private readonly secrets = new SecretsManagerClient({ maxAttempts: 1 });
  constructor(private readonly clientArn: string, private readonly tokensArn: string) {}
  private async read(SecretId: string, VersionId?: string) {
    const result = await this.secrets.send(new GetSecretValueCommand({ SecretId, ...(VersionId ? { VersionId } : {}) }),
      { abortSignal: AbortSignal.timeout(4000) });
    return JSON.parse(result.SecretString ?? '{}');
  }
  async client() {
    const { clientId, clientSecret } = await this.read(this.clientArn);
    if (typeof clientId !== 'string' || !clientId || typeof clientSecret !== 'string' || !clientSecret) throw new XError('configuration');
    return { clientId, clientSecret };
  }
  async tokens(version: string) {
    const { accessToken, refreshToken, expiresAt } = await this.read(this.tokensArn, version);
    if (!accessToken || !refreshToken || !Number.isSafeInteger(expiresAt)) throw new XError('auth_error');
    return { accessToken, refreshToken, expiresAt };
  }
  async save(tokens: TokenPair) {
    const version = randomUUID();
    await this.secrets.send(new PutSecretValueCommand({ SecretId: this.tokensArn, ClientRequestToken: version,
      SecretString: JSON.stringify(tokens) }), { abortSignal: AbortSignal.timeout(4000) });
    return version;
  }
}

export function authorizeUrl(clientId: string, callback: string, state: string, verifier: string) {
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: callback, response_type: 'code', scope: scopes, state,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
  return 'https://x.com/i/oauth2/authorize?' + params;
}

const api = 'https://api.x.com/2/';
const fields = 'author_id,created_at,conversation_id,in_reply_to_user_id,referenced_tweets,public_metrics,attachments,entities,note_tweet';
export class XClient {
  constructor(readonly vault: Vault, readonly account: { id: string; username: string }, private readonly request: typeof fetch = fetch, private readonly now = Date.now) {}
  private async call(path: string, authorization: string, method = 'GET', body?: URLSearchParams) {
    if (!postId.test(this.account.id) || !/^[a-zA-Z0-9_]{1,15}$/.test(this.account.username)) throw new XError('configuration');
    const response = await this.request(api + path, { method, redirect: 'error', signal: AbortSignal.timeout(6000),
      headers: { Authorization: authorization, ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      ...(body ? { body } : {}) });
    if (response.status === 429) {
      const header = response.headers.get('Retry-After');
      const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header ?? '') - this.now();
      const reset = Number(response.headers.get('x-rate-limit-reset')) * 1000;
      throw new XError('rate_limited', Math.max(this.now() + (Number.isFinite(delay) ? Math.max(1000, delay) : 60000), reset || 0));
    }
    if ([401, 402, 403].includes(response.status) || (body && response.status === 400)) throw new XError('auth_error');
    if (response.status === 404 && path.startsWith('tweets/')) return null;
    if (!response.ok) throw new XError('unavailable');
    const result = await response.json();
    if (result.errors?.length) {
      if (path.startsWith('tweets/') && !result.data && result.errors.every((err: { type?: string }) => err.type?.endsWith('/resource-not-found'))) return null;
      throw new XError('unavailable');
    }
    return result;
  }

  async exchange(grant: { code: string; verifier: string; callback: string } | { refreshToken: string }) {
    const { clientId, clientSecret } = await this.vault.client();
    const params = new URLSearchParams('code' in grant ? { grant_type: 'authorization_code', code: grant.code,
      redirect_uri: grant.callback, code_verifier: grant.verifier, client_id: clientId } :
      { grant_type: 'refresh_token', refresh_token: grant.refreshToken, client_id: clientId });
    const data = await this.call('oauth2/token', 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64'), 'POST', params);
    if (typeof data.access_token !== 'string' || !data.access_token || typeof data.refresh_token !== 'string' || !data.refresh_token ||
      !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 || data.token_type?.toLowerCase() !== 'bearer' ||
      typeof data.scope !== 'string' || !scopes.split(' ').every(s => data.scope.split(' ').includes(s))) throw new XError('auth_error');
    const tokens = { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: this.now() + data.expires_in * 1000 };
    const me = await this.call('users/me', 'Bearer ' + tokens.accessToken);
    if (me.data?.id !== this.account.id || me.data?.username !== this.account.username) throw new XError('account_mismatch');
    return this.vault.save(tokens);
  }

  async page(token: string, since?: string, next?: string, start?: number): Promise<Page> {
    const query = new URLSearchParams({ max_results: '5', exclude: 'retweets', 'tweet.fields': fields,
      expansions: 'referenced_tweets.id,attachments.media_keys', 'media.fields': 'type,alt_text' });
    if (since) query.set('since_id', since);
    else if (start) query.set('start_time', new Date(start).toISOString().slice(0, 19) + 'Z');
    if (next) query.set('pagination_token', next);
    const response = await this.call('users/' + this.account.id + '/tweets?' + query, 'Bearer ' + token);
    if (!response.meta || (!Array.isArray(response.data) && response.meta.result_count !== 0)) throw new XError('unavailable');
    const posts: Post[] = [];
    for (const item of response.data ?? []) {
      const refs = item.referenced_tweets ?? [];
      if (refs.some((r: { type: string }) => r.type === 'retweeted')) continue;
      const text = item.note_tweet?.text ?? item.text;
      const postedAt = Date.parse(item.created_at);
      if (item.author_id !== this.account.id || typeof item.id !== 'string' || !postId.test(item.id) ||
          typeof text !== 'string' || !Number.isFinite(postedAt)) throw new XError('unavailable');
      const media = item.attachments?.media_keys ?? [];
      const urls = item.note_tweet?.entities?.urls ?? item.entities?.urls ?? [];
      const domains = urls.flatMap((u: { expanded_url: string }) => {
        try { return [new URL(u.expanded_url).hostname]; } catch { return []; }
      });
      const alt = (response.includes?.media ?? []).filter((m: { media_key: string }) => media.includes(m.media_key))
        .flatMap((m: { alt_text?: string }) => m.alt_text ? [m.alt_text] : []);
      const context = (response.includes?.tweets ?? []).filter((p: { id: string }) => refs.some((r: { id: string }) => r.id === p.id))
        .map((p: { text: string }) => p.text.slice(0, 160));
      posts.push({ id: item.id, text, postedAt, reply: !!item.in_reply_to_user_id,
        quote: refs.some((r: { type: string }) => r.type === 'quoted'), media: media.length > 0, alt, domains, context });
    }
    return { posts, ...(response.meta.next_token ? { next: response.meta.next_token } : {}) };
  }

  async exists(token: string, id: string, expectedHash?: string) {
    if (!postId.test(id)) throw new XError('unavailable');
    const result = await this.call('tweets/' + id + '?tweet.fields=author_id,note_tweet', 'Bearer ' + token);
    if (!result) return false;
    if (result.data?.id !== id || result.data?.author_id !== this.account.id) throw new XError('auth_error');
    if (expectedHash && hashText(result.data.note_tweet?.text ?? result.data.text) !== expectedHash) return 'changed' as const;
    return true;
  }

  async remove(token: string, id: string) {
    if (!postId.test(id)) throw new XError('unavailable');
    const result = await this.call('tweets/' + id, 'Bearer ' + token, 'DELETE');
    if (!result) return 'already_deleted' as const;
    if (result.data?.deleted !== true) throw new XError('unavailable');
    return 'deleted' as const;
  }
}
