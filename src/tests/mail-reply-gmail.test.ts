/**
 * A reply sent from the mail details page, in prod mode: through the real `withGmail`, against a
 * faked Google client. Covers the permission, what is handed to Gmail, and that a reply is never
 * sent twice whatever Gmail answers.
 */
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const mocks = vi.hoisted(() => ({
  threadsGet: vi.fn(),
  labelsList: vi.fn(),
  send: vi.fn(),
  credentials: {} as { access_token?: string; refresh_token?: string },
}));
vi.mock('../services/google', () => ({
  google: {
    auth: {
      OAuth2: class {
        get credentials() {
          return mocks.credentials;
        }
        setCredentials(credentials: typeof mocks.credentials) {
          mocks.credentials = { ...credentials };
        }
      },
    },
    gmail: () => ({
      users: {
        threads: { get: mocks.threadsGet },
        labels: { list: mocks.labelsList },
        messages: { send: mocks.send },
      },
    }),
  },
}));

import { app } from '../index';
import { MailThreadSchema, mailboxKey } from '../contracts';
import { prisma } from '../db/prisma';
import { buildReplyMail, copyHeader, recipientHeader, replySubject } from '../services/mailReply';
import { replyTarget } from '../services/mailbox';
import { fromRawMail } from '../services/sandbox/message';
import { encryptToken } from '../utils/gmailTokenEncryption';

const OWNER = 'owner@mail-reply-gmail.test';
const THREAD = '18c2f0a1b2c3d4e5';
const TEXT = 'REPLYSENTINEL Thursday at 3 pm works for me.';
let owner: string;

const as = { 'X-Development-User': OWNER };
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
const headers = (values: Record<string, string>) =>
  Object.entries(values).map(([name, value]) => ({ name, value }));
const message = (
  id: string,
  labelIds: string[],
  values: Record<string, string>,
  text: string | null = 'Please send dates.',
) => ({
  id,
  threadId: THREAD,
  labelIds,
  internalDate: String(Date.UTC(2026, 9, 12, 10, 2)),
  payload: {
    mimeType: 'multipart/alternative',
    headers: headers(values),
    parts:
      text === null ? [] : [{ partId: '0', mimeType: 'text/plain', body: { data: b64(text) } }],
  },
});
const FROM_RECRUITER = {
  From: 'Priya Raman <priya@northwind.example>',
  To: OWNER,
  Subject: 'Interview: first round',
  'Message-ID': '<m1@northwind.example>',
};
const recruiterMail = message('m1', ['INBOX'], FROM_RECRUITER);
const DANIEL = 'Daniel Okafor <daniel@northwind.example>';
const LENA = '"Fischer, Lena" <lena@northwind.example>';
/** The recruiter's mail with two more people on it: one beside the user in To, one in Cc. */
const mailToSeveral = message('m1', ['INBOX'], {
  ...FROM_RECRUITER,
  To: `${OWNER}, ${DANIEL}`,
  Cc: LENA,
});
const thread = (...messages: object[]) => ({ id: THREAD, messages });
/** A failure shaped like Google's own client's. */
const googleError = (status: number, reason?: string) =>
  Object.assign(new Error(`Google says ${status} REPLYSENTINEL`), {
    response: { status, data: { error: { errors: reason ? [{ reason }] : [] } } },
  });

const connect = (canSend: boolean) =>
  prisma.gmailConnection.create({
    data: {
      userId: owner,
      gmailEmail: OWNER,
      status: 'CONNECTED',
      canSend,
      accessToken: encryptToken('access'),
      refreshToken: encryptToken('refresh'),
    },
  });
const reply = (replyId = randomUUID(), text = TEXT, more: object = {}) =>
  request(app)
    .post(`/api/mailbox/threads/${THREAD}/replies`)
    .set(as)
    .send({ replyId, text, ...more });
