/**
 * Files on a reply (owner, 11 Dec 2026): from the user's device, or a file the user sent before,
 * read again from that sent mail in Gmail. NorthList stores no file and keeps no list of them: an
 * uploaded file goes into the mail and is dropped, and "Your files" is read live from Gmail's Sent
 * folder each time. File names and contents are never logged; only counts are.
 */
import { gmail_v1 } from './google';
import {
  MAIL_FILE_COUNT_LIMIT,
  MAIL_FILE_NAME_LIMIT,
  MAIL_FILES_SIZE_LIMIT,
  mailFileType,
  type ListSentFilesResponse,
  type MailFileUpload,
  type SentFile,
  type SentFileRef,
} from '../contracts';
import { AppError } from '../errors';
import { gmailCallOptions } from './googleTransport';
import {
  messageDate,
  readGmail,
  readMailAttachment,
  readParts,
  type MailFileData,
} from './mailbox';

/** A file ready to go into a mail. */
export interface MailFile {
  filename: string;
  mimeType: string;
  data: Buffer;
}

/**
 * The largest reply request: the files as base64 (a third larger than the files themselves) and
 * room for the text.
 */
export const MAIL_REPLY_BODY_LIMIT = Math.ceil((MAIL_FILES_SIZE_LIMIT * 4) / 3) + 1024 * 1024;

/** How many of the newest sent mails with files are read, and how many files are offered. */
const SENT_MAILS_READ = 20;
const SENT_FILES_SHOWN = 10;
const READ_BUDGET_MS = 20_000;
/** Gmail refuses too many reads at the same time for one user. */
const READS_AT_ONCE = 5;

/**
 * "Your files" offers documents only. Pictures on sent mail are most often a signature's logo,
 * not a file the user would send again.
 */
const OFFERED_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.oasis.opendocument.text',
  'application/rtf',
  'text/plain',
]);

/** Opened in a browser tab rather than downloaded, when it is on the user's own sent mail. */
const VIEWABLE_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg']);

const notAllowed = () =>
  new AppError(
    400,
    'MAIL_FILE_NOT_ALLOWED',
    'This file cannot be sent from here. Send PDF, Word, text or picture files.',
  );

const tooLarge = () =>
  new AppError(
    413,
    'MAIL_FILES_TOO_LARGE',
    'These files are larger than 10 MB together. Send fewer or smaller files.',
  );

const gone = () =>
  new AppError(
    404,
    'MAIL_FILE_GONE',
    'A file you picked is no longer in your Gmail. Remove it and try again.',
  );

/** A file name as it goes in the mail: one line, no folder, no quotes or control characters. */
export function cleanFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  return (
    base
      .replace(/[\p{Cc}"]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      // The end holds the type, so a long name loses its start.
      .slice(-MAIL_FILE_NAME_LIMIT)
  );
}

/** Files from the user's device. Refused when a name's ending is not a type a reply may carry. */
export function uploadedFiles(files: MailFileUpload[] = []): MailFile[] {
  return files.map((file) => {
    const filename = cleanFileName(file.name);
    const mimeType = mailFileType(filename);
    if (!mimeType) throw notAllowed();
    return { filename, mimeType, data: Buffer.from(file.data, 'base64') };
  });
}

/** At most five files and 10 MB together on one reply. */
export function assertFilesFit(count: number, size: number): void {
  if (count > MAIL_FILE_COUNT_LIMIT)
    throw new AppError(
      400,
      'MAIL_FILES_TOO_MANY',
      `Attach at most ${MAIL_FILE_COUNT_LIMIT} files to one reply.`,
    );
  if (size > MAIL_FILES_SIZE_LIMIT) throw tooLarge();
}

export const filesSize = (files: MailFile[]) =>
  files.reduce((sum, file) => sum + file.data.length, 0);

/**
 * Files the user sent before, read again from their sent mail in Gmail, one after another. Only a
 * file on the user's own sent mail, of a type a reply may carry; the same file once. `room` is the
 * size still free: a file larger than what is left is refused before it is downloaded.
 */
export async function sentFiles(
  userId: string,
  refs: SentFileRef[] = [],
  room = MAIL_FILES_SIZE_LIMIT,
): Promise<MailFile[]> {
  const files: MailFile[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = `${ref.messageId}/${ref.partId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let file: MailFileData;
    try {
      file = await readMailAttachment(userId, ref.messageId, ref.partId, room);
    } catch (err) {
      if (err instanceof AppError && err.status === 404) throw gone();
      if (err instanceof AppError && err.status === 413) throw tooLarge();
      throw err;
    }
    const mimeType = mailFileType(file.filename);
    if (!file.sent || !mimeType) throw notAllowed();
    room -= file.data.length;
    files.push({ filename: cleanFileName(file.filename), mimeType, data: file.data });
  }
  return files;
}

/** The type to show a file as in a browser tab, or null when it must be downloaded. */
export function viewableType(file: MailFileData): string | null {
  const type = mailFileType(file.filename);
  return file.sent && type && VIEWABLE_TYPES.has(type) ? type : null;
}

async function newestSentMailsWithFiles(userId: string): Promise<gmail_v1.Schema$Message[]> {
  return readGmail(userId, READ_BUDGET_MS, async (gmail, signal) => {
    const list = await gmail.users.messages.list(
      { userId: 'me', labelIds: ['SENT'], q: 'has:attachment', maxResults: SENT_MAILS_READ },
      gmailCallOptions(signal),
    );
    const ids = (list.data.messages ?? []).flatMap((message) => message.id ?? []);
    const found: gmail_v1.Schema$Message[] = [];
    for (let start = 0; start < ids.length; start += READS_AT_ONCE) {
      const read = await Promise.all(
        ids
          .slice(start, start + READS_AT_ONCE)
          .map((id) =>
            gmail.users.messages.get(
              { userId: 'me', id, format: 'full' },
              gmailCallOptions(signal),
            ),
          ),
      );
      found.push(...read.map((answer) => answer.data));
    }
    return found;
  });
}

/**
 * "Your files": the documents on the user's newest sent mail, newest first, one entry per file
 * name, each small enough to send again.
 */
export async function listSentFiles(userId: string): Promise<ListSentFilesResponse> {
  const seen = new Set<string>();
  const files: SentFile[] = [];
  for (const message of await newestSentMailsWithFiles(userId)) {
    if (!message.id) continue;
    for (const file of readParts(message.payload).attachments) {
      const type = mailFileType(file.filename);
      const name = file.filename.toLowerCase();
      if (!type || !OFFERED_TYPES.has(type) || file.size > MAIL_FILES_SIZE_LIMIT) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      files.push({
        messageId: message.id,
        partId: file.partId,
        filename: file.filename,
        mimeType: type,
        size: file.size,
        sentAt: messageDate(message),
      });
    }
  }
  return { files: files.slice(0, SENT_FILES_SHOWN) };
}
