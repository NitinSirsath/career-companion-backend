import { mailAddressOf } from '../contracts';
import { gmail_v1 } from './google';
import { gmailCallOptions } from './googleTransport';
import { withGmail } from './gmailClient';
import { header, readParts } from './mailbox';
import { htmlToText } from './mailHtml';

function extractTextFromParts(parts: gmail_v1.Schema$MessagePart[]): string {
  let htmlText = '';

  for (const part of parts) {
    if (part.mimeType === 'text/plain' && part.body?.data) {
      const text = Buffer.from(part.body.data, 'base64').toString('utf8');
      if (text.trim()) return text;
    }
    if (part.mimeType === 'text/html' && part.body?.data) {
      const html = Buffer.from(part.body.data, 'base64').toString('utf8');
      // basic stripping of unsafe/unnecessary markup
      const stripped = html
        .replace(/<style[^>]*>.*?<\/style>/gis, '')
        .replace(/<script[^>]*>.*?<\/script>/gis, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (stripped && !htmlText) {
        htmlText = stripped;
      }
    }
    if (part.parts && part.parts.length > 0) {
      const childText = extractTextFromParts(part.parts);
      if (childText) return childText;
    }
  }

  return htmlText;
}

function extractBody(message: gmail_v1.Schema$Message): string {
  if (message.payload?.parts) {
    return extractTextFromParts(message.payload.parts);
  } else if (message.payload?.body?.data) {
    const raw = Buffer.from(message.payload.body.data, 'base64').toString('utf8');
    if (message.payload.mimeType === 'text/html') {
      return raw
        .replace(/<style[^>]*>.*?<\/style>/gis, '')
        .replace(/<script[^>]*>.*?<\/script>/gis, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    return raw;
  }
  return '';
}

/**
 * Indeed's "application submitted" mail names the employer only in its HTML part. Its plain-text
 * part has just the job title, so the AI took words of the title for the company, and the mail was
 * never linked to its application (owner, 10 Dec 2026). Only this sender: other mails read as before.
 */
const INDEED_APPLY = 'indeedapply@indeed.com';

/** The words of an Indeed application mail's HTML part; empty for every other mail. */
function indeedApplyWords(message: gmail_v1.Schema$Message): string {
  if (mailAddressOf(header(message, 'from') ?? '') !== INDEED_APPLY) return '';
  const { html } = readParts(message.payload);
  // Indeed pads a hidden preview line with about 100 `&zwnj;`, which htmlToText keeps as text.
  return html ? htmlToText(html.replace(/&zwnj;/gi, '')) : '';
}

/**
 * True for a mail sent as a mailing: it carries a `List-Unsubscribe` header, which a mail one
 * person writes to another never has.
 */
const isMailing = (message: gmail_v1.Schema$Message) =>
  !!header(message, 'list-unsubscribe')?.trim();

/** What the sorting step reads of a mail. `bulk` is set only for a mail sent as a mailing. */
export async function fetchMessageMetadata(
  userId: string,
  gmailMessageId: string,
  options: { signal?: AbortSignal } = {},
): Promise<{ labelIds: string[] | null; snippet: string | null; bulk?: true }> {
  return withGmail(
    userId,
    async (gmail) => {
      const { data } = await gmail.users.messages.get(
        { userId: 'me', id: gmailMessageId, format: 'metadata' },
        gmailCallOptions(options.signal),
      );
      return {
        labelIds: data.labelIds ?? null,
        snippet: data.snippet ?? null,
        ...(isMailing(data) ? { bulk: true as const } : {}),
      };
    },
    options,
  );
}
/**
 * The most of a body kept in memory for one read. The AI reads far less (`EXTRACTION_BODY_LIMIT`);
 * the rest only tells whether the mail was cut and lets quoted mail go last (owner, 17 Nov 2026).
 */
export const BODY_READ_LIMIT = 200_000;

const bodyOf = (message: gmail_v1.Schema$Message) =>
  (indeedApplyWords(message) || extractBody(message)).slice(0, BODY_READ_LIMIT);

async function fetchFullMessage(
  userId: string,
  gmailMessageId: string,
  options: { signal?: AbortSignal },
): Promise<gmail_v1.Schema$Message> {
  return withGmail(
    userId,
    async (gmail) => {
      const { data } = await gmail.users.messages.get(
        { userId: 'me', id: gmailMessageId, format: 'full' },
        gmailCallOptions(options.signal),
      );
      return data;
    },
    options,
  );
}

export async function fetchMessageBody(
  userId: string,
  gmailMessageId: string,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  return bodyOf(await fetchFullMessage(userId, gmailMessageId, options));
}

/** A message's text, as `fetchMessageBody` reads it, and the names of its files. */
export async function fetchMessageWithFileNames(
  userId: string,
  gmailMessageId: string,
): Promise<{ body: string; files: string[] }> {
  const message = await fetchFullMessage(userId, gmailMessageId, {});
  return {
    body: bodyOf(message),
    files: readParts(message.payload).attachments.map((file) => file.filename),
  };
}
