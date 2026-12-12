/**
 * Files on a reply (owner, 11 Dec 2026), in dev mode: files from the device go into the mail,
 * "Your files" is read from the Sent folder, and a file sent before is attached again from Gmail.
 * The same code as prod, with the sandbox mailbox standing in for Gmail.
 */
import { randomUUID } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const google = vi.hoisted(() => ({ built: vi.fn() }));
vi.mock('../services/google', () => {
  const refuse = () => {
    google.built();
    throw new Error('A Google client was built');
  };
  return {
    google: {
      auth: {
        OAuth2: class {
          constructor() {
            refuse();
          }
        },
      },
      gmail: refuse,
    },
  };
});
vi.mock('../services/enqueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/enqueue')>()),
  enqueueEmailProcessingJob: vi.fn(async () => 'email-job'),
  enqueueRelevanceTriage: vi.fn(async () => 'triage-job'),
  enqueueNotificationJob: vi.fn(),
}));

import { app } from '../index';
import { ListSentFilesResponseSchema, MailThreadSchema } from '../contracts';
import { prisma } from '../db/prisma';
import { cleanFileName, viewableType } from '../services/mailFiles';

const OWNER = 'owner@mail-files.test';
const PRIYA = 'Priya Raman <priya.raman@northwind.example>';
const CV = Buffer.from('%PDF-1.7 FILESENTINEL made-up CV of Alex Tester');
const LETTER = Buffer.from('PK made-up cover letter');
let owner: string;

const as = { 'X-Development-User': OWNER };
const b64 = (data: Buffer) => data.toString('base64');
const receive = async () =>
  (
    await request(app)
      .post('/api/sandbox/messages')
      .set(as)
      .send({ from: PRIYA, subject: 'Your application', body: 'Could you send your CV?' })
  ).body as { id: string; threadId: string };
const reply = (threadId: string, more: object) =>
  request(app)
    .post(`/api/mailbox/threads/${threadId}/replies`)
    .set(as)
    .send({ replyId: randomUUID(), text: 'My CV is attached.', ...more });
const mailThread = async (threadId: string) =>
  MailThreadSchema.parse((await request(app).get(`/api/mailbox/threads/${threadId}`).set(as)).body);
const sentFiles = async () =>
  ListSentFilesResponseSchema.parse(
    (await request(app).get('/api/mailbox/sent-files').set(as)).body,
  ).files;
const download = (messageId: string, partId: string, query = '') =>
  request(app)
    .get(`/api/mailbox/messages/${messageId}/attachments/${partId}${query}`)
    .set(as)
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });
const sentCount = () =>
  prisma.sandboxMessage.count({ where: { userId: owner, labelIds: { has: 'SENT' } } });

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: OWNER } });
  owner = (await prisma.user.create({ data: { email: OWNER, name: 'Alex Tester' } })).id;
});
beforeEach(async () => {
  vi.stubEnv('ENABLE_DEV_AUTH', 'true');
  vi.stubEnv('APP_MODE', 'dev');
  await prisma.sandboxMessage.deleteMany({ where: { userId: owner } });
  await prisma.mailReply.deleteMany({ where: { userId: owner } });
  await prisma.gmailConnection.deleteMany({ where: { userId: owner } });
  google.built.mockClear();
  await request(app).get('/api/gmail/connect').set(as);
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: owner } });
});

