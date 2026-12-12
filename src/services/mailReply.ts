/**
 * A reply the user sends from the mail details page. It goes out through `withGmail`, the same
 * door as every Gmail read: the user's own Gmail in prod, the sandbox mailbox in dev mode.
 *
 * - The reply answers the newest mail from someone else and goes to that mail's sender. A reply
 *   to all also goes to the other people on that mail. The request carries no address, so the app
 *   cannot write to anyone who was not on the mail.
 * - A reply is sent once. Its own ID is written down before the send call; the same ID never
 *   sends a second mail, and nothing is ever sent again by the app itself.
 * - The text goes to Gmail and is not stored or logged. Only the IDs and the time are kept.
 * - A reply written in the rich text editor arrives as its structure, never as HTML. The server
 *   writes the mail's plain text and HTML from it (owner, 25 Oct 2026).
 * - A reply may carry files (owner, 11 Dec 2026): from the user's device, or files the user sent
 *   before, read again from Gmail (`mailFiles.ts`). They go into the mail and are not kept.
 */
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import { gmail_v1 } from './google';
import {
  MAIL_FILES_SIZE_LIMIT,
  MAIL_REPLY_TEXT_LIMIT,
  type SendMailReplyRequest,
  type SendMailReplyResponse,
} from '../contracts';
import { prisma } from '../db/prisma';
import { AppError } from '../errors';
import { mailDailyReplyLimit } from '../utils/config';
import { logError, logEvent, logWarn } from '../utils/log';
import { googleStatus, withGmail } from './gmailClient';
import { maySend } from './gmailConnection';
import { gmailCallOptions } from './googleTransport';
import { assertFilesFit, filesSize, sentFiles, uploadedFiles, type MailFile } from './mailFiles';
import { escapeHtml } from './mailHtml';
import { ReplyTarget, mailboxAddress, readGmail, replyTarget } from './mailbox';
import { replyHtml, replyText, safeDoc } from './replyFormat';
import { usesSandbox } from './testAccounts';
import { noteSentForReading } from './replyReading';

const READ_BUDGET_MS = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SEND_BUDGET_MS = 30_000;
/** A mail with files takes longer to hand over. */
const FILES_SEND_BUDGET_MS = 60_000;
/** The answered mail is quoted below the reply; a very long one is cut. */
const QUOTE_LIMIT = 20_000;
const LINE = '\r\n';

const noRecipient = () =>
  new AppError(
    409,
    'MAIL_REPLY_NO_RECIPIENT',
    'There is no mail from someone else in this conversation to reply to.',
  );

const unconfirmed = () =>
  new AppError(
    502,
    'MAIL_REPLY_UNCONFIRMED',
    'Could not confirm that your reply was sent. Check the conversation before you send it again.',
  );

// ─── The mail itself ────────────────────────────────────────────────────────

/** A header value can never start a new header line. */
const oneLine = (value: string) => value.replace(/[\r\n\0]+/g, ' ').trim();

const isAscii = (value: string) => /^[\x20-\x7e]*$/.test(value);

