import media from './media.json' with { type: 'json' };
import { jpegPreview } from '../../theia/src/chat-upload.js';

export type Facing = 'user' | 'environment';
export async function openCamera(video: HTMLVideoElement, signal: AbortSignal, facing: Facing) {
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false, video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    stream.getTracks().forEach(track => track.stop());
    if (video.srcObject === stream) {
      video.pause();
      video.srcObject = null;
    }
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    const wait = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    await new Promise<void>((resolve, reject) => {
      wait.addEventListener('abort', () => reject(wait.reason), { once: true });
      video.addEventListener('loadeddata', () => resolve(), { once: true });
      video.addEventListener('error', () => reject(new Error('Camera failed')), { once: true });
      void video.play().catch(reject);
    });
    signal.throwIfAborted();
    if (video.videoWidth * video.videoHeight > media.maxImagePixels) throw new Error('Camera resolution too large');
    return close;
  } catch (error) {
    close();
    throw error;
  }
}

export function frame(video: HTMLVideoElement) {
  const preview = jpegPreview(video, video.videoWidth, video.videoHeight);
  if (!preview.startsWith('data:image/jpeg;base64,')) throw new Error('Invalid JPEG');
  return preview;
}

export async function takePhoto(signal: AbortSignal, facing: Facing = 'environment') {
  const video = document.createElement('video');
  const close = await openCamera(video, signal, facing);
  try { return frame(video); } finally { close(); }
}
