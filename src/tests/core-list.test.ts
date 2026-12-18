/**
 * The core list (owner, 18 Dec 2026): a user joins or leaves by their own choice, and the owner
 * sees who is on it on the Admin page.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from '../index';
import { prisma } from '../db/prisma';
import { AdminCoreListResponseSchema, CoreMembershipSchema } from '../contracts/coreList';

const DOMAIN = 'core-list.test';
const ADMIN = `owner@${DOMAIN}`;
const USER = `user@${DOMAIN}`;
const OTHER = `other@${DOMAIN}`;
const as = (email: string) => ({ 'X-Development-User': email });

const read = (email = USER) => request(app).get('/api/core-list').set(as(email));
const set = (member: unknown, email = USER) =>
  request(app).post('/api/core-list').set(as(email)).send({ member });
const adminList = (email = ADMIN) => request(app).get('/api/admin/core-list').set(as(email));
const joinedAt = async (email: string) =>
  (await prisma.user.findUniqueOrThrow({ where: { email } })).coreMemberAt;

const clean = () => prisma.user.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });

beforeEach(async () => {
  await clean();
  vi.stubEnv('ADMIN_EMAILS', ADMIN);
  await prisma.user.create({ data: { email: ADMIN } });
  await prisma.user.create({ data: { email: USER, name: 'Uma' } });
  await prisma.user.create({ data: { email: OTHER } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await clean();
});

describe('GET and POST /api/core-list', () => {
  it('starts with nobody on the list', async () => {
    const answer = await read();
    expect(answer.status).toBe(200);
    expect(CoreMembershipSchema.parse(answer.body)).toEqual({ member: false, since: null });
  });

  it('joins this account only, with the date', async () => {
    const answer = await set(true);
    expect(answer.status).toBe(200);
    const joined = CoreMembershipSchema.parse(answer.body);
    expect(joined.member).toBe(true);
    expect(joined.since).toBe((await joinedAt(USER))?.toISOString());
    expect(CoreMembershipSchema.parse((await read()).body)).toEqual(joined);
    expect((await read(OTHER)).body).toEqual({ member: false, since: null });
  });

  it('keeps the first date when the user joins again', async () => {
    const first = CoreMembershipSchema.parse((await set(true)).body);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 60_000));
    expect(CoreMembershipSchema.parse((await set(true)).body)).toEqual(first);
  });

  it('leaves, and leaving again changes nothing', async () => {
    await set(true);
    for (let i = 0; i < 2; i += 1) {
      const answer = await set(false);
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ member: false, since: null });
    }
    expect(await joinedAt(USER)).toBeNull();
  });

  it('refuses a body that is not exactly { member: true | false }', async () => {
    const wrong = [{}, { member: 'yes' }, { member: true, email: OTHER }];
    for (const body of wrong) {
      const answer = await request(app).post('/api/core-list').set(as(USER)).send(body);
      expect(answer.status, JSON.stringify(body)).toBe(400);
      expect(answer.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(await joinedAt(USER)).toBeNull();
    expect(await joinedAt(OTHER)).toBeNull();
  });

  it('needs a signed-in user', async () => {
    expect((await request(app).get('/api/core-list')).status).toBe(401);
    expect((await request(app).post('/api/core-list').send({ member: true })).status).toBe(401);
  });
});

describe('GET /api/admin/core-list', () => {
  it('lists every member, newest first, with name and mail address', async () => {
    await prisma.user.update({
      where: { email: OTHER },
      data: { coreMemberAt: new Date('2026-12-17T09:00:00.000Z') },
    });
    await prisma.user.update({
      where: { email: USER },
      data: { coreMemberAt: new Date('2026-12-18T09:00:00.000Z') },
    });
    const answer = await adminList();
    expect(answer.status).toBe(200);
    const mine = AdminCoreListResponseSchema.parse(answer.body).members.filter((member) =>
      member.email.endsWith(`@${DOMAIN}`),
    );
    expect(mine).toEqual([
      { email: USER, name: 'Uma', joinedAt: '2026-12-18T09:00:00.000Z' },
      { email: OTHER, name: null, joinedAt: '2026-12-17T09:00:00.000Z' },
    ]);
  });

  it('drops a user who left', async () => {
    await set(true);
    await set(false);
    const { members } = AdminCoreListResponseSchema.parse((await adminList()).body);
    expect(members.some((member) => member.email === USER)).toBe(false);
  });

  it('is not there for anyone but an admin', async () => {
    expect((await adminList(USER)).status).toBe(404);
    expect((await request(app).get('/api/admin/core-list')).status).toBe(404);
  });
});
