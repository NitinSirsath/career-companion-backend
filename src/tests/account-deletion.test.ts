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

async function cleanUp() {
  await prisma.loginAttempt.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
  await prisma.releaseInvite.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
}

beforeEach(async () => {
  await cleanUp();
  vi.mocked(revokeGmailAccess).mockClear();
});
afterEach(() => vi.unstubAllEnvs());
afterAll(cleanUp);

describe('POST /api/auth/delete-account', () => {
  it('deletes the account and all its data, and leaves other accounts alone', async () => {
    const email = `dana@${DOMAIN}`;
    const user = await fullAccount(email);
    const other = await fullAccount(`other@${DOMAIN}`);
    const before = await rowsOf(user.id);
    // The fixture really has a row in the main kinds of data.
    for (const table of ['emails', 'applications', 'gmail_connections', 'external_submissions'])
      expect(before[table]).toBe(1);
    const otherBefore = await rowsOf(other.id);
    const agent = await signedIn(email);

    const res = await remove(agent, email);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true });
    expect(await prisma.user.findUnique({ where: { id: user.id } })).toBeNull();
    expect(await rowsOf(user.id)).toEqual({});
    expect(await prisma.loginAttempt.count({ where: { email } })).toBe(0);
    expect(await prisma.releaseInvite.count({ where: { email } })).toBe(0);
    expect(await rowsOf(other.id)).toEqual(otherBefore);
    expect(await prisma.releaseInvite.count({ where: { email: other.email } })).toBe(1);
  });

  it('asks Google to cancel the Gmail access', async () => {
    const email = `dana@${DOMAIN}`;
    const user = await fullAccount(email);
    const connection = await prisma.gmailConnection.findUniqueOrThrow({
      where: { userId: user.id },
    });

    expect((await remove(await signedIn(email), email)).status).toBe(200);

    expect(revokeGmailAccess).toHaveBeenCalledExactlyOnceWith(connection.accessToken);
  });

  it('asks Google for nothing when Gmail is not connected', async () => {
    const email = `dana@${DOMAIN}`;
    const user = await fullAccount(email);
    await prisma.gmailConnection.delete({ where: { userId: user.id } });

    expect((await remove(await signedIn(email), email)).status).toBe(200);

    expect(revokeGmailAccess).not.toHaveBeenCalled();
  });

  it('signs the account out on every device', async () => {
    const email = `dana@${DOMAIN}`;
    const user = await fullAccount(email);
    const here = await signedIn(email);
    const elsewhere = await signedIn(email);

    const res = await remove(here, email);

    expect(res.status).toBe(200);
    expect(String(res.headers['set-cookie'])).toContain('cc_session=;');
    expect((await here.get('/api/auth/me')).status).toBe(401);
    expect((await elsewhere.get('/api/auth/me')).status).toBe(401);
    expect(
      await prisma.session.count({ where: { sess: { path: ['userId'], equals: user.id } } }),
    ).toBe(0);
  });

  it('reads the typed email without minding letter case or spaces', async () => {
    const email = `dana@${DOMAIN}`;
    const user = await fullAccount(email);

    const res = await remove(await signedIn(email), `  Dana@${DOMAIN.toUpperCase()} `);

    expect(res.status).toBe(200);
    expect(await prisma.user.findUnique({ where: { id: user.id } })).toBeNull();
  });

  it('deletes nothing when the typed email is not the account email', async () => {
    const email = `dana@${DOMAIN}`;
    const user = await fullAccount(email);
    const other = await fullAccount(`other@${DOMAIN}`);
    const before = await rowsOf(user.id);
    const agent = await signedIn(email);

    const res = await remove(agent, other.email);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('EMAIL_MISMATCH');
    expect((await agent.post('/api/auth/delete-account').send({})).status).toBe(400);
    expect(await rowsOf(user.id)).toEqual(before);
    expect(await prisma.user.count({ where: { id: { in: [user.id, other.id] } } })).toBe(2);
    expect((await agent.get('/api/auth/me')).status).toBe(200);
    expect(revokeGmailAccess).not.toHaveBeenCalled();
  });

  it('needs a signed-in account that is not suspended', async () => {
    const email = `dana@${DOMAIN}`;
    const user = await fullAccount(email);
    expect((await remove(request.agent(app), email)).status).toBe(401);

    const agent = await signedIn(email);
    await prisma.user.update({
      where: { id: user.id },
      data: { suspendedAt: new Date(), suspendReason: 'Checking' },
    });
    const res = await remove(agent, email);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
    expect(await prisma.user.findUnique({ where: { id: user.id } })).not.toBeNull();
  });

  it('gives a test account back empty', async () => {
    vi.stubEnv('TEST_ACCOUNTS', `${TEST_ACCOUNT}:${TEST_ACCOUNT_PASSWORD}`);
    await ensureTestAccounts();
    const first = await prisma.user.findUniqueOrThrow({ where: { email: TEST_ACCOUNT } });
    await prisma.application.create({ data: { userId: first.id, companyName: 'Northwind' } });
    const agent = request.agent(app);
    const login = { email: TEST_ACCOUNT, password: TEST_ACCOUNT_PASSWORD };
    expect((await agent.post('/api/auth/test-login').send(login)).status).toBe(200);

    expect((await remove(agent, TEST_ACCOUNT)).status).toBe(200);

    const again = await prisma.user.findUniqueOrThrow({ where: { email: TEST_ACCOUNT } });
    expect(again.id).not.toBe(first.id);
    expect(await rowsOf(again.id)).toEqual({});
    expect((await agent.get('/api/auth/me')).status).toBe(401);
    expect((await request(app).post('/api/auth/test-login').send(login)).status).toBe(200);
  });
});