describe('files from the device', () => {
  it('go into the sent mail, in order, and the conversation shows them on it', async () => {
    const mail = await receive();
    const res = await reply(mail.threadId, {
      files: [
        { name: 'Alex CV.pdf', data: b64(CV) },
        { name: 'C:\\Users\\alex\\Cover letter – Northwind.docx', data: b64(LETTER) },
      ],
    });
    expect(res.status).toBe(200);
    const sent = (await mailThread(mail.threadId)).messages[1];
    expect(sent.id).toBe(res.body.id);
    expect(sent.text?.startsWith('My CV is attached.')).toBe(true);
    expect(sent.attachments).toEqual([
      { partId: '1', filename: 'Alex CV.pdf', mimeType: 'application/pdf', size: CV.length },
      {
        partId: '2',
        filename: 'Cover letter – Northwind.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: LETTER.length,
      },
    ]);
    const file = await download(sent.id, '1');
    expect(file.status).toBe(200);
    expect((file.body as Buffer).equals(CV)).toBe(true);
    expect(google.built).not.toHaveBeenCalled();
  });

  it('takes a reply of almost 10 MB of files in one request', async () => {
    const mail = await receive();
    const big = Buffer.alloc(9 * 1024 * 1024, 7);
    const res = await reply(mail.threadId, { files: [{ name: 'Portfolio.pdf', data: b64(big) }] });
    expect(res.status).toBe(200);
    expect((await mailThread(mail.threadId)).messages[1].attachments[0].size).toBe(big.length);
  });

  it('refuses another type, more than five files and more than 10 MB, before anything is sent', async () => {
    const mail = await receive();
    const refused = [
      [{ files: [{ name: 'setup.exe', data: b64(CV) }] }, 400, 'MAIL_FILE_NOT_ALLOWED'],
      [{ files: [{ name: 'page.html', data: b64(CV) }] }, 400, 'MAIL_FILE_NOT_ALLOWED'],
      [{ files: [{ name: 'no-ending', data: b64(CV) }] }, 400, 'MAIL_FILE_NOT_ALLOWED'],
      [
        { files: Array.from({ length: 6 }, (_, i) => ({ name: `${i}.pdf`, data: b64(CV) })) },
        400,
        undefined,
      ],
      [
        {
          files: [{ name: 'CV.pdf', data: b64(CV) }],
          sentFiles: Array.from({ length: 5 }, () => ({ messageId: mail.id, partId: '1' })),
        },
        400,
        'MAIL_FILES_TOO_MANY',
      ],
      [
        {
          files: [
            { name: 'a.pdf', data: b64(Buffer.alloc(6 * 1024 * 1024)) },
            { name: 'b.pdf', data: b64(Buffer.alloc(4.5 * 1024 * 1024)) },
          ],
        },
        413,
        'MAIL_FILES_TOO_LARGE',
      ],
      // Far over: the request itself is refused before it is read.
      [{ files: [{ name: 'a.pdf', data: b64(Buffer.alloc(12 * 1024 * 1024)) }] }, 413, undefined],
      [{ files: [{ name: 'CV.pdf', data: 'not base64!' }] }, 400, undefined],
    ] as const;
    for (const [body, status, code] of refused) {
      const res = await reply(mail.threadId, body);
      expect(res.status).toBe(status);
      if (code) expect(res.body.error.code).toBe(code);
    }
    expect(await sentCount()).toBe(0);
    expect(await prisma.mailReply.count({ where: { userId: owner } })).toBe(0);
  });

  it('keeps file names and contents out of every log line and table but the mailbox', async () => {
    const logs = vi.spyOn(console, 'log');
    const mail = await receive();
    await reply(mail.threadId, { files: [{ name: 'FILESENTINEL CV.pdf', data: b64(CV) }] });
    expect(logs.mock.calls.flat().join('\n')).not.toContain('FILESENTINEL');
    logs.mockRestore();
    const claim = await prisma.mailReply.findFirstOrThrow({ where: { userId: owner } });
    expect(JSON.stringify(claim)).not.toContain('FILESENTINEL');
  });
});

describe('"Your files": what the user sent before, read from Gmail', () => {
  it('lists the documents on sent mail, newest first, one per name, and no pictures', async () => {
    const first = await receive();
    await reply(first.threadId, {
      files: [
        { name: 'Alex CV.pdf', data: b64(Buffer.from('old CV')) },
        { name: 'logo.png', data: b64(Buffer.from('png')) },
      ],
    });
    const second = await receive();
    const newer = await reply(second.threadId, {
      files: [
        { name: 'alex cv.PDF', data: b64(CV) },
        { name: 'Cover letter.docx', data: b64(LETTER) },
      ],
    });
    const files = await sentFiles();
    expect(files.map((file) => [file.filename, file.messageId, file.partId])).toEqual([
      ['alex cv.PDF', newer.body.id, '1'],
      ['Cover letter.docx', newer.body.id, '2'],
    ]);
    expect(files[0]).toMatchObject({ mimeType: 'application/pdf', size: CV.length });
    expect(files[0].sentAt).not.toBeNull();
  });

  it('is empty when nothing with a file was sent', async () => {
    const mail = await receive();
    await reply(mail.threadId, {});
    expect(await sentFiles()).toEqual([]);
  });

  it('attaches a file sent before again, read from that sent mail', async () => {
    const first = await receive();
    const earlier = await reply(first.threadId, {
      files: [{ name: 'Alex CV.pdf', data: b64(CV) }],
    });
    const second = await receive();
    const res = await reply(second.threadId, {
      sentFiles: [{ messageId: earlier.body.id, partId: '1' }],
    });
    expect(res.status).toBe(200);
    const again = (await mailThread(second.threadId)).messages[1];
    expect(again.attachments.map((file) => file.filename)).toEqual(['Alex CV.pdf']);
    expect(((await download(again.id, '1')).body as Buffer).equals(CV)).toBe(true);
  });