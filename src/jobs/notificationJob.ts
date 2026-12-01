import {
  MAIL_ALERT_JOB,
  MailAlertJobData,
  NOTIFICATION_JOB,
  NotificationJobData,
  WEB_PUSH_NOTIFICATION_JOB,
} from '../services/enqueue';
import { getQueue } from '../services/queue';
import { deliverActionNotification } from '../services/notifications/delivery';
import { DiscordProvider } from '../services/notifications/DiscordProvider';
import { deliverMailAlerts } from '../services/notifications/mailAlertDelivery';
import { logDebug, logEvent } from '../utils/log';

export async function startNotificationWorker() {
  const queue = await getQueue();
  const discordProvider = new DiscordProvider();

  await queue.work(NOTIFICATION_JOB, async (jobs: { id: string; data: NotificationJobData }[]) => {
    await deliverActionNotification(jobs[0].data.actionId, discordProvider);
  });
  logDebug('worker_registered', { queue: NOTIFICATION_JOB });
}
 
/**
 * Push alerts per action moved to the mails (owner, 1 Dec 2026). This worker stays one release, so
 * the jobs queued before the change complete and send nothing.
 */
export async function startWebPushNotificationWorker() {
  const queue = await getQueue();
  await queue.work(
    WEB_PUSH_NOTIFICATION_JOB,
    async (jobs: { id: string; data: NotificationJobData }[]) => {
      logEvent('notification_skipped', {
        reason: 'moved_to_mail_alerts',
        actionId: jobs[0].data.actionId,
      });
    },
  );
  logDebug('worker_registered', { queue: WEB_PUSH_NOTIFICATION_JOB });
}

/** Mail alerts have their own queue, so a slow push service never holds up Discord. */
export async function startMailAlertWorker() {
  const queue = await getQueue();
  await queue.work(MAIL_ALERT_JOB, async (jobs: { id: string; data: MailAlertJobData }[]) => {
    await deliverMailAlerts(jobs[0].data.userId);
  });
  logDebug('worker_registered', { queue: MAIL_ALERT_JOB });
}