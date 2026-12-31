import media from './media.json' with { type: 'json' };
import { maxWavBytes } from './wav.js';
import { conversationPath } from './protocol.js';

export const photoPath = conversationPath + '/photo';
export const maxPhotoBytes = media.maxPhotoBytes;
export const maxPhotoTurnBytes = 4 + maxWavBytes + maxPhotoBytes;

// Fixed layout for a browser or an ESP32: little-endian WAV length, WAV, JPEG.
export function packPhoto(wav: Uint8Array, jpeg: Uint8Array) {
  if (!wav.length || wav.length > maxWavBytes || !jpeg.length || jpeg.length > maxPhotoBytes) {
    throw new Error('Invalid photo turn size');
  }
  const bytes = new Uint8Array(4 + wav.length + jpeg.length);
  new DataView(bytes.buffer).setUint32(0, wav.length, true);
  bytes.set(wav, 4);
  bytes.set(jpeg, 4 + wav.length);
  return bytes;
}

export function unpackPhoto(bytes: Uint8Array) {
  if (bytes.length < 5 || bytes.length > maxPhotoTurnBytes) return;
  const length = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  const remaining = bytes.length - 4 - length;
  if (!length || length > maxWavBytes || remaining <= 0 || remaining > maxPhotoBytes) return;
  return { wav: bytes.subarray(4, 4 + length), jpeg: bytes.subarray(4 + length) };
}