const connection = () => prisma.gmailConnection.findUniqueOrThrow({ where: { userId: owner } });
const claims = () => prisma.mailReply.findMany({ where: { userId: owner } });
/** The mail handed to Gmail's send call, read back. */
const handedToGmail = () => {
  const { requestBody } = mocks.send.mock.calls[0][0] as {
    requestBody: { raw: string; threadId: string };
  };
  return {
    threadId: requestBody.threadId,
    text: Buffer.from(requestBody.raw, 'base64url').toString('utf8'),
    mail: fromRawMail(requestBody.raw),
  };
};

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: OWNER } });
  owner = (await prisma.user.create({ data: { email: OWNER } })).id;
});
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.credentials = {};
  await prisma.mailReply.deleteMany({ where: { userId: owner } });
  await prisma.outgoingEmail.deleteMany({ where: { userId: owner } });
  await prisma.email.deleteMany({ where: { userId: owner } });
  await prisma.gmailConnection.deleteMany({ where: { userId: owner } });
  mocks.threadsGet.mockResolvedValue({ data: thread(recruiterMail) });
  mocks.labelsList.mockResolvedValue({ data: { labels: [] } });
  mocks.send.mockResolvedValue({ data: { id: 'sent-1', threadId: THREAD, labelIds: ['SENT'] } });
});
afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: owner } });
});

describe('who a reply goes to', () => {
  it('answers the newest mail from someone else, never the user’s own mail or a draft', () => {
    const target = replyTarget(
      thread(
        recruiterMail,
        message('m2', ['SENT'], { From: OWNER, To: 'priya@northwind.example' }),
        message('m3', ['INBOX'], {
          From: 'Dana Lee <dana@northwind.example>',
          Subject: 'Re: Interview: first round',
          'Message-ID': '<m3@northwind.example>',
          References: '<m1@northwind.example> <m2@mail.gmail.com>',
        }),
        message('m4', ['SENT'], { From: OWNER }),
        message('m5', ['DRAFT'], { From: 'draft@nowhere.example' }),
      ),
      OWNER,
    );
    expect(target).toMatchObject({
      to: 'Dana Lee <dana@northwind.example>',
      messageId: '<m3@northwind.example>',
      references: '<m1@northwind.example> <m2@mail.gmail.com>',
    });
  });

  it('uses Reply-To when the mail has one', () => {
    const target = replyTarget(
      thread(
        message('m1', ['INBOX'], {
          ...FROM_RECRUITER,
          From: 'Northwind Careers <no-reply@ats.example>',
          'Reply-To': 'priya@northwind.example',
        }),
      ),
      OWNER,
    );
    expect(target?.to).toBe('priya@northwind.example');
  });

  it('names everyone else on the answered mail, once each, without the user and the sender', () => {
    const target = replyTarget(
      thread(
        message('m1', ['INBOX'], {
          ...FROM_RECRUITER,
          To: `Alex Example <${OWNER.toUpperCase()}>, ${DANIEL}`,
          Cc: `${LENA}, DANIEL@northwind.example, priya@northwind.example, undisclosed-recipients:;`,
        }),
      ),
      OWNER,
    );
    expect(target?.to).toBe('Priya Raman <priya@northwind.example>');
    expect(target?.cc).toEqual([DANIEL, LENA]);
  });

  it('knows the user’s own mailbox under a +tag, and a Gmail mailbox with other dots', () => {
    expect(mailboxKey('Alex <A.Lex+Jobs@Gmail.com>')).toBe(mailboxKey('alex@gmail.com'));
    expect(mailboxKey('a.lex@northwind.example')).not.toBe(mailboxKey('alex@northwind.example'));
    const to = (line: string, own: string) =>
      replyTarget(thread(message('m1', ['INBOX'], { ...FROM_RECRUITER, To: line })), own)?.cc;
    expect(to(`owner+jobs@mail-reply-gmail.test, ${DANIEL}`, OWNER)).toEqual([DANIEL]);
    expect(to(`al.ex+x@gmail.com, ${DANIEL}`, 'alex@gmail.com')).toEqual([DANIEL]);
  });

  it('has nobody else when the mail went to the user alone, and looks only at the answered mail', () => {
    expect(replyTarget(thread(recruiterMail), OWNER)?.cc).toEqual([]);
    const later = message('m2', ['INBOX'], { ...FROM_RECRUITER, 'Message-ID': '<m2@n.example>' });
    expect(replyTarget(thread(mailToSeveral, later), OWNER)?.cc).toEqual([]);
  });

  it('has nobody to reply to when only the user wrote, or the sender has no address', () => {
    expect(replyTarget(thread(message('m1', ['SENT'], { From: OWNER })), OWNER)).toBeNull();
    expect(
      replyTarget(thread(message('m1', ['INBOX'], { From: 'undisclosed' })), OWNER),
    ).toBeNull();
    expect(replyTarget(thread(), OWNER)).toBeNull();
  });
});

