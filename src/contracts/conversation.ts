/**
 * Job-mail conversations: one row per Gmail thread of job-related email, with what the sender
 * asks for and the application it belongs to. No email body is part of any of these shapes.
 */
import { z } from 'zod';
import {
  AnalyzedBySchema,
  ApplicationResponseSchema,
  ApplicationStatusSchema,
  DeclineQuestionSchema,
  MissedSchema,
} from './application';
import { createPaginatedResponseSchema } from './pagination';

const IsoDateTime = z.iso.datetime({ offset: true });

export const MailCategorySchema = z.enum([
  'RECRUITER',
  'INTERVIEW',
  'ASSESSMENT',
  'OFFER',
  'REJECTION',
  'FOLLOW_UP',
  'NEWSLETTER',
  'SPAM',
  'CAREER_CONTACT',
]);
export type MailCategory = z.infer<typeof MailCategorySchema>;

/**
 * Where the newest request of a conversation stands. REPLIED is derived: the user sent a message
 * in the conversation after the request arrived.
 */
export const RequestStateSchema = z.enum(['OPEN', 'REPLIED', 'DONE']);
export type RequestState = z.infer<typeof RequestStateSchema>;

/**
 * How the user does what a mail asks (owner, 24 Oct 2026): by answering the mail, or somewhere
 * else such as a form or a test. Null for a mail read before the AI said it.
 */
export const AskKindSchema = z.enum(['REPLY_BY_MAIL', 'OUTSIDE_MAIL']);
export type AskKind = z.infer<typeof AskKindSchema>;

/** Why a request closed. */
export const RequestClosedReasonSchema = z.enum([
  /** A newer mail of the conversation replaced or moved past it. */
  'REPLACED_BY_MAIL',
  /** A newer mail confirmed the user did it. */
  'CONFIRMED_BY_MAIL',
  /** The user's own reply answered it. */
  'YOUR_REPLY',
  /** The user said they did it ("I did this"). */
  'YOU_SAID_DONE',
  /** The user set the application to Rejected or Closed. */
  'APPLICATION_CLOSED',
  /** The user's own reply said no to it. */
  'YOU_DECLINED',
]);
export type RequestClosedReason = z.infer<typeof RequestClosedReasonSchema>;

export const ConversationRequestSchema = z.object({
  /** The email that makes the request. */
  emailId: z.uuid(),
  state: RequestStateSchema,
  kind: z.enum(['ACTION', 'FOLLOW_UP']),
  /**
   * The next step in the AI's words, a follow-up's too (owner, 30 Nov 2026); null when the AI gave
   * none. For a mail with a fake offer warning, the safe next step, with no deadline.
   */
  text: z.string().nullable(),
  /**
   * The one thing to know besides `text`, from the asking mail's AI read (owner, 30 Nov 2026):
   * where the link is, a condition, or the list of things to send. Null when there is nothing to
   * add, for a mail read before extraction/v12, and for a mail with a fake offer warning.
   */
  detail: z.string().nullable(),
  deadline: IsoDateTime.nullable(),
  deadlinePrecision: z.enum(['DATE', 'DATETIME']).nullable(),
  /** The user's newest message after the request; null when there is none. */
  repliedAt: IsoDateTime.nullable(),
  askKind: AskKindSchema.nullable(),
  /** False when the sender is a no-reply address: no reply can close the request. */
  canReply: z.boolean(),
  /**
   * Why a DONE request closed, when the app knows: by itself, or the user said so. Null for any
   * other state, and for one finished another way (an older "Mark done", a dismissed action).
   */
  closedReason: RequestClosedReasonSchema.nullable(),
  closedAt: IsoDateTime.nullable(),
  /** The Gmail ID of the newer mail or the user's reply that closed it; null otherwise. */
  closedByMessageId: z.string().nullable(),
  /**
   * What the AI made of the user's reply after the request (owner, 24 Oct 2026). REPLIED:
   * WAITING (it reads it now), NOT_READ (it could not; "Replied" from the send time) or
   * ASKED_BACK (the reply asked them a question: it waits for their answer; owner, 17 Nov 2026).
   * OPEN: NOT_ANSWERED (it read it, and the reply does not settle the request yet) or
   * THEY_ANSWERED (they wrote back after the user's question; the request stands again). Null
   * otherwise.
   */
  replyRead: z
    .enum(['WAITING', 'NOT_READ', 'NOT_ANSWERED', 'ASKED_BACK', 'THEY_ANSWERED'])
    .nullable(),
  /** THEY_ANSWERED only: when their mail after the user's question arrived. */
  theyAnsweredAt: IsoDateTime.nullable(),
  /**
   * Set while an OPEN request is missed (owner, 26 Nov 2026): it left Needs action by itself, is
   * listed by `request=missed` and counted in no Needs action number. Null for any other state.
   * `state: OPEN` on the request ("Still open") brings it back.
   */
  missed: MissedSchema.nullable(),
});
export type ConversationRequest = z.infer<typeof ConversationRequestSchema>;

