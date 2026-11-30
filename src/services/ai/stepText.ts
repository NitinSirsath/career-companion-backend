/**
 * The app's own rules on the next step's words from the detailed read (owner, 30 Nov 2026): the
 * AI is asked for one short sentence and one short detail, and these keep what it sends to that.
 */

/** Zero-width, direction and other format marks nobody sees, and the byte-order mark. */
const FORMAT_MARKS = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
/** Control characters (C0 and C1) left after line breaks and tabs became spaces. */
const CONTROLS = /\p{Cc}/gu;

/** The text without characters nobody can see, on one line, trimmed. */
export const withoutInvisible = (text: string) =>
  text.replace(FORMAT_MARKS, '').replace(/\s+/g, ' ').replace(CONTROLS, '').trim();

/**
 * Where a sentence ends: ".", "!" or "?" before a space and a capital letter. A dot after a title
 * or an initial ("Dr. Patel", "J. Smith") ends nothing.
 */
const SENTENCE_END =
  /(?:(?<!\b(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|e\.g|i\.e|\p{L}))\.|[!?])(?=\s+\p{Lu})/gu;

/**
 * The first sentence. A question that sets a condition keeps its answer: "Need more time? Ask
 * Lena." stays whole.
 */
function firstSentence(text: string) {
  const [first, second] = [...text.matchAll(SENTENCE_END)].map((end) => end.index + 1);
  if (first === undefined) return text;
  const end = text[first - 1] === '?' ? (second ?? text.length) : first;
  return text.slice(0, end).trim();
}

const WEB_ADDRESS = /https?:\/\/|www\./i;

const wordsOf = (text: string) => text.toLowerCase().match(/\p{L}+/gu) ?? [];

/** True when more than 70% of the detail's words of 3 letters or more are also in the step. */
function repeatsStep(detail: string, step: string | null) {
  if (!step) return false;
  const said = new Set(wordsOf(step));
  const own = wordsOf(detail).filter((word) => word.length >= 3);
  return own.length > 0 && own.filter((word) => said.has(word)).length / own.length > 0.7;
}

/** Longest detail kept; the AI is asked for at most 20 words. */
const DETAIL_LIMIT = 200;

/**
 * The next step's one detail as the app keeps it: one sentence, without characters nobody can
 * see, at most 200 characters. None (null) when it is empty, holds a web address (the mail itself
 * has the link) or mostly repeats `requestedAction`.
 */
export function cleanStepDetail(detail: string | null, requestedAction: string | null) {
  const text = firstSentence(withoutInvisible(detail ?? ''));
  if (!text || WEB_ADDRESS.test(text) || repeatsStep(text, requestedAction)) return null;
  if (text.length <= DETAIL_LIMIT) return text;
  return `${text.slice(0, DETAIL_LIMIT - 1).replace(/\s+\S*$/, '')}…`;
}
