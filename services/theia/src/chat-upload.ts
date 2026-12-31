export function jpegPreview(picture: CanvasImageSource, width: number, height: number) {
  if (!width || !height) throw new Error('Invalid dimensions');
  const scale = Math.min(1, 512 / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Image unavailable');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.84);
}

export async function prepareImage(file: File): Promise<string> {
  if (!file.type.startsWith('image/') || file.size > 25 * 1024 * 1024) throw new Error('Invalid image');
  const picture = await createImageBitmap(file);
  try {
    return jpegPreview(picture, picture.width, picture.height);
  } finally {
    picture.close();
  }
}
