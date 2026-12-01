/**
 * Push alerts (owner, 30 Oct 2026): one alert to one device through its browser's push service,
 * signed with the VAPID keys. The server posts to the address the browser gave, so only https
 * addresses on the known push services are ever called. Keys are never logged, and an address
 * only by its host.
 */
import type { PushDevice } from '@prisma/client';
import webpush from 'web-push';
import { prisma } from '../../db/prisma';
import { vapidKeys } from '../../utils/config';
import { logEvent, logWarn } from '../../utils/log';

/** What an alert carries. The service worker shows `title` and `body` and opens `url` on a tap. */
export interface AlertMessage {
  title: string;
  body: string;
  url: string;
  /** One alert per tag on a device: a newer one with the same tag replaces it. */
  tag: string;
}

/**
 * sent: the push service took it. gone: the device is no longer there (404 or 410). retryable:
 * busy, down or unreachable. failed: refused for another reason.
 */
export type PushOutcome = 'sent' | 'gone' | 'retryable' | 'failed';

/** An alert older than a day is not worth showing any more. */
const ALERT_TTL_SECONDS = 24 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;

/** Google (Chrome, Edge on Android), Mozilla (Firefox), Apple (Safari) and Microsoft (Edge). */
const PUSH_HOSTS = [
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
];
const PUSH_HOST_ENDINGS = ['.push.apple.com', '.notify.windows.com'];

/** True for an https address on a known push service, with no port or credentials in it. */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return (
    url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    (PUSH_HOSTS.includes(host) || PUSH_HOST_ENDINGS.some((ending) => host.endsWith(ending)))
  );
}

/** The push service's host, the only part of an address that is logged. */
export function pushHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return 'invalid';
  }
}

export const devicesOf = (userId: string) => prisma.pushDevice.findMany({ where: { userId } });

/** A device refused this many times in a row is removed (owner, 1 Dec 2026). */
const MAX_REFUSALS = 3;

/**
 * Sends one alert to one device and keeps the device list right: a device that took it notes
 * the time and starts its refusals again; one the push service no longer knows, or refused three
 * times in a row, is removed. Never throws.
 */
export async function sendToDevice(
  device: PushDevice,
  message: AlertMessage,
  topic?: string,
): Promise<PushOutcome> {
  // Without the server's keys nothing reaches a push service, so the device refused nothing.
  const keys = vapidKeys();
  if (!keys) return 'failed';
  const outcome = await sendAlert(device, keys, message, topic);
  if (outcome === 'sent')
    await prisma.pushDevice.updateMany({
      where: { id: device.id },
      data: { lastUsedAt: new Date(), failCount: 0 },
    });
  if (outcome === 'gone') await prisma.pushDevice.deleteMany({ where: { id: device.id } });
  if (outcome === 'failed') await countRefusal(device);
  return outcome;
}

/** A refusal keeps the device until the third in a row: one bad answer may pass. */
async function countRefusal(device: PushDevice) {
  await prisma.pushDevice.updateMany({
    where: { id: device.id },
    data: { failCount: { increment: 1 } },
  });
  const { count } = await prisma.pushDevice.deleteMany({
    where: { id: device.id, failCount: { gte: MAX_REFUSALS } },
  });
  if (count)
    logEvent('push_device_removed', { host: pushHost(device.endpoint), reason: 'refused' });
}

async function sendAlert(
  device: PushDevice,
  keys: NonNullable<ReturnType<typeof vapidKeys>>,
  message: AlertMessage,
  topic?: string,
): Promise<PushOutcome> {
  if (!isAllowedPushEndpoint(device.endpoint)) return 'failed';
  try {
    await webpush.sendNotification(
      { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
      JSON.stringify(message),
      {
        vapidDetails: keys,
        TTL: ALERT_TTL_SECONDS,
        urgency: 'high',
        timeout: SEND_TIMEOUT_MS,
        ...(topic ? { topic } : {}),
      },
    );
    return 'sent';
  } catch (error) {
    const status = statusOf(error);
    const outcome = outcomeOf(error, status);
    logWarn('push_alert_failed', { host: pushHost(device.endpoint), status, outcome });
    return outcome;
  }
}

/** The push service's HTTP answer, when there was one. */
function statusOf(error: unknown): number | undefined {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' ? status : undefined;
}

function outcomeOf(error: unknown, status: number | undefined): PushOutcome {
  if (status === 404 || status === 410) return 'gone';
  if (status === 429 || (status !== undefined && status >= 500)) return 'retryable';
  if (status !== undefined) return 'failed';
  // No answer: the network failed or timed out (worth another try), or the device's keys could
  // not seal the message (they never will).
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : '';
  return typeof code === 'string' || /timeout/i.test(message) ? 'retryable' : 'failed';
}
