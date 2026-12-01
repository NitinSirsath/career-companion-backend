/**
 * Sends a user's mail alerts that are due (owner, 1 Dec 2026). Each device gets each alert once:
 * one alert per conversation, or from three conversations up one "N mails need you" alert. A mail
 * that stopped needing the user before its alert went out is skipped. When a push service was
 * busy, the run is tried again, and sends only to the devices that still miss the alert.
 */
import { createHash } from 'node:crypto';
import type { MailAlertKind, MailAlertStatus, Prisma, PushDevice } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { LOCK_NAMESPACE, lockUser } from '../../utils/advisoryLock';
import { vapidKeys } from '../../utils/config';
import { logDebug, logEvent, logWarn } from '../../utils/log';
import { requestOf } from '../emailRequest';
import { senderName } from '../mailSender';
import { isSuspended } from '../suspension';
import { alertStillWanted, conversationKey, GATHER_MS } from './mailAlerts';
import { AlertMessage, devicesOf, sendToDevice } from './webPush';

/** Tries per alert: the job's first run and its three retries. */
const MAX_ATTEMPTS = 4;
/** A claim this old belongs to a run that stopped; another run may take the alert. */
const CLAIM_TIMEOUT_MS = 5 * 60_000;
/** From this many conversations, one alert names them all. */
const SUMMARY_FROM = 3;
/** The summary names this many, then says how many more. */
const SUMMARY_NAMES = 3;
/** An alert shows this much of the step's words at most. */
const BODY_MAX = 180;

const ROW_INCLUDE = {
  email: {
    include: { aiProcessingResult: true, application: { select: { companyName: true } } },
  },
} satisfies Prisma.MailAlertInclude;
type Row = Prisma.MailAlertGetPayload<{ include: typeof ROW_INCLUDE }>;

/** One conversation's alert, and what each device did with it. */
interface Conversation {
  row: Row;
  key: string;
  name: string | null;
  text: string;
  /** The devices that have it: earlier runs' and this one's. */
  took: Set<string>;
  /** A device's push service was busy: worth another try. */
  busy: boolean;
}

/** One alert for one device, and the conversations it covers. */
interface Alert {
  message: AlertMessage;
  topic?: string;
  conversations: Conversation[];
}

/**
 * Sends what is due now and records it per alert. Throws only when a busy push service left an
 * alert unsent that may still go out, so the queue runs the job again.
 */
export async function deliverMailAlerts(userId: string) {
  if (!vapidKeys()) {
    logDebug('mail_alerts_skipped', { userId, reason: 'alerts_not_set_up' });
    return;
  }
  if (await isSuspended(userId)) return skipDue(userId, 'suspended');
  const devices = await devicesOf(userId);
  if (!devices.length) return skipDue(userId, 'no_devices');
  const rows = await claimDue(userId);
  if (!rows.length) return;
  const conversations = (await keepWanted(rows)).map(conversationOf);
  const settled = rows.length - conversations.length;
  if (!conversations.length) {
    logDebug('mail_alerts_skipped', { userId, reason: 'settled', count: settled });
    return;
  }
  await Promise.all(devices.map((device) => sendAll(device, conversations)));
  // A device the push service no longer knows, or refused three times, is gone now.
  const remaining = await prisma.pushDevice.findMany({
    where: { id: { in: devices.map((device) => device.id) } },
    select: { id: true },
  });
  const counts = await record(
    conversations,
    remaining.map((device) => device.id),
  );
  logEvent('mail_alerts_sent', { userId, devices: devices.length, settled, ...counts });
  if (counts.retrying) {
    logWarn('mail_alerts_retry', { userId, retrying: counts.retrying });
    throw new Error('A push service was busy. Will retry.');
  }
}

/** The user's alerts that are due, or nearly: those a sync queued together go out together. */
function dueWhere(userId: string): Prisma.MailAlertWhereInput {
  return {
    userId,
    status: 'PENDING',
    dueAt: { lte: new Date(Date.now() + GATHER_MS) },
    attemptCount: { lt: MAX_ATTEMPTS },
    OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(Date.now() - CLAIM_TIMEOUT_MS) } }],
  };
}

/** Alerts that can never go out: the account is suspended or has no device with alerts on. */
async function skipDue(userId: string, reason: 'suspended' | 'no_devices') {
  const { count } = await prisma.mailAlert.updateMany({
    where: dueWhere(userId),
    data: { status: 'SKIPPED', reason },
  });
  if (count) logDebug('mail_alerts_skipped', { userId, reason, count });
}

/** Takes the due alerts for this run, under the user's lock, so two runs never take the same one. */
function claimDue(userId: string): Promise<Row[]> {
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, LOCK_NAMESPACE.mailAlerts, userId);
    const due = await tx.mailAlert.findMany({ where: dueWhere(userId), select: { id: true } });
    if (!due.length) return [];
    const ids = due.map((row) => row.id);
    await tx.mailAlert.updateMany({
      where: { id: { in: ids } },
      data: { claimedAt: new Date(), attemptCount: { increment: 1 } },
    });
    return tx.mailAlert.findMany({
      where: { id: { in: ids } },
      include: ROW_INCLUDE,
      orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
    });
  });
}

