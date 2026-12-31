import { deliverChronicles } from './chronicle.js';
import { XClient, XSecrets } from './x-client.js';
import { XWorker } from './x-worker.js';
import { xConfig } from './x-guard.js';
import { pruneEvents } from './muse-events.js';
import { Announcements } from '../../speech/src/announcements.js';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import type { SESEvent } from 'aws-lambda';
import { parseInbound } from './inbound.js';
import { mealImages } from './images.js';
import { summarizeRecords } from './summaries.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, SQSEvent, SQSBatchResponse } from 'aws-lambda';
import { DynamoBotStore, OpenAIMailClassifier, DiscordBotNotifier, SlackWebhookNotifier } from '@gaasify/adapters/bot';
import { InteractionError } from '@gaasify/adapters';
import { parseBotJob } from '@gaasify/contracts/bot';
import type { BotIdentity, JobQueue } from '@gaasify/ports/bot';
import { MailBot, BotFailure } from './core.js';
import { searchProjects } from './project-search.js';
import { QuestConflict, InvalidQuest } from './quests.js';
import { receiveInteraction, deferredCommandResponse, defenseModal, clearModal } from './discord.js';

const s3 = new S3Client({ maxAttempts: 2 });
const sqs = new SQSClient({ maxAttempts: 2 });
const secrets = new SecretsManagerClient({ maxAttempts: 2 });
const documents = DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 2 }));
const clock = { now: () => Date.now() };
function env(key: string): string {
  const value = process.env[key];
  if (!value) throw new BotFailure('environment');
  return value;
}
function identity(): BotIdentity {
  return { ownerId: env('DISCORD_OWNER_ID'), applicationId: env('DISCORD_APPLICATION_ID'),
    guildId: env('DISCORD_GUILD_ID'), channelId: env('DISCORD_CHANNEL_ID') };
}
function bot(): MailBot {
  const store = new DynamoBotStore(documents, env('TABLE_NAME'), env('DISCORD_OWNER_ID'));
  const announcements = process.env.SPEECH_TABLE ? new Announcements(
    new DynamoBotStore(documents, process.env.SPEECH_TABLE, 'announcements')) : undefined;
  return new MailBot(store, clock, env('RECIPIENT'), announcements);
}
const queue: JobQueue = { async send(job) {
  await sqs.send(new SendMessageCommand({ QueueUrl: env(job.kind === 'command' ? 'COMMAND_QUEUE_URL' : 'QUEUE_URL'), MessageBody: JSON.stringify(job) }));
} };
const secretCache = new Map<string, { at: number; value: Record<string, string> }>();
async function secret(name: string): Promise<Record<string, string>> {
  const arn = env(name);
  const cached = secretCache.get(arn);
  if (cached && cached.at + 60000 > Date.now()) return cached.value;
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: arn }));
  if (!result.SecretString) throw new BotFailure('secret_format');
  let value: unknown;
  try { value = JSON.parse(result.SecretString); } catch { throw new BotFailure('secret_format'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.values(value).some(item => typeof item !== 'string')) throw new BotFailure('secret_format');
  const parsed = value as Record<string, string>;
  secretCache.set(arn, { at: Date.now(), value: parsed });
  return parsed;
}
function field(values: Record<string, string>, key: string): string {
  const value = values[key];
  if (!value || value === 'REPLACE_ME') throw new BotFailure('secret_not_configured');
  return value;
}
async function slackMirror(): Promise<SlackWebhookNotifier | undefined> {
  const webhook = (await secret('DISCORD_SECRET_ARN')).slackWebhookUrl?.trim();
  return webhook ? new SlackWebhookNotifier(webhook, fetch, process.env.THEIA_URL) : undefined;
}
async function transports() {
  const discord = new DiscordBotNotifier(field(await secret('DISCORD_SECRET_ARN'), 'token'), env('DISCORD_CHANNEL_ID'), env('DISCORD_OWNER_ID'),
    fetch, name => readFile(join(__dirname, 'img', name + '.png')));
  return { discord, slack: await slackMirror() };
}
async function flushPending(service: MailBot, limit: number): Promise<void> {
  if (!(await service.store.query('OUT#')).length && !(await service.store.query('SLACK#')).length) return;
  const { discord, slack } = await transports();
  await service.flush(discord, limit, slack);
}
function response(statusCode: number, data: unknown): APIGatewayProxyResultV2 {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
}
function bearerEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual); const b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function http(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  try {
    const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : event.body ?? '';
    if (Buffer.byteLength(body) > 65536) return response(413, { error: 'body_size' });
    if (event.rawPath === '/discord/interactions' && event.requestContext.http.method === 'POST') {
      const incoming = receiveInteraction({ body, signature: event.headers['x-signature-ed25519'] ?? '',
        timestamp: event.headers['x-signature-timestamp'] ?? '' }, env('DISCORD_PUBLIC_KEY'), identity(), Date.now());
      if (incoming.type === 'project-search') {
        const choices = await searchProjects(documents, env('TABLE_NAME'), env('DISCORD_OWNER_ID'), incoming.query)
          .catch(() => []);
        return response(200, { type: 8, data: { choices } });
      }
      if (incoming.type === 'ping') return response(200, { type: 1 });
      if (incoming.type === 'notice') return response(200, { type: 4, data: { flags: 64, content: incoming.content } });
      if (incoming.type === 'clear') return response(200, clearModal(incoming.requestedAt));
      if (incoming.type === 'modal') return response(200, defenseModal(incoming.caseId));
      await queue.send({ schemaVersion: '2.0', kind: 'command', interactionId: incoming.id, token: incoming.token,
        command: incoming.command, expiresAt: Date.now() + 14 * 60000 });
      return response(200, deferredCommandResponse());
    }
    if (event.rawPath === '/shortcuts/events' && event.requestContext.http.method === 'POST') {
      const token = field(await secret('SHORTCUT_SECRET_ARN'), 'token');
      if (!bearerEqual(event.headers.authorization ?? '', token)) return response(401, { error: 'unauthorized' });
      const { parseShortcutEvent } = await import('@gaasify/contracts/bot');
      let value: unknown;
      try { value = JSON.parse(body); } catch { return response(400, { error: 'json' }); }
      const shortcutEvent = parseShortcutEvent(value);
      if (Math.abs(Date.parse(shortcutEvent.occurredAt) - Date.now()) > 300000) return response(400, { error: 'event_time' });
      await queue.send({ schemaVersion: '2.0', kind: 'shortcut', event: shortcutEvent });
      return response(202, { accepted: true });
    }
    return response(404, { error: 'route' });
  } catch (error) {
    if (error instanceof InteractionError) return response(error.status, { error: 'interaction_rejected' });
    if (error instanceof Error && error.name === 'ContractError') return response(400, { error: 'schema' });
    return response(503, { error: 'temporarily_unavailable' });
  }
}

