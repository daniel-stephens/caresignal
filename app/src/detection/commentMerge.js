// Merge the signals found in a later customer comment into the signals
// already stored on a ticket (issue #27).
//
// Customers often explain their situation in a reply rather than in the first
// message ("sorry, I should have said, my husband died last month"). The
// comment trigger runs the comment text through the same detect() as a new
// ticket, and this module folds the result into the stored property.
//
// Rules, per category (the same spirit as ./combine.js):
//   - a category the ticket did not have yet is added, tagged
//     `fromComment: true` and `source: 'comment'`;
//   - the higher confidence wins. When a comment raises it, the signal is
//     tagged `fromComment: true`;
//   - crisis is OR'd: a crisis from any source stays on;
//   - `reason: 'moderated'` (a blocked AI check) follows the same rule as in
//     combineSignals: it stays only while the crisis comes from the block;
//   - the comment's quotes go into `commentEvidence` as
//     [{ commentId, text }], so every quote says which comment it came from.
//     The ticket's own `evidence` and `subjectEvidence` are never changed.
//
// Everything here is a pure function of its inputs: no Jira calls, no clock.
// That matters for concurrency (see ../processing/processComment.js): the
// merge can be re-run on a newer copy of the property as often as needed and
// gives the same answer, and merging the same comment twice changes nothing.

import { CATEGORIES, CONFIDENCE_LEVELS, shouldEscalate, hasCrisis } from './rules.js';
import { mergedReason, sortSignals } from './combine.js';
import { MODERATED_REASON, isModerated } from '../shared/status.js';

// Comment quotes kept per signal, like the two evidence quotes of a ticket.
export const MAX_COMMENT_QUOTES = 2;

// `source` of a signal that a comment added (the ticket itself did not have
// the category).
export const COMMENT_SOURCE = 'comment';

const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);
const isText = (value) => typeof value === 'string' && value !== '';
const fold = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * The compact form of a comment's signals that is stored in the comment
 * record: { category, confidence, crisis, evidence, reason? }. Only known
 * categories and confidences are kept, with at most MAX_COMMENT_QUOTES quotes.
 */
export const compactSignals = (signals) =>
  (Array.isArray(signals) ? signals : [])
    .filter((s) => s && Object.hasOwn(CATEGORIES, s.category) && rank(s.confidence) >= 0)
    .map((s) => ({
      category: s.category,
      confidence: s.confidence,
      crisis: s.crisis === true,
      evidence: (Array.isArray(s.evidence) ? s.evidence : []).filter(isText).slice(0, MAX_COMMENT_QUOTES),
      ...(isModerated(s) ? { reason: MODERATED_REASON } : {}),
    }));

// Every quote text a stored signal already shows, folded for comparison.
const shownQuotes = (signal) =>
  [
    ...(Array.isArray(signal.evidence) ? signal.evidence : []),
    ...(Array.isArray(signal.subjectEvidence) ? signal.subjectEvidence : []),
    ...(Array.isArray(signal.commentEvidence) ? signal.commentEvidence.map((e) => e && e.text) : []),
  ]
    .filter(isText)
    .map(fold);

// Add the comment's quotes to a signal's commentEvidence. A quote the signal
// already shows (from the ticket or an earlier comment) is not added again.
// When the comment changed the signal, its quotes go first, so the quote that
// explains the change is never crowded out.
const withCommentQuotes = (signal, commentId, quotes, first) => {
  const known = new Set(shownQuotes(signal));
  const fresh = [];
  for (const text of quotes) {
    if (!isText(text) || known.has(fold(text))) continue;
    known.add(fold(text));
    fresh.push({ commentId, text });
  }
  const old = Array.isArray(signal.commentEvidence) ? signal.commentEvidence : [];
  const all = first ? [...fresh, ...old] : [...old, ...fresh];
  return all.slice(0, MAX_COMMENT_QUOTES);
};