describe('the mail the app builds', () => {
  const target = replyTarget(thread(recruiterMail), OWNER)!;

  it('is a plain-text mail in the same thread, with the answered mail quoted', () => {
    const mail = buildReplyMail('Thursday works.\nAlex', target)!;
    const [head, body] = mail.split('\r\n\r\n');
    expect(head.split('\r\n')).toEqual([
      'To: Priya Raman <priya@northwind.example>',
      'Subject: Re: Interview: first round',
      'In-Reply-To: <m1@northwind.example>',
      'References: <m1@northwind.example>',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
    ]);
    expect(body.split('\r\n').every((line) => line.length <= 76)).toBe(true);
    expect(Buffer.from(body, 'base64').toString('utf8')).toBe(
      'Thursday works.\nAlex\n\nOn Mon, 12 Oct 2026 10:02:00 GMT, Priya Raman <priya@northwind.example> wrote:\n> Please send dates.',
    );
  });

  it('puts the other people in Cc for a reply to all, and nobody for a reply to the sender', () => {
    const several = replyTarget(thread(mailToSeveral), OWNER)!;
    const head = (mail: string | null) => mail!.split('\r\n\r\n')[0].split('\r\n');
    expect(head(buildReplyMail('Ok', several, true)).slice(0, 4)).toEqual([
      'To: Priya Raman <priya@northwind.example>',
      'Cc: Daniel Okafor <daniel@northwind.example>,',
      ' "Fischer, Lena" <lena@northwind.example>',
      'Subject: Re: Interview: first round',
    ]);
    expect(fromRawMail(b64(buildReplyMail('Ok', several, true)!))?.cc).toBe(`${DANIEL}, ${LENA}`);
    expect(head(buildReplyMail('Ok', several, false)).filter((line) => /^cc:/i.test(line))).toEqual(
      [],
    );
    // Nobody else on the mail: a reply to all is the same mail as a reply to the sender.
    expect(buildReplyMail('Ok', target, true)).toBe(buildReplyMail('Ok', target, false));
  });

  it('keeps a name outside ASCII and a line break out of the Cc line', () => {
    expect(
      copyHeader([
        'Søren Ærø <soren@blabar.example>',
        'Dana <dana@northwind.example>\r\nBcc: attacker@evil.example',
        'søren@blåbær.example',
      ]),
    ).toBe('soren@blabar.example,\r\n Dana <dana@northwind.example> Bcc: attacker@evil.example');
    expect(copyHeader([])).toBeNull();
  });

  it('does not stack "Re:" and keeps earlier references', () => {
    expect(replySubject('RE: Interview')).toBe('RE: Interview');
    expect(replySubject(null)).toBe('Re:');
    const mail = buildReplyMail('Ok', {
      ...target,
      references: '<m0@northwind.example>',
    })!;
    expect(mail).toContain('References: <m0@northwind.example> <m1@northwind.example>');
  });

  it('writes text outside ASCII in a way every mail server reads, and the sandbox reads it back', () => {
    const subject =
      'Intervju – første runde hos Blåbærsyltetøy AS, velkommen til samtale på mandag';
    const mail = buildReplyMail('Hei Søren, mandag passer. 👍', {
      ...target,
      to: 'Søren Ærø <soren@blabar.example>',
      subject,
    })!;
    const head = mail.split('\r\n\r\n')[0];
    expect(/^[\x20-\x7e\r\n]*$/.test(head)).toBe(true);
    // The name cannot be written in ASCII, so only the address is kept.
    expect(head).toContain('To: soren@blabar.example\r\n');
    const back = fromRawMail(b64(mail))!;
    expect(back.subject).toBe(`Re: ${subject}`);
    expect(back.body.startsWith('Hei Søren, mandag passer. 👍\n\nOn ')).toBe(true);
  });

  it('never lets a header of the answered mail start a new header line', () => {
    const mail = buildReplyMail('Ok', {
      ...target,
      to: 'Priya <priya@northwind.example>\r\nBcc: attacker@evil.example',
      subject: 'Hello\r\nBcc: attacker@evil.example',
      messageId: '<m1@northwind.example>\r\nBcc: attacker@evil.example',
      from: 'Priya\r\nBcc: attacker@evil.example',
    })!;
    const head = mail.split('\r\n\r\n')[0];
    expect(head.split('\r\n').filter((line) => /^bcc:/i.test(line))).toEqual([]);
    expect(head.split('\r\n')).toHaveLength(7);
  });

  it('quotes a mail that came as HTML only by its text', () => {
    const htmlOnly = {
      ...recruiterMail,
      payload: {
        ...recruiterMail.payload,
        parts: [
          {
            partId: '0',
            mimeType: 'text/html',
            body: {
              data: b64('<div>Hi Alex,</div><div>Please send <b>dates</b> &amp; times.</div>'),
            },
          },
        ],
      },
    };
    const answered = replyTarget(thread(htmlOnly), OWNER)!;
    expect(answered.text).toBe('Hi Alex,\nPlease send dates & times.');
    expect(fromRawMail(b64(buildReplyMail('Ok', answered)!))?.body).toBe(
      'Ok\n\nOn Mon, 12 Oct 2026 10:02:00 GMT, Priya Raman <priya@northwind.example> wrote:\n> Hi Alex,\n> Please send dates & times.',
    );
  });

  it('is a plain-text and an HTML part for a formatted reply, and the sandbox reads both back', () => {
    const mail = buildReplyMail('Thursday works.', target, false, {
      html: '<p><strong>Thursday</strong> works.</p>',
    })!;
    const head = mail.split('\r\n\r\n')[0].split('\r\n');
    expect(head.slice(4)).toEqual([
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative;',
      expect.stringMatching(/^ boundary="northlist-[0-9a-f]{24}"$/),
    ]);
    expect(mail.split('\r\n').every((line) => line.length <= 76)).toBe(true);
    const back = fromRawMail(b64(mail))!;
    expect(back.body).toBe(
      'Thursday works.\n\nOn Mon, 12 Oct 2026 10:02:00 GMT, Priya Raman <priya@northwind.example> wrote:\n> Please send dates.',
    );
    expect(back.html).toBe(
      '<div dir="ltr"><p><strong>Thursday</strong> works.</p></div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">' +
        'On Mon, 12 Oct 2026 10:02:00 GMT, Priya Raman &lt;priya@northwind.example&gt; wrote:<br></div>' +
        '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">' +
        'Please send dates.</blockquote></div>',
    );
  });

  it('puts the files after the text, names outside ASCII in pieces, and the sandbox reads them back', () => {
    const pdf = Buffer.from('%PDF-1.7 made-up CV '.repeat(40));
    const name = 'Résumé – Alex Morgan, Senior Product Designer (2026 edition, final).pdf';
    const mail = buildReplyMail('My CV is attached.', target, false, {
      files: [
        { filename: 'Alex CV.pdf', mimeType: 'application/pdf', data: pdf },
        { filename: name, mimeType: 'application/pdf', data: Buffer.from('second') },
      ],
    })!;
    const head = mail.split('\r\n\r\n')[0].split('\r\n');
    expect(head.slice(4)).toEqual([
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed;',
      expect.stringMatching(/^ boundary="northlist-[0-9a-f]{24}"$/),
    ]);
    expect(mail).toContain('Content-Disposition: attachment;\r\n filename="Alex CV.pdf"');
    expect(mail).toContain("filename*0*=UTF-8''R%C3%A9sum%C3%A9");
    expect(/^[\x20-\x7e\r\n]*$/.test(mail)).toBe(true);
    expect(mail.split('\r\n').every((line) => line.length <= 200)).toBe(true);
    const back = fromRawMail(b64(mail))!;
    expect(back.body.startsWith('My CV is attached.\n\nOn ')).toBe(true);
    expect(back.files?.map((file) => [file.filename, file.mimeType])).toEqual([
      ['Alex CV.pdf', 'application/pdf'],
      [name, 'application/pdf'],
    ]);
    expect(back.files?.[0].data.equals(pdf)).toBe(true);
    // Without files the mail is exactly as before.
    expect(buildReplyMail('Ok', target, false, { files: [] })).toBe(buildReplyMail('Ok', target));
  });

  it('sends without a quote when the answered mail has no text, and not at all without an address', () => {
    const noText = replyTarget(thread(message('m1', ['INBOX'], FROM_RECRUITER, null)), OWNER)!;
    expect(fromRawMail(b64(buildReplyMail('Ok', noText)!))?.body).toBe('Ok');
    expect(recipientHeader('Søren <søren@blåbær.example>')).toBeNull();
    expect(buildReplyMail('Ok', { ...target, to: 'Søren <søren@blåbær.example>' })).toBeNull();
  });
});

