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

  it('counts a file picked twice once, and refuses one that does not fit before reading it', async () => {
    const first = await receive();
    const six = Buffer.alloc(6 * 1024 * 1024, 3);
    const earlier = await reply(first.threadId, {
      files: [{ name: 'Portfolio.pdf', data: b64(six) }],
    });
    const ref = { messageId: earlier.body.id, partId: '1' };
    const second = await receive();
    expect((await reply(second.threadId, { sentFiles: [ref, ref] })).status).toBe(200);
    expect((await mailThread(second.threadId)).messages[1].attachments).toHaveLength(1);

    const third = await receive();
    const before = await sentCount();
    const res = await reply(third.threadId, {
      files: [{ name: 'CV.pdf', data: b64(Buffer.alloc(5 * 1024 * 1024, 1)) }],
      sentFiles: [ref],
    });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('MAIL_FILES_TOO_LARGE');
    expect(await sentCount()).toBe(before);
  });

  it('reads a large reply only after sign-in; every other route keeps the small limit', async () => {
    const mail = await receive();
    const big = {
      replyId: randomUUID(),
      text: 'x',
      files: [{ name: 'a.pdf', data: b64(Buffer.alloc(2 * 1024 * 1024)) }],
    };
    // A browser's own fetch: the server answers before the body is read, and the browser gets it.
    const server = app.listen(0);
    try {
      const { port } = server.address() as { port: number };
      const anonymous = await fetch(
        `http://127.0.0.1:${port}/api/mailbox/threads/${mail.threadId}/replies`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(big),
        },
      );
      expect(anonymous.status).toBe(401);
    } finally {
      server.close();
    }
    expect(await sentCount()).toBe(0);
    const elsewhere = await request(app)
      .post('/api/sandbox/messages')
      .set(as)
      .send({ from: PRIYA, subject: 'Big', body: 'x'.repeat(2 * 1024 * 1024) });
    expect(elsewhere.status).toBe(413);
    expect(elsewhere.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('refuses a file that is not there any more, and sends nothing', async () => {
    const first = await receive();
    const earlier = await reply(first.threadId, {
      files: [{ name: 'Alex CV.pdf', data: b64(CV) }],
    });
    const second = await receive();
    for (const ref of [
      { messageId: earlier.body.id, partId: '9' },
      { messageId: 'abc123', partId: '1' },
    ]) {
      const res = await reply(second.threadId, { sentFiles: [ref] });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('MAIL_FILE_GONE');
    }
    expect(await sentCount()).toBe(1);
  });
});

describe('opening a file', () => {
  it("opens the user's own PDF in a tab, and downloads any other file", async () => {
    const mail = await receive();
    const sent = await reply(mail.threadId, {
      files: [
        { name: 'Alex CV.pdf', data: b64(CV) },
        { name: 'Cover letter.docx', data: b64(LETTER) },
      ],
    });
    const opened = await download(sent.body.id, '1', '?view=1');
    expect(opened.headers['content-type']).toBe('application/pdf');
    expect(opened.headers['content-disposition']).toBe('inline; filename="Alex CV.pdf"');
    expect(opened.headers['x-content-type-options']).toBe('nosniff');
    expect((opened.body as Buffer).equals(CV)).toBe(true);

    for (const [partId, query] of [
      ['1', ''],
      ['2', '?view=1'],
    ]) {
      const saved = await download(sent.body.id, partId, query);
      expect(saved.headers['content-type']).toBe('application/octet-stream');
      expect(saved.headers['content-disposition']).toMatch(/^attachment; filename=/);
    }
    expect((await download(sent.body.id, '1', '?view=yes')).status).toBe(400);
  });

  it('never opens a file from a sender in a tab', () => {
    const pdf = { filename: 'Offer.pdf', mimeType: 'application/pdf', data: CV };
    expect(viewableType({ ...pdf, sent: true })).toBe('application/pdf');
    expect(viewableType({ ...pdf, sent: false })).toBeNull();
    expect(viewableType({ ...pdf, filename: 'page.html', sent: true })).toBeNull();
    expect(viewableType({ ...pdf, filename: 'Photo.JPG', sent: true })).toBe('image/jpeg');
  });
});

describe('file names', () => {
  it('keep one line without a folder, quotes or control characters, and keep their ending', () => {
    expect(cleanFileName('C:\\Users\\alex\\CV.pdf')).toBe('CV.pdf');
    expect(cleanFileName('/home/alex/"my"\r\nCV.pdf')).toBe('my CV.pdf');
    expect(cleanFileName(`${'x'.repeat(300)}.pdf`)).toMatch(/^x{196}\.pdf$/);
  });
});
