import { Announcements } from '../../speech/src/announcements.js';
import { Speech } from '../../speech/src/tts.js';
import { TalosApi } from '../../talos/src/api.js';
import { Conversation } from '../../talos/src/conversation.js';
import { maxPhotoTurnBytes, photoPath } from '../../talos/src/photo.js';
import { maxWavBytes } from '../../talos/src/wav.js';
import { transcribe } from '../../speech/src/transcription.js';
import { browserPrefix, conversationPath, prefix } from '../../talos/src/protocol.js';
import { assets } from './assets.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AdminInitiateAuthCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoBotStore, OpenAIMailClassifier } from '@gaasify/adapters/bot';
import { XClient, XSecrets } from '../../bot/src/x-client.js';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import type { ChatAI } from '@gaasify/ports/bot';
import type { DynamoDBStreamEvent, LambdaFunctionURLEvent, LambdaFunctionURLResult } from 'aws-lambda';
import { chroniclePath } from './chronicle.js';
import { MuseApi, musePrefix } from './muse.js';
import { TheiaApi, headers } from './api.js';
import { Records } from './history.js';
import { processCaptions } from './registry-captions.js';

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const cognito = new CognitoIdentityProviderClient({});
const provider = {
  async verify(password: string) {
    let matched: 'theia' | 'family' | false = false;
    for (const username of ['theia', 'family'] as const) {
      try {
        const result = await cognito.send(new AdminInitiateAuthCommand({
          UserPoolId: process.env.POOL_ID!, ClientId: process.env.CLIENT_ID!, AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
          AuthParameters: { USERNAME: username, PASSWORD: password },
        }));
        if (result.AuthenticationResult?.AccessToken && !result.ChallengeName) {
          if (matched) return false as const;
          matched = username;
        }
      } catch (error) {
        if (!(error instanceof Error && ['NotAuthorizedException', 'UserNotFoundException'].includes(error.name))) throw error;
      }
    }
    return matched;
  },
};
const secrets = new SecretsManagerClient({ maxAttempts: 2 });
async function openAIKey() {
  const result = await secrets.send(new GetSecretValueCommand({ SecretId: process.env.OPENAI_SECRET_ARN! }),
    { abortSignal: AbortSignal.timeout(1500) });
  const apiKey = JSON.parse(result.SecretString ?? '{}').apiKey;
  if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey === 'REPLACE_ME') throw new Error('Missing AI configuration');
  return apiKey;
}
const chat: ChatAI = {
  workoutEstimate: {
    estimateMicros: input => new OpenAIMailClassifier('').estimateMicros(input),
    async exercise(input) { return new OpenAIMailClassifier(await openAIKey()).exercise(input); },
  },
  async coach(input) { return new OpenAIMailClassifier(await openAIKey()).coach(input); },
  chatMicros: input => new OpenAIMailClassifier('').chatMicros(input),
  async chat(input) { return new OpenAIMailClassifier(await openAIKey()).chat(input); },
};
const records = new Records(new DynamoBotStore(client, process.env.TABLE_NAME!, process.env.OWNER_ID!, true), Date.now, chat);
const auth = new DynamoBotStore(client, process.env.AUTH_TABLE!, 'theia');
const xClient = process.env.X_CLIENT_ARN && process.env.X_TOKENS_ARN && process.env.X_USER_ID && process.env.X_USERNAME ?
  new XClient(new XSecrets(process.env.X_CLIENT_ARN, process.env.X_TOKENS_ARN),
    { id: process.env.X_USER_ID, username: process.env.X_USERNAME }) : undefined;
const speech = process.env.TTS_SECRET_ARN && process.env.TTS_TABLE ? new Speech(
  new DynamoBotStore(client, process.env.TTS_TABLE, 'speech'), async () => {
    const result = await secrets.send(new GetSecretValueCommand({ SecretId: process.env.TTS_SECRET_ARN! }),
      { abortSignal: AbortSignal.timeout(1500) });
    return JSON.parse(result.SecretString ?? '{}');
  }) : undefined;
const announcements = speech ? new Announcements(new DynamoBotStore(client, process.env.TTS_TABLE!, 'announcements')) : undefined;
const muse = new MuseApi(records, new DynamoBotStore(client, process.env.AUTH_TABLE!, 'muse'), Date.now, speech);
const devices = new DynamoBotStore(client, process.env.AUTH_TABLE!, 'talos');
const recognize = async (audio: Uint8Array) => transcribe(audio, await openAIKey());
const conversation = new Conversation(devices, records, recognize, Date.now, speech);
const browserTalos = new TalosApi(auth, records, Date.now, speech, announcements,
  new Conversation(auth, records, recognize, Date.now, speech, devices), muse.talos);
const talos = new TalosApi(devices, records, Date.now, speech, announcements, conversation, muse.talos);
export async function handler(event: LambdaFunctionURLEvent | DynamoDBStreamEvent): Promise<LambdaFunctionURLResult | void> {
  if ('Records' in event) {
    if (event.Records.some(record => record.eventSource === 'aws:dynamodb' && record.eventName !== 'REMOVE' &&
      record.dynamodb?.Keys?.pk?.S === process.env.OWNER_ID)) {
      await processCaptions(records.store, async image => new OpenAIMailClassifier(await openAIKey()).describeObject(image));
    }
    return;
  }
  const path = event.rawPath;
  const method = event.requestContext.http.method;
  const origin = 'https://' + event.requestContext.domainName;
  const asset = assets.get(path);
  if (method === 'GET' && asset) {
    const [file, type] = asset;
    const bytes = readFileSync(join(__dirname, file));
    return { statusCode: 200, headers: { ...headers, 'Content-Type': type }, body: bytes.toString('base64'), isBase64Encoded: true };
  }
  // Function URLs are HTTPS-only. Reject an explicit non-HTTPS proxy indication.
  if (!path.startsWith('/api/') || (path !== chroniclePath && !path.startsWith(musePrefix) && (event.headers['x-forwarded-proto'] ?? 'https') !== 'https')) return { statusCode: 403, headers };
  if (path === chroniclePath && (event.body?.length ?? 0) > 22000) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'invalid_payload' }) };
  }
  const device = path.startsWith(prefix);
  const browser = path.startsWith(browserPrefix);
  const route = browser ? prefix + path.slice(browserPrefix.length) : path;
  const binary = route === photoPath ? maxPhotoTurnBytes : route === conversationPath || browser && route === conversationPath + '/memo' ? maxWavBytes : 0;
  const limit = binary ? Math.ceil(binary / 3) * 4 : route === conversationPath + '/audio' ? 4096 : 1024;
  if ((device || browser) && (event.body?.length ?? 0) > limit) return { statusCode: 413, headers };
  const api = device ? talos : new TheiaApi(records, auth, provider, origin, Date.now, speech, devices, browserTalos, muse, undefined, xClient);
  const response = await api.handle(new Request(origin + path + (event.rawQueryString ? '?' + event.rawQueryString : ''), {
    method, headers: { ...event.headers, cookie: event.cookies?.join('; ') ?? event.headers.cookie ?? '' },
    ...(method === 'POST' ? { body: event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64') : event.body ?? '' } : {}),
  }));
  if (['audio/pcm', 'application/pdf'].includes(response.headers.get('Content-Type') ?? '')) {
    return { statusCode: response.status, headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()).toString('base64'), isBase64Encoded: true };
  }
  const cookies = response.headers.getSetCookie();
  response.headers.delete('set-cookie');
  return { statusCode: response.status, headers: Object.fromEntries(response.headers), cookies, body: await response.text() };
}
