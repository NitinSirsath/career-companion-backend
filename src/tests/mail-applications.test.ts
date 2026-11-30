import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailCategory, MatchConfirmationSource } from '@prisma/client';

vi.mock('../services/enqueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/enqueue')>()),
  enqueueNotificationJob: vi.fn(),
}));

import { prisma } from '../db/prisma';
import { decideMatch } from '../services/externalSubmission';
import { makeApplicationsFromMails } from '../services/mailApplications';
import { deleteApplication } from '../services/removal';

const OWNER = 'owner@mail-applications.test';
let owner: string;
let counter = 0;

/** A moment in November 2026 (UTC). */
const at = (day: number, hour = 9) => new Date(Date.UTC(2026, 10, day, hour));
/** The run's clock: 27 Nov, 12:00. */
const NOW = at(27, 12);

type Mail = {
  category: EmailCategory;
  company?: string;
  title?: string;
  sender?: string;
  thread?: string;
  received?: Date;
  fake?: string;
  decided?: { state: 'UNMATCHED' | 'IGNORED'; by: MatchConfirmationSource };
};

/** A job mail as the reader saved it, waiting for an application. */
const jobMail = (mail: Mail) =>
  prisma.email.create({
    data: {
      userId: owner,
      gmailMessageId: `made-${++counter}`,
      threadId: mail.thread ?? `t-made-${counter}`,
      subject: `${mail.company ?? 'Job'} mail`,
      sender: mail.sender ?? 'Jobs <team@hi.jobsite.example>',
      receivedAt: mail.received ?? at(27, 9),
      relevanceState: 'RELEVANT',
      processingState: 'COMPLETED',
      matchState: mail.decided?.state ?? 'UNMATCHED',
      matchConfirmedBy: mail.decided?.by ?? null,
      aiProcessingResult: {
        create: {
          provider: 'fixture',
          model: 'fixture',
          contractVersion: 'extraction/v10',
          processingStatus: 'COMPLETED',
          relevanceDecision: 'RELEVANT',
          category: mail.category,
          companyName: mail.company ?? null,
          jobTitle: mail.title ?? null,
          rejectionInfo: mail.category === 'REJECTION' ? 'We will not move forward.' : null,
          fakeOfferWarning: mail.fake ?? null,
        },
      },
    },
  });

const applications = () =>
  prisma.application.findMany({ where: { userId: owner }, orderBy: { createdAt: 'asc' } });
const mailOf = (id: string) => prisma.email.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await prisma.user.deleteMany({ where: { email: OWNER } });
  owner = (await prisma.user.create({ data: { email: OWNER } })).id;
});
beforeEach(async () => {
  vi.setSystemTime(NOW);
  await prisma.email.deleteMany({ where: { userId: owner } });
  await prisma.application.deleteMany({ where: { userId: owner } });
});
afterAll(async () => {
  vi.useRealTimers();
  await prisma.user.deleteMany({ where: { id: owner } });
});

// Made-up versions of the owner's real mails of 22-27 Nov 2026.
const CONFIRMATION: Mail = {
  category: 'FOLLOW_UP',
  company: 'Northwind',
  title: 'Front End Developer',
  sender: 'Wellfound <team@hi.jobsite.example>',
  received: at(22, 17),
};

describe('a job with no application', () => {
  it('a confirmation makes one, Applied and dated by the mail, and links the mail', async () => {
    const mail = await jobMail(CONFIRMATION);

    expect(await makeApplicationsFromMails()).toBe(1);

    const [app] = await applications();
    expect(app).toMatchObject({
      companyName: 'Northwind',
      jobTitle: 'Front End Developer',
      appliedAt: at(22, 17),
      aiStatus: 'APPLIED',
    });
    expect(await mailOf(mail.id)).toMatchObject({
      applicationId: app.id,
      matchState: 'MATCHED',
      matchConfirmedBy: 'AI_AUTO',
      applicationMadeAt: NOW,
    });
  });

  it('its rejection, in another thread, joins it and the job ends Rejected', async () => {
    await jobMail(CONFIRMATION);
    const no = await jobMail({ ...CONFIRMATION, category: 'REJECTION', received: at(23, 10) });

    expect(await makeApplicationsFromMails()).toBe(1);

    const apps = await applications();
    expect(apps).toHaveLength(1);
    expect(apps[0].aiStatus).toBe('REJECTED');
    expect((await mailOf(no.id)).applicationId).toBe(apps[0].id);
  });

  it('a rejection alone makes one, Rejected, with no applied date', async () => {
    await jobMail({ category: 'REJECTION', company: 'Contoso', title: 'Frontend Architect' });

    expect(await makeApplicationsFromMails()).toBe(1);

    expect(await applications()).toMatchObject([
      { companyName: 'Contoso', appliedAt: null, aiStatus: 'REJECTED' },
    ]);
  });

  it('LinkedIn\'s "viewed by" mail makes one: LinkedIn is not a personal mailbox', async () => {
    await jobMail({
      category: 'FOLLOW_UP',
      company: 'Fabrikam',
      sender: 'LinkedIn <jobs-noreply@linkedin.com>',
    });

    expect(await makeApplicationsFromMails()).toBe(1);
    expect((await applications())[0].companyName).toBe('Fabrikam');
  });

  it('waits two hours, so NorthList Apply can report the job first', async () => {
    await jobMail({ ...CONFIRMATION, received: at(27, 11) });

    expect(await makeApplicationsFromMails()).toBe(0);
    vi.setSystemTime(at(27, 13));
    expect(await makeApplicationsFromMails()).toBe(1);
  });
});

