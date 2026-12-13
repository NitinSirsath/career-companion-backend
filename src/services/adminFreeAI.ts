/**
 * The owner's AI controls on the Admin page (owner, 13 Dec 2026): try the free AI again at once
 * instead of waiting for its next try, switch it off and on, and send one account's waiting mails
 * to the AI again. Nothing here reads a mail.
 */
import type { AdminFreeAI } from '../contracts/admin';
import { prisma } from '../db/prisma';
import { AppError } from '../errors';
import { logEvent } from '../utils/log';
import { FREE_AI_PROVIDER, freeAIAvailable, freeAIOnServer } from './ai/freeAI';
import { freeAISwitchedOff, saveFreeAISwitch } from './ai/freeAISwitch';
import { reofferPendingEmails } from './ai/offer';
import { resumeAfterPause } from './ai/usage';

export const freeAIState = (): AdminFreeAI => ({
  onServer: freeAIOnServer(),
  switchedOff: freeAISwitchedOff(),
});

/**
 * Queues the read of every account on the free AI that has waiting mail, as when a pause ends.
 * Suspended accounts stay as they are. Returns how many accounts.
 */
async function resumeFreeAIAccounts(): Promise<number> {
  const rows = await prisma.aIConfiguration.findMany({
    where: {
      provider: FREE_AI_PROVIDER,
      user: { suspendedAt: null, emails: { some: { processingState: 'PENDING' } } },
    },
    select: { userId: true },
  });
  const now = new Date();
  for (const { userId } of rows) await resumeAfterPause(userId, now);
  return rows.length;
}

/**
 * "Try free AI now", for right after a top-up: ends every shared pause of the free AI and reads
 * everyone's waiting mails. If OpenRouter still refuses, the first call pauses it again and the
 * owner is told again.
 */
export async function retryFreeAINow(): Promise<number> {
  if (!freeAIAvailable())
    throw new AppError(409, 'FREE_AI_OFF', 'The free AI is off. Turn it on first.');
  const { count } = await prisma.freeAIPause.deleteMany({});
  const accounts = await resumeFreeAIAccounts();
  logEvent('free_ai_retried_by_admin', { endedPauses: count, accounts });
  return accounts;
}

/** Switches the free AI off or on; on reads the mails that waited while it was off. */
export async function switchFreeAI(off: boolean): Promise<AdminFreeAI> {
  await saveFreeAISwitch(off);
  const accounts = off ? 0 : await resumeFreeAIAccounts();
  logEvent('free_ai_switched_by_admin', { off, accounts });
  return freeAIState();
}

/**
 * Sends one account's waiting mails to the AI again, for an account that looks stuck. A pause or a
 * daily limit still holds them, as for the user's own "Read waiting mails now". Returns how many
 * went.
 */
export async function readAccountWaitingMails(userId: string): Promise<number> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { suspendedAt: true },
  });
  if (!user) throw new AppError(404, 'NOT_FOUND', 'This account does not exist.');
  if (user.suspendedAt)
    throw new AppError(409, 'ACCOUNT_SUSPENDED', 'This account is suspended. Resume it first.');
  const offered = await reofferPendingEmails(userId);
  logEvent('waiting_mails_offered_by_admin', { userId, offered });
  return offered;
}
