/**
 * The user's Gmail read live: nothing in these shapes is stored by Career Companion. Message
 * text is fetched from Gmail when the user opens a thread and is never kept or logged. The text
 * of a reply the user sends from here goes to Gmail and is not kept or logged either.
 */
import { z } from 'zod';
import { DraftDocSchema, MAIL_FILE_COUNT_LIMIT, MAIL_FILE_NAME_LIMIT } from './conversation';

const IsoDateTime = z.iso.datetime({ offset: true });

/**
 * The addresses of a To or Cc header, each as written. Cut at the commas between addresses, not
 * at a comma inside a quoted name.
 */
export const splitMailAddresses = (header: string): string[] =>
  header
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((address) => address.trim())
    .filter(Boolean);

/** The mail address of `Name <address>` or of a bare address, in lower case. */
export const mailAddressOf = (entry: string): string =>
  (/<([^<>]+)>\s*$/.exec(entry)?.[1] ?? entry).trim().toLowerCase();

/**
 * What every address of one mailbox has in common. A `+tag` never names another mailbox, and
 * Gmail also ignores dots before the @: `a.lex+jobs@gmail.com` is the mailbox `alex@gmail.com`.
 */
export function mailboxKey(entry: string): string {
  const [local = '', domain = ''] = mailAddressOf(entry).split('@');
  const name = local.split('+')[0];
  return `${domain === 'gmail.com' ? name.replace(/\./g, '') : name}@${domain}`;
}

export const MailboxThreadSchema = z.object({
  threadId: z.string(),
  subject: z.string().nullable(),
  /** Sender of the newest message. */
  from: z.string().nullable(),
  date: IsoDateTime.nullable(),
  snippet: z.string(),
  messageCount: z.number().int().nonnegative(),
  unread: z.boolean(),
  /** Set when this thread is one of the user's job-mail conversations. */
  conversationKey: z.string().nullable(),
});
export type MailboxThread = z.infer<typeof MailboxThreadSchema>;

/** Gmail pages by token, not by offset: `nextPageToken` is null on the last page. */
export const ListMailboxThreadsResponseSchema = z.object({
  items: z.array(MailboxThreadSchema),
  nextPageToken: z.string().nullable(),
});
export type ListMailboxThreadsResponse = z.infer<typeof ListMailboxThreadsResponseSchema>;

export const MailboxQuerySchema = z.object({ pageToken: z.string().min(1).max(500).optional() });

/** `?view=1`: open the user's own PDF or picture in the browser tab instead of downloading it. */
export const AttachmentQuerySchema = z.object({
  view: z
    .literal('1')
    .optional()
    .transform((value) => value === '1'),
});

export const MailAttachmentSchema = z.object({
  /** Position of the attachment inside the message; stable for one message. */
  partId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
});
export type MailAttachment = z.infer<typeof MailAttachmentSchema>;

export const MailMessageSchema = z.object({
  id: z.string(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  cc: z.string().nullable(),
  date: IsoDateTime.nullable(),
  subject: z.string().nullable(),
  /** Gmail label names, ready to show. */
  labels: z.array(z.string()),
  sentByUser: z.boolean(),
  text: z.string().nullable(),
  /** The sender's HTML as Gmail holds it. Show it only inside a sandboxed frame. */
  html: z.string().nullable(),
  /** True when the text or HTML was cut at the size limit. */
  truncated: z.boolean(),
  attachments: z.array(MailAttachmentSchema),
});
export type MailMessage = z.infer<typeof MailMessageSchema>;

export const MailThreadSchema = z.object({
  threadId: z.string(),
  subject: z.string().nullable(),
  /** Oldest first, the user's own messages included. */
  messages: z.array(MailMessageSchema),
  /**
   * Who a reply sent from the app goes to: the newest mail from someone else, its Reply-To when
   * it has one. Null when nobody else wrote in this thread, so there is nothing to reply to.
   */
  replyTo: z.string().nullable(),
  /**
   * The other people on that mail: its To and Cc addresses, without the user and without
   * `replyTo`. A reply to all also goes to them. Empty when nobody else is on the mail.
   */
  replyCc: z.array(z.string()).default([]),
  /**
   * False when a reply to `replyTo` would reach nobody (owner, 26 Nov 2026): a no-reply address,
   * an applicant-tracking system's own address, or an address whose mail said that nobody reads
   * a reply. The page then offers no reply box. True when `replyTo` is null.
   */
  canReply: z.boolean().default(true),
  /**
   * How many of the user's own replies in this thread this read noted for the first time (owner,
   * 14 Dec 2026): replies written in Gmail itself, in a job conversation, that no sync had noted
   * yet. Above 0, the conversation may have left Needs action, so the page reads the app's data
   * again. 0 from an older server.
   */
  repliesNoted: z.number().int().nonnegative().default(0),
});
export type MailThread = z.infer<typeof MailThreadSchema>;

/** Gmail IDs are short URL-safe tokens. */
export const MailIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const MailPartIdSchema = z.string().regex(/^[0-9]+(\.[0-9]+){0,9}$/);

// ─── Files a reply carries (owner, 11 Dec 2026) ─────────────────────────────

/**
 * The files a reply may carry, by the name's ending: documents such as a CV, and pictures. The
 * type sent to Gmail comes from here, never from the browser. Other files (programs, archives,
 * web pages) are refused.
 */
export const MAIL_FILE_TYPES: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  rtf: 'application/rtf',
  txt: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
};

