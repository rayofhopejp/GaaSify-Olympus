export type Transcribe = (audio: Uint8Array) => Promise<string>;
export const microsPerSecond = 75;

export async function transcribe(audio: Uint8Array, apiKey: string, request = fetch) {
  const data = new FormData();
  data.set('model', 'gpt-transcribe');
  data.set('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), 'input.wav');
  const result = await request('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + apiKey }, body: data,
    signal: AbortSignal.timeout(8000), redirect: 'error',
  });
  if (!result.ok) throw new Error('Transcription unavailable');
  const { text } = await result.json() as { text?: unknown };
  if (typeof text !== 'string') throw new Error('Invalid transcription');
  return text.trim();
}
