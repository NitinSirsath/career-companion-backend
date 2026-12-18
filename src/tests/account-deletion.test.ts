import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { randomBytes, randomUUID } from 'node:crypto';

vi.mock('../services/googleOAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/googleOAuth')>()),
  revokeGmailAccess: vi.fn(async () => undefined),
}));

import { app } from '../index';
import { prisma } from '../db/prisma';
import { revokeGmailAccess } from '../services/googleOAuth';
import { ensureTestAccounts } from '../services/testAccounts';
import { encryptToken } from '../utils/gmailTokenEncryption';
import { hashPassword } from '../utils/passwordHash';

const DOMAIN = 'account-deletion.test';
const PASSWORD = 'correct horse battery';
const TEST_ACCOUNT = `shared@${DOMAIN}`;
const TEST_ACCOUNT_PASSWORD = 'a fixed test account password';

const remove = (agent: ReturnType<typeof request.agent>, email: string) =>
  agent.post('/api/auth/delete-account').send({ email });

async function signedIn(email: string) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return agent;
}

/** Rows of this user in every table that has a `userId` column, by table. */
async function rowsOf(userId: string) {
  const tables = await prisma.$queryRaw<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'userId'`;
  const counts: Record<string, number> = {};
  for (const { table_name: table } of tables) {
    const [{ count }] = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT count(*) FROM "${table}" WHERE "userId" = $1::uuid`,
      userId,
    );
    if (count > 0n) counts[table] = Number(count);
  }
  return counts;
}

/** An account with a row in every kind of data the app keeps. */
async function fullAccount(email: string) {
  const user = await prisma.user.create({
    data: { email, name: 'Dana', passwordHash: await hashPassword(PASSWORD) },
  });
  const userId = user.id;
  const application = await prisma.application.create({
    data: { userId, companyName: 'Northwind' },
  });
  const applicationId = application.id;
  const mail = await prisma.email.create({
    data: {
      userId,
      gmailMessageId: `mail-${randomUUID()}`,
      threadId: 'thread-1',
      subject: 'Interview availability',
      sender: 'Recruiter <recruiter@northwind.example>',
      receivedAt: new Date(),
      relevanceState: 'RELEVANT',
      processingState: 'COMPLETED',
      matchState: 'MATCHED',
      matchConfirmedBy: 'AI_AUTO',
      applicationId,
      aiProcessingResult: {
        create: {
          provider: 'fixture',
          model: 'fixture',
          contractVersion: 'extraction/v2',
          processingStatus: 'COMPLETED',
          relevanceDecision: 'RELEVANT',
        },
      },
    },
  });
  const emailId = mail.id;
  await prisma.action.create({
    data: { applicationId, emailId, origin: 'EMAIL', type: 'ACTION_REQUIRED' },
  });
  await prisma.applicationEvent.create({
    data: { applicationId, emailId, type: 'EMAIL_PROCESSED' },
  });
  await prisma.statusChange.create({
    data: { applicationId, emailId, source: 'AI', changedAt: new Date() },
  });
  await prisma.agendaItem.create({
    data: {
      userId,
      applicationId,
      emailId,
      candidateKey: 'interview-1',
      extractionVersion: 'extraction/v3',
      suggestion: {},
      precision: 'UNRESOLVED',
    },
  });
  await prisma.outgoingEmail.create({
    data: { userId, gmailMessageId: 'sent-1', threadId: 'thread-1', sentAt: new Date() },
  });
  await prisma.mailReply.create({ data: { userId, id: randomUUID(), threadId: 'thread-1' } });
  await prisma.mailAlert.create({ data: { userId, emailId, kind: 'STEP', dueAt: new Date() } });
  await prisma.blockedSender.create({
    data: { userId, domain: 'spam.example', source: 'MENU' },
  });
  await prisma.gmailConnection.create({
    data: {
      userId,
      gmailEmail: email,
      status: 'CONNECTED',
      accessToken: encryptToken('access-token'),
      refreshToken: encryptToken('refresh-token'),
    },
  });
  await prisma.aIConfiguration.create({
    data: {
      userId,
      provider: 'career-companion',
      consentDisclosure: 'v1',
      consentedAt: new Date(),
    },
  });
  await prisma.aIUsageDay.create({ data: { userId, day: '2026-12-18' } });
  await prisma.mailScanDay.create({ data: { userId, day: '2026-12-18' } });
  const token = await prisma.integrationToken.create({
    data: {
      userId,
      name: 'Laptop',
      tokenHash: randomBytes(32).toString('hex'),
      displayPrefix: 'ccmcp_fixture',
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  const portalAccount = await prisma.portalAccount.create({
    data: {
      userId,
      companyKey: 'northwind',
      company: 'Northwind',
      signInUrl: 'https://jobs.northwind.example/sign-in',
      signInHost: 'jobs.northwind.example',
      loginEmail: email,
    },
  });
  await prisma.externalSubmission.create({
    data: {
      userId,
      tokenId: token.id,
      applicationId,
      portalAccountId: portalAccount.id,
      source: 'AUTOMATION',
      sourceRecordRef: '2026-12-18/10:00:00',
      platform: 'Workday',
      company: 'Northwind',
      jobTitle: 'Engineer',
      submittedAt: new Date(),
      matchState: 'LINKED',
      resolvedBy: 'AUTOMATIC',
      resolvedAt: new Date(),
    },
  });
  await prisma.notSubmittedJob.create({
    data: {
      userId,
      source: 'AUTOMATION',
      sourceRecordRef: '2026-12-18/10:05:00',
      outcome: 'SKIPPED',
      platform: 'Workday',
      company: 'Contoso',
      jobTitle: 'Engineer',
      reason: 'Not a fit',
      loggedAt: new Date(),
    },
  });
  await prisma.setupCode.create({
    data: {
      userId,
      codeHash: randomUUID(),
      name: 'Laptop',
      expiresAt: new Date(Date.now() + 600_000),
    },
  });
  await prisma.pushDevice.create({
    data: { userId, endpoint: `https://push.example/${randomUUID()}`, p256dh: 'key', auth: 'auth' },
  });
  const message = await prisma.ownerMessage.create({ data: { userId, text: 'Hello' } });
  await prisma.ownerMessageDismissal.create({ data: { userId, messageId: message.id } });
  await prisma.reanalysisRun.create({ data: { userId } });
  await prisma.loginAttempt.create({ data: { email, ip: '203.0.113.7' } });
  await prisma.releaseInvite.create({ data: { email, source: 'FRIEND' } });
  return user;
}