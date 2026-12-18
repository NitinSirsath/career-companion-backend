/**
 * Deleting the account (owner, 18 Dec 2026): the user asks in the app, and the account and all
 * that NorthList keeps for it are deleted at once and for good. Gmail itself is never changed.
 */
import { prisma } from '../db/prisma';
import { AppError } from '../errors';
import { LOCK_NAMESPACE, lockUser } from '../utils/advisoryLock';
import { logEvent } from '../utils/log';
import { connectedAccessToken } from './gmailConnection';
import { revokeGmailAccess } from './googleOAuth';
import { ensureTestAccounts, isTestAccountEmail, usesSandbox } from './testAccounts';

/** A large account has thousands of mails with their AI rows; the default 5 seconds is too short. */
const TX_OPTIONS = { maxWait: 15_000, timeout: 60_000 };

/**
 * Deletes the user and, by cascade, every row that belongs to them: mails, AI results,
 * applications with their steps, history and agenda, replies, the Gmail connection with its
 * tokens, AI settings and keys, NorthList Apply tokens and records, portal accounts, alert devices
 * and the day counts. The rows that only name the user go too: their sessions on every device,
 * failed sign-in tries and an invite request sent with the same email.
 *
 * `typedEmail` is the account's email as the user typed it to confirm. Google is asked to cancel
 * the Gmail access after the delete, so a slow or failing Google never keeps the data.
 */
export async function deleteAccount(userId: string, typedEmail: string): Promise<void> {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true },
  });
  const email = user.email.trim().toLowerCase();
  if (typedEmail !== email)
    throw new AppError(400, 'EMAIL_MISMATCH', "This is not your account's email.");
  // A sandbox mailbox holds no Google grant.
  const accessToken = (await usesSandbox(userId)) ? null : await connectedAccessToken(userId);

  await prisma.$transaction(async (tx) => {
    // The AI's reading and NorthList Apply's intake write under these locks: a write under way
    // finishes first, and none starts for an account that is going.
    await lockUser(tx, LOCK_NAMESPACE.emailMatches, userId);
    await lockUser(tx, LOCK_NAMESPACE.externalSubmissions, userId);
    await tx.user.delete({ where: { id: userId } });
    await tx.session.deleteMany({ where: { sess: { path: ['userId'], equals: userId } } });
    await tx.loginAttempt.deleteMany({ where: { email } });
    await tx.releaseInvite.deleteMany({ where: { email } });
  }, TX_OPTIONS);

  if (accessToken !== null) await revokeGmailAccess(accessToken);
  // A test account is shared: it comes back empty, with the password from the setting.
  if (isTestAccountEmail(email)) await ensureTestAccounts();
  logEvent('account_deleted', { gmailAccessCancelled: accessToken !== null });
}
