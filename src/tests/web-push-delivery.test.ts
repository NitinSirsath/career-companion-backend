// Push alerts moved from the steps to the mails (owner, 1 Dec 2026): a new step queues only its
// Discord notification, and a push job queued before the change sends nothing. A device keeps
// its place until its push service says it is gone, or refuses three times in a row.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebPushError } from 'web-push';
import { prisma } from '../db/prisma';
import { startWebPushNotificationWorker } from '../jobs/notificationJob';
import { enqueueNotificationJob } from '../services/enqueue';
import { sendToDevice } from '../services/notifications/webPush';

const { sendNotification, queue } = vi.hoisted(() => ({
  sendNotification: vi.fn(),
  queue: {
    send: vi.fn(),
    handlers: new Map<string, (jobs: { data: { actionId: string } }[]) => Promise<void>>(),
  },
}));
vi.mock('web-push', async (importOriginal) => {
  const actual = await importOriginal<typeof import('web-push')>();
  return { ...actual, default: { ...actual, sendNotification }, sendNotification };
});
vi.mock('../services/queue', () => ({
  getQueue: vi.fn(async () => ({
    send: queue.send,
    work: async (
      name: string,
      handler: (jobs: { data: { actionId: string } }[]) => Promise<void>,
    ) => {
      queue.handlers.set(name, handler);
    },
  })),
  stopQueue: vi.fn(),
}));

const DOMAIN = '@push-delivery.test';
const SERVER_KEYS = {
  VAPID_PUBLIC_KEY: 'server-public-key',
  VAPID_PRIVATE_KEY: 'server-private-key',
  VAPID_SUBJECT: 'mailto:alerts@northlist.test',
};
const PHONE = 'https://fcm.googleapis.com/fcm/send/phone';
const SENT = { statusCode: 201, body: '', headers: {} };
const ALERT = { title: 'NorthList', body: 'Hello', url: '/', tag: 'test' };
let userId: string;
let appId: string;

function setServerKeys(on: boolean) {
  for (const [name, value] of Object.entries(SERVER_KEYS)) process.env[name] = on ? value : '';
}

const pushError = (status: number) =>
  new WebPushError('Received unexpected response code', status, {}, '', PHONE);
const phone = () => prisma.pushDevice.findUnique({ where: { endpoint: PHONE } });

beforeAll(async () => {
  await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  userId = (await prisma.user.create({ data: { email: `owner${DOMAIN}` } })).id;
  appId = (
    await prisma.application.create({
      data: { userId, companyName: 'Acme', jobTitle: 'Frontend Developer' },
    })
  ).id;
});
beforeEach(async () => {
  await prisma.pushDevice.deleteMany({ where: { userId } });
  await prisma.pushDevice.create({
    data: { userId, endpoint: PHONE, p256dh: 'BPphone', auth: 'phone' },
  });
  sendNotification.mockReset();
  sendNotification.mockResolvedValue(SENT);
  queue.send.mockReset();
  setServerKeys(true);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  setServerKeys(false);
  await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
});

describe('the push alert per step is gone', () => {
  it('queues only the Discord notification for a new step', async () => {
    await enqueueNotificationJob('step-1');
    expect(queue.send.mock.calls).toEqual([
      [
        'discord-notification-job',
        { actionId: 'step-1' },
        expect.objectContaining({ singletonKey: 'notify-discord-step-1', retryLimit: 3 }),
      ],
    ]);
  });

  it('completes a push job queued before the change and sends nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const action = await prisma.action.create({
      data: { applicationId: appId, type: 'ACTION_REQUIRED', description: 'Reply' },
    });
    await startWebPushNotificationWorker();
    await queue.handlers.get('web-push-notification-job')!([{ data: { actionId: action.id } }]);
    expect(sendNotification).not.toHaveBeenCalled();
    expect(await prisma.notificationDelivery.count({ where: { actionId: action.id } })).toBe(0);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
      expect.objectContaining({ event: 'notification_skipped', reason: 'moved_to_mail_alerts' }),
    );
  });
});

describe('a device the push service refuses', () => {
  it('is removed at the third refusal in a row; a taken alert starts the count again', async () => {
    sendNotification.mockRejectedValue(pushError(403));
    const device = (await phone())!;
    expect(await sendToDevice(device, ALERT)).toBe('failed');
    expect(await sendToDevice(device, ALERT)).toBe('failed');
    expect(await phone()).toMatchObject({ failCount: 2 });

    sendNotification.mockResolvedValueOnce(SENT);
    expect(await sendToDevice(device, ALERT)).toBe('sent');
    expect(await phone()).toMatchObject({ failCount: 0 });

    for (let refusal = 0; refusal < 2; refusal++) await sendToDevice(device, ALERT);
    expect(await phone()).toMatchObject({ failCount: 2 });
    await sendToDevice(device, ALERT);
    expect(await phone()).toBeNull();
  });

  it('is removed at once when its push service says it is gone', async () => {
    sendNotification.mockRejectedValue(pushError(410));
    expect(await sendToDevice((await phone())!, ALERT)).toBe('gone');
    expect(await phone()).toBeNull();
  });

  it('keeps its count while the push service is busy, or the server has no keys', async () => {
    sendNotification.mockRejectedValue(pushError(503));
    const device = (await phone())!;
    expect(await sendToDevice(device, ALERT)).toBe('retryable');
    setServerKeys(false);
    for (let send = 0; send < 3; send++) expect(await sendToDevice(device, ALERT)).toBe('failed');
    expect(await phone()).toMatchObject({ failCount: 0 });
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });
});
