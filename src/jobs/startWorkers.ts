import { startAiResumeWorker } from './aiResumeJob';
import { startGmailScheduledSync } from './gmailScheduledSyncJob';
import { GMAIL_SCHEDULE_QUEUE } from '../services/gmailSchedule';
import { startGmailSyncWorker } from './gmailSyncJob';
import { MAIL_CLEANUP_QUEUE, startMailCleanupWorker } from './mailCleanupJob';
import { DECLINE_CLOSE_QUEUE, startDeclineCloseWorker } from './declineCloseJob';
import { startEmailProcessingWorker } from './emailProcessingJob';
import {
  startMailAlertWorker,
  startNotificationWorker,
  startWebPushNotificationWorker,
} from './notificationJob';
import { startRelevanceTriageWorker } from './relevanceTriageJob';
import { startReanalysisWorker } from './reanalysisJob';
import { startReplyReadingWorker } from './replyReadingJob';
import { REQUEST_UPKEEP_QUEUE, startRequestUpkeepWorker } from './requestUpkeepJob';
import { MAIL_ALERT_JOB, WEB_PUSH_NOTIFICATION_JOB } from '../services/enqueue';
import { stopQueue, QUEUE_NAMES } from '../services/queue';
import { errorCategory } from '../utils/errorCategory';
import { logEvent, logError } from '../utils/log';

export interface WorkerRegistration {
  queue: string;
  start: () => Promise<void>;
  failureEvent: string;
}
export function defaultWorkers(): WorkerRegistration[] {
  return [
    {
      queue: GMAIL_SCHEDULE_QUEUE,
      start: () => startGmailScheduledSync(),
      failureEvent: 'gmail_schedule_start_failed',
    },
    {
      queue: QUEUE_NAMES[2],
      start: startGmailSyncWorker,
      failureEvent: 'gmail_worker_start_failed',
    },
    {
      queue: QUEUE_NAMES[0],
      start: startEmailProcessingWorker,
      failureEvent: 'email_worker_start_failed',
    },
    {
      queue: QUEUE_NAMES[1],
      start: startNotificationWorker,
      failureEvent: 'notification_worker_start_failed',
    },
    {
      queue: WEB_PUSH_NOTIFICATION_JOB,
      start: startWebPushNotificationWorker,
      failureEvent: 'web_push_worker_start_failed',
    },
    {
      queue: MAIL_ALERT_JOB,
      start: startMailAlertWorker,
      failureEvent: 'mail_alert_worker_start_failed',
    },
    {
      queue: QUEUE_NAMES[3],
      start: startRelevanceTriageWorker,
      failureEvent: 'relevance_triage_worker_start_failed',
    },
    {
      queue: QUEUE_NAMES[4],
      start: startAiResumeWorker,
      failureEvent: 'ai_resume_worker_start_failed',
    },
    {
      queue: QUEUE_NAMES[5],
      start: startReplyReadingWorker,
      failureEvent: 'reply_reading_worker_start_failed',
    },
    {
      queue: MAIL_CLEANUP_QUEUE,
      start: startMailCleanupWorker,
      failureEvent: 'mail_cleanup_worker_start_failed',
    },
    {
      queue: DECLINE_CLOSE_QUEUE,
      start: startDeclineCloseWorker,
      failureEvent: 'decline_close_worker_start_failed',
    },
    {
      queue: QUEUE_NAMES[9],
      start: startReanalysisWorker,
      failureEvent: 'reanalysis_worker_start_failed',
    },
    {
      queue: REQUEST_UPKEEP_QUEUE,
      start: startRequestUpkeepWorker,
      failureEvent: 'request_upkeep_worker_start_failed',
    },
  ];
}
export async function startWorkers(
  workers = defaultWorkers(),
  options: {
    maxAttempts?: number;
    sleep?: (ms: number) => Promise<void>;
    isShuttingDown?: () => boolean;
    onGiveUp?: () => void;
    stop?: () => Promise<void>;
  } = {},
): Promise<boolean> {
  const {
    maxAttempts = 8,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    isShuttingDown = () => false,
    onGiveUp = () => process.exit(1),
    stop = stopQueue,
  } = options;
  let pending = workers;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (isShuttingDown()) return false;
    const results = await Promise.allSettled(pending.map((worker) => worker.start()));
    if (isShuttingDown()) return false;
    const failed: WorkerRegistration[] = [];
    const retryInMs = attempt === maxAttempts ? null : Math.min(2000 * 2 ** (attempt - 1), 30_000);
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        const worker = pending[i];
        failed.push(worker);
        logError(worker.failureEvent, {
          queue: worker.queue,
          attempt,
          maxAttempts,
          retryInMs,
          ...errorCategory(result.reason),
        });
      }
    });
    if (!failed.length) {
      logEvent('workers_ready', {
        queues: workers.map((w) => w.queue),
        attempts: attempt,
      });
      return true;
    }
    pending = failed;
    if (retryInMs !== null) await sleep(retryInMs);
  }
  if (isShuttingDown()) return false;
  logError('worker_start_gave_up', {
    queues: pending.map((w) => w.queue),
    attempts: maxAttempts,
  });
  await stop().catch(() => undefined);
  if (!isShuttingDown()) onGiveUp();
  return false;
}
