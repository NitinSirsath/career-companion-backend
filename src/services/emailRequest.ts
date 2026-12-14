import type { AIProcessingResult } from '@prisma/client';
import { parseActionDeadline } from '../utils/actionDeadline';
import { canReplyTo } from './mailSender';

type RequestFields = Pick<
  AIProcessingResult,
  | 'actionRequired'
  | 'followUpRequired'
  | 'requestedAction'
  | 'actionDeadline'
  | 'followUpDate'
  | 'fakeOfferWarning'
>;

/**
 * The next step shown for a job mail that asks for money or bank, card or ID details. It replaces
 * the mail's own request, which is never shown and never becomes an application action.
 */
export const FAKE_OFFER_NEXT_STEP = "Don't pay. Check this job on the company's own careers site.";

export { canReplyTo };

/**
 * The words an ask done outside mail ended with until 30 Nov 2026, while its sender could get a
 * reply. Nothing adds them now: the step is the AI's words alone (owner, 30 Nov 2026). Steps saved
 * before may still end with them.
 */
export const OLD_TELL_THEM = ', then tell them you did';

/** True when a step's saved words are these words, or these words with the old ending added. */
export function sameStepWords(saved: string | null, words: string) {
  if (saved === words) return true;
  const before = saved?.endsWith(OLD_TELL_THEM) ? saved.slice(0, -OLD_TELL_THEM.length) : null;
  return before === words.trim().replace(/[.!\s]+$/, '');
}

/** `Automatic reply: …`, `Auto-reply`, `Out of office`: a mailbox answered, not a person. */
const AUTO_REPLY =
  /^(?:automatic reply|auto[- ]?reply|auto[- ]?response|out of (?:the )?office)\b/i;

/** True for an automatic or out-of-office reply, read from the subject. */
export const isAutoReply = (subject: string | null | undefined) =>
  AUTO_REPLY.test(subject?.trim() ?? '');

type AskRead = Pick<AIProcessingResult, 'actionRequired' | 'followUpRequired' | 'followUpDate'> &
  Partial<Pick<AIProcessingResult, 'askKind' | 'replyChoices'>>;
type AskChange = Partial<
  Pick<
    AIProcessingResult,
    | 'actionRequired'
    | 'requestedAction'
    | 'actionDetail'
    | 'actionDeadline'
    | 'followUpRequired'
    | 'followUpDate'
    | 'askKind'
    | 'replyChoices'
  >
>;

/**
 * The step of LinkedIn's mail that someone wrote to the user there (owner, 14 Dec 2026). The mail
 * holds only the first words of the message, so the user reads it, and replies, on LinkedIn.
 */
export const linkedInStep = (name: string) => `Read ${name}'s message on LinkedIn and reply there.`;

/**
 * The app's own rules on the request the AI read from a mail (owner, 26 Nov 2026), as the changes
 * to keep on its AI result; empty when the read stands. They are saved with the read, so every
 * view of "does this mail ask for something" agrees.
 * - LinkedIn's mail that someone wrote to the user there (`linkedInFrom`, the writer's name)
 *   always asks: read the message and reply on LinkedIn, done outside mail. Its sender is a
 *   no-reply address, so "I did this" closes it.
 * - An automatic or out-of-office reply never asks for anything.
 * - Neither does mass outreach (`isMassOutreach`): a mailing is an advert, not a request.
 * - A "follow up" counts only with a date the app can read: with none there is nothing to do now
 *   and no day to do it, and an application nobody answers already shows under "gone quiet".
 */
export function askRules(
  read: AskRead,
  mail: {
    subject: string | null;
    receivedAt: Date | null;
    massOutreach?: boolean;
    linkedInFrom?: string | null;
  },
): AskChange {
  if (mail.linkedInFrom)
    return {
      actionRequired: true,
      requestedAction: linkedInStep(mail.linkedInFrom),
      actionDetail: null,
      actionDeadline: null,
      followUpRequired: false,
      followUpDate: null,
      ...('askKind' in read ? { askKind: 'OUTSIDE_MAIL' as const, replyChoices: [] } : {}),
    };
  if (isAutoReply(mail.subject) || mail.massOutreach) {
    if (!read.actionRequired && !read.followUpRequired) return {};
    return {
      actionRequired: false,
      requestedAction: null,
      actionDetail: null,
      actionDeadline: null,
      followUpRequired: false,
      followUpDate: null,
      // Only a read that says how the request is done has these two.
      ...('askKind' in read ? { askKind: null, replyChoices: [] } : {}),
    };
  }
  const plainFollowUp = !!read.followUpRequired && !read.actionRequired;
  if (plainFollowUp && !parseActionDeadline(read.followUpDate, mail.receivedAt).deadline)
    return { followUpRequired: false };
  return {};
}

/**
 * What a job email asks the user to do, read from its AI result. null when it asks for nothing.
 * The one home for this rule: application actions and the conversation list both use it.
 */
export function requestOf(result: RequestFields, receivedAt: Date | null) {
  if (result.fakeOfferWarning)
    return {
      kind: 'ACTION' as const,
      text: FAKE_OFFER_NEXT_STEP,
      deadlineText: null,
      deadline: parseActionDeadline(null, receivedAt),
    };
  if (!result.actionRequired && !result.followUpRequired) return null;
  const deadlineText = result.actionRequired ? result.actionDeadline : result.followUpDate;
  return {
    kind: result.actionRequired ? ('ACTION' as const) : ('FOLLOW_UP' as const),
    /**
     * The next step in the AI's words, a follow-up's too (owner, 30 Nov 2026); null when the AI
     * gave none.
     */
    text: result.requestedAction?.trim() || null,
    deadlineText,
    deadline: parseActionDeadline(deadlineText, receivedAt),
  };
}
