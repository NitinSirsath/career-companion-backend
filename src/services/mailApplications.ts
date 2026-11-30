/**
 * Applications the app makes from job mails by itself (owner, 27 Nov 2026): a confirmation, a
 * status update or a rejection of a job the user has no application for, as when NorthList Apply
 * never reported the job or the user applied by hand. Without it the job's mails stayed unlinked,
 * its rejection was lost and the Dashboard missed the job.
 *
 * The hourly upkeep runs it after waiting mails were matched, for mails at least two hours old,
 * so a job NorthList Apply reports soon is saved by Apply. A mail makes an application only when
 * the AI read its company, the user has no application at that company (open or archived), it is
 * not from a personal mailbox, nothing in its thread is a recruiter's or a career contact's mail,
 * and nobody decided on it: not the user, and not this rule before (\`applicationMadeAt\`), so an
 * application the user deleted is not made again. The mail is linked as the matcher links one, so
 * the user can still move it, and the company's other waiting mails follow. It sends no alert of
 * its own.
 */
import type { EmailCategory, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';
import { blockableDomain, companyDomain, senderDomain } from '../contracts/blockedSender';
import { lockUser, LOCK_NAMESPACE } from '../utils/advisoryLock';
import { logError, logEvent } from '../utils/log';
import { sameCompany } from './companyName';
import { applyMatch, threadDecision } from './matcher';
import { matchWaitingMails } from './waitingMails';

/** NorthList Apply reports a job minutes after it applies: a younger mail may still get it so. */
export const MAKE_AFTER_MS = 2 * 60 * 60 * 1000;
/** Mails looked at in one run, the newest. */
const RUN_LIMIT = 500;
/** A confirmation or status update of the user's own application, or a rejection of it. */
const ABOUT_AN_APPLICATION: EmailCategory[] = ['FOLLOW_UP', 'REJECTION'];
/** A thread with one of these is a pitch or a contact, not a job the user applied to. */
const NOT_APPLIED: EmailCategory[] = ['RECRUITER', 'CAREER_CONTACT'];

/**
 * The applied date of an application made from a mail, here or by "Create application": a
 * confirmation arrives when the user applies; other mail says nothing about that day.
 */
export const appliedAtOf = (mail: { receivedAt: Date | null; category: EmailCategory | null }) =>
  mail.category === 'FOLLOW_UP' ? mail.receivedAt : null;

/** A mailbox anyone can sign up to, not LinkedIn: a person wrote it, never a company's system. */
function fromPersonalMailbox(sender: string | null) {
  const domain = senderDomain(sender);
  return !!domain && companyDomain(domain) !== 'linkedin.com' && !blockableDomain(sender);
}

type Mail = Prisma.EmailGetPayload<{ include: { aiProcessingResult: true } }>;

/** The company to make an application for from this mail, under the user's lock; else null. */
async function companyToMake(tx: Prisma.TransactionClient, mail: Mail) {
  const company = mail.aiProcessingResult?.companyName;
  if (!company || mail.matchState !== 'UNMATCHED' || mail.matchConfirmedBy) return null;
  if (mail.applicationMadeAt || fromPersonalMailbox(mail.sender)) return null;
  if ((await threadDecision(tx, mail)).kind !== 'NONE') return null;
  const pitch = mail.threadId
    ? await tx.email.count({
        where: {
          userId: mail.userId,
          threadId: mail.threadId,
          aiProcessingResult: { is: { category: { in: NOT_APPLIED } } },
        },
      })
    : 0;
  if (pitch) return null;
  const applications = await tx.application.findMany({
    where: { userId: mail.userId },
    select: { companyName: true },
  });
  return applications.some((app) => sameCompany(app.companyName, company)) ? null : company;
}

/** Makes the application for one mail and links the mail to it. False when a rule said no. */
async function makeApplicationFrom(emailId: string, userId: string) {
  const made = await prisma.$transaction(async (tx) => {
    // The lock matching and "Create application" take, so neither decides on the mail meanwhile.
    await lockUser(tx, LOCK_NAMESPACE.emailMatches, userId);
    const mail = await tx.email.findUniqueOrThrow({
      where: { id: emailId },
      include: { aiProcessingResult: true },
    });
    const companyName = await companyToMake(tx, mail);
    if (!companyName || !mail.aiProcessingResult) return null;
    const read = mail.aiProcessingResult;
    const application = await tx.application.create({
      data: {
        userId,
        companyName,
        jobTitle: read.jobTitle,
        appliedAt: appliedAtOf({ receivedAt: mail.receivedAt, category: read.category }),
      },
    });
    await tx.email.update({ where: { id: emailId }, data: { applicationMadeAt: new Date() } });
    return { application, read };
  });
  if (!made) return false;
  await applyMatch(emailId, made.application.id, made.read, 'AI_AUTO');
  const linked = await prisma.email.count({
    where: { id: emailId, applicationId: made.application.id },
  });
  if (!linked) {
    // Overtaken between the two steps: no empty application stays behind.
    await prisma.application.deleteMany({
      where: { id: made.application.id, emails: { none: {} } },
    });
    return false;
  }
  await matchWaitingMails(userId, made.application.companyName);
  return true;
}

/** The hourly run, for every user. Returns how many applications were made. */
export async function makeApplicationsFromMails() {
  const mails = await prisma.email.findMany({
    where: {
      relevanceState: 'RELEVANT',
      matchState: 'UNMATCHED',
      matchConfirmedBy: null,
      applicationMadeAt: null,
      receivedAt: { lte: new Date(Date.now() - MAKE_AFTER_MS) },
      aiProcessingResult: {
        is: {
          category: { in: ABOUT_AN_APPLICATION },
          companyName: { not: null },
          fakeOfferWarning: null,
        },
      },
    },
    select: { id: true, userId: true },
    orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
    take: RUN_LIMIT,
  });
  let made = 0;
  // Oldest first: a confirmation makes the application, and its later rejection joins it.
  for (const { id, userId } of mails.reverse()) {
    try {
      if (await makeApplicationFrom(id, userId)) made++;
    } catch (err) {
      logError('application_from_mail_failed', { emailId: id }, err);
    }
  }
  if (made) logEvent('applications_made_from_mails', { made });
  return made;
}
