import sharp from 'sharp';
import { isDiscordImage } from './image-url.js';

const maxBytes = 25 * 1024 * 1024;
export async function mealImages(urls: string[], request: typeof fetch = fetch): Promise<string[]> {
  const images: string[] = [];
  const signal = AbortSignal.timeout(15000);
  for (const url of urls) {
    if (!isDiscordImage(url)) throw new Error('image_host');
    const response = await request(url, { redirect: 'error', signal });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) throw new Error('image_download');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error('image_size');
      }
      chunks.push(part.value);
    }
    const photo = sharp(Buffer.concat(chunks), { limitInputPixels: 40_000_000, pages: 1 });
    const { format } = await photo.metadata();
    if (!format || !['jpeg', 'png', 'webp', 'gif', 'heif', 'tiff'].includes(format)) throw new Error('image_format');
    const jpeg = await photo.rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' }).jpeg({ quality: 72 }).toBuffer();
    images.push('data:image/jpeg;base64,' + jpeg.toString('base64'));
  }
  return images;
}
