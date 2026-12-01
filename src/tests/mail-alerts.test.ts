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

describe('which mails get an alert', () => {
  it('gives a new mail with a step one alert, due in a minute, and queues its send', async () => {
    const before = Date.now();
    const { id } = await mail();
    await queueMailAlert(id);
    await queueMailAlert(id);
    const [alert] = await alertsOf();
    expect(alert).toMatchObject({ emailId: id, kind: 'STEP', status: 'PENDING', attemptCount: 0 });
    expect(alert.dueAt.getTime()).toBeGreaterThanOrEqual(before + MINUTE);
    expect(alert.dueAt.getTime()).toBeLessThanOrEqual(Date.now() + MINUTE);
    expect(await alertsOf()).toHaveLength(1);
    expect(sends('mail-alert-job')).toEqual([
      [
        'mail-alert-job',
        { userId: owner },
        {
          singletonKey: `mail-alert:${owner}:${alert.dueAt.toISOString()}`,
          startAfter: alert.dueAt,
          retryLimit: 3,
          retryDelay: 60,
          retryBackoff: true,
        },
      ],
    ]);
  });

  it('alerts only for a mail that came in the last 24 hours', async () => {
    const old = await mail({ receivedAt: new Date(Date.now() - 25 * HOUR) });
    const recent = await mail({ receivedAt: new Date(Date.now() - 23 * HOUR) });
    await queueMailAlert(old.id);
    await queueMailAlert(recent.id);
    expect((await alertsOf()).map((alert) => alert.emailId)).toEqual([recent.id]);
  });

  it('never alerts for a mail with no step, or a fake offer', async () => {
    const nothing = await mail({ read: { actionRequired: false, requestedAction: null } });
    const fake = await mail({ read: { fakeOfferWarning: 'Asks for a training fee' } });
    await queueMailAlert(nothing.id);
    await queueMailAlert(fake.id);
    expect(await alertsOf()).toEqual([]);
    expect(sends('mail-alert-job')).toEqual([]);
  });

  it('alerts only for the open request of its conversation, as Needs action lists it', async () => {
    // A newer mail in the same conversation asks instead.
    const asked = await mail({ threadId: 't-newer', receivedAt: new Date(Date.now() - 2 * HOUR) });
    await mail({ threadId: 't-newer', receivedAt: new Date(Date.now() - HOUR) });
    // The user replied after it.
    const replied = await mail({ threadId: 't-replied', receivedAt: new Date(Date.now() - HOUR) });
    await prisma.outgoingEmail.create({
      data: { userId: owner, gmailMessageId: 'reply-1', threadId: 't-replied', sentAt: new Date() },
    });
    // The user said it is done.
    const done = await mail({ requestUserState: 'DONE' });
    for (const { id } of [asked, replied, done]) await queueMailAlert(id);
    expect(await alertsOf()).toEqual([]);

    // A mail with no thread is a conversation by itself.
    const alone = await mail({ threadId: null });
    await queueMailAlert(alone.id);
    expect(await alertOf(alone.id)).toMatchObject({ kind: 'STEP' });
  });

  it('never alerts for a mail of an archived application', async () => {
    const archived = await prisma.application.create({
      data: { userId: owner, companyName: 'Acme Labs', archivedAt: new Date() },
    });
    const { id } = await mail({ applicationId: archived.id });
    await queueMailAlert(id);
    expect(await alertOf(id)).toBeNull();
  });

  it('alerts for a follow-up on its day at 9 AM in the app time zone, never without a date', async () => {
    const day = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10);
    const followUp = { actionRequired: false, requestedAction: null, followUpRequired: true };
    const later = await mail({ read: { ...followUp, followUpDate: day } });
    // Its day came already, so it goes out with the other new mails.
    const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);
    const past = await mail({ read: { ...followUp, followUpDate: yesterday } });
    const vague = await mail({ read: { ...followUp, followUpDate: 'in a few weeks' } });
    for (const { id } of [later, past, vague]) await queueMailAlert(id);

    // 09:00 in Asia/Kolkata is 03:30 UTC.
    expect(await alertOf(later.id)).toMatchObject({
      kind: 'FOLLOW_UP',
      dueAt: new Date(`${day}T03:30:00.000Z`),
    });
    const soon = await alertOf(past.id);
    expect(soon?.kind).toBe('FOLLOW_UP');
    expect(soon!.dueAt.getTime()).toBeLessThanOrEqual(Date.now() + MINUTE);
    expect(soon!.dueAt.getTime()).toBeGreaterThan(Date.now());
    expect(await alertOf(vague.id)).toBeNull();
  });

  it('makes no alert while the server has no alert keys', async () => {
    setServerKeys(false);
    const { id } = await mail();
    await queueMailAlert(id);
    expect(await alertOf(id)).toBeNull();
  });
});