export async function receive(event: SESEvent): Promise<void> {
  for (const { ses: { mail, receipt } } of event.Records) {
    if (!receipt.recipients.includes(env('RECIPIENT')) ||
        receipt.virusVerdict.status !== 'PASS' || receipt.spamVerdict.status !== 'PASS') continue;
    await queue.send(parseBotJob({
      schemaVersion: '2.0', kind: 'ses-mail', messageId: mail.messageId, receivedAt: Date.parse(mail.timestamp),
    }));
  }
}

export async function xGuard(): Promise<void> {
  const store = new DynamoBotStore(documents, env('TABLE_NAME'), env('DISCORD_OWNER_ID'));
  if (!await store.get(xConfig)) return;
  const x = new XClient(new XSecrets(env('X_CLIENT_ARN'), env('X_TOKENS_ARN')),
    { id: process.env.X_USER_ID ?? '', username: process.env.X_USERNAME ?? '' });
  const { discord, slack } = await transports();
  await new XWorker(store, { x, discord: key => discord.mentionX(key),
    ...(slack ? { slack: id => slack.mentionX(id) } : {}),
    classify: async input => new OpenAIMailClassifier(field(await secret('OPENAI_SECRET_ARN'), 'apiKey')).classifyPost(input),
  }).tick();
}

export async function delivery(): Promise<void> {
  const service = bot();
  await service.initialize();
  await service.continueClear();
  // Only resolve the secret after the shared AI budget accepts a pending reflection.
  const chronicleAI = {
    reflectionMicros: (input: import('@gaasify/contracts/chronicle').ReflectionInput) =>
      new OpenAIMailClassifier('').reflectionMicros(input),
    async reflect(input: import('@gaasify/contracts/chronicle').ReflectionInput) {
      const ai = new OpenAIMailClassifier(field(await secret('OPENAI_SECRET_ARN'), 'apiKey'));
      return ai.reflect(input);
    },
  };
  await pruneEvents(service.store, service.clock.now());
  await service.checkDeadlines({
    estimateMicros: input => new OpenAIMailClassifier('').estimateMicros(input),
    async judge(input) {
      const api = new OpenAIMailClassifier(field(await secret('OPENAI_SECRET_ARN'), 'apiKey'));
      return api.judge(input);
    },
  });
  const config = await service.config();
  await service.exercises.recover();
  await service.quests.morning();
  if (config.meal.kcal !== null && config.aiEnabled && config.monitoringEnabled && config.notificationsEnabled) {
    const ai = new OpenAIMailClassifier((await secret('OPENAI_SECRET_ARN').catch(() => null))?.apiKey ?? '');
    await service.meals.tick(ai);
  }
  await flushPending(service, 5);
  await deliverChronicles(service, chronicleAI, transports);
  if (config.aiEnabled && config.monitoringEnabled) {
    const ai = new OpenAIMailClassifier(field(await secret('OPENAI_SECRET_ARN'), 'apiKey'));
    await summarizeRecords(service, ai);
  }
}

