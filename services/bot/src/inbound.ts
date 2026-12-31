import { simpleParser } from 'mailparser';
import type { IncomingMail } from '@gaasify/ports/bot';

export async function parseInbound(raw: Uint8Array, id: string, receivedAt: number): Promise<IncomingMail | null> {
  const email = await simpleParser(Buffer.from(raw), {
    skipImageLinks: true,
    skipTextToHtml: true,
    maxHtmlLengthToParse: 1_000_000,
  });
  const from = email.from?.value[0]?.address ?? '';
  const subject = email.subject ?? '';
  const body = email.text ?? '';
  // Forwarding codes and account security messages stay in the private inbox.
  if (/^(?:gmail-noreply|no-reply|noreply)@(?:accounts\.)?google\.com$/i.test(from) ||
      /転送の確認|forwarding confirmation|mail forwarding|確認コード|verification code|one.time password|ワンタイムパスワード/i.test(subject)) return null;
  return { id, from, subject, body, receivedAt, labels: [], incomplete: !body.trim() };
}
