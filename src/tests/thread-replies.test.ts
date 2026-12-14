import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const mocks = vi.hoisted(() => ({ threadsGet: vi.fn(), labelsList: vi.fn() }));
vi.mock('../services/google', () => ({
  google: {
    auth: {
      OAuth2: class {
        credentials = {};
        setCredentials() {}
      },
    },
    gmail: () => ({
      users: { threads: { get: mocks.threadsGet }, labels: { list: mocks.labelsList } },
    }),
  },
}));
vi.mock('../services/enqueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/enqueue')>()),
  enqueueReplyReading: vi.fn(),
}));

import { app } from '../index';
import { prisma } from '../db/prisma';
import {
  ConversationDetailSchema,
  ConversationSummarySchema,
  MailThreadSchema,
} from '../contracts';
import { enqueueReplyReading } from '../services/enqueue';
import { encryptToken } from '../utils/gmailTokenEncryption';

const OWNER = 'owner@thread-replies.test';
let owner: string;
const as = { 'X-Development-User': OWNER };
const HOUR = 3_600_000;
/** Recent times: a request older than a week is Missed, not Needs action. */
const hoursAgo = (hours: number) => Math.floor(Date.now() / 1000) * 1000 - hours * HOUR;

/** A Gmail message of the thread: the job mail, or one the user sent. */
const message = (id: string, hours: number, labelIds: string[]) => ({
  id,
  threadId: 'thread-1',
  internalDate: String(hoursAgo(hours)),
  labelIds,
  payload: { mimeType: 'text/plain', headers: [], body: {} },
});
const ASK = message('job-1', 5, ['INBOX']);
const REPLY = message('reply-1', 2, ['SENT']);
const gmailHolds = (...messages: ReturnType<typeof message>[]) =>
  mocks.threadsGet.mockResolvedValue({ data: { id: 'thread-1', messages } });

/** The job mail as the app holds it: read, and asking for a reply by mail. */
const jobMail = (relevanceState: 'RELEVANT' | 'IRRELEVANT' = 'RELEVANT') =>
  prisma.email.create({
    data: {
      userId: owner,
      gmailMessageId: ASK.id,
      threadId: 'thread-1',
      sender: 'Priya <priya@northwind.example>',
      receivedAt: new Date(Number(ASK.internalDate)),
      relevanceState,
      processingState: 'COMPLETED',
      aiProcessingResult: {
        create: {
          provider: 'gemini',
          model: 'test-model',
          contractVersion: 'extraction/v6',
          processingStatus: 'COMPLETED',
          relevanceDecision: relevanceState,
          actionRequired: true,
          requestedAction: 'Send your free times',
          askKind: 'REPLY_BY_MAIL',
        },
      },
    },
  });

const open = async () => {
  const res = await request(app).get('/api/mailbox/threads/thread-1').set(as);
  expect(res.status).toBe(200);
  return MailThreadSchema.parse(res.body);
};
const noted = () => prisma.outgoingEmail.findMany({ where: { userId: owner } });
const needsAction = async () => {
  const res = await request(app).get('/api/conversations/summary').set(as);
  return ConversationSummarySchema.parse(res.body).needsAction;
};
const requestState = async () => {
  const res = await request(app).get('/api/conversations/thread-1').set(as);
  return ConversationDetailSchema.parse(res.body).conversation.request?.state;
};

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: OWNER } });
  owner = (await prisma.user.create({ data: { email: OWNER } })).id;
  await prisma.gmailConnection.create({
    data: {
      userId: owner,
      gmailEmail: OWNER,
      status: 'CONNECTED',
      accessToken: encryptToken('access'),
      refreshToken: encryptToken('refresh'),
    },
  });
});
beforeEach(async () => {
  vi.mocked(enqueueReplyReading).mockReset();
  await prisma.email.deleteMany({ where: { userId: owner } });
  await prisma.outgoingEmail.deleteMany({ where: { userId: owner } });
  mocks.labelsList.mockResolvedValue({ data: { labels: [] } });
  gmailHolds(ASK, REPLY);
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: OWNER } });
});

describe('opening a thread notes a reply written in Gmail itself', () => {
  it('takes the conversation out of Needs action at once and has the AI read the reply', async () => {
    await jobMail();
    expect(await needsAction()).toBe(1);

    expect((await open()).repliesNoted).toBe(1);

    const [reply] = await noted();
    expect(reply).toMatchObject({
      gmailMessageId: 'reply-1',
      threadId: 'thread-1',
      sentAt: new Date(Number(REPLY.internalDate)),
      replyReadState: 'WAITING',
    });
    expect(enqueueReplyReading).toHaveBeenCalledExactlyOnceWith(owner, reply.id);
    expect(await requestState()).toBe('REPLIED');
    expect(await needsAction()).toBe(0);
  });

  it('notes a reply once, however often the thread is opened', async () => {
    await jobMail();
    await open();
    expect((await open()).repliesNoted).toBe(0);
    expect(await noted()).toHaveLength(1);
    expect(enqueueReplyReading).toHaveBeenCalledTimes(1);
  });

  it('leaves a reply the sync or the app already noted as it is', async () => {
    await jobMail();
    await prisma.outgoingEmail.create({
      data: { userId: owner, gmailMessageId: 'reply-1', threadId: 'thread-1', sentAt: new Date() },
    });
    expect((await open()).repliesNoted).toBe(0);
    expect(await noted()).toHaveLength(1);
    expect(enqueueReplyReading).not.toHaveBeenCalled();
  });

  it('does not read the reply twice when the sync notes it at the same moment', async () => {
    await jobMail();
    await prisma.outgoingEmail.create({
      data: { userId: owner, gmailMessageId: 'reply-1', threadId: 'thread-1', sentAt: new Date() },
    });
    // The sync writes its note after this request looked and before it writes its own.
    vi.spyOn(prisma.outgoingEmail, 'findMany').mockResolvedValueOnce([]);
    expect((await open()).repliesNoted).toBe(0);
    expect(await noted()).toHaveLength(1);
    expect(enqueueReplyReading).not.toHaveBeenCalled();
  });

  it('keeps a reply sent before the request in Needs action, as before', async () => {
    await jobMail();
    gmailHolds(message('reply-0', 9, ['SENT']), ASK);
    expect((await open()).repliesNoted).toBe(1);
    expect(enqueueReplyReading).not.toHaveBeenCalled();
    expect(await needsAction()).toBe(1);
  });
});

describe('opening a thread notes nothing', () => {
  it('outside a job conversation, as the sync', async () => {
    expect((await open()).repliesNoted).toBe(0);
    await jobMail('IRRELEVANT');
    expect((await open()).repliesNoted).toBe(0);
    expect(await noted()).toHaveLength(0);
  });

  it('for mail the user sent to themself, or a draft', async () => {
    await jobMail();
    gmailHolds(ASK, message('self', 2, ['SENT', 'INBOX']), message('draft', 1, ['DRAFT']));
    expect((await open()).repliesNoted).toBe(0);
    expect(await noted()).toHaveLength(0);
  });

  it('when the note cannot be written, and the thread still opens', async () => {
    await jobMail();
    vi.spyOn(prisma.outgoingEmail, 'findMany').mockRejectedValueOnce(new Error('db down'));
    const thread = await open();
    expect(thread.repliesNoted).toBe(0);
    expect(thread.messages.map((m) => m.id)).toEqual(['job-1', 'reply-1']);
    expect(await noted()).toHaveLength(0);
  });
});
