import sharp from 'sharp';

// Local preview only: inspect the actual frame without calling an external vision API.
export async function mockPhoto(image: string) {
  const bytes = Buffer.from(image.split(',')[1]!, 'base64');
  const { width, height } = await sharp(bytes).metadata();
  const { dominant: { r, g, b } } = await sharp(bytes).stats();
  const color = Math.max(r, g, b) - Math.min(r, g, b) < 30 ? '落ち着いた' :
    r > g && r > b ? '赤みのある' : g > b ? '緑がかった' : '青みのある';
  return { inputTokens: 1, outputTokens: 1, result: {
    reply: 'ふふん！ 神の眼で見えたぞ。' + color + '色合いの写真だな。' + width + '×' + height + 'ピクセルなのだ。',
    expression: 'happy', profile: '', summary: '', forget: [], lookup: '',
  } };
}
