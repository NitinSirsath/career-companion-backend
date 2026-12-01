// Mail alerts (owner, 1 Dec 2026): one push alert per mail that needs the user, decided when the
// AI first reads it, and sent per conversation, or as one "N mails need you" alert from three up.
import { createHash } from 'node:crypto';
import type { JobWithMetadata } from 'pg-boss';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebPushError } from 'web-push';
import { prisma } from '../db/prisma';
import { processEmailJob } from '../jobs/emailProcessingJob';
import { startMailAlertWorker } from '../jobs/notificationJob';
import { JobExtractionV12Schema } from '../services/ai/extractionVersions';
import { createProviderClient } from '../services/ai/providers';
import type { EmailProcessingJobData } from '../services/enqueue';
import { fetchMessageBody, fetchMessageMetadata } from '../services/gmailFetcher';
import { matchEmailToApplication, resolveEmailMatch } from '../services/matcher';
import { queueMailAlert } from '../services/notifications/mailAlerts';
import { configureAI } from './helpers/aiAccess';
import { fakeProviderClient } from './helpers/fakeProviderClient';

const { sendNotification, queue } = vi.hoisted(() => ({
  sendNotification: vi.fn(),
  queue: {
    send: vi.fn(),
    handlers: new Map<string, (jobs: { data: unknown }[]) => Promise<void>>(),
  },
}));
vi.mock('web-push', async (importOriginal) => {
  const actual = await importOriginal<typeof import('web-push')>();
  return { ...actual, default: { ...actual, sendNotification }, sendNotification };
});
vi.mock('../services/queue', () => ({
  getQueue: vi.fn(async () => ({
    send: queue.send,
    work: async (name: string, handler: (jobs: { data: unknown }[]) => Promise<void>) => {
      queue.handlers.set(name, handler);
    },
  })),
  stopQueue: vi.fn(),
}));
vi.mock('../services/gmailFetcher');
vi.mock('../services/ai/providers', () => ({ createProviderClient: vi.fn() }));

const DOMAIN = '@mail-alerts.test';
const SERVER_KEYS = {
  VAPID_PUBLIC_KEY: 'server-public-key',
  VAPID_PRIVATE_KEY: 'server-private-key',
  VAPID_SUBJECT: 'mailto:alerts@northlist.test',
};
const PHONE = 'https://fcm.googleapis.com/fcm/send/phone';
const LAPTOP = 'https://updates.push.services.mozilla.com/wpush/v2/laptop';
const OTHER = 'https://web.push.apple.com/other-user';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
let owner: string;
let otherUser: string;
let counter = 0;

function setServerKeys(on: boolean) {
  for (const [name, value] of Object.entries(SERVER_KEYS)) process.env[name] = on ? value : '';
}

interface MailOptions {
  threadId?: string | null;
  receivedAt?: Date;
  sender?: string;
  applicationId?: string;
  requestUserState?: 'DONE';
  /** What the AI read, over a step from Acme Labs. */
  read?: Record<string, unknown>;
}

/** A job mail as the AI's first read leaves it: by default a step from Acme Labs, 10 minutes old. */
const mail = (o: MailOptions = {}) =>
  prisma.email.create({
    data: {
      userId: owner,
      gmailMessageId: `alert-${++counter}`,
      threadId: o.threadId === undefined ? `thread-${counter}` : o.threadId,
      subject: 'Next steps',
      sender: o.sender ?? 'Priya Nair <priya@acme.example>',
      receivedAt: o.receivedAt ?? new Date(Date.now() - 10 * MINUTE),
      relevanceState: 'RELEVANT',
      processingState: 'COMPLETED',
      matchState: o.applicationId ? 'MATCHED' : 'UNMATCHED',
      applicationId: o.applicationId ?? null,
      requestUserState: o.requestUserState ?? null,
      requestUserStateAt: o.requestUserState ? new Date() : null,
      aiProcessingResult: {
        create: {
          provider: 'fixture',
          model: 'fixture',
          contractVersion: 'extraction/v8',
          processingStatus: 'COMPLETED',
          relevanceDecision: 'RELEVANT',
          category: 'RECRUITER',
          companyName: 'Acme Labs',
          actionRequired: true,
          requestedAction: 'Reply with three times you are free for a call',
          ...o.read,
        },
      },
    },
  });

const alertOf = (emailId: string) => prisma.mailAlert.findUnique({ where: { emailId } });
const alertsOf = () => prisma.mailAlert.findMany({ where: { userId: owner } });
const sends = (name: string) => queue.send.mock.calls.filter(([queued]) => queued === name);

/** An alert due now, as `queueMailAlert` leaves it. */
const dueAlert = (emailId: string, o: { dueAt?: Date; kind?: 'STEP' | 'FOLLOW_UP' } = {}) =>
  prisma.mailAlert.create({
    data: { userId: owner, emailId, kind: o.kind ?? 'STEP', dueAt: o.dueAt ?? new Date() },
  });

/** One due alert per company, due one second apart in this order. */
async function dueInOrder(companies: string[]) {
  for (const [index, companyName] of companies.entries()) {
    const { id } = await mail({ read: { companyName } });
    await dueAlert(id, { dueAt: new Date(Date.now() - (companies.length - index) * 1000) });
  }
}

async function deliver() {
  await startMailAlertWorker();
  await queue.handlers.get('mail-alert-job')!([{ data: { userId: owner } }]);
}

const sentTo = () => sendNotification.mock.calls.map(([target]) => target.endpoint).sort();
const payloads = () => sendNotification.mock.calls.map(([, payload]) => JSON.parse(payload));
const deviceId = async (endpoint: string) =>
  (await prisma.pushDevice.findUniqueOrThrow({ where: { endpoint } })).id;
const pushError = (status: number) =>
  new WebPushError('Received unexpected response code', status, {}, '', PHONE);
const failOn = (endpoint: string, status: number) =>
  sendNotification.mockImplementation(async ({ endpoint: target }: { endpoint: string }) => {
    if (target === endpoint) throw pushError(status);
    return { statusCode: 201, body: '', headers: {} };
  });

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  owner = (await prisma.user.create({ data: { email: `owner${DOMAIN}` } })).id;
  otherUser = (await prisma.user.create({ data: { email: `other${DOMAIN}` } })).id;
});
beforeEach(async () => {
  await prisma.email.deleteMany({ where: { userId: owner } });
  await prisma.outgoingEmail.deleteMany({ where: { userId: owner } });
  await prisma.application.deleteMany({ where: { userId: owner } });
  await prisma.user.update({ where: { id: owner }, data: { suspendedAt: null } });
  await prisma.pushDevice.deleteMany({ where: { userId: { in: [owner, otherUser] } } });
  await prisma.pushDevice.createMany({
    data: [
      { userId: owner, endpoint: PHONE, p256dh: 'BPphone', auth: 'phone' },
      { userId: owner, endpoint: LAPTOP, p256dh: 'BPlaptop', auth: 'laptop' },
      { userId: otherUser, endpoint: OTHER, p256dh: 'BPother', auth: 'other' },
    ],
  });
  sendNotification.mockReset();
  sendNotification.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
  queue.send.mockReset();
  setServerKeys(true);
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  setServerKeys(false);
  await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
});

