import { candidateEnvelope, verifiedCandidates } from './temporal';
import type { EmailCategory, Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { NOT_JOB_MAIL_FORGETS } from '../mailRetention';
import { fetchMessageBody, fetchMessageMetadata } from '../gmailFetcher';
import { boundedBody } from '../mailText';
import { matchEmailToApplication } from '../matcher';
import { queueMailAlert } from '../notifications/mailAlerts';
import { askRules } from '../emailRequest';
import {
  isMassOutreach,
  linkedInMessageFrom,
  noReplySenders,
  saysNoReply,
  senderName,
} from '../mailSender';
import { tidyRequestsOf } from '../requestUpkeep';
import { canReplyTo, closeAsksFromRead, openAsksBefore } from '../threadAsks';
import { AIAccess, resolveAIAccess } from './access';
import {
  AI_CONTRACT_VERSIONS,
  CLASSIFICATION_VERSIONS,
  EXTRACTION_VERSIONS,
  FAKE_OFFER_EXTRACTION_VERSIONS,
  NEXT_STEP_EXTRACTION_VERSIONS,
  RELEVANCE_BATCH_VERSIONS,
  SCHEDULE_EXTRACTION_VERSIONS,
  THREAD_EXTRACTION_VERSIONS,
  ThreadReadSchema,
  classificationContractFor,
  usesStrictRules,
  CLASSIFICATION_INPUT_LIMITS as LIMITS,
  EXTRACTION_BODY_LIMIT,
  JobExtractionSchema,
  JobExtractionV3Schema,
  JobExtractionV4Schema,
  AIContract,
  JobExtractionResult,
  RelevanceClassifierInput,
} from './contracts';
import {
  EXTRACTION_V13_CONTRACT,
  NextStepReadSchema,
  extractionContractFor,
} from './extractionVersions';
import { cleanStepDetail, withoutInvisible } from './stepText';
import type { ThreadInput } from './threadRead';
import { TerminalAIError } from './errors';
import { runOperation } from './operations';
import { agendaExtractionV3Enabled } from '../../utils/config';
import { autoIrrelevant, classifyOne, triageBatchEnabled, relevanceThreshold } from './triage';

type RelevanceOutcome = {
  data: {
    decision: 'RELEVANT' | 'IRRELEVANT' | 'UNCERTAIN';
    confidence: number;
    category: EmailCategory | null;
  };
  provider: string | null;
  model: string | null;
  version: string;
};

/** Ledger rows from before provenance was recorded carry no model; keep the stored one. */
function provenance(
  produced: { provider: string | null; model: string | null },
  stored: { provider: string; model: string } | null,
) {
  return {
    provider: produced.provider ?? stored?.provider ?? 'gemini',
    model: produced.model ?? stored?.model ?? 'unknown',
  };
}

type Decision = RelevanceOutcome['data']['decision'];
type EmailWithResult = Prisma.EmailGetPayload<{ include: { aiProcessingResult: true } }>;

/** What every step of one email's processing needs. */
interface EmailRun {
  userId: string;
  email: EmailWithResult;
  options: { signal?: AbortSignal };
  /** Resolved once, and only when a step really calls the provider. */
  access: () => Promise<AIAccess>;
}

export async function processEmail(
  userId: string,
  emailId: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const email = await prisma.email.findUnique({
    where: { id: emailId, userId },
    include: { aiProcessingResult: true },
  });
  if (!email) throw new TerminalAIError('Email unavailable');
  const result = email.aiProcessingResult;
  // Adopt existing completed work; neither a deployment nor a sync is reprocessing consent.
  const extracted = EXTRACTION_VERSIONS.includes(result?.contractVersion ?? '');
  if (result && (result.processingStatus === 'COMPLETED' || extracted)) {
    await finishEmail(userId, emailId, result.relevanceDecision);
    return;
  }
  const plan = await classificationPlan(email);
  let resolved: Promise<AIAccess> | undefined;
  const access = () => (resolved ??= resolveAIAccess(userId));
  const run: EmailRun = { userId, email, options, access };

  const decision = plan.batchDecision ?? (await classify(run, plan));
  if (decision !== 'IRRELEVANT') await extract(run);
  await finishEmail(userId, emailId, decision);
}

/** How this email's relevance is checked, read from the classification rows it already has. */
async function classificationPlan(email: EmailWithResult) {
  const result = email.aiProcessingResult;
  const ledger = await prisma.aIOperation.findMany({
    where: { emailId: email.id, operation: 'classification' },
    select: { version: true },
  });
  const hasBatchRow = ledger.some((row) => RELEVANCE_BATCH_VERSIONS.includes(row.version));
  const perEmailVersion = ledger.find((row) =>
    CLASSIFICATION_VERSIONS.includes(row.version),
  )?.version;
  // New mails only: an email that started on the legacy rules finishes on them.
  const strictRules = ledger.every((row) => usesStrictRules(row.version));
  const useBatch = hasBatchRow || (triageBatchEnabled() && !perEmailVersion);

  const operations = await prisma.aIOperation.count({ where: { emailId: email.id } });
  if (result && !operations)
    throw new TerminalAIError(
      'An older AI result for this email is incomplete; NorthList must check it',
    );

  // The batched check already decided this email; only extraction is left.
  const batchDecision =
    result && hasBatchRow && RELEVANCE_BATCH_VERSIONS.includes(result.contractVersion)
      ? result.relevanceDecision
      : null;
  return { batchDecision, useBatch, perEmailVersion, strictRules };
}
type ClassificationPlan = Awaited<ReturnType<typeof classificationPlan>>;

/** Decides relevance for one email and saves the decision. */
async function classify(run: EmailRun, plan: ClassificationPlan): Promise<Decision> {
  const { email } = run;
  // Metadata/body are transient and fetched before reserving a provider call.
  const gmail = await fetchMessageMetadata(run.userId, email.gmailMessageId, run.options);
  const labels = gmail.labelIds ?? [];
  const deterministic = autoIrrelevant(labels, email.sender, plan.strictRules);
  const threshold = relevanceThreshold();
  const input = relevanceInput(email, gmail);
  const relevance = deterministic ? DETERMINISTIC_IRRELEVANT : await askRelevance(run, plan, input);

  const decision = relevance.data.confidence < threshold ? 'UNCERTAIN' : relevance.data.decision;
  const data = {
    // Provenance comes from the operation that produced the result, so a result reused after a
    // provider switch keeps its own provider and model.
    ...provenance(relevance, email.aiProcessingResult),
    contractVersion: relevance.version,
    relevanceDecision: decision,
    confidence: relevance.data.confidence,
    category: relevance.data.category ?? null,
    deterministic,
    bulkMail: decision !== 'IRRELEVANT' && !!gmail.bulk,
    processingStatus: decision === 'IRRELEVANT' ? ('COMPLETED' as const) : ('PROCESSING' as const),
    errorCategory: null,
    errorDetails: null,
  };
  await prisma.aIProcessingResult.upsert({
    where: { emailId: email.id },
    create: { emailId: email.id, ...data },
    update: data,
  });
  return decision;
}

/** What the first check reads: sender, subject, Gmail's labels and its short preview. Never the text. */
export function relevanceInput(
  email: { sender: string | null; subject: string | null },
  gmail: { labelIds: string[] | null; snippet: string | null },
): RelevanceClassifierInput {
  return {
    sender: email.sender?.slice(0, LIMITS.sender) ?? null,
    subject: email.subject?.slice(0, LIMITS.subject) ?? null,
    labels: (gmail.labelIds ?? []).slice(0, LIMITS.labels),
    snippet: gmail.snippet?.slice(0, LIMITS.snippet) ?? null,
  };
}

const DETERMINISTIC_IRRELEVANT: RelevanceOutcome = {
  data: { decision: 'IRRELEVANT', confidence: 1, category: null },
  provider: 'deterministic',
  model: 'none',
  version: 'deterministic/v1',
};

/** Asks the provider, on the path (batched or per-email) this email already started on. */
async function askRelevance(
  run: EmailRun,
  plan: ClassificationPlan,
  input: RelevanceClassifierInput,
): Promise<RelevanceOutcome> {
  const { userId, email } = run;
  if (plan.useBatch) {
    const one = await classifyOne(userId, email.id, input, { signal: run.options.signal });
    return {
      data: {
        decision: one.decision,
        confidence: one.confidence,
        category: (one.category ?? null) as EmailCategory | null,
      },
      provider: one.provider,
      model: one.model,
      version: one.version,
    };
  }
  const contract = classificationContractFor(
    plan.perEmailVersion ?? AI_CONTRACT_VERSIONS.CLASSIFICATION,
  );
  const r = await runOperation({
    userId,
    emailId: email.id,
    operation: 'classification',
    contract,
    access: run.access,
    call: (ai) => ai.classifier.classifyRelevance(input, contract.version),
  });
  return {
    data: {
      decision: r.data.decision,
      confidence: r.data.confidence,
      category: r.data.category ?? null,
    },
    provider: r.provider,
    model: r.model,
    version: contract.version,
  };
}

/** Reads the job details from the email body and saves them on the result. */
async function extract(run: EmailRun) {
  const { userId, email } = run;
  const emailId = email.id;
  const body = await fetchMessageBody(userId, email.gmailMessageId, run.options);
  const contract = await selectExtractionContract(userId, emailId);
  // No reply reaches a sender whose mail says so, in this mail or an earlier one.
  const saidNoReply = saysNoReply(body);
  const senderCanReply =
    !saidNoReply && canReplyTo(email.sender, await noReplySenders(prisma, userId));
  // The conversation's open asks, so the read can say which of them this mail closes.
  const thread = THREAD_EXTRACTION_VERSIONS.includes(contract.version)
    ? {
        senderCanReply,
        openAsks: (await openAsksBefore(prisma, email, email.receivedAt)).map(
          ({ id, ask, kind, askedAt }) => ({ id, ask, kind, askedAt }),
        ),
      }
    : undefined;
  const extraction = await runOperation({
    userId,
    emailId,
    operation: 'extraction',
    contract,
    access: run.access,
    call: extractionCall(contract.version, {
      body,
      receivedAt: email.receivedAt,
      subject: email.subject,
      sender: email.sender,
      thread,
    }),
  });
  // How the sorting step typed the mail, and whether it was sent as a mailing.
  const sorted = await prisma.aIProcessingResult.findUniqueOrThrow({
    where: { emailId },
    select: { category: true, bulkMail: true },
  });
  await prisma.aIProcessingResult.update({
    where: { emailId },
    data: {
      ...extractionFields(contract.version, extraction.data, {
        ...email,
        ...sorted,
        senderCanReply,
        saysNoReply: saidNoReply,
      }),
      ...provenance(extraction, email.aiProcessingResult),
      contractVersion: contract.version,
      processingStatus: 'COMPLETED',
    },
  });
}

/**
 * What the detailed read gets besides its version: the mail's text, date, subject and sender, and
 * its thread. Of the sender only the name is sent, and only to the versions that read it.
 */
export interface MailReadInput {
  body: string;
  receivedAt: Date | null;
  subject: string | null;
  /** The mail's From value. */
  sender: string | null;
  /** The conversation's open asks, for the versions that read them. */
  thread?: ThreadInput;
}

/**
 * The detailed read's call: the mail's own text first within the AI's limit, and for the versions
 * that read times, only the evidence found in that text. Shared by new mail and Reanalyze.
 */
export function extractionCall(version: string, input: MailReadInput) {
  const schedule = SCHEDULE_EXTRACTION_VERSIONS.includes(version);
  return async (ai: AIAccess) => {
    const { body: bounded, cut } = boundedBody(input.body, EXTRACTION_BODY_LIMIT);
    const output = await ai.analyzer.extractJobData(bounded, {
      version,
      receivedAt: input.receivedAt?.toISOString() ?? null,
      thread: input.thread,
      bodyCut: cut,
      subject: input.subject?.slice(0, LIMITS.subject) ?? null,
      senderName: senderName(input.sender)?.slice(0, LIMITS.sender) ?? null,
    });
    if (!schedule) return output;
    const parsed = JobExtractionV3Schema.parse(output.data);
    return {
      ...output,
      data: {
        ...output.data,
        ...parsed,
        scheduleCandidates: verifiedCandidates(parsed.scheduleCandidates, bounded),
      },
    };
  };
}

/**
 * The fields a detailed read sets on the mail's AI result, after the app's own rules on its
 * request (`askRules`), with what the app itself noted about the mail. Shared by new mail and
 * Reanalyze. `category` and `bulkMail` are the sorting step's: the mail's type, and whether it was
 * sent as a mailing.
 */
export function extractionFields(
  version: string,
  data: unknown,
  mail: {
    /** The mail's From value. */
    sender?: string | null;
    senderCanReply: boolean;
    subject: string | null;
    receivedAt: Date | null;
    category: EmailCategory | null;
    bulkMail: boolean;
    /** The mail's own text says nobody reads a reply to it. */
    saysNoReply: boolean;
  },
) {
  const read = readFields(version, data, mail.senderCanReply);
  const massOutreach = isMassOutreach(mail);
  const linkedInFrom = linkedInMessageFrom(mail.sender, mail.subject);
  const { bulkMail, saysNoReply } = mail;
  return {
    ...read,
    ...askRules(read, { ...mail, massOutreach, linkedInFrom }),
    bulkMail,
    saysNoReply,
  };
}

function readFields(version: string, data: unknown, senderCanReply: boolean) {
  return {
    ...JobExtractionSchema.parse(data),
    ...(SCHEDULE_EXTRACTION_VERSIONS.includes(version)
      ? {
          scheduleCandidates: candidateEnvelope(
            JobExtractionV3Schema.parse(data).scheduleCandidates,
          ),
        }
      : {}),
    ...(FAKE_OFFER_EXTRACTION_VERSIONS.includes(version)
      ? { fakeOfferWarning: JobExtractionV4Schema.parse(data).fakeOfferWarning?.trim() || null }
      : {}),
    ...(THREAD_EXTRACTION_VERSIONS.includes(version) ? threadResult(data, senderCanReply) : {}),
    ...(NEXT_STEP_EXTRACTION_VERSIONS.includes(version)
      ? nextStepResult(data)
      : { actionDetail: null }),
  };
}

/**
 * The next step in the AI's words, without characters nobody can see, and its one detail as
 * `cleanStepDetail` keeps it. A mail that asks for money keeps no detail: the app's safe step
 * replaces its request.
 */
function nextStepResult(data: unknown) {
  const read = NextStepReadSchema.parse(data);
  const fake = !!JobExtractionV4Schema.parse(data).fakeOfferWarning?.trim();
  const requestedAction = withoutInvisible(read.requestedAction ?? '') || null;
  return {
    requestedAction,
    actionDetail: fake ? null : cleanStepDetail(read.actionDetail, requestedAction),
  };
}

/** Longest reply choice kept; the AI is asked for six words. */
const CHOICE_LIMIT = 60;

/**
 * How the user does the request, and the replies they could send: none for a no-reply sender or
 * a mail that asks for money, at most three, each short and once.
 */
function threadResult(data: unknown, senderCanReply: boolean) {
  const read = ThreadReadSchema.parse(data);
  const fake = !!JobExtractionV4Schema.parse(data).fakeOfferWarning?.trim();
  const choices = (read.replyChoices ?? [])
    .map((choice) => choice.trim().slice(0, CHOICE_LIMIT))
    .filter((choice, index, all) => choice && all.indexOf(choice) === index)
    .slice(0, 3);
  return {
    askKind: read.askKind ?? null,
    replyChoices: senderCanReply && !fake ? choices : [],
  };
}

async function finishEmail(userId: string, emailId: string, decision: string | null) {
  if (!decision) throw new TerminalAIError('Completed result has no relevance decision');
  if (decision !== 'IRRELEVANT') await matchEmailToApplication(emailId);
  // Safe to repeat: an ask that is closed already keeps its own reason.
  if (decision !== 'IRRELEVANT') await closeAsksFromRead(userId, emailId);
  // This mail may have ended its application, or asked again what an older mail asks.
  if (decision !== 'IRRELEVANT') await tidyRequestsOf(userId);
  await prisma.email.updateMany({
    where: { id: emailId, userId },
    data: {
      processingState: 'COMPLETED',
      relevanceState: decision === 'IRRELEVANT' ? 'IRRELEVANT' : 'RELEVANT',
      processingErrorCategory: null,
      processingErrorDetails: null,
      processingErrorStage: null,
      processingRetryable: null,
      processingFailedAt: null,
      ...(decision === 'IRRELEVANT' ? NOT_JOB_MAIL_FORGETS : {}),
    },
  });
  // Last, when the mail shows in the lists as it will stay: its alert follows Needs action's rule.
  if (decision !== 'IRRELEVANT') await queueMailAlert(emailId);
}

/** Pin the version with the first durable extraction row, under the email lock. Existing held,
 * pending or completed rows win over enable/disable changes and concurrent workers. */
export async function selectExtractionContract(
  userId: string,
  emailId: string,
): Promise<AIContract<JobExtractionResult>> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM emails WHERE id = ${emailId}::uuid AND "userId" = ${userId}::uuid FOR UPDATE`;
    if (!(await tx.email.findFirst({ where: { id: emailId, userId } })))
      throw new TerminalAIError('Email unavailable');
    const rows = await tx.aIOperation.findMany({ where: { emailId, operation: 'extraction' } });
    if (rows.length > 1 || rows.some((row) => !EXTRACTION_VERSIONS.includes(row.version)))
      throw new TerminalAIError(
        'The AI details of this email have conflicting versions; NorthList must check it',
      );
    // New mails only: an email that started on an older version (v2 to v11) finishes on it.
    const version = rows[0]?.version ?? newMailExtractionVersion();
    if (!rows.length)
      await tx.aIOperation.create({ data: { emailId, operation: 'extraction', version } });
    return extractionContractFor(version);
  });
}

/**
 * The detailed-read version new mail is read with: v13 (with interview and assessment times) while
 * the agenda switch is on, else v12. One home for new mail and Reanalyze.
 */
export const newMailExtractionVersion = () =>
  agendaExtractionV3Enabled() ? EXTRACTION_V13_CONTRACT.version : AI_CONTRACT_VERSIONS.EXTRACTION;
