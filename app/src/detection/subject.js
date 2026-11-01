// The ticket summary (subject line) and the description, kept apart.
//
// Detection reads the summary and the description together, because a
// customer sometimes puts the important words in the subject ("Bereavement -
// my husband's account"). But a summary like "[CareSignal test] Arrears
// letter" is a title, not something the customer told us, so it makes weak
// evidence. Issue #20 asked for three things, all handled here:
//
//   1. Description sentences are preferred as evidence. The phrase rules read
//      the description first (see `rulesText`), so when two equally strong
//      sentences match, the description sentence is kept.
//   2. A quote that comes only from the summary is stored apart, in
//      `subjectEvidence`, and shown as `Summary: "..."` (Jira's name for the
//      field). See `splitSubjectEvidence`.
//   3. The summary is never joined to the first description sentence in one
//      quote. The two are separated by a blank line (SUBJECT_BREAK). The phrase
//      rules split sentences on new lines, so they never cross it, and the LLM
//      quote check is told where it is (`breaks`, see parseLlmResponse in
//      ./llm.js) and splits any quote that crosses it into a summary quote
//      and a description quote, keeping both.

import { foldWithMap } from './llm.js';

// What goes between the summary and the description.
export const SUBJECT_BREAK = '\n\n';

const clean = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * The text the LLM reads: summary, a blank line, then the description.
 * Returns { text, breaks } where `breaks` lists the positions in `text` that
 * a quote must not cross (the end of the summary, when there is both a
 * summary and a description).
 */
export const ticketText = ({ summary, description } = {}) => {
  const subject = clean(summary);
  const body = clean(description);
  if (!subject || !body) return { text: subject || body, breaks: [] };
  return { text: `${subject}${SUBJECT_BREAK}${body}`, breaks: [subject.length] };
};

/**
 * The text the phrase rules read: the description first, then the summary.
 * Rules keep the first sentences they find at the strongest confidence, so
 * putting the description first makes them prefer description sentences.
 */
export const rulesText = ({ summary, description } = {}) =>
  [clean(description), clean(summary)].filter(Boolean).join(SUBJECT_BREAK);

// Fold text for a loose "is this quote in there?" check: the same folding the
// LLM quote check uses (case, dashes, quote marks, whitespace), so a quote
// matches the text it was cut from.
const fold = (text) => foldWithMap(text).folded.trim();

// Rule evidence that was cut short starts or ends with "…". Remove it before
// looking the quote up.
const stripEllipsis = (value) => value.replace(/^(?:\.{3}\s*)+/, '').replace(/(?:\s*\.{3})+$/, '').trim();

/**
 * Remove a quote whose words are already inside another quote of the same
 * signal (for example "I want to kill myself" next to "Again, I want to kill
 * myself."), so the agent does not read the same words twice. Only exact
 * repeats (after folding case, dashes, quote marks and spaces) are removed;
 * the longer quote is kept, and the order is kept. A list with fewer than two
 * quotes is returned as it is.
 */
export const dropRepeatedQuotes = (quotes) => {
  if (!Array.isArray(quotes) || quotes.length < 2) return quotes;
  const folded = quotes.map((quote) => stripEllipsis(fold(String(quote))));
  const kept = quotes.filter((_, i) => {
    const mine = folded[i];
    if (mine === '') return true;
    return !folded.some((other, j) => {
      if (j === i || !other.includes(mine)) return false;
      // Same words twice: keep the first one only.
      return other.length > mine.length || j < i;
    });
  });
  // Return the same list when nothing was removed.
  return kept.length === quotes.length ? quotes : kept;
};

/**
 * Split each signal's evidence by where the quote came from:
 *   evidence         quotes found in the description (or in neither part,
 *                    which should not happen; they are kept so nothing is
 *                    lost),
 *   subjectEvidence  quotes found only in the summary, or quotes that run
 *                    from the summary into the description (the LLM path
 *                    keeps one like that whole only when both parts are too
 *                    short to stand alone, see cutAtBreak in ./llm.js). Only
 *                    added when there is at least one.
 * The order of the quotes is kept within each list. A quote is only removed
 * when its words are already in another quote of the same signal (see
 * dropRepeatedQuotes), so a crisis quote is never lost. Signals are copied,
 * never changed in place.
 */
export const splitSubjectEvidence = (signals, { summary, description } = {}) => {
  const subject = fold(clean(summary));
  const body = fold(clean(description));
  if (!subject) return signals;
  const both = fold(`${clean(summary)} ${clean(description)}`);
  return signals.map((signal) => {
    const all = Array.isArray(signal.evidence) ? signal.evidence : [];
    // The summary is often repeated in the description, so the same words
    // can be quoted from both. Keep them once.
    const quotes = dropRepeatedQuotes(all);
    const evidence = [];
    const subjectEvidence = [];
    for (const quote of quotes) {
      const folded = stripEllipsis(fold(quote));
      const inBody = folded !== '' && body.includes(folded);
      const inSubject = folded !== '' && (subject.includes(folded) || both.includes(folded));
      if (inSubject && !inBody) subjectEvidence.push(quote);
      else evidence.push(quote);
    }
    if (subjectEvidence.length === 0) return quotes === all ? signal : { ...signal, evidence };
    return { ...signal, evidence, subjectEvidence };
  });
};