async function editReply(token: string, content: string): Promise<void> {
  const result = await fetch(`https://discord.com/api/v10/webhooks/${env('DISCORD_APPLICATION_ID')}/${encodeURIComponent(token)}/messages/@original`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ content: content.slice(0, 1900), allowed_mentions: { parse: [] } }),
  });
  if (!result.ok) throw new BotFailure('interaction_reply');
}
export async function worker(event: SQSEvent): Promise<SQSBatchResponse> {
  const failures: { itemIdentifier: string }[] = [];
  const service = bot();
  await service.initialize();
  for (const record of event.Records) {
    try {
      const job = parseBotJob(JSON.parse(record.body));
      switch (job.kind) {
        case 'ses-mail': {
          const config = await service.config();
          if (!config.monitoringEnabled || !config.aiEnabled || job.receivedAt < config.monitoringSince) break;
          const source = {
            async read(id: string) {
              const object = await s3.send(new GetObjectCommand({ Bucket: env('INBOX_BUCKET'), Key: `mail/${id}` }));
              if (!object.Body) throw new BotFailure('empty_message');
              return parseInbound(await object.Body.transformToByteArray(), id, job.receivedAt);
            },
          };
          const ai = new OpenAIMailClassifier(field(await secret('OPENAI_SECRET_ARN'), 'apiKey'));
          await service.processMail(job.messageId, source, ai);
          break;
        }
        case 'command': {
          if (job.expiresAt <= Date.now()) break;
          if (job.command.action === 'clear-confirm') {
            const reply = await service.clear(job.command.requestedAt);
            await editReply(job.token, reply);
            break;
          }
          if (job.command.action === 'weigh-in') {
            const reply = await service.recordWeight(job.command, {
              weightMicros: images => new OpenAIMailClassifier('').weightMicros(images),
              async readWeight(images) {
                const key = field(await secret('OPENAI_SECRET_ARN'), 'apiKey');
                return new OpenAIMailClassifier(key).readWeight(images);
              },
            }, mealImages);
            await editReply(job.token, reply);
            break;
          }
          if (job.command.action === 'meal' || job.command.action === 'exercise') {
            const ai = new OpenAIMailClassifier((await secret('OPENAI_SECRET_ARN').catch(() => null))?.apiKey ?? '');
            const reply = job.command.action === 'meal' ? await service.meals.submit(job.command, ai, mealImages)
              : await service.exercises.submit(job.command, ai, mealImages);
            await editReply(job.token, reply);
            break;
          }
          if (job.command.action === 'explain') {
            const reply = await service.explain(job.interactionId, job.command, {
              estimateMicros: input => new OpenAIMailClassifier('').estimateMicros(input),
              async judge(input) {
                const judge = new OpenAIMailClassifier(field(await secret('OPENAI_SECRET_ARN'), 'apiKey'));
                return judge.judge(input);
              },
            });
            await editReply(job.token, reply);
            break;
          }
          if (job.command.action === 'quest-add' || job.command.action === 'quest-done' || job.command.action === 'quest-list') {
            const reply = await service.quests.discord(job.command, job.interactionId, job.expiresAt - 14 * 60000)
              .catch(error => {
                if (error instanceof QuestConflict || error instanceof InvalidQuest) return '試練の状態をTheiaで確認してくれ。';
                throw error;
              });
            await editReply(job.token, reply);
            break;
          }
          // A job queued before the command migration must not change settings.
          if (job.command.action !== 'help' && job.command.action !== 'status') {
            await editReply(job.token, '設定の確認・変更はTheiaの「設定」から行え。');
            break;
          }
          const reply = await service.command(env('DISCORD_OWNER_ID'), env('DISCORD_OWNER_ID'), job.interactionId,
            job.command, job.expiresAt - 14 * 60000);
          await editReply(job.token, reply);
          break;
        }
        case 'shortcut': await service.shortcut(job.event); break;
        default: throw new BotFailure('job_kind');
      }
    } catch {
      // Never log job bodies, tokens, mail contents or provider error responses.
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  try { await flushPending(service, 1); }
  catch { /* Outbox persists; scheduled poll retries. CloudWatch alarm observes poll/queue failures. */ }
  return { batchItemFailures: failures };
}