describe('from the first read to the device', () => {
  const relevant = {
    decision: 'RELEVANT',
    category: 'INTERVIEW',
    confidence: 0.95,
    reasoning: 'x',
  };
  const extraction = JobExtractionV12Schema.parse({
    ...Object.fromEntries(Object.keys(JobExtractionV12Schema.shape).map((key) => [key, null])),
    companyName: 'Northwind Robotics',
    jobTitle: 'Platform Engineer',
    actionRequired: true,
    requestedAction: 'Confirm the interview time',
  });
  const job = (emailId: string) =>
    ({
      id: `job-${emailId}`,
      data: { userId: owner, emailId },
      retryCount: 0,
      retryLimit: 3,
    }) as JobWithMetadata<EmailProcessingJobData>;

  it('alerts a new mail with no application once, after its first read; the tap opens the mail', async () => {
    process.env.AI_USER_DAILY_CALL_LIMIT = '100';
    await configureAI(owner);
    vi.mocked(fetchMessageMetadata).mockResolvedValue({ labelIds: ['INBOX'], snippet: 'Hi' });
    vi.mocked(fetchMessageBody).mockResolvedValue('Please confirm the interview time.');
    vi.mocked(createProviderClient).mockReturnValue(
      fakeProviderClient({ classification: relevant, extraction }),
    );
    const email = await prisma.email.create({
      data: {
        userId: owner,
        gmailMessageId: `alert-${++counter}`,
        threadId: 'thread-first-read',
        subject: 'Interview',
        sender: 'Priya Nair <priya@northwind.example>',
        receivedAt: new Date(Date.now() - 5 * MINUTE),
      },
    });
    await processEmailJob(job(email.id));
    const alert = await alertOf(email.id);
    expect(alert).toMatchObject({ kind: 'STEP', status: 'PENDING' });
    expect(sends('mail-alert-job')).toHaveLength(1);

    // A second run of the job takes the saved read over and adds nothing.
    await processEmailJob(job(email.id));
    expect(await alertsOf()).toHaveLength(1);
    expect(sends('mail-alert-job')).toHaveLength(1);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(alert!.dueAt);
    await deliver();
    expect(sentTo()).toEqual([PHONE, LAPTOP].sort());
    expect(payloads()).toEqual(
      Array(2).fill({
        title: 'Northwind Robotics',
        body: 'Confirm the interview time',
        url: '/mails/thread-first-read',
        tag: 'mail-thread-first-read',
      }),
    );
    expect(await alertOf(email.id)).toMatchObject({ status: 'SENT' });
  });

  it('never alerts for a link to an application, by hand or by the hourly second look', async () => {
    const work = await prisma.application.create({
      data: { userId: owner, companyName: 'Acme Labs', jobTitle: 'Engineer' },
    });
    // Mails read while the server had no alert keys: none got an alert then.
    const byUpkeep = await mail();
    const byHand = await mail({ read: { companyName: 'Initech' } });
    await matchEmailToApplication(byUpkeep.id);
    await resolveEmailMatch(owner, byHand.id, work.id);
    expect(await prisma.email.count({ where: { userId: owner, applicationId: work.id } })).toBe(2);
    expect(await alertsOf()).toEqual([]);
    expect(sends('mail-alert-job')).toEqual([]);
    expect(sends('discord-notification-job')).toHaveLength(2);
  });
});