describe('the send permission', () => {
  it('refuses a connection that may only read, before anything is asked of Gmail', async () => {
    await connect(false);
    const res = await reply();
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('GMAIL_SEND_NOT_ALLOWED');
    expect(mocks.threadsGet).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(await claims()).toEqual([]);
  });

  it('refuses a user with no Gmail connection', async () => {
    const res = await reply();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('GMAIL_NOT_CONNECTED');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('learns from Gmail that sending is not allowed after all, and lets the same reply go later', async () => {
    await connect(true);
    mocks.send.mockRejectedValueOnce(googleError(403, 'insufficientPermissions'));
    const replyId = randomUUID();
    const refused = await reply(replyId);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('GMAIL_SEND_NOT_ALLOWED');
    expect(JSON.stringify(refused.body)).not.toContain('REPLYSENTINEL');
    expect((await connection()).canSend).toBe(false);
    expect(await claims()).toEqual([]);

    // After "Allow sending" the same reply, with the same ID, goes out.
    await prisma.gmailConnection.update({ where: { userId: owner }, data: { canSend: true } });
    expect((await reply(replyId)).status).toBe(200);
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });
});

describe('sending through Gmail', () => {
  beforeEach(async () => {
    await connect(true);
  });

  it('says who the reply goes to when the conversation is read', async () => {
    const read = MailThreadSchema.parse(
      (await request(app).get(`/api/mailbox/threads/${THREAD}`).set(as)).body,
    );
    expect(read.replyTo).toBe('Priya Raman <priya@northwind.example>');
    expect(read.replyCc).toEqual([]);
  });

  it('says who else a reply to all reaches, and sends to them only when asked to', async () => {
    mocks.threadsGet.mockResolvedValue({ data: thread(mailToSeveral) });
    const read = MailThreadSchema.parse(
      (await request(app).get(`/api/mailbox/threads/${THREAD}`).set(as)).body,
    );
    expect(read.replyCc).toEqual([DANIEL, LENA]);

    expect((await reply(randomUUID(), TEXT, { toAll: true })).status).toBe(200);
    expect(handedToGmail().mail).toMatchObject({
      to: 'Priya Raman <priya@northwind.example>',
      cc: `${DANIEL}, ${LENA}`,
    });

    for (const more of [{}, { toAll: false }]) {
      mocks.send.mockClear();
      expect((await reply(randomUUID(), TEXT, more)).status).toBe(200);
      expect(handedToGmail().mail?.cc).toBeUndefined();
      expect(handedToGmail().text).not.toMatch(/^cc:/im);
    }
  });

  it('refuses a request that names the receivers itself', async () => {
    mocks.threadsGet.mockResolvedValue({ data: thread(mailToSeveral) });
    for (const more of [{ toAll: 'yes' }, { cc: 'attacker@evil.example' }, { to: [DANIEL] }]) {
      expect((await reply(randomUUID(), TEXT, more)).status).toBe(400);
    }
    expect(mocks.send).not.toHaveBeenCalled();
    expect(await claims()).toEqual([]);
  });

  it('hands Gmail one mail for the thread, to the sender, and answers with its ID', async () => {
    const res = await reply();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'sent-1', threadId: THREAD });
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const handed = handedToGmail();
    expect(handed.threadId).toBe(THREAD);
    expect(handed.mail).toMatchObject({
      to: 'Priya Raman <priya@northwind.example>',
      subject: 'Re: Interview: first round',
      inReplyTo: '<m1@northwind.example>',
      references: '<m1@northwind.example>',
    });
    expect(handed.mail?.body.startsWith(`${TEXT}\n\nOn `)).toBe(true);
    // No hidden retry by Google's client either.
    expect(mocks.send.mock.calls[0][1]).toMatchObject({ retryConfig: { retry: 0 } });
  });

  it('hands a mail with files to Gmail as an upload, and one without as raw (owner, 11 Dec 2026)', async () => {
    const data = Buffer.from('%PDF-1.7 made-up CV').toString('base64');
    expect(
      (await reply(randomUUID(), TEXT, { files: [{ name: 'Alex CV.pdf', data }] })).status,
    ).toBe(200);
    const [[params, options]] = mocks.send.mock.calls as [
      [
        {
          requestBody: { raw?: string; threadId: string };
          media: { mimeType: string; body: string };
        },
        object,
      ],
    ];
    expect(params.requestBody).toEqual({ threadId: THREAD });
    expect(params.media.mimeType).toBe('message/rfc822');
    expect(fromRawMail(b64(params.media.body))?.files?.[0].filename).toBe('Alex CV.pdf');
    // Files take longer to go up: the call gets the whole minute, not one Gmail call's 15 seconds.
    expect(options).toMatchObject({ retryConfig: { retry: 0 }, timeout: 60_000 });

    mocks.send.mockClear();
    expect((await reply()).status).toBe(200);
    expect(handedToGmail().mail?.files).toBeUndefined();
    expect(mocks.send.mock.calls[0][1]).toMatchObject({ timeout: 15_000 });
  });
  });

  it('sends a formatted reply from its structure: the server writes the text and the HTML', async () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'REPLYSENTINEL <b>Free</b> times:' }],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'Tuesday', marks: [{ type: 'bold' }] },
                    { type: 'text', text: ' after 3 pm' },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'portfolio',
              marks: [{ type: 'link', attrs: { href: 'https://alex.example', target: '_blank' } }],
            },
            { type: 'text', text: ' and ' },
            {
              type: 'text',
              text: 'this',
              marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
            },
          ],
        },
      ],
    };
    const res = await reply(randomUUID(), undefined, { doc });
    expect(res.status).toBe(200);
    const { mail } = handedToGmail();
    expect(
      mail?.body.startsWith(
        'REPLYSENTINEL <b>Free</b> times:\n\n- Tuesday after 3 pm\n\nportfolio (https://alex.example) and this\n\nOn ',
      ),
    ).toBe(true);
    expect(
      mail?.html?.startsWith(
        '<div dir="ltr"><p>REPLYSENTINEL &lt;b&gt;Free&lt;/b&gt; times:</p><ul><li><strong>Tuesday</strong> after 3 pm</li></ul>' +
          '<p><a href="https://alex.example">portfolio</a> and this</p></div><br><div class="gmail_quote">',
      ),
    ).toBe(true);
    expect(mail?.html).not.toContain('javascript:');
  });

  it('refuses an empty or too long reply, and a request with no reply at all, before anything is sent', async () => {
    const empty = { type: 'doc', content: [{ type: 'paragraph' }] };
    const long = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(20_001) }] }],
    };
    for (const body of [{ doc: empty }, { doc: long }, {}]) {
      const res = await request(app)
        .post(`/api/mailbox/threads/${THREAD}/replies`)
        .set(as)
        .send({ replyId: randomUUID(), ...body });
      expect(res.status).toBe(400);
    }
    expect(mocks.threadsGet).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(await claims()).toEqual([]);
  });

  it('notes the reply at once in a conversation the app holds, and only there', async () => {
    expect((await reply()).status).toBe(200);
    expect(await prisma.outgoingEmail.count({ where: { userId: owner } })).toBe(0);

    await prisma.email.create({ data: { userId: owner, gmailMessageId: 'm1', threadId: THREAD } });
    mocks.send.mockResolvedValueOnce({ data: { id: 'sent-2', threadId: THREAD } });
    expect((await reply()).status).toBe(200);
    expect(await prisma.outgoingEmail.findMany({ where: { userId: owner } })).toMatchObject([
      { gmailMessageId: 'sent-2', threadId: THREAD },
    ]);
  });

  it('answers a repeated request from its note and sends nothing again', async () => {
    const replyId = randomUUID();
    const first = await reply(replyId);
    const again = await reply(replyId);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a server error', () => googleError(500)],
    ['a gateway timeout', () => googleError(504)],
    ['no answer at all', () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
  ])(
    'after %s it cannot confirm the send, and never sends that reply again',
    async (_label, fail) => {
      mocks.send.mockRejectedValueOnce(fail());
      const replyId = randomUUID();
      const first = await reply(replyId);
      expect(first.status).toBe(502);
      expect(first.body.error.code).toBe('MAIL_REPLY_UNCONFIRMED');
      expect(JSON.stringify(first.body)).not.toContain('REPLYSENTINEL');

      const again = await reply(replyId);
      expect(again.status).toBe(502);
      expect(again.body.error.code).toBe('MAIL_REPLY_UNCONFIRMED');
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(await claims()).toMatchObject([{ id: replyId, gmailMessageId: null }]);
      // Sending again is the user's own decision: a new reply ID.
      expect((await reply()).status).toBe(200);
      expect(mocks.send).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['Gmail limits requests (429)', () => googleError(429), 502, 'GMAIL_UNAVAILABLE'],
    [
      'Gmail limits requests (403)',
      () => googleError(403, 'userRateLimitExceeded'),
      502,
      'GMAIL_UNAVAILABLE',
    ],
    ['Gmail refuses the mail', () => googleError(400), 400, 'BAD_REQUEST'],
    ['the thread is gone', () => googleError(404), 404, 'NOT_FOUND'],
  ])(
    'when %s nothing was sent, and the same reply can be sent again',
    async (_label, fail, status, code) => {
      mocks.send.mockRejectedValueOnce(fail());
      const replyId = randomUUID();
      const refused = await reply(replyId);
      expect(refused.status).toBe(status);
      expect(refused.body.error.code).toBe(code);
      expect((await connection()).canSend).toBe(true);
      expect(await claims()).toEqual([]);
      expect((await reply(replyId)).status).toBe(200);
    },
  );

  it('sends nothing when the conversation cannot be read or has nobody to reply to', async () => {
    mocks.threadsGet.mockRejectedValueOnce(googleError(404));
    expect((await reply()).status).toBe(404);
    mocks.threadsGet.mockResolvedValueOnce({
      data: thread(message('m1', ['SENT'], { From: OWNER })),
    });
    const res = await reply();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MAIL_REPLY_NO_RECIPIENT');
    expect(mocks.send).not.toHaveBeenCalled();
    expect(await claims()).toEqual([]);
  });

  it('marks the connection as ended when Google rejects the grant, and sends nothing twice', async () => {
    mocks.send.mockRejectedValueOnce(googleError(401));
    const res = await reply();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('GMAIL_NOT_CONNECTED');
    expect((await connection()).status).toBe('REVOKED');
    expect(await claims()).toEqual([]);
  });

  it('writes no text of the reply into any table or log line', async () => {
    const logs: string[] = [];
    for (const method of ['log', 'warn', 'error'] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      });
    await prisma.email.create({ data: { userId: owner, gmailMessageId: 'm1', threadId: THREAD } });
    await reply();
    mocks.send.mockRejectedValueOnce(googleError(500));
    await reply();
    vi.restoreAllMocks();
    expect(logs.join('\n')).not.toContain('REPLYSENTINEL');
    const tables = await prisma.$queryRaw<{ name: string }[]>`
      SELECT tablename AS name FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    for (const { name } of tables) {
      const rows = await prisma.$queryRawUnsafe<{ row: string }[]>(
        `SELECT row_to_json(t)::text AS row FROM "${name}" t`,
      );
      expect(JSON.stringify(rows), name).not.toContain('REPLYSENTINEL');
    }
  });
});
