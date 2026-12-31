import media from './media.json' with { type: 'json' };

export const { sampleRate, maxSeconds } = media;
export const maxSamples = sampleRate * maxSeconds;
export const maxWavBytes = 44 + maxSamples * 2;

// Canonical RIFF/WAVE, mono signed PCM16 little endian. No metadata or extra chunks.
function header(length: number) {
  const bytes = new Uint8Array(44);
  const view = new DataView(bytes.buffer);
  for (const [index, label] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']] as const) {
    bytes.set(new TextEncoder().encode(label), index);
  }
  view.setUint32(4, 36 + length, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, length, true);
  return bytes;
}

export function encodeWav(samples: Int16Array) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  bytes.set(header(samples.length * 2));
  const view = new DataView(bytes.buffer);
  samples.forEach((value, i) => view.setInt16(44 + i * 2, value, true));
  return bytes;
}

export function inspectWav(bytes: Uint8Array) {
  if (bytes.length > maxWavBytes || bytes.length < 44 + sampleRate / 2 || bytes.length % 2 ||
      !header(bytes.length - 44).every((value, i) => bytes[i] === value)) return 'invalid_audio';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = (bytes.length - 44) / 2;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const value = view.getInt16(44 + i * 2, true) / 32768;
    sum += value * value;
  }
  return Math.sqrt(sum / samples) < 0.002 ? 'silence' : Math.ceil(samples / sampleRate);
}
