/**
 * The owner's AI controls on the Admin page (owner, 13 Dec 2026): try the free AI again at once,
 * switch it off and on, waiting mails per account, and send one account's waiting mails again.
 * The real routes, services and database, with only the queue faked.
 */
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../index';
import { prisma } from '../db/prisma';
import {
  AdminFreeAIRetryResponseSchema,
  AdminFreeAISchema,
  AdminOverviewSchema,
  AdminReadWaitingResponseSchema,
} from '../contracts/admin';
import { AISettingsResponseSchema } from '../contracts/ai';
import { getCatalogProvider } from '../contracts/aiCatalog';
import { freeAIAvailable } from '../services/ai/freeAI';
import { freeAISwitchedOff, loadFreeAISwitch, saveFreeAISwitch } from '../services/ai/freeAISwitch';
import { AI_RESUME_JOB } from '../services/enqueue';
import { configureAI } from './helpers/aiAccess';

type Send = (name: string, data: object, options?: object) => Promise<string | null>;
const send = vi.fn<Send>(async () => 'job-id');
vi.mock('../services/queue', () => ({
  getQueue: vi.fn(async () => ({ send, cancel: vi.fn(async () => undefined) })),
  stopQueue: vi.fn(),
}));

const DOMAIN = 'admin-free-ai.test';
const ADMIN = `owner@${DOMAIN}`;
const ANNA = `anna@${DOMAIN}`;
const BEN = `ben@${DOMAIN}`;
const CARA = `cara@${DOMAIN}`;
const DAN = `dan@${DOMAIN}`;
const FREE = 'career-companion';
const LUNA = 'openai/gpt-6-luna';
const CONSENT = getCatalogProvider(FREE)!.disclosure.version;
const ids: Record<string, string> = {};

const as = (email: string) => ({ 'X-Development-User': email });
const post = (path: string, body?: object) =>
  request(app).post(`/api/admin${path}`).set(as(ADMIN)).send(body);
const overview = async () =>
  AdminOverviewSchema.parse((await request(app).get('/api/admin').set(as(ADMIN))).body);
const settings = async (email: string) =>
  AISettingsResponseSchema.parse((await request(app).get('/api/ai/settings').set(as(email))).body);
const resumesQueued = () =>
  send.mock.calls
    .filter(([name]) => name === AI_RESUME_JOB)
    .map(([, data]) => (data as { userId: string }).userId);

const useFreeAI = (email: string) =>
  prisma.aIConfiguration.create({
    data: {
      userId: ids[email],
      provider: FREE,
      encryptedApiKey: null,
      consentDisclosure: CONSENT,
      consentedAt: new Date(),
      verifiedAt: new Date(),
    },
  });

const newEmail = (email: string, createdAt = new Date()) =>
  prisma.email.create({
    data: {
      userId: ids[email],
      gmailMessageId: `admin-free-${Math.random()}`,
      subject: 'Secret subject',
      createdAt,
    },
  });

const pauseFreeAI = () =>
  prisma.freeAIPause.create({
    data: {
      model: LUNA,
      reason: 'ACCOUNT_OR_BILLING',
      resumesAt: new Date(Date.now() + 10 * 60_000),
      alertedAt: new Date(),
    },
  });

beforeEach(async () => {
  await prisma.user.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
  await prisma.freeAIPause.deleteMany({});
  await prisma.freeAISwitch.deleteMany({});
  await loadFreeAISwitch();
  vi.stubEnv('ADMIN_EMAILS', ADMIN);
  vi.stubEnv('FREE_AI_OPENROUTER_KEY', 'free-ai-fixture-key-never-sent');
  vi.stubEnv('FREE_AI_ENABLED', '');
  send.mockClear();
  for (const email of [ADMIN, ANNA, BEN, CARA, DAN])
    ids[email] = (await prisma.user.create({ data: { email } })).id;
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
  await prisma.freeAIPause.deleteMany({});
  await prisma.freeAISwitch.deleteMany({});
  await loadFreeAISwitch();
});

describe('who may use the controls', () => {
  it('answers 404 to anyone not in ADMIN_EMAILS', async () => {
    for (const path of [
      '/api/admin/free-ai/retry',
      '/api/admin/free-ai/switch',
      `/api/admin/accounts/${ids[ANNA]}/read-waiting`,
    ]) {
      expect((await request(app).post(path).send({ off: true })).status).toBe(404);
      expect((await request(app).post(path).set(as(ANNA)).send({ off: true })).status).toBe(404);
    }
    expect(freeAISwitchedOff()).toBe(false);
  });
});

describe('GET /api/admin', () => {
  it('shows the waiting mails of each account and the free AI switches, never a mail', async () => {
    const hourAgo = new Date(Date.now() - 3_600_000);
    await newEmail(ANNA, hourAgo);
    await newEmail(ANNA);
    const read = await newEmail(BEN);
    await prisma.email.update({ where: { id: read.id }, data: { processingState: 'COMPLETED' } });

    const res = await request(app).get('/api/admin').set(as(ADMIN));
    expect(JSON.stringify(res.body)).not.toContain('Secret subject');
    const data = AdminOverviewSchema.parse(res.body);
    const byEmail = Object.fromEntries(data.accounts.map((a) => [a.email, a]));
    expect(byEmail[ANNA]).toMatchObject({
      waitingMails: 2,
      oldestWaitingAt: hourAgo.toISOString(),
    });
    expect(byEmail[BEN]).toMatchObject({ waitingMails: 0, oldestWaitingAt: null });
    expect(data.freeAI).toEqual({ onServer: true, switchedOff: false });

    vi.stubEnv('FREE_AI_ENABLED', 'false');
    expect((await overview()).freeAI).toEqual({ onServer: false, switchedOff: false });
    vi.stubEnv('FREE_AI_ENABLED', '');
    vi.stubEnv('FREE_AI_OPENROUTER_KEY', '');
    expect((await overview()).freeAI.onServer).toBe(false);
  });
});