/**
 * Merge one comment record ({ id, signals }) into a list of stored signals.
 *
 * Returns { signals, changes }:
 *   signals  a new, sorted list (the input is never changed);
 *   changes  one entry per category the comment changed:
 *            { category, kind: 'new' | 'raised' | 'crisis', confidence,
 *              crisis, newCrisis }
 *            'new'     the ticket did not have this category;
 *            'raised'  the comment raised its confidence;
 *            'crisis'  the comment added the crisis flag (same confidence).
 *            A comment that only repeats what is known has no changes (its
 *            quotes are still recorded).
 */
export const mergeCommentSignals = (signals, record) => {
  const out = (Array.isArray(signals) ? signals : []).map((s) => ({ ...s }));
  const changes = [];
  const commentId = record && record.id != null ? String(record.id) : '';

  for (const c of compactSignals(record && record.signals)) {
    const index = out.findIndex((s) => s && s.category === c.category);

    if (index === -1) {
      out.push({
        category: c.category,
        label: CATEGORIES[c.category],
        confidence: c.confidence,
        crisis: c.crisis,
        evidence: [],
        commentEvidence: withCommentQuotes({}, commentId, c.evidence, true),
        source: COMMENT_SOURCE,
        fromComment: true,
        ...(c.reason ? { reason: c.reason } : {}),
      });
      changes.push({ category: c.category, kind: 'new', confidence: c.confidence, crisis: c.crisis, newCrisis: c.crisis });
      continue;
    }

    const stored = out[index];
    const raised = rank(c.confidence) > rank(stored.confidence);
    const newCrisis = c.crisis && stored.crisis !== true;
    const changed = raised || newCrisis;

    const merged = {
      ...stored,
      confidence: raised ? c.confidence : stored.confidence,
      crisis: stored.crisis === true || c.crisis,
      commentEvidence: withCommentQuotes(stored, commentId, c.evidence, changed),
    };
    delete merged.reason;
    Object.assign(merged, mergedReason({ ...stored, crisis: stored.crisis === true }, c));
    if (merged.commentEvidence.length === 0) delete merged.commentEvidence;
    if (changed) {
      merged.fromComment = true;
      changes.push({
        category: c.category,
        kind: raised ? 'raised' : 'crisis',
        confidence: merged.confidence,
        crisis: merged.crisis,
        newCrisis,
      });
    }
    out[index] = merged;
  }

  return { signals: sortSignals(out), changes };
};

/**
 * Apply stored comment records, in order, to freshly detected ticket signals.
 * Used when the ticket is processed again (for example a Forge retry of the
 * issue-created trigger) so the comments' findings are not lost. With no
 * records the input list is returned as it is.
 */
export const applyCommentRecords = (signals, records) => {
  if (!Array.isArray(records) || records.length === 0) return signals;
  let current = signals;
  for (const record of records) current = mergeCommentSignals(current, record).signals;
  return current;
};

/**
 * Should this comment escalate the ticket (raise the priority and add an
 * internal note)? Only when the merged signals escalate AND the comment
 * brought something new that matters:
 *   - it took the ticket over the escalation threshold (no medium or high
 *     signal before, one now), or
 *   - it added a category the ticket did not have, or
 *   - it added a crisis flag.
 * A comment that only raises a confidence that was already escalated (for
 * example medium to high), or repeats what is known, does not escalate, so
 * the agent does not get a note that says nothing new.
 */
export const shouldEscalateComment = (before, after, changes) => {
  if (!shouldEscalate(after)) return false;
  if (!shouldEscalate(before || [])) return true;
  return (changes || []).some((c) => c.kind === 'new' || c.newCrisis === true) || (!hasCrisis(before) && hasCrisis(after));
};

/**
 * Should this comment re-open a dismissed ticket? Only for a change at
 * medium or high confidence, or a new crisis: a new low signal is not enough
 * to undo an agent's decision.
 */
export const shouldReopen = (changes) =>
  (changes || []).some((c) => rank(c.confidence) >= rank('medium') || c.newCrisis === true);