/** Text outside ASCII in a header is written as UTF-8 "encoded words", cut between characters. */
function encodeHeaderText(text: string): string {
  const value = oneLine(text);
  if (isAscii(value)) return value;
  const words: string[] = [];
  let chunk = '';
  for (const char of value) {
    if (Buffer.byteLength(chunk + char, 'utf8') > 42) {
      words.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  words.push(chunk);
  return words
    .map((word) => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`)
    .join(`${LINE} `);
}

/**
 * The address line as Gmail gave it when it is plain ASCII. A name outside ASCII is left out and
 * only the addresses are kept, which every mail server accepts.
 */
export function recipientHeader(to: string): string | null {
  const value = oneLine(to);
  if (isAscii(value)) return value;
  const addresses = value.match(/[^\s<>,;"]+@[^\s<>,;"]+/g)?.filter(isAscii) ?? [];
  return addresses.length ? addresses.join(', ') : null;
}

/**
 * The Cc line of a reply to all, one address on each line so no line grows too long. Null when
 * nobody else is on the mail.
 */
export function copyHeader(others: string[]): string | null {
  const addresses = others.flatMap((entry) => recipientHeader(entry) ?? []);
  return addresses.length ? addresses.join(`,${LINE} `) : null;
}

export const replySubject = (subject: string | null): string => {
  const value = oneLine(subject ?? '');
  return /^re:/i.test(value) ? value : `Re: ${value}`.trim();
};

/** "On Mon, 12 Oct 2026 10:02:00 GMT, Priya <priya@x.example> wrote:" above the quote. */
const attribution = (answered: ReplyTarget) =>
  `${answered.sentAt ? `On ${answered.sentAt.toUTCString()}, ` : ''}${oneLine(answered.from ?? answered.to)} wrote:`;

/** The typed text with the answered mail quoted below it, as a mail program writes a reply. */
export function replyBody(text: string, answered: ReplyTarget): string {
  if (!answered.text?.trim()) return text;
  const quoted = answered.text
    .slice(0, QUOTE_LIMIT)
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  return `${text}\n\n${attribution(answered)}\n${quoted}`;
}

/**
 * The HTML of a formatted reply with the answered mail quoted below it in Gmail's own quote
 * block, so Gmail folds it behind "•••". The quote is the mail's text, escaped: never its HTML.
 */
export function replyHtmlBody(html: string, answered: ReplyTarget): string {
  const reply = `<div dir="ltr">${html}</div>`;
  if (!answered.text?.trim()) return reply;
  const quoted = escapeHtml(answered.text.slice(0, QUOTE_LIMIT)).replace(/\r?\n/g, '<br>');
  return (
    `${reply}<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">` +
    `${escapeHtml(attribution(answered))}<br></div><blockquote class="gmail_quote" ` +
    `style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">` +
    `${quoted}</blockquote></div>`
  );
}

/** One part of the mail: its type, then its text as base64 lines. */
const mailPart = (type: string, text: string) => [
  `Content-Type: ${type}; charset="UTF-8"`,
  'Content-Transfer-Encoding: base64',
  '',
  ...(Buffer.from(text, 'utf8')
    .toString('base64')
    .match(/.{1,76}/g) ?? []),
];

/**
 * A file name parameter of a part's header. A short ASCII name is quoted; any other is written
 * as UTF-8 in pieces (RFC 2231), so no header line grows too long.
 */
function fileNameParams(param: string, filename: string): string {
  if (isAscii(filename) && !/["\\]/.test(filename) && filename.length <= 60)
    return `${param}="${filename}"`;
  const encoded = encodeURIComponent(filename).replace(
    /['()*!]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const pieces = encoded.match(/(?:%[0-9A-F]{2}|[^%]){1,60}/g) ?? [];
  return pieces
    .map((piece, index) => `${param}*${index}*=${index === 0 ? "UTF-8''" : ''}${piece}`)
    .join(`;${LINE} `);
}

/** One attached file: its type and name, then its bytes as base64 lines. */
const filePart = (file: MailFile) => [
  `Content-Type: ${file.mimeType};${LINE} ${fileNameParams('name', file.filename)}`,
  `Content-Disposition: attachment;${LINE} ${fileNameParams('filename', file.filename)}`,
  'Content-Transfer-Encoding: base64',
  '',
  ...(file.data.toString('base64').match(/.{1,76}/g) ?? []),
];

/** The body followed by the files (`multipart/mixed`); the body alone when there are none. */
function withFiles(body: string[], files: MailFile[]): string[] {
  if (!files.length) return body;
  const boundary = `northlist-${randomBytes(12).toString('hex')}`;
  return [
    'Content-Type: multipart/mixed;',
    ` boundary="${boundary}"`,
    '',
    `--${boundary}`,
    ...body,
    ...files.flatMap((file) => [`--${boundary}`, ...filePart(file)]),
    `--${boundary}--`,
  ];
}

/** The body: plain text alone, or plain text and HTML for a formatted reply. */
function mailBody(text: string, answered: ReplyTarget, html: string | null): string[] {
  const plain = mailPart('text/plain', replyBody(text, answered));
  if (html === null) return plain;
  const boundary = `northlist-${randomBytes(12).toString('hex')}`;
  return [
    'Content-Type: multipart/alternative;',
    ` boundary="${boundary}"`,
    '',
    `--${boundary}`,
    ...plain,
    `--${boundary}`,
    ...mailPart('text/html', replyHtmlBody(html, answered)),
    `--${boundary}--`,
  ];
}

/**
 * The reply as one mail (RFC 5322), the form Gmail's send call takes: plain text, and with `html`
 * also an HTML part, followed by the files. `toAll` puts the other people of the answered mail in
 * Cc.
 */
export function buildReplyMail(
  text: string,
  answered: ReplyTarget,
  toAll = false,
  { html = null, files = [] }: { html?: string | null; files?: MailFile[] } = {},
): string | null {
  const to = recipientHeader(answered.to);
  if (!to) return null;
  const cc = toAll ? copyHeader(answered.cc) : null;
  const messageId = answered.messageId && oneLine(answered.messageId);
  const references = [answered.references && oneLine(answered.references), messageId]
    .filter(Boolean)
    .join(' ');
  return [
    `To: ${to}`,
    ...(cc ? [`Cc: ${cc}`] : []),
    `Subject: ${encodeHeaderText(replySubject(answered.subject))}`,
    ...(messageId ? [`In-Reply-To: ${messageId}`, `References: ${references}`] : []),
    'MIME-Version: 1.0',
    ...withFiles(mailBody(text, answered, html), files),
  ].join(LINE);
}

// ─── Sending once ───────────────────────────────────────────────────────────

const replyKey = (userId: string, id: string) => ({ userId_id: { userId, id } });

const sentAnswer = (reply: { gmailMessageId: string; threadId: string; sentAt: Date }) => ({
  id: reply.gmailMessageId,
  threadId: reply.threadId,
  sentAt: reply.sentAt.toISOString(),
});

/**
 * Writes the reply's ID down before anything is sent. Returns the answer of an earlier send with
 * the same ID, so a request that is repeated sends nothing; null when this is the first one.
 */
async function claimReply(
  userId: string,
  threadId: string,
  replyId: string,
): Promise<SendMailReplyResponse | null> {
  try {
    await prisma.mailReply.create({ data: { userId, id: replyId, threadId } });
    return null;
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
  }
  const earlier = await prisma.mailReply.findUnique({ where: replyKey(userId, replyId) });
  if (earlier?.gmailMessageId && earlier.sentAt && earlier.threadId === threadId)
    return sentAnswer({
      ...earlier,
      gmailMessageId: earlier.gmailMessageId,
      sentAt: earlier.sentAt,
    });
  // An earlier send with this ID is running or ended without an answer: it may have gone out.
  throw unconfirmed();
}

/** Nothing was sent: the ID is free again, so the user can send the same reply after a fix. */
const releaseReply = (userId: string, replyId: string) =>
  prisma.mailReply.deleteMany({ where: { userId, id: replyId, gmailMessageId: null } });

/** Gmail said no before sending anything. Turns its answer into one the user can act on. */
async function refusal(userId: string, status: number, rateLimited: boolean): Promise<AppError> {
  if (status === 401)
    return new AppError(409, 'GMAIL_NOT_CONNECTED', 'Gmail access ended. Reconnect Gmail.');
  if (status === 429 || rateLimited)
    return new AppError(502, 'GMAIL_UNAVAILABLE', 'Gmail is busy. Nothing was sent. Try again.');
  if (status === 403) {
    // The saved grant does not cover sending after all (the user took it back at Google).
    await prisma.gmailConnection.updateMany({ where: { userId }, data: { canSend: false } });
    return sendNotAllowed();
  }
  if (status === 404)
    return new AppError(404, 'NOT_FOUND', 'This conversation is not in Gmail any more.');
  return new AppError(400, 'BAD_REQUEST', 'Gmail did not accept the reply. Nothing was sent.');
}

const sendNotAllowed = () =>
  new AppError(
    403,
    'GMAIL_SEND_NOT_ALLOWED',
    'NorthList may read your Gmail but not send from it. Allow sending to reply from here.',
  );

async function assertMaySend(userId: string): Promise<void> {
  const connection = await prisma.gmailConnection.findUnique({
    where: { userId },
    select: { status: true, canSend: true },
  });
  if (!connection || connection.status !== 'CONNECTED')
    throw new AppError(409, 'GMAIL_NOT_CONNECTED', 'Connect Gmail to reply from here.');
  if (!maySend(connection, await usesSandbox(userId))) throw sendNotAllowed();
}

/**
 * At most `MAIL_DAILY_REPLY_LIMIT` replies per user in 24 hours: NorthList is not a way to send
 * mail in bulk through its Google app. A repeat of the same reply (`replyId`) is never refused,
 * so it can still return the answer of its earlier send.
 */
async function assertUnderReplyLimit(userId: string, replyId: string): Promise<void> {
  const limit = mailDailyReplyLimit();
  const sent = await prisma.mailReply.count({
    where: { userId, id: { not: replyId }, createdAt: { gt: new Date(Date.now() - DAY_MS) } },
  });
  if (sent < limit) return;
  logWarn('mail_reply_limit_reached', { userId, limit });
  throw new AppError(
    429,
    'MAIL_DAILY_LIMIT',
    limit === 0
      ? 'Sending from NorthList is turned off. Send your reply from Gmail.'
      : `You sent ${limit} mails from NorthList in the last 24 hours. Send more from Gmail, or try again later.`,
    { limit },
  );
}

/**
 * The send call's request. A mail with files goes up as an upload: Gmail takes up to 35 MB that
 * way, and only a few MB as `raw`.
 */
const sendRequest = (
  threadId: string,
  mail: string,
  hasFiles: boolean,
): gmail_v1.Params$Resource$Users$Messages$Send =>
  hasFiles
    ? { userId: 'me', requestBody: { threadId }, media: { mimeType: 'message/rfc822', body: mail } }
    : {
        userId: 'me',
        requestBody: { raw: Buffer.from(mail, 'utf8').toString('base64url'), threadId },
      };

/** Sends the mail. Any failure without a clear "no" from Gmail may still have sent it. */
async function sendThroughGmail(
  userId: string,
  threadId: string,
  mail: string,
  hasFiles: boolean,
): Promise<string> {
  const budget = hasFiles ? FILES_SEND_BUDGET_MS : SEND_BUDGET_MS;
  const signal = AbortSignal.timeout(budget);
  // Files take longer to go up: the call itself gets the whole budget, not one Gmail call's.
  const options = hasFiles
    ? { ...gmailCallOptions(signal), timeout: budget }
    : gmailCallOptions(signal);
  try {
    const sent = await withGmail(
      userId,
      (gmail) => gmail.users.messages.send(sendRequest(threadId, mail, hasFiles), options),
      { signal },
    );
    if (!sent.data.id) throw unconfirmed();
    return sent.data.id;
  } catch (err) {
    if (err instanceof AppError) throw err;
    const status = googleStatus(err);
    const rateLimited = (err as { reason?: string }).reason === 'rate_limit';
    if (status !== undefined && status >= 400 && status < 500)
      throw await refusal(userId, status, rateLimited);
    throw unconfirmed();
  }
}

/**
 * Notes the sent reply at once, so the conversation shows "Replied" without waiting for a sync.
 * The mail is out already: if the note cannot be written, the user is still told it was sent, and
 * the next sync notes the reply as it notes replies written in Gmail itself.
 */
async function recordSent(userId: string, replyId: string, threadId: string, messageId: string) {
  const sentAt = new Date();
  try {
    const held = await prisma.email.findFirst({
      where: { userId, threadId },
      select: { id: true },
    });
    const [, recorded] = await prisma.$transaction([
      prisma.mailReply.update({
        where: replyKey(userId, replyId),
        data: { gmailMessageId: messageId, sentAt },
      }),
      // Only in conversations the app holds, as the sync does.
      ...(held
        ? [
            prisma.outgoingEmail.upsert({
              where: { userId_gmailMessageId: { userId, gmailMessageId: messageId } },
              create: { userId, gmailMessageId: messageId, threadId, sentAt },
              update: {},
            }),
          ]
        : []),
    ]);
    // The AI reads it once when the conversation has an open ask (`replyReading.ts`).
    if (recorded) await noteSentForReading(userId, recorded.id);
  } catch (err) {
    logError('mail_reply_not_recorded', { userId }, err);
  }
  return sentAt;
}

/**
 * What the reply says: a formatted reply's plain text and HTML, made here from its structure, or
 * the plain text an older page sends. Refused when empty or too long, before anything happens.
 */
export function replyContent(request: SendMailReplyRequest): { text: string; html: string | null } {
  let reply: { text: string; html: string | null } | null = null;
  if (request.doc) {
    const doc = safeDoc(request.doc);
    reply = { text: replyText(doc), html: replyHtml(doc) };
  } else if (request.text) reply = { text: request.text, html: null };
  if (!reply?.text.trim()) throw new AppError(400, 'BAD_REQUEST', 'Write your reply.');
  if (reply.text.length > MAIL_REPLY_TEXT_LIMIT)
    throw new AppError(400, 'BAD_REQUEST', 'This reply is too long to send from here.');
  return reply;
}

export async function sendMailReply(
  userId: string,
  threadId: string,
  request: SendMailReplyRequest,
): Promise<SendMailReplyResponse> {
  const reply = replyContent(request);
  const uploads = uploadedFiles(request.files);
  assertFilesFit(uploads.length + (request.sentFiles?.length ?? 0), filesSize(uploads));
  await assertMaySend(userId);
  await assertUnderReplyLimit(userId, request.replyId);
  const earlier = await claimReply(userId, threadId, request.replyId);
  if (earlier) return earlier;

  let mail: string;
  let files: MailFile[];
  try {
    const thread = await readGmail(userId, READ_BUDGET_MS, async (gmail, signal) => {
      const found = await gmail.users.threads.get(
        { userId: 'me', id: threadId, format: 'full' },
        gmailCallOptions(signal),
      );
      return found.data;
    });
    const answered = replyTarget(thread, await mailboxAddress(userId));
    if (!answered) throw noRecipient();
    const room = MAIL_FILES_SIZE_LIMIT - filesSize(uploads);
    files = [...uploads, ...(await sentFiles(userId, request.sentFiles, room))];
    assertFilesFit(files.length, filesSize(files));
    const built = buildReplyMail(reply.text, answered, request.toAll === true, {
      html: reply.html,
      files,
    });
    if (!built) throw noRecipient();
    mail = built;
  } catch (err) {
    // Nothing was sent yet, whatever went wrong.
    await releaseReply(userId, request.replyId);
    throw err;
  }

  let messageId: string;
  try {
    messageId = await sendThroughGmail(userId, threadId, mail, files.length > 0);
  } catch (err) {
    const notSent = err instanceof AppError && err.code !== 'MAIL_REPLY_UNCONFIRMED';
    if (notSent) await releaseReply(userId, request.replyId);
    logWarn('mail_reply_not_sent', {
      userId,
      outcome: err instanceof AppError ? err.code : 'UNEXPECTED',
    });
    throw err;
  }

  const sentAt = await recordSent(userId, request.replyId, threadId, messageId);
  logEvent('mail_reply_sent', { userId, files: files.length });
  return { id: messageId, threadId, sentAt: sentAt.toISOString() };
}
