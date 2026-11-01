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
//      `subjectEvidence`, and shown as `Subject: "..."`. See
//      `splitSubjectEvidence`.
//   3. The summary is never joined to the first description sentence in one
//      quote. The two are separated by a blank line (SUBJECT_BREAK). The phrase
//      rules split sentences on new lines, so they never cross it, and the LLM
//      quote check is told where it is (`breaks`, see parseLlmResponse in
//      ./llm.js) and cuts any quote that crosses it.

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
 * Split each signal's evidence by where the quote came from:
 *   evidence         quotes found in the description (or in neither part,
 *                    which should not happen; they are kept so nothing is
 *                    lost),
 *   subjectEvidence  quotes found only in the summary. Only added when there
 *                    is at least one.
 * The order of the quotes is kept within each list. Nothing is dropped, so a
 * crisis quote is never lost. Signals are copied, never changed in place.
 */
export const splitSubjectEvidence = (signals, { summary, description } = {}) => {
  const subject = fold(clean(summary));
  const body = fold(clean(description));
  if (!subject) return signals;
  return signals.map((signal) => {
    const quotes = Array.isArray(signal.evidence) ? signal.evidence : [];
    const evidence = [];
    const subjectEvidence = [];
    for (const quote of quotes) {
      const folded = stripEllipsis(fold(quote));
      const inBody = folded !== '' && body.includes(folded);
      const inSubject = folded !== '' && subject.includes(folded);
      if (inSubject && !inBody) subjectEvidence.push(quote);
      else evidence.push(quote);
    }
    if (subjectEvidence.length === 0) return signal;
    return { ...signal, evidence, subjectEvidence };
  });
};