/**
 * The alerts still wanted now; the others are skipped for good. Only a conversation's open request
 * is wanted, so there is at most one alert per conversation.
 */
async function keepWanted(rows: Row[]): Promise<Row[]> {
  const wanted: Row[] = [];
  for (const row of rows) {
    if (await alertStillWanted(row.email)) wanted.push(row);
    else
      await prisma.mailAlert.updateMany({
        where: { id: row.id },
        data: { status: 'SKIPPED', reason: 'settled' },
      });
  }
  return wanted;
}

/**
 * Named by the company the AI read, else the linked application's, else the sender's name. The
 * words are the step's as they are now, never the mail's text.
 */
function conversationOf(row: Row): Conversation {
  const { email } = row;
  const read = email.aiProcessingResult;
  const words = read ? requestOf(read, email.receivedAt)?.text : null;
  return {
    row,
    key: conversationKey(email),
    name:
      read?.companyName?.trim() ||
      email.application?.companyName.trim() ||
      senderName(email.sender) ||
      null,
    text: stepText(row.kind, words ?? null),
    took: new Set(row.sentDeviceIds),
    busy: false,
  };
}

function stepText(kind: MailAlertKind, words: string | null) {
  if (kind === 'FOLLOW_UP') return cut(words ? `Today: ${words}` : 'Follow up today');
  return cut(words || 'Open the mail to see what to do');
}

const cut = (text: string) => (text.length > BODY_MAX ? `${text.slice(0, BODY_MAX - 1)}…` : text);

/** Sends one device the alerts it does not have yet. A device that takes one is noted on it. */
async function sendAll(device: PushDevice, conversations: Conversation[]) {
  const missing = conversations.filter((conversation) => !conversation.took.has(device.id));
  for (const alert of alertsFor(missing)) {
    const outcome = await sendToDevice(device, alert.message, alert.topic);
    for (const conversation of alert.conversations) {
      if (outcome === 'sent') conversation.took.add(device.id);
      if (outcome === 'retryable') conversation.busy = true;
    }
    // The device was removed: nothing more can reach it.
    if (outcome === 'gone') return;
  }
}

function alertsFor(conversations: Conversation[]): Alert[] {
  if (!conversations.length) return [];
  if (conversations.length >= SUMMARY_FROM)
    return [{ message: summaryAlert(conversations), conversations }];
  return conversations.map((conversation) => ({
    message: {
      title: conversation.name ?? 'NorthList',
      body: conversation.text,
      url: `/mails/${encodeURIComponent(conversation.key)}`,
      tag: `mail-${conversation.key}`,
    },
    // The topic lets a push service replace this conversation's alert while it still waits.
    topic: createHash('sha256').update(conversation.key).digest('base64url').slice(0, 32),
    conversations: [conversation],
  }));
}

/** "3 mails need you: Acme Labs, Initech and Globex", opening Needs action. */
function summaryAlert(conversations: Conversation[]): AlertMessage {
  const needYou = `${conversations.length} mails need you`;
  const names = [
    ...new Set(conversations.flatMap((conversation) => conversation.name ?? [])),
  ].slice(0, SUMMARY_NAMES);
  const more = conversations.length - names.length;
  const listed = more ? [...names, `${more} more`] : names;
  return {
    title: 'NorthList',
    body: cut(names.length ? `${needYou}: ${joined(listed)}` : needYou),
    url: '/mails?request=open',
    tag: 'needs-action',
  };
}

/** "A, B and C". */
const joined = (items: string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0];

/**
 * Sent when every device still there has it. A busy push service keeps it for another try while
 * tries are left; anything else failed for good.
 */
async function record(conversations: Conversation[], remaining: string[]) {
  const counts = { alerts: conversations.length, sent: 0, failed: 0, retrying: 0 };
  for (const conversation of conversations) {
    const missing = remaining.filter((id) => !conversation.took.has(id));
    const sentDeviceIds = [...conversation.took];
    const data = recordedState(conversation, missing.length, sentDeviceIds.length);
    // updateMany: a mail deleted meanwhile took its alert with it, and the others still count.
    await prisma.mailAlert.updateMany({
      where: { id: conversation.row.id },
      data: { ...data, sentDeviceIds },
    });
    if (data.status === 'SENT') counts.sent++;
    else if (data.status === 'FAILED') counts.failed++;
    else counts.retrying++;
  }
  return counts;
}

function recordedState(
  conversation: Conversation,
  missing: number,
  took: number,
): { status: MailAlertStatus; sentAt?: Date; claimedAt?: null; reason?: string } {
  if (!missing && took) return { status: 'SENT', sentAt: new Date() };
  if (conversation.busy && conversation.row.attemptCount < MAX_ATTEMPTS)
    return { status: 'PENDING', claimedAt: null };
  return { status: 'FAILED', reason: failure(conversation, missing) };
}

/** busy: still busy at the last try. refused: a device refused it. gone: no device is left. */
function failure(conversation: Conversation, missing: number) {
  if (conversation.busy) return 'busy';
  return missing ? 'refused' : 'gone';
}