/** How the conversation stands with applications. */
/** One of the user's applications, as offered when linking a conversation. */
export const ApplicationCandidateSchema = z.object({
  id: z.uuid(),
  companyName: z.string(),
  jobTitle: z.string().nullable(),
});

export const ConversationLinkSchema = z.enum(['LINKED', 'UNLINKED', 'NEEDS_REVIEW', 'IGNORED']);
export type ConversationLink = z.infer<typeof ConversationLinkSchema>;

export const ConversationSchema = z.object({
  /** The Gmail thread ID, or the email's own ID when Gmail gave no thread. */
  key: z.string(),
  threadId: z.string().nullable(),
  /** Subject and sender of the newest job email. */
  subject: z.string().nullable(),
  sender: z.string().nullable(),
  lastReceivedAt: IsoDateTime.nullable(),
  mailCount: z.number().int().nonnegative(),
  /** The user's own messages recorded in this conversation. */
  sentCount: z.number().int().nonnegative(),
  /** True until the user opens the conversation. */
  isNew: z.boolean(),
  /**
   * True while a mail of the conversation still waits for its AI read (owner, 30 Nov 2026): its
   * processing state is PENDING or PROCESSING and it was not found to be other mail. Its request
   * and details may then still change.
   */
  reading: z.boolean(),
  category: MailCategorySchema.nullable(),
  /** Company and role as the AI read them from the newest email that names them. */
  company: z.string().nullable(),
  role: z.string().nullable(),
  /** The interview date and time as written in the email; not a verified calendar time. */
  interview: z.object({ date: z.string().nullable(), time: z.string().nullable() }).nullable(),
  assessmentDeadline: z.string().nullable(),
  request: ConversationRequestSchema.nullable(),
  /**
   * Set when a received mail of the conversation looks like a fake job offer that asks for money
   * or bank, card or ID details: the newest such warning, in the AI's words. `request` then holds
   * the safe next step, never the mail's own request.
   */
  fakeOfferWarning: z.string().nullable(),
  link: ConversationLinkSchema,
  application: z
    .object({
      id: z.uuid(),
      companyName: z.string(),
      jobTitle: z.string().nullable(),
      effectiveStatus: ApplicationStatusSchema.nullable(),
      archived: z.boolean(),
      /** "Close the application?" after the user declined by mail; as on the application. */
      decline: DeclineQuestionSchema.nullable(),
      closedAfterDeclineAt: IsoDateTime.nullable(),
    })
    .nullable(),
  /**
   * The user's active applications at the same company, offered as "Link to …" while the
   * conversation is UNLINKED (owner, 17 Nov 2026): the AI read another title for the job. Empty
   * for a linked conversation, a career contact, or when the company is unknown.
   */
  sameCompanyApplications: z.array(ApplicationCandidateSchema),
  analyzedBy: AnalyzedBySchema.nullable(),
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const ListConversationsResponseSchema = createPaginatedResponseSchema(ConversationSchema);
export type ListConversationsResponse = z.infer<typeof ListConversationsResponseSchema>;

export const ConversationSortSchema = z.enum(['attention', 'newest']);

/** Query filters of GET /api/conversations. */
export const ConversationFiltersSchema = z.object({
  q: z.string().trim().max(100).optional(),
  /**
   * `open`: needs action, without the missed ones. `missed`: open requests that left Needs action
   * by themselves. `none`: conversations that ask for nothing.
   */
  request: z.enum(['open', 'missed', 'replied', 'done', 'none']).optional(),
  category: MailCategorySchema.optional(),
  /** `any`: linked to an application; `none`: not linked; or one application's ID. */
  application: z.union([z.enum(['any', 'none']), z.uuid()]).optional(),
  unseen: z.literal('true').optional(),
  /** `attention` (default) lists open requests first; both then go newest first. */
  sort: ConversationSortSchema.optional(),
});
export type ConversationFilters = z.infer<typeof ConversationFiltersSchema>;

/** The Mails page's line "4 mails need you, 2 are past due" (owner, 3 Nov 2026). */
export const ConversationSummarySchema = z.object({
  /** The conversations the Needs action filter (`request=open`) lists. */
  needsAction: z.number().int().nonnegative(),
  /** Those whose deadline has passed: a date-only deadline from the next day in the user's time zone. */
  pastDue: z.number().int().nonnegative(),
  /** The conversations the Missed filter (`request=missed`) lists; none of them is in `needsAction`. */
  missed: z.number().int().nonnegative(),
});
export type ConversationSummary = z.infer<typeof ConversationSummarySchema>;

/**
 * A deadline the mail names, as a date the app could read from the AI's words (owner, 26 Nov
 * 2026): the screens show it in the user's own time, and the mail's words only when it is null.
 * DATE: a calendar day, at 00:00 UTC, with no time of day.
 */
export const MailDueSchema = z.object({
  at: IsoDateTime,
  precision: z.enum(['DATE', 'DATETIME']),
});
export type MailDue = z.infer<typeof MailDueSchema>;

/** One job email of a conversation with what the AI read from it. */
export const ConversationMailSchema = z.object({
  id: z.uuid(),
  gmailMessageId: z.string(),
  subject: z.string().nullable(),
  sender: z.string().nullable(),
  receivedAt: IsoDateTime.nullable(),
  category: MailCategorySchema.nullable(),
  company: z.string().nullable(),
  role: z.string().nullable(),
  recruiterName: z.string().nullable(),
  recruiterEmail: z.string().nullable(),
  interviewStage: z.string().nullable(),
  interviewType: z.string().nullable(),
  interviewDate: z.string().nullable(),
  interviewTime: z.string().nullable(),
  assessmentInfo: z.string().nullable(),
  assessmentDeadline: z.string().nullable(),
  offerInfo: z.string().nullable(),
  rejectionInfo: z.string().nullable(),
  /** For a mail with `fakeOfferWarning`, the safe next step instead of the mail's request. */
  requestedAction: z.string().nullable(),
  actionDeadline: z.string().nullable(),
  followUpDate: z.string().nullable(),
  /** `actionDeadline` as a date; null when the mail names none or its words are unclear. */
  actionDue: MailDueSchema.nullable(),
  /** `followUpDate` as a date; null when the mail names none or its words are unclear. */
  followUpDue: MailDueSchema.nullable(),
  /** Set when the mail looks like a fake job offer that asks for money: the signs the AI saw. */
  fakeOfferWarning: z.string().nullable(),
  /** How the user does what this mail asks; null when it asks nothing or was read before. */
  askKind: AskKindSchema.nullable(),
  analyzedBy: AnalyzedBySchema.nullable(),
});
export type ConversationMail = z.infer<typeof ConversationMailSchema>;

export const ConversationDetailSchema = z.object({
  conversation: ConversationSchema,
  /** Oldest first. */
  mails: z.array(ConversationMailSchema),
  /** When the user's own recorded messages were sent, oldest first. */
  sentAt: z.array(IsoDateTime),
  /**
   * Up to three short replies the user could send to the newest job mail, from its AI read
   * (owner, 24 Oct 2026); empty when it expects no answer by mail or was read before.
   */
  replyChoices: z.array(z.string()),
});
export type ConversationDetail = z.infer<typeof ConversationDetailSchema>;

/**
 * `emailId` names the request the user saw, so an answer never lands on a newer one. DONE is "I
 * did this": refused (409 CLOSES_BY_ITSELF) for a request the user answers by mail. OPEN reopens
 * a closed request, and is "Still open" for a missed one.
 */
export const SetRequestStateSchema = z.strictObject({
  emailId: z.uuid(),
  state: z.enum(['DONE', 'OPEN']),
});
export type SetRequestState = z.infer<typeof SetRequestStateSchema>;

/**
 * Gives a conversation its application. An empty body creates one from the company and role the
 * AI read; `companyName` and `jobTitle` replace what the AI read; `applicationId` joins an
 * application the user already has.
 */
export const LinkConversationSchema = z.union([
  z.strictObject({ applicationId: z.uuid() }),
  z.strictObject({
    companyName: z.string().trim().min(1).max(200).optional(),
    jobTitle: z.string().trim().min(1).max(200).optional(),
  }),
]);
export type LinkConversation = z.infer<typeof LinkConversationSchema>;

export const LinkConversationResponseSchema = z.object({
  application: ApplicationResponseSchema,
  conversation: ConversationSchema,
  /** False when the conversation joined an application the user already had. */
  created: z.boolean(),
});
export type LinkConversationResponse = z.infer<typeof LinkConversationResponseSchema>;

/** Details of 409 APPLICATION_CHOICE_REQUIRED: the applications the conversation may belong to. */
export const ApplicationChoiceDetailsSchema = z.object({
  candidates: z.array(ApplicationCandidateSchema),
});
export type ApplicationChoiceDetails = z.infer<typeof ApplicationChoiceDetailsSchema>;

export const ConversationSeenResponseSchema = z.object({ seen: z.literal(true) });

/** "Read my reply again": the newest reply is queued for one more AI read (owner, 19 Nov 2026). */
export const ReadReplyAgainResponseSchema = z.object({ reading: z.literal(true) });
export type ReadReplyAgainResponse = z.infer<typeof ReadReplyAgainResponseSchema>;

// ─── POST /api/conversations/:key/reply-draft ───────────────────────────────

/** How "Improve" rewrites the user's reply (owner, 1 Dec 2026). */
export const REPLY_IMPROVE_STYLES = ['better', 'shorter', 'formal'] as const;
export type ReplyImproveStyle = (typeof REPLY_IMPROVE_STYLES)[number];
/** The longest reply "Improve" takes, as the longest draft the AI gives back. */
export const REPLY_IMPROVE_TEXT_LIMIT = 6000;

/**
 * At most this many files on one reply, and the longest file name (owner, 11 Dec 2026). Here
 * because a draft request names the files too; the reply's own file rules are in `mailbox.ts`.
 */
export const MAIL_FILE_COUNT_LIMIT = 5;
export const MAIL_FILE_NAME_LIMIT = 200;

/**
 * Asks the AI for a reply draft (owner, 24 Oct 2026): from a reply choice, a one-line hint, or
 * neither. Or, with `improve` and `text` (owner, 1 Dec 2026), the reply the user wrote, rewritten:
 * then no choice and no hint. One call toward the daily limit. 409 AI_ACCESS_UNAVAILABLE when the
 * AI cannot be used now (its details as for the sample test); 502 AI_DRAFT_FAILED when its answer
 * was unusable.
 */
export const ReplyDraftRequestSchema = z
  .strictObject({
    choice: z.string().trim().min(1).max(60).optional(),
    hint: z.string().trim().min(1).max(200).optional(),
    improve: z.enum(REPLY_IMPROVE_STYLES).optional(),
    text: z.string().trim().min(1).max(REPLY_IMPROVE_TEXT_LIMIT).optional(),
    /**
     * The names of the files on the reply, so a draft says a file is attached only when one is.
     * Names only: a file's contents never go to the AI.
     */
    files: z
      .array(z.string().trim().min(1).max(MAIL_FILE_NAME_LIMIT))
      .max(MAIL_FILE_COUNT_LIMIT)
      .optional(),
  })
  .refine((body) => !body.improve === !body.text, {
    message: 'improve and text go together',
  })
  .refine((body) => !body.improve || (!body.choice && !body.hint), {
    message: 'improve takes no choice or hint',
  });
export type ReplyDraftRequest = z.infer<typeof ReplyDraftRequestSchema>;

/**
 * The draft's structure, as the rich text editor takes it (Tiptap / ProseMirror JSON): only
 * paragraphs, line breaks, bullet and numbered lists, and text marked bold, italic, underline or
 * as a link (owner, 25 Oct 2026).
 */
export const DraftMarkSchema = z.object({
  type: z.enum(['bold', 'italic', 'underline', 'link']),
  /** A link's address: https://, http:// or mailto: only. */
  attrs: z.object({ href: z.string() }).optional(),
});
export type DraftMark = z.infer<typeof DraftMarkSchema>;
const DraftTextSchema = z.object({
  type: z.literal('text'),
  text: z.string().min(1),
  marks: z.array(DraftMarkSchema).optional(),
});
const DraftInlineSchema = z.discriminatedUnion('type', [
  DraftTextSchema,
  z.object({ type: z.literal('hardBreak') }),
]);
export type DraftInline = z.infer<typeof DraftInlineSchema>;
const DraftParagraphSchema = z.object({
  type: z.literal('paragraph'),
  content: z.array(DraftInlineSchema).optional(),
});
export type DraftParagraph = z.infer<typeof DraftParagraphSchema>;
const DraftListItemSchema = z.object({
  type: z.literal('listItem'),
  content: z.array(DraftParagraphSchema),
});
const DraftBlockSchema = z.discriminatedUnion('type', [
  DraftParagraphSchema,
  z.object({ type: z.literal('bulletList'), content: z.array(DraftListItemSchema) }),
  z.object({
    type: z.literal('orderedList'),
    attrs: z.object({ start: z.number().int().positive() }).optional(),
    content: z.array(DraftListItemSchema),
  }),
]);
export type DraftBlock = z.infer<typeof DraftBlockSchema>;
export const DraftDocSchema = z.object({
  type: z.literal('doc'),
  content: z.array(DraftBlockSchema),
});
export type DraftDoc = z.infer<typeof DraftDocSchema>;

export const ReplyDraftResponseSchema = z.object({
  /** The draft as plain text, for the plain reply box: no format marks left. */
  text: z.string(),
  /** The same draft with its formatting, for the rich text editor. */
  doc: DraftDocSchema,
  /** The model that wrote it, by its catalog name. */
  model: z.string(),
});
export type ReplyDraftResponse = z.infer<typeof ReplyDraftResponseSchema>;