describe('sending', () => {
  it('sends one conversation as the company and the step, once to each device', async () => {
    const email = await mail({ threadId: 'thread-acme' });
    await dueAlert(email.id);
    await deliver();
    expect(sentTo()).toEqual([PHONE, LAPTOP].sort());
    for (const [, payload, options] of sendNotification.mock.calls) {
      expect(JSON.parse(payload)).toEqual({
        title: 'Acme Labs',
        body: 'Reply with three times you are free for a call',
        url: '/mails/thread-acme',
        tag: 'mail-thread-acme',
      });
      expect(options).toMatchObject({
        TTL: 86400,
        urgency: 'high',
        topic: createHash('sha256').update('thread-acme').digest('base64url').slice(0, 32),
      });
    }
    const alert = await alertOf(email.id);
    expect(alert).toMatchObject({ status: 'SENT', attemptCount: 1, reason: null });
    expect(alert?.sentAt).toBeInstanceOf(Date);
    expect([...alert!.sentDeviceIds].sort()).toEqual(
      [await deviceId(PHONE), await deviceId(LAPTOP)].sort(),
    );

    await deliver();
    expect(sendNotification).toHaveBeenCalledTimes(2);
  });

  it('names a mail by the application, then the sender, and words a follow-up for today', async () => {
    const work = await prisma.application.create({
      data: { userId: owner, companyName: 'Initech', jobTitle: 'Engineer' },
    });
    const noCompany = { companyName: null, requestedAction: null };
    const linked = await mail({ applicationId: work.id, read: noCompany });
    const sender = await mail({ sender: '"Sam Lee" <sam@example.com>', read: noCompany });
    await dueAlert(linked.id);
    await dueAlert(sender.id, { kind: 'FOLLOW_UP' });
    await deliver();
    const shown = payloads().map(({ title, body }) => ({ title, body }));
    expect(shown).toContainEqual({ title: 'Initech', body: 'Open the mail to see what to do' });
    expect(shown).toContainEqual({ title: 'Sam Lee', body: 'Follow up today' });

    sendNotification.mockClear();
    const words = { requestedAction: 'Follow up with Globex', companyName: 'Globex' };
    const followUp = await mail({ read: words, sender: 'jobs@example.com' });
    const long = await mail({ read: { requestedAction: 'x'.repeat(300), companyName: null } });
    await dueAlert(followUp.id, { kind: 'FOLLOW_UP' });
    await dueAlert(long.id);
    await deliver();
    const next = payloads();
    expect(next).toContainEqual(
      expect.objectContaining({ title: 'Globex', body: 'Today: Follow up with Globex' }),
    );
    const cut = next.find(({ title }) => title === 'Priya Nair');
    expect(cut.body).toHaveLength(180);
    expect(cut.body.endsWith('…')).toBe(true);
  });

  it('sends three conversations or more as one alert that opens Needs action', async () => {
    await dueInOrder(['Acme Labs', 'Initech', 'Globex']);
    await deliver();
    expect(sentTo()).toEqual([PHONE, LAPTOP].sort());
    expect(payloads()).toEqual(
      Array(2).fill({
        title: 'NorthList',
        body: '3 mails need you: Acme Labs, Initech and Globex',
        url: '/mails?request=open',
        tag: 'needs-action',
      }),
    );
    expect((await alertsOf()).map((alert) => alert.status)).toEqual(['SENT', 'SENT', 'SENT']);

    sendNotification.mockClear();
    await dueInOrder(['Hooli', 'Hooli', 'Umbrella', 'Stark', 'Wayne']);
    await deliver();
    expect(payloads()[0].body).toBe('5 mails need you: Hooli, Umbrella, Stark and 2 more');
  });

  it('sends the mails of one sync together, and waits for one due later', async () => {
    const first = await mail();
    const second = await mail();
    const later = await mail();
    await dueAlert(first.id);
    await dueAlert(second.id, { dueAt: new Date(Date.now() + 30_000) });
    await dueAlert(later.id, { dueAt: new Date(Date.now() + 2 * DAY) });
    await deliver();
    expect(sendNotification).toHaveBeenCalledTimes(4);
    expect(await alertOf(later.id)).toMatchObject({ status: 'PENDING', attemptCount: 0 });
  });

  it('skips a mail settled before its alert went out', async () => {
    const replied = await mail({ threadId: 't-settled' });
    await dueAlert(replied.id);
    await prisma.outgoingEmail.create({
      data: { userId: owner, gmailMessageId: 'reply-2', threadId: 't-settled', sentAt: new Date() },
    });
    const done = await mail();
    await dueAlert(done.id);
    await prisma.email.update({
      where: { id: done.id },
      data: { requestUserState: 'DONE', requestUserStateAt: new Date() },
    });
    await deliver();
    expect(sendNotification).not.toHaveBeenCalled();
    for (const { id } of [replied, done])
      expect(await alertOf(id)).toMatchObject({ status: 'SKIPPED', reason: 'settled' });
  });

  it('skips what is due while the account is suspended, and while it has no device', async () => {
    await prisma.user.update({ where: { id: owner }, data: { suspendedAt: new Date() } });
    const suspended = await mail();
    const notDue = await mail();
    await dueAlert(suspended.id);
    await dueAlert(notDue.id, { dueAt: new Date(Date.now() + 2 * DAY) });
    await deliver();
    expect(await alertOf(suspended.id)).toMatchObject({ status: 'SKIPPED', reason: 'suspended' });
    expect(await alertOf(notDue.id)).toMatchObject({ status: 'PENDING' });

    await prisma.user.update({ where: { id: owner }, data: { suspendedAt: null } });
    await prisma.pushDevice.deleteMany({ where: { userId: owner } });
    const noDevice = await mail();
    await dueAlert(noDevice.id);
    await deliver();
    expect(await alertOf(noDevice.id)).toMatchObject({ status: 'SKIPPED', reason: 'no_devices' });
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('tries a busy device again, by itself', async () => {
    failOn(PHONE, 503);
    const { id } = await mail();
    await dueAlert(id);
    await expect(deliver()).rejects.toThrow('Will retry');
    expect(await alertOf(id)).toMatchObject({
      status: 'PENDING',
      claimedAt: null,
      attemptCount: 1,
      sentDeviceIds: [await deviceId(LAPTOP)],
    });

    sendNotification.mockReset();
    sendNotification.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    await deliver();
    expect(sentTo()).toEqual([PHONE]);
    const alert = await alertOf(id);
    expect(alert).toMatchObject({ status: 'SENT', attemptCount: 2 });
    expect(alert?.sentDeviceIds).toHaveLength(2);
  });

  it('gives up on a device still busy at the fourth try', async () => {
    failOn(PHONE, 503);
    const { id } = await mail();
    await dueAlert(id);
    for (let run = 0; run < 3; run++) await expect(deliver()).rejects.toThrow('Will retry');
    await deliver();
    expect(await alertOf(id)).toMatchObject({ status: 'FAILED', reason: 'busy', attemptCount: 4 });
    expect(sentTo()).toEqual([LAPTOP, PHONE, PHONE, PHONE, PHONE].sort());
  });

  it('fails an alert a device refused, without another try', async () => {
    failOn(LAPTOP, 400);
    const { id } = await mail();
    await dueAlert(id);
    await deliver();
    expect(await alertOf(id)).toMatchObject({
      status: 'FAILED',
      reason: 'refused',
      sentDeviceIds: [await deviceId(PHONE)],
    });
  });

  it('counts an alert as sent when every device still there has it', async () => {
    failOn(PHONE, 410);
    const { id } = await mail();
    await dueAlert(id);
    await deliver();
    expect(await alertOf(id)).toMatchObject({ status: 'SENT' });
    expect(await prisma.pushDevice.count({ where: { userId: owner } })).toBe(1);
  });

  it('never sends an alert twice when two runs start at once', async () => {
    const { id } = await mail();
    await dueAlert(id);
    await startMailAlertWorker();
    const handler = queue.handlers.get('mail-alert-job')!;
    await Promise.all([1, 2].map(() => handler([{ data: { userId: owner } }])));
    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(await alertOf(id)).toMatchObject({ status: 'SENT', attemptCount: 1 });
  });

  it('sends nothing while the server has no alert keys', async () => {
    const { id } = await mail();
    await dueAlert(id);
    setServerKeys(false);
    await deliver();
    expect(sendNotification).not.toHaveBeenCalled();
    expect(await alertOf(id)).toMatchObject({ status: 'PENDING', attemptCount: 0 });
  });
});
