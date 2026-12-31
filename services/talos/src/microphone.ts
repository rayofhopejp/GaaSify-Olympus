import { encodeWav, maxSamples, maxSeconds, sampleRate } from './wav.js';

export interface Recording {
  finish(): Uint8Array;
  cancel(): void;
}

export async function record(signal: AbortSignal, onLimit: () => void): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false,
  });
  let context: AudioContext | undefined;
  let node: AudioWorkletNode | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const samples = new Int16Array(maxSamples);
  let count = 0;
  let closed = false;
  function cancel() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    stream.getTracks().forEach(track => track.stop());
    node?.port.close();
    node?.disconnect();
    if (context) void context.close();
  }
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    context = new AudioContext({ sampleRate });
    if (context.sampleRate !== sampleRate) throw new Error('Unsupported sample rate');
    await context.audioWorklet.addModule('/capture.js');
    signal.throwIfAborted();
    node = new AudioWorkletNode(context, 'talos-mic');
    node.port.onmessage = ({ data }: MessageEvent<Int16Array>) => {
      if (closed) return;
      const part = data.subarray(0, maxSamples - count);
      samples.set(part, count);
      count += part.length;
      if (count === maxSamples) onLimit();
    };
    context.createMediaStreamSource(stream).connect(node).connect(context.destination);
    await context.resume();
    signal.throwIfAborted();
    timer = setTimeout(onLimit, maxSeconds * 1000);
    return { finish() { cancel(); return encodeWav(samples.subarray(0, count)); }, cancel };
  } catch (error) {
    cancel();
    throw error;
  }
}
