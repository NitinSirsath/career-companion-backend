/**
 * Mail alerts (owner, 1 Dec 2026): one push alert per mail that needs the user, decided once, when
 * the AI first reads the mail. The rule is the one Needs action lists by, so a mail that is missed,
 * replied to, done or closed never alerts. A reanalysis, "Read again", the upkeep job and a link to
 * an application never make one: an old mail never alerts because something changed around it.
 * `mailAlertDelivery.ts` sends them when due.
 */
import type { AIProcessingResult, Email, MailAlertKind } from '@prisma/client';
import { resolveTemporal } from '../../contracts/temporal';
import { prisma } from '../../db/prisma';
import type { ParsedDeadline } from '../../utils/actionDeadline';
import { gmailScheduleConfig, vapidKeys } from '../../utils/config';
import { logDebug, logError } from '../../utils/log';
import { conversationRows } from '../conversationQuery';
import { localDay } from '../dashboardMetrics';
import { requestOf } from '../emailRequest';
import { enqueueMailAlert } from '../enqueue';

/** Only a mail this new alerts: by then an older one is no news. */
const MAX_MAIL_AGE_MS = 24 * 60 * 60 * 1000;
/** A step waits this long, so the mails of one sync go out together. */
export const GATHER_MS = 60_000;
/** A follow-up alerts on its day at this time, in the app's time zone. */
const FOLLOW_UP_TIME = '09:00';

type AlertMail = Pick<Email, 'id' | 'userId' | 'threadId' | 'applicationId'> & {
  aiProcessingResult: Pick<AIProcessingResult, 'fakeOfferWarning'> | null;
};

/** The mail's conversation, keyed as the Mails page keys it: its thread, else the mail itself. */
export const conversationKey = (email: Pick<Email, 'id' | 'threadId'>) =>
  email.threadId ?? email.id;

/**
 * True while the mail's alert is still wanted: the mail is its conversation's open request as Needs
 * action lists it, it is no fake offer, and its application is not archived.
 */
export async function alertStillWanted(email: AlertMail): Promise<boolean> {
  if (email.aiProcessingResult?.fakeOfferWarning) return false;
  const [row] = await conversationRows(prisma, email.userId, {
    request: 'open',
    key: conversationKey(email),
  });
  if (row?.requestEmailId !== email.id) return false;
  if (!email.applicationId) return true;
  const application = await prisma.application.findUnique({
    where: { id: email.applicationId },
    select: { archivedAt: true },
  });
  return !application?.archivedAt;
}

/**
 * Decides the alert of a mail the AI has just read for the first time, and queues its send. Never
 * a second alert for one mail. Never throws: an alert must not stop a mail from being read.
 */
export async function queueMailAlert(emailId: string) {
  try {
    const alert = await alertFor(emailId);
    if (!alert) return;
    const { count } = await prisma.mailAlert.createMany({ data: [alert], skipDuplicates: true });
    if (!count) return;
    await enqueueMailAlert(alert.userId, alert.dueAt);
    logDebug('mail_alert_queued', { emailId, kind: alert.kind });
  } catch (error) {
    logError('mail_alert_queue_failed', { emailId }, error);
  }
}

/** The mail's alert, or null when it gets none. */
async function alertFor(emailId: string) {
  if (!vapidKeys()) return null;
  const email = await prisma.email.findUnique({
    where: { id: emailId },
    include: { aiProcessingResult: true },
  });
  const read = email?.aiProcessingResult;
  if (!email?.receivedAt || !read) return null;
  if (Date.now() - email.receivedAt.getTime() > MAX_MAIL_AGE_MS) return null;
  const request = requestOf(read, email.receivedAt);
  if (!request) return null;
  const soonest = new Date(Date.now() + GATHER_MS);
  const kind: MailAlertKind = request.kind === 'ACTION' ? 'STEP' : 'FOLLOW_UP';
  const dueAt = kind === 'STEP' ? soonest : followUpDueAt(request.deadline, soonest);
  if (!dueAt || !(await alertStillWanted(email))) return null;
  return { userId: email.userId, emailId, kind, dueAt };
}

/**
 * A follow-up alerts on its day at 9 AM in the app's time zone (owner, 1 Dec 2026), or soon when
 * that time is near or past. null when the app cannot read its date: then it never alerts.
 */
function followUpDueAt(deadline: ParsedDeadline, soonest: Date): Date | null {
  if (!deadline.deadline) return null;
  const { timezone } = gmailScheduleConfig();
  // A date alone is kept at 00:00 UTC; a date with a time counts on the day it falls on here.
  const day =
    deadline.precision === 'DATE'
      ? deadline.deadline.toISOString().slice(0, 10)
      : localDay(deadline.deadline, timezone);
  const { instant } = resolveTemporal({
    date: day,
    time: FOLLOW_UP_TIME,
    sourceTimeZone: timezone,
  });
  // A clock change that skips or repeats 9 AM leaves no single instant: 9 AM UTC is near enough.
  const at = new Date(instant ?? `${day}T${FOLLOW_UP_TIME}:00.000Z`);
  return at > soonest ? at : soonest;
}

