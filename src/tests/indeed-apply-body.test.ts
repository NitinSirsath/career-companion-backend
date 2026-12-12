/**
 * What the AI reads of a mail (owner, 10 Dec 2026): Indeed's "application submitted" mail names the
 * employer only in its HTML part, so that mail is read from its HTML; every other mail as before.
 * Every company and address here is made up, except Indeed's own sender address.
 */
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ messagesGet: vi.fn() }));
vi.mock('../services/gmailClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/gmailClient')>()),
  withGmail: (_userId: string, work: (gmail: unknown) => unknown) =>
    work({ users: { messages: { get: mocks.messagesGet } } }),
}));

import { fetchMessageBody } from '../services/gmailFetcher';

const INDEED = 'Indeed Apply <indeedapply@indeed.com>';
const PLAIN = 'Your application has been submitted. Good luck!';
const HTML =
  '<div>&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;</div><p>Application submitted</p><p>Frontend Developer</p><p>The following items were sent to Juniper Freight.</p>';

const part = (mimeType: string, text: string) => ({
  mimeType,
  body: { data: Buffer.from(text).toString('base64url') },
});

function mail(from: string, parts: ReturnType<typeof part>[]) {
  return {
    data: {
      payload: {
        mimeType: 'multipart/alternative',
        headers: [{ name: 'From', value: from }],
        parts,
      },
    },
  };
}

describe('the body the AI reads', () => {
  it('reads an Indeed application mail from its HTML, which names the employer', async () => {
    mocks.messagesGet.mockResolvedValue(
      mail(INDEED, [part('text/plain', PLAIN), part('text/html', HTML)]),
    );
    const body = await fetchMessageBody('user-1', 'mail-1');
    expect(body).toContain('The following items were sent to Juniper Freight.');
    expect(body).not.toMatch(/<p>|&zwnj;/);
  });

  it('reads an Indeed application mail with no HTML part from its plain text', async () => {
    mocks.messagesGet.mockResolvedValue(mail(INDEED, [part('text/plain', PLAIN)]));
    expect(await fetchMessageBody('user-1', 'mail-1')).toBe(PLAIN);
  });

  it('reads every other mail from its plain text, as before', async () => {
    mocks.messagesGet.mockResolvedValue(
      mail('Juniper Freight Careers <careers@juniper.example>', [
        part('text/plain', PLAIN),
        part('text/html', HTML),
      ]),
    );
    expect(await fetchMessageBody('user-1', 'mail-1')).toBe(PLAIN);
  });
});
