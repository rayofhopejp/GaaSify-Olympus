import sharp from 'sharp';
import media from '../../talos/src/media.json' with { type: 'json' };

// The same bounded data URL format works for the browser and authenticated device adapters.
export async function normalizeImage(bytes: Uint8Array, format: string) {
  if (!bytes.length || bytes.length > media.maxPhotoBytes) throw new Error('Invalid image data');
  const image = sharp(bytes, { limitInputPixels: media.maxImagePixels, failOn: 'error', pages: 1 });
  if ((await image.metadata()).format !== format) throw new Error('Invalid image type');
  const jpeg = await image.rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' }).jpeg({ quality: 80 }).toBuffer();
  return 'data:image/jpeg;base64,' + jpeg.toString('base64');
}

export async function chatImages(raw: unknown): Promise<string[]> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 3) throw new Error('Invalid image count');
  const images: string[] = [];
  for (const input of raw) {
    if (typeof input !== 'string' || input.length > 524320) throw new Error('Invalid image size');
    const parts = /^data:image\/(jpeg|png|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(input);
    if (!parts) throw new Error('Invalid image format');
    const bytes = Buffer.from(parts[2]!, 'base64');
    if (bytes.toString('base64') !== parts[2]) throw new Error('Invalid image data');
    images.push(await normalizeImage(bytes, parts[1]!));
  }
  return images;
}
