import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { MemoryBotStore } from '@gaasify/adapters/bot';
import { Speech } from '../services/speech/src/tts.js';

// A synthetic test signal, with pauses and both mouth-opening levels. No network or external secrets.
export function mockSpeech(clipFolder?: string) {
  const ticketKey = randomBytes(32).toString('hex');
  return new Speech(new MemoryBotStore(), async () => ({
    apiKey: 'mock', ticketKey, voiceId: 'mock',
    model: 'eleven_v4', monthlyChars: 10000,
  }), async (_, text) => {
    // Optional offline speech fixtures are addressed by the exact utterance.
    if (clipFolder) {
      const name = createHash('sha256').update(text).digest('hex') + '.pcm';
      return readFile(join(clipFolder, name));
    }
    const pcm = Buffer.alloc(96000);
    for (let i = 0; i < pcm.length / 2; i++) {
      const t = i / 16000;
      const volume = [0, 0.08, 0.4, 0.08, 0.4, 0][Math.floor(t * 2)]!;
      pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 220 * t) * 32767 * volume), i * 2);
    }
    return pcm;
  });
}
