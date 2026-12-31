import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QRCodeSVG } from 'qrcode.react';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { icons } from '@iconify-json/noto';
import sharp from 'sharp';
import symbols from './registry-icons.json' with { type: 'json' };
import type { Container } from './registry-data.js';

export const labelUrl = (origin: string, code: string) => origin + '/#registry/' + code + '/print';
const point = (mm: number) => mm * 72 / 25.4;
const black = rgb(0, 0, 0);

export async function labelPdf(origin: string, box: Pick<Container, 'code' | 'emoji' | 'color'>) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([point(210), point(297)]);
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const name = symbols[box.emoji as keyof typeof symbols];
  const symbol = icons.icons[name]!;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="480" viewBox="0 0 128 128">' + symbol.body + '</svg>';
  const qr = renderToStaticMarkup(createElement(QRCodeSVG, {
    value: origin + '/#registry/' + box.code, size: 480, marginSize: 4,
  }));
  const embed = async (markup: string) => doc.embedPng(await sharp(Buffer.from(markup)).png().toBuffer());
  const emoji = await embed(svg);
  const code = await embed(qr);
  const color = rgb(...[1, 3, 5].map(i => parseInt(box.color.slice(i, i + 2), 16) / 255) as [number, number, number]);
  const size = Math.min(74, 260 / font.widthOfTextAtSize(box.code, 1));
  for (let index = 0; index < 3; index++) {
    const y = point(297 - 18 - 81 - index * 90);
    page.drawRectangle({ x: point(10), y, width: point(190), height: point(81), borderColor: black, borderWidth: 0.5 });
    page.drawRectangle({ x: point(10), y, width: point(12), height: point(81), color });
    page.drawImage(emoji, { x: point(28), y: y + point(20.5), width: point(40), height: point(40) });
    page.drawText(box.code, { x: point(73), y: y + point(40.5) - size * 0.35, font, size, color: black });
    page.drawImage(code, { x: point(166), y: y + point(25.5), width: point(30), height: point(30) });
  }
  return Buffer.from(await doc.save());
}