describe('POST /api/admin/free-ai/retry', () => {
  it("ends the free AI's pauses and reads the waiting mails of everyone on it", async () => {
    await useFreeAI(ANNA);
    await newEmail(ANNA);
    await useFreeAI(BEN); // nothing waiting
    await useFreeAI(CARA);
    await newEmail(CARA);
    await prisma.user.update({
      where: { id: ids[CARA] },
      data: { suspendedAt: new Date(), suspendReason: 'Test' },
    });
    await configureAI(ids[DAN]); // own key: not the free AI's to resume
    await newEmail(DAN);
    await pauseFreeAI();
    expect((await settings(ANNA)).access.reason).toBe('FREE_AI_BUDGET');

    const res = await post('/free-ai/retry');
    expect(res.status).toBe(200);
    expect(AdminFreeAIRetryResponseSchema.parse(res.body)).toEqual({ accounts: 1 });
    expect(await prisma.freeAIPause.count()).toBe(0);
    expect(resumesQueued()).toEqual([ids[ANNA]]);
    expect((await settings(ANNA)).access).toMatchObject({ state: 'READY' });
  });

  it('refuses while the free AI is off and keeps the pause', async () => {
    await pauseFreeAI();
    await saveFreeAISwitch(true);
    const res = await post('/free-ai/retry');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FREE_AI_OFF');
    expect(await prisma.freeAIPause.count()).toBe(1);
    expect(resumesQueued()).toEqual([]);
  });
});

describe('POST /api/admin/free-ai/switch', () => {
  it('switches the free AI off for everyone, and keeps it off after a restart', async () => {
    await useFreeAI(ANNA);
    const res = await post('/free-ai/switch', { off: true });
    expect(res.status).toBe(200);
    expect(AdminFreeAISchema.parse(res.body)).toEqual({ onServer: true, switchedOff: true });
    expect(freeAIAvailable()).toBe(false);
    expect((await settings(ANNA)).access).toMatchObject({
      state: 'LIMITED',
      reason: 'FREE_AI_OFF',
    });
    expect((await overview()).freeAI.switchedOff).toBe(true);

    // A restart reads the switch back from the database.
    await saveFreeAISwitch(false);
    await prisma.freeAISwitch.update({ where: { id: 1 }, data: { off: true } });
    await loadFreeAISwitch();
    expect(freeAISwitchedOff()).toBe(true);
  });

  it('switched on again, reads the mails that waited while it was off', async () => {
    await useFreeAI(ANNA);
    await saveFreeAISwitch(true);
    await newEmail(ANNA);
    const res = await post('/free-ai/switch', { off: false });
    expect(AdminFreeAISchema.parse(res.body)).toEqual({ onServer: true, switchedOff: false });
    expect(freeAIAvailable()).toBe(true);
    expect(resumesQueued()).toEqual([ids[ANNA]]);
    expect((await settings(ANNA)).access.state).toBe('READY');
  });

  it('needs exactly { off: true | false }', async () => {
    expect((await post('/free-ai/switch', {})).status).toBe(400);
    expect((await post('/free-ai/switch', { off: 'yes' })).status).toBe(400);
    expect((await post('/free-ai/switch', { off: true, extra: 1 })).status).toBe(400);
    expect(freeAISwitchedOff()).toBe(false);
  });
});

describe('POST /api/admin/accounts/:id/read-waiting', () => {
  it("sends the account's waiting mails to the AI and answers with the account", async () => {
    await useFreeAI(ANNA);
    await newEmail(ANNA);
    await newEmail(ANNA);
    const res = await post(`/accounts/${ids[ANNA]}/read-waiting`);
    expect(res.status).toBe(200);
    const body = AdminReadWaitingResponseSchema.parse(res.body);
    expect(body.offered).toBe(2);
    expect(body.account).toMatchObject({ email: ANNA, waitingMails: 2 });
  });

  it('sends nothing while the AI cannot take them: a pause still holds them', async () => {
    await useFreeAI(ANNA);
    await newEmail(ANNA);
    await pauseFreeAI();
    const res = await post(`/accounts/${ids[ANNA]}/read-waiting`);
    expect(AdminReadWaitingResponseSchema.parse(res.body).offered).toBe(0);
  });

  it('refuses a suspended account, and answers 404 or 400 for a wrong ID', async () => {
    await prisma.user.update({
      where: { id: ids[ANNA] },
      data: { suspendedAt: new Date(), suspendReason: 'Test' },
    });
    const suspended = await post(`/accounts/${ids[ANNA]}/read-waiting`);
    expect(suspended.status).toBe(409);
    expect(suspended.body.error.code).toBe('ACCOUNT_SUSPENDED');
    const missing = await post('/accounts/00000000-0000-4000-8000-000000000000/read-waiting');
    expect(missing.status).toBe(404);
    expect((await post('/accounts/nope/read-waiting')).status).toBe(400);
  });
});