/** The type of a file a reply may carry, from its name's ending; null for any other file. */
export function mailFileType(filename: string): string | null {
  const ending = /\.([A-Za-z0-9]{1,5})$/.exec(filename.trim())?.[1].toLowerCase();
  return (ending && MAIL_FILE_TYPES[ending]) ?? null;
}

/**
 * All files of one reply together, in bytes. Gmail takes 25 MB, but the API runs on a small
 * server with a monthly data allowance, and a CV is far smaller (owner, 11 Dec 2026).
 */
export const MAIL_FILES_SIZE_LIMIT = 10 * 1024 * 1024;

/** A file from the user's device, sent as base64 with the reply. It is never stored. */
export const MailFileUploadSchema = z.strictObject({
  name: z.string().trim().min(1).max(MAIL_FILE_NAME_LIMIT),
  data: z.base64().min(1),
});
export type MailFileUpload = z.infer<typeof MailFileUploadSchema>;

/** A file the user sent before, attached again: it is read from that sent mail in Gmail. */
export const SentFileRefSchema = z.strictObject({
  messageId: MailIdSchema,
  partId: MailPartIdSchema,
});
export type SentFileRef = z.infer<typeof SentFileRefSchema>;

// ─── GET /api/mailbox/sent-files ────────────────────────────────────────────

/**
 * A file the user sent: read live from Gmail's Sent folder, newest first, one entry per file
 * name. NorthList keeps no list of its own (owner, 11 Dec 2026).
 */
export const SentFileSchema = z.object({
  messageId: z.string(),
  partId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  sentAt: IsoDateTime.nullable(),
});
export type SentFile = z.infer<typeof SentFileSchema>;

export const ListSentFilesResponseSchema = z.object({ files: z.array(SentFileSchema) });
export type ListSentFilesResponse = z.infer<typeof ListSentFilesResponseSchema>;

// ─── POST /api/mailbox/threads/:threadId/replies ────────────────────────────

/**
 * The most a reply's plain text may hold. Far above any written reply; a longer reply is refused,
 * not cut.
 */
export const MAIL_REPLY_TEXT_LIMIT = 20_000;

/**
 * A reply: `doc` from the rich text editor (owner, 25 Oct 2026), or `text` alone from an older
 * page. With `doc` the server writes the mail's plain text and HTML itself, and `text` is not
 * used. A request with neither, or with an empty reply, is refused.
 */
export const SendMailReplyRequestSchema = z.strictObject({
  /** Made by the page for this one reply. The same ID never sends a second mail. */
  replyId: z.uuid(),
  text: z.string().trim().min(1).max(MAIL_REPLY_TEXT_LIMIT).optional(),
  /**
   * The reply with its formatting: the same structure as an AI draft's `doc`. A link that is not
   * https://, http:// or mailto: is sent as plain words.
   */
  doc: DraftDocSchema.optional(),
  /**
   * True: the reply also goes to the other people on the answered mail (`replyCc`). Left out or
   * false: only to the person who wrote. The request never names an address.
   */
  toAll: z.boolean().optional(),
  /** Files from the user's device. Together with `sentFiles`, at most five and 10 MB. */
  files: z.array(MailFileUploadSchema).max(MAIL_FILE_COUNT_LIMIT).optional(),
  /** Files the user sent before (`GET /api/mailbox/sent-files`), attached again. */
  sentFiles: z.array(SentFileRefSchema).max(MAIL_FILE_COUNT_LIMIT).optional(),
});
export type SendMailReplyRequest = z.infer<typeof SendMailReplyRequestSchema>;

export const SendMailReplyResponseSchema = z.object({
  /** Gmail's ID of the sent message. */
  id: z.string(),
  threadId: z.string(),
  sentAt: IsoDateTime,
});
export type SendMailReplyResponse = z.infer<typeof SendMailReplyResponseSchema>;
