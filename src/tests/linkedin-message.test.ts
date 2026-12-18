/**
 * LinkedIn's mail that someone wrote to the user there (owner, 14 Dec 2026): the mail holds only
 * the first words of the message, so it always asks the user to read it and reply on LinkedIn.
 * Every person here is made up. No AI provider is called.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EXTRACTION_V12_CONTRACT } from '../services/ai/extractionVersions';
import { extractionFields } from '../services/ai/pipeline';
import { askRules, linkedInStep, requestOf } from '../services/emailRequest';
import { linkedInMessageFrom } from '../services/mailSender';

const LINKEDIN = 'LinkedIn <messages-noreply@linkedin.com>';

describe('who wrote, read from LinkedIn’s mail', () => {
  it('reads the name before "sent you a message" and its other wordings', () => {
    expect(linkedInMessageFrom(LINKEDIN, 'Priya Nair sent you a message 3 days ago')).toBe(
      'Priya Nair',
    );
    expect(linkedInMessageFrom(LINKEDIN, 'Priya Nair sent you a message')).toBe('Priya Nair');
    expect(linkedInMessageFrom(LINKEDIN, 'Daniel Okafor sent you a new message')).toBe(
      'Daniel Okafor',
    );
    expect(linkedInMessageFrom(LINKEDIN, 'Lena Fischer just messaged you')).toBe('Lena Fischer');
    expect(linkedInMessageFrom(LINKEDIN, 'Lena Fischer has sent you a message')).toBe(
      'Lena Fischer',
    );
    expect(linkedInMessageFrom('messages-noreply@LinkedIn.com', 'Lena Fischer messaged you')).toBe(
      'Lena Fischer',
    );
  });

  it('is null for any other LinkedIn mail, and for anyone else', () => {
    expect(linkedInMessageFrom(LINKEDIN, 'You have 1 new message')).toBeNull();
    expect(linkedInMessageFrom(LINKEDIN, 'You sent a message to Priya Nair')).toBeNull();
    expect(linkedInMessageFrom(LINKEDIN, 'Alex, try Premium for free')).toBeNull();
    expect(
      linkedInMessageFrom('LinkedIn <jobs-noreply@linkedin.com>', 'Priya Nair sent you a message'),
    ).toBeNull();
    expect(
      linkedInMessageFrom('Priya Nair <priya@zenith.example>', 'Priya Nair sent you a message'),
    ).toBeNull();
    expect(linkedInMessageFrom(null, 'Priya Nair sent you a message')).toBeNull();
    expect(linkedInMessageFrom(LINKEDIN, null)).toBeNull();
  });
});

describe('the step it asks for', () => {
  const nothing = { actionRequired: false, followUpRequired: false, followUpDate: null };
  const mail = { subject: 'Priya Nair sent you a message', receivedAt: null };

  it('asks to read and reply on LinkedIn, done outside mail, even when sent as a mailing', () => {
    const change = askRules(
      { ...nothing, askKind: null, replyChoices: [] },
      { ...mail, massOutreach: true, linkedInFrom: 'Priya Nair' },
    );
    expect(change).toEqual({
      actionRequired: true,
      requestedAction: "Read Priya Nair's message on LinkedIn and reply there.",
      actionDetail: null,
      actionDeadline: null,
      followUpRequired: false,
      followUpDate: null,
      askKind: 'OUTSIDE_MAIL',
      replyChoices: [],
    });
  });

  it('says nothing of how it is done to a read that does not say it', () => {
    const change = askRules(nothing, { ...mail, linkedInFrom: 'Priya Nair' });
    expect(change).not.toHaveProperty('askKind');
    expect(change).toMatchObject({ actionRequired: true });
  });

  it('leaves every other mail as before', () => {
    expect(askRules(nothing, mail)).toEqual({});
    expect(askRules(nothing, { ...mail, linkedInFrom: null })).toEqual({});
  });
});

describe('as saved with the read', () => {
  const keys = Object.keys(z.toJSONSchema(EXTRACTION_V12_CONTRACT.schema).properties ?? {});
  // What the AI read from the first words alone: nothing.
  const empty = {
    ...Object.fromEntries(keys.map((key) => [key, null])),
    actionRequired: false,
    followUpRequired: false,
    closedAsks: [],
    replyChoices: [],
  };
  const mail = {
    sender: LINKEDIN,
    senderCanReply: false,
    subject: 'Priya Nair sent you a message 3 days ago',
    receivedAt: new Date('2026-12-13T07:31:32Z'),
    category: 'CAREER_CONTACT' as const,
    bulkMail: true,
    saysNoReply: false,
  };

  it('becomes a step in Needs action', () => {
    const fields = extractionFields('extraction/v12', empty, mail);
    expect(fields).toMatchObject({
      actionRequired: true,
      requestedAction: linkedInStep('Priya Nair'),
      askKind: 'OUTSIDE_MAIL',
    });
    expect(requestOf({ ...fields, fakeOfferWarning: null }, mail.receivedAt)).toMatchObject({
      kind: 'ACTION',
      text: "Read Priya Nair's message on LinkedIn and reply there.",
    });
  });

  it('stays as the AI read it for another sender', () => {
    const fields = extractionFields('extraction/v12', empty, {
      ...mail,
      sender: 'Priya Nair <priya@zenith.example>',
    });
    expect(fields.actionRequired).toBe(false);
    expect(fields.requestedAction).toBeNull();
  });
});
