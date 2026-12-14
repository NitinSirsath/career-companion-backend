/**
 * Replies the user wrote in Gmail itself, noted the moment the app reads their thread live (owner,
 * 14 Dec 2026), so a conversation leaves Needs action without waiting for the next sync. It is the
 * note the sync makes (`recordSentMessages` in `gmailSync.ts`): only the message's IDs and sent
 * time, only in a job conversation, and the AI reads the reply once. Best effort: the thread is
 * shown whether or not the note is written, and the next sync notes what was missed.
 */
import { Prisma } from '@prisma/client';
import type { gmail_v1 } from './google';
import { prisma } from '../db/prisma';
import type { MailThread } from '../contracts';
import { logError, logEvent } from '../utils/log';
import { isSentOnly } from './gmailSync';
import { fetchGmailThread, mailThreadText } from './mailbox';
import { noteSentForReading } from './replyReading';

type SentMessage = { id: string; sentAt: Date };

/** The thread's messages the user sent (not mail to themself), with a usable sent time. */
function sentMessages(messages: gmail_v1.Schema$Message[]): SentMessage[] {
  return messages.flatMap((message) => {
    const sentAt = message.internalDate ? new Date(Number(message.internalDate)) : null;
    return message.id && isSentOnly(message) && sentAt && !isNaN(sentAt.getTime())
      ? [{ id: message.id, sentAt }]
      : [];
  });
}

/** Notes one sent message. False when another request or the sync noted it a moment ago. */
async function noteOnce(userId: string, threadId: string, sent: SentMessage) {
  try {
    const recorded = await prisma.outgoingEmail.create({
      data: { userId, gmailMessageId: sent.id, threadId, sentAt: sent.sentAt },
    });
    // Only the request that wrote the note asks the AI to read the reply, so it is read once.
    await noteSentForReading(userId, recorded.id);
    return true;
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
    return false;
  }
}

/**
 * Notes the user's replies in a thread just read from Gmail that nothing has noted yet. Returns
 * how many were noted now: above 0, the conversation may have left Needs action.
 */
async function noteRepliesInThread(
  userId: string,
  threadId: string,
  messages: gmail_v1.Schema$Message[],
): Promise<number> {
  const sent = sentMessages(messages);
  if (!sent.length) return 0;
  try {
    // Only job conversations, as the sync: the app keeps nothing of the user's replies elsewhere.
    const held = await prisma.email.findFirst({
      where: { userId, threadId, relevanceState: { not: 'IRRELEVANT' } },
      select: { id: true },
    });
    if (!held) return 0;
    const known = await prisma.outgoingEmail.findMany({
      where: { userId, gmailMessageId: { in: sent.map((message) => message.id) } },
      select: { gmailMessageId: true },
    });
    const noted = new Set(known.map((row) => row.gmailMessageId));
    let count = 0;
    for (const message of sent)
      if (!noted.has(message.id) && (await noteOnce(userId, threadId, message))) count++;
    if (count) logEvent('thread_replies_noted', { userId, count });
    return count;
  } catch (err) {
    logError('thread_replies_not_noted', { userId }, err);
    return 0;
  }
}

/** A thread the user opens on the Mails page: its text, read live, and their replies in it noted. */
export async function openMailThread(userId: string, threadId: string): Promise<MailThread> {
  const fetched = await fetchGmailThread(userId, threadId);
  const [text, repliesNoted] = await Promise.all([
    mailThreadText(userId, threadId, fetched),
    noteRepliesInThread(userId, threadId, fetched.thread.messages ?? []),
  ]);
  return { ...text, repliesNoted };
}