describe('never an application', () => {
  it('from a personal mailbox, such as a test thread with a friend', async () => {
    await jobMail({ ...CONFIRMATION, sender: 'Friend <friend.name@gmail.com>' });
    expect(await makeApplicationsFromMails()).toBe(0);
  });

  it("from a reply inside a recruiter's thread", async () => {
    await jobMail({ category: 'RECRUITER', company: 'Astra', thread: 't-pitch', received: at(25) });
    await jobMail({ category: 'FOLLOW_UP', company: 'Astra', thread: 't-pitch', received: at(27) });
    expect(await makeApplicationsFromMails()).toBe(0);
  });

  it('for a company the user has an application at, open or archived', async () => {
    await prisma.application.create({
      data: { userId: owner, companyName: 'Northwind Ltd', archivedAt: at(20) },
    });
    await jobMail(CONFIRMATION);
    expect(await makeApplicationsFromMails()).toBe(0);
    expect(await applications()).toHaveLength(1);
  });

  it('from a pitch, a career contact, a fake offer or a mail with no company', async () => {
    await jobMail({ ...CONFIRMATION, category: 'RECRUITER' });
    await jobMail({ ...CONFIRMATION, category: 'CAREER_CONTACT', company: 'Agency' });
    await jobMail({ ...CONFIRMATION, company: 'Paydesk', fake: 'Asks for a fee' });
    await jobMail({ ...CONFIRMATION, company: undefined });
    expect(await makeApplicationsFromMails()).toBe(0);
  });

  it('from a mail the user unlinked, or in a thread the user decided on', async () => {
    await jobMail({ ...CONFIRMATION, decided: { state: 'UNMATCHED', by: 'USER_CONFIRMED' } });
    await jobMail({
      ...CONFIRMATION,
      thread: 't-decided',
      decided: { state: 'IGNORED', by: 'USER_CONFIRMED' },
    });
    await jobMail({ ...CONFIRMATION, thread: 't-decided', received: at(23) });
    expect(await makeApplicationsFromMails()).toBe(0);
  });

  it('a second time: a deleted one stays deleted, and a run again adds nothing', async () => {
    const mail = await jobMail(CONFIRMATION);
    await makeApplicationsFromMails();
    expect(await makeApplicationsFromMails()).toBe(0);
    expect(await applications()).toHaveLength(1);

    await deleteApplication(owner, (await applications())[0].id);
    // Deleting puts the mail back to waiting, as "Create application" expects.
    expect(await mailOf(mail.id)).toMatchObject({ matchState: 'UNMATCHED', applicationId: null });
    expect(await makeApplicationsFromMails()).toBe(0);
    expect(await applications()).toHaveLength(0);
  });
});

describe('with NorthList Apply and other jobs', () => {
  it('Apply reporting the same job later joins the application', async () => {
    await jobMail(CONFIRMATION);
    await makeApplicationsFromMails();
    const [app] = await applications();

    expect(
      decideMatch({ company: 'Northwind Pvt. Ltd.', jobTitle: 'Front End Developer' }, [app]),
    ).toEqual({ state: 'LINKED', applicationId: app.id });
  });

  it('one application per company: another job there waits for the user', async () => {
    await jobMail(CONFIRMATION);
    const other = await jobMail({ ...CONFIRMATION, title: 'Data Analyst', received: at(24) });

    expect(await makeApplicationsFromMails()).toBe(1);
    expect(await applications()).toHaveLength(1);
    expect(await mailOf(other.id)).toMatchObject({ matchState: 'UNMATCHED', applicationId: null });
  });
});
