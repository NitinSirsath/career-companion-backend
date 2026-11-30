/**
 * The Next step's words (owner, 30 Nov 2026): extraction v12 and v13 ask for one short step and
 * one short detail, written right after it, and the app keeps the detail to one clean sentence.
 * Every company and person here is made up. No AI provider is called.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AI_CONTRACT_VERSIONS,
  CUT_FLAG_EXTRACTION_VERSIONS,
  EXTRACTION_VERSIONS,
  FAKE_OFFER_EXTRACTION_VERSIONS,
  NEXT_STEP_EXTRACTION_VERSIONS,
  SCHEDULE_EXTRACTION_VERSIONS,
  SUBJECT_EXTRACTION_VERSIONS,
  THREAD_EXTRACTION_VERSIONS,
  type AIContract,
} from '../services/ai/contracts';
import {
  EXTRACTION_V10_CONTRACT,
  EXTRACTION_V11_CONTRACT,
  EXTRACTION_V12_CONTRACT,
  EXTRACTION_V13_CONTRACT,
  NEXT_STEP_RULES,
  extractionContractFor,
} from '../services/ai/extractionVersions';
import { extractionFields, newMailExtractionVersion } from '../services/ai/pipeline';
import { strictJsonSchema } from '../services/ai/providers/jsonSchema';
import { cleanStepDetail, withoutInvisible } from '../services/ai/stepText';

const keysOf = (contract: AIContract<unknown>) =>
  Object.keys((z.toJSONSchema(contract.schema) as { properties: object }).properties);

describe('extraction v12 and v13', () => {
  afterEach(() => {
    delete process.env.AGENDA_EXTRACTION_V3_ENABLED;
  });

  it('read new mail: v12, or v13 while the agenda switch is on', () => {
    expect(AI_CONTRACT_VERSIONS.EXTRACTION).toBe('extraction/v12');
    expect(newMailExtractionVersion()).toBe('extraction/v12');
    process.env.AGENDA_EXTRACTION_V3_ENABLED = 'true';
    expect(newMailExtractionVersion()).toBe('extraction/v13');
  });

  it('are known to every list v10 and v11 are in, and v10 and v11 stay readable', () => {
    for (const list of [
      EXTRACTION_VERSIONS,
      FAKE_OFFER_EXTRACTION_VERSIONS,
      THREAD_EXTRACTION_VERSIONS,
      CUT_FLAG_EXTRACTION_VERSIONS,
      SUBJECT_EXTRACTION_VERSIONS,
    ])
      expect(list).toEqual(
        expect.arrayContaining([
          'extraction/v10',
          'extraction/v11',
          'extraction/v12',
          'extraction/v13',
        ]),
      );
    expect(SCHEDULE_EXTRACTION_VERSIONS).toContain('extraction/v13');
    expect(SCHEDULE_EXTRACTION_VERSIONS).not.toContain('extraction/v12');
    expect([...NEXT_STEP_EXTRACTION_VERSIONS]).toEqual(['extraction/v12', 'extraction/v13']);
    expect(extractionContractFor('extraction/v12')).toBe(EXTRACTION_V12_CONTRACT);
    expect(extractionContractFor('extraction/v13')).toBe(EXTRACTION_V13_CONTRACT);
    expect(extractionContractFor('extraction/v10')).toBe(EXTRACTION_V10_CONTRACT);
    expect(EXTRACTION_V10_CONTRACT.version).toBe('extraction/v10');
  });

  it('add the next-step rules after everything v10 and v11 say', () => {
    for (const [contract, base] of [
      [EXTRACTION_V12_CONTRACT, EXTRACTION_V10_CONTRACT],
      [EXTRACTION_V13_CONTRACT, EXTRACTION_V11_CONTRACT],
    ] as const) {
      expect(contract.instructions).toBe(`${base.instructions}\n${NEXT_STEP_RULES}`);
      expect(contract.role).toBe('detailed');
      expect(contract.maxOutputTokens).toBe(base.maxOutputTokens);
      expect(base.instructions).not.toContain('actionDetail');
    }
    expect(EXTRACTION_V12_CONTRACT.schemaName).toBe('job_extraction_v12');
    expect(EXTRACTION_V13_CONTRACT.schemaName).toBe('job_extraction_v13');
    expect(NEXT_STEP_RULES).toContain('At most 20 words.');
    expect(NEXT_STEP_RULES).toContain('never how the request closes ("then tell them you did")');
  });

  it('ask for actionDetail right after requestedAction, and nothing else new', () => {
    for (const [contract, base] of [
      [EXTRACTION_V12_CONTRACT, EXTRACTION_V10_CONTRACT],
      [EXTRACTION_V13_CONTRACT, EXTRACTION_V11_CONTRACT],
    ] as const) {
      const keys = keysOf(contract as AIContract<unknown>);
      const at = keys.indexOf('requestedAction');
      expect(keys[at + 1]).toBe('actionDetail');
      expect(keys[at + 2]).toBe('actionDeadline');
      expect(keys.filter((key) => key !== 'actionDetail')).toEqual(
        keysOf(base as AIContract<unknown>),
      );
      const schema = z.toJSONSchema(contract.schema) as {
        required: string[];
        properties: Record<string, { description?: string }>;
      };
      expect(schema.required).toContain('actionDetail');
      expect(schema.properties.requestedAction.description).toContain('starts with a verb');
      // The strict dialect OpenAI, OpenRouter and Anthropic get keeps the order.
      const strict = Object.keys(
        (strictJsonSchema(contract.schema) as { properties: object }).properties,
      );
      expect(strict[strict.indexOf('requestedAction') + 1]).toBe('actionDetail');
    }
  });
});

describe('cleanStepDetail', () => {
  const STEP = 'Send Lena at Zenith Labs 3 documents.';

  it('keeps one plain sentence as it is', () => {
    expect(cleanStepDetail('Your CV, a cover letter and one work sample.', STEP)).toBe(
      'Your CV, a cover letter and one work sample.',
    );
  });

  it('is null for no detail, or only spaces and marks nobody sees', () => {
    expect(cleanStepDetail(null, STEP)).toBeNull();
    expect(cleanStepDetail('', STEP)).toBeNull();
    expect(cleanStepDetail('  \u200B\uFEFF \n ', STEP)).toBeNull();
  });

  it('drops characters nobody sees and keeps it on one line', () => {
    expect(cleanStepDetail('\uFEFF The link is in\u200B the\u202E first mail.\u2060 ', STEP)).toBe(
      'The link is in the first mail.',
    );
    expect(cleanStepDetail('The link is in\nthe first\tmail.\u0007\u0085', STEP)).toBe(
      'The link is in the first mail.',
    );
  });

  it('keeps only the first sentence', () => {
    expect(
      cleanStepDetail(
        'The link is in the first mail. I chose this because the mail says so.',
        STEP,
      ),
    ).toBe('The link is in the first mail.');
    expect(cleanStepDetail('Use the portal! It closes soon.', STEP)).toBe('Use the portal!');
    // Not an end: a lower-case word after it, a title or an initial.
    expect(cleanStepDetail('Use version 2. then upload it.', STEP)).toBe(
      'Use version 2. then upload it.',
    );
    expect(cleanStepDetail('Ask Dr. Rao or J. Smith for the form.', STEP)).toBe(
      'Ask Dr. Rao or J. Smith for the form.',
    );
  });

  it('keeps a question with its answer, as a condition', () => {
    expect(cleanStepDetail('Need more time? Ask Lena. She replies within a day.', STEP)).toBe(
      'Need more time? Ask Lena.',
    );
  });

  it('is null when it holds a web address', () => {
    for (const detail of [
      'The form is at https://forms.example/zenith.',
      'Open http://zenith.example/apply to start.',
      'Find it on www.zenith.example today.',
    ])
      expect(cleanStepDetail(detail, STEP), detail).toBeNull();
  });

  it('is null when it mostly repeats the step', () => {
    expect(cleanStepDetail('Send Lena the 3 documents at Zenith Labs.', STEP)).toBeNull();
    // 7 of its 10 longer words are in the step: 70% is not more than 70%.
    const seven = 'Send Lena Zenith Labs documents today, three each, before Monday.';
    expect(cleanStepDetail(seven, 'Send Lena at Zenith Labs documents today, three')).toBe(seven);
    expect(
      cleanStepDetail(seven, 'Send Lena at Zenith Labs documents today, three each'),
    ).toBeNull();
    expect(cleanStepDetail('Your CV and a cover letter.', null)).toBe(
      'Your CV and a cover letter.',
    );
  });

  it('is at most 200 characters, cut between words', () => {
    const long = `Bring ${'your passport, '.repeat(20)}and a pen.`;
    const kept = cleanStepDetail(long, STEP);
    expect(kept?.length).toBeLessThanOrEqual(200);
    expect(kept?.endsWith('…')).toBe(true);
    expect(long.startsWith(kept?.slice(0, -1) ?? '')).toBe(true);
    expect(kept?.slice(0, -1)).toMatch(/[^\s]$/);
  });

  it('also cleans the step itself', () => {
    expect(withoutInvisible('\u200B Send Lena\u200D 3 documents.\n')).toBe(
      'Send Lena 3 documents.',
    );
  });
});

describe('the detail as saved with the read', () => {
  const mail = {
    senderCanReply: true,
    subject: 'Documents for your application',
    receivedAt: new Date('2026-11-30T09:00:00Z'),
    category: 'RECRUITER' as const,
    bulkMail: false,
    saysNoReply: false,
  };
  const keys = Object.keys(z.toJSONSchema(EXTRACTION_V12_CONTRACT.schema).properties ?? {});
  const answer = (fields: Record<string, unknown>) => ({
    ...Object.fromEntries(keys.map((key) => [key, null])),
    companyName: 'Zenith Labs',
    actionRequired: true,
    requestedAction: '\u200BSend Lena at Zenith Labs 3 documents. ',
    actionDetail: 'Your CV, a cover letter and one work sample. They are for the panel.',
    askKind: 'REPLY_BY_MAIL',
    closedAsks: [],
    replyChoices: [],
    ...fields,
  });

  it('keeps one clean sentence for v12 and v13, and the step without hidden marks', () => {
    for (const version of ['extraction/v12', 'extraction/v13']) {
      const data = version === 'extraction/v13' ? answer({ scheduleCandidates: [] }) : answer({});
      expect(extractionFields(version, data, mail), version).toMatchObject({
        requestedAction: 'Send Lena at Zenith Labs 3 documents.',
        actionDetail: 'Your CV, a cover letter and one work sample.',
      });
    }
  });

  it('keeps none for an older read', () => {
    const fields = extractionFields('extraction/v10', answer({}), mail);
    expect(fields.actionDetail).toBeNull();
    expect(fields.requestedAction).toBe('\u200BSend Lena at Zenith Labs 3 documents. ');
  });

  it('keeps none for a fake offer, or a mail whose request the app drops', () => {
    const fake = answer({ fakeOfferWarning: 'It asks for a fee of Rs 8,500.' });
    expect(extractionFields('extraction/v12', fake, mail).actionDetail).toBeNull();
    const auto = extractionFields('extraction/v12', answer({}), {
      ...mail,
      subject: 'Automatic reply: Documents',
    });
    expect(auto).toMatchObject({
      actionRequired: false,
      requestedAction: null,
      actionDetail: null,
    });
  });
});
