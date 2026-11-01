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
//   - the higher confidence wins. When a comment only raises it, the signal
//     is tagged `raisedByComment: true` (NOT `fromComment`: the category was
//     already in the ticket, so the panel says "raised by a comment");
//   - crisis is OR'd: a crisis from any source stays on. When a comment adds
//     the crisis flag, the signal is tagged `crisisFromComment: true`, so the
//     status lozenge only says "Crisis · from a comment" when the risk really
//     came from a comment;
//   - `reason: 'moderated'` (a blocked AI check) follows the same rule as in
//     combineSignals: it stays only while the crisis comes from the block;
//   - urgency (issue #39) follows ./combine.js: the more urgent side wins.
//     A comment that turns a support need into a priority one (same
//     confidence) is a change of kind 'urgent', so it can escalate the
//     ticket; a comment that only says "support" never lowers a stored
//     priority signal;
//   - a comment that is not fully on the support allowlist (see
//     ../detection/allowlist.js; this includes any harm or plea for help)
//     turns every stored support need into priority, even when the comment
//     itself has no signal (PR #52 reviews, S2 and round 2 S3). Its record
//     carries `harm: true` (the name is kept from the first fix), so the
//     change is applied again when the ticket is processed again;
//   - the comment's quotes go into `commentEvidence` as
//     [{ commentId, text }], so every quote says which comment it came from.
//     The ticket's own `evidence` and `subjectEvidence` are never changed.
//
// Everything here is a pure function of its inputs: no Jira calls, no clock.
// That matters for concurrency (see ../processing/processComment.js): the
// merge can be re-run on a newer copy of the property as often as needed and
// gives the same answer, and merging the same comment twice changes nothing.

import { CATEGORIES, CONFIDENCE_LEVELS, shouldEscalate, hasCrisis, outcomeOf, isSupportSignal } from './rules.js';
import { mergedReason, mergedUrgency, urgencyField, sortSignals } from './combine.js';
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
      // A support need (issue #39); nothing for priority, as before.
      ...urgencyField(s),
    }));

/**
 * The form of a comment's signals stored in its record in `property.comments`:
 * like compactSignals, but WITHOUT the quotes. The quotes are stored once, in
 * the merged signal's `commentEvidence` (each with its comment id), so a
 * record does not hold a second copy. That keeps the property well under
 * Jira's 32 KB limit (issue #27 review, item 5). A record without quotes
 * still restores the category, confidence and crisis flag when it is applied
 * again (see applyCommentRecords).
 */
export const recordSignals = (signals) =>
  compactSignals(signals).map((s) => ({
    category: s.category,
    confidence: s.confidence,
    crisis: s.crisis,
    ...(s.reason ? { reason: s.reason } : {}),
    ...(s.urgency ? { urgency: s.urgency } : {}),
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
 *            { category, kind: 'new' | 'raised' | 'crisis' | 'urgent',
 *              confidence, crisis, newCrisis }
 *            'new'     the ticket did not have this category;
 *            'raised'  the comment raised its confidence;
 *            'crisis'  the comment added the crisis flag (same confidence);
 *            'urgent'  the comment turned a medium or high support need
 *                      into a priority one (same confidence, issue #39).
 *            A comment that only repeats what is known has no changes (its
 *            quotes are still recorded).
 * A record with `harm: true` (see the note at the top) also turns every
 * remaining medium or high support need into priority, each an 'urgent'
 * change.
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
        ...(c.crisis ? { crisisFromComment: true } : {}),
        ...(c.reason ? { reason: c.reason } : {}),
        ...urgencyField(c),
      });
      changes.push({ category: c.category, kind: 'new', confidence: c.confidence, crisis: c.crisis, newCrisis: c.crisis });
      continue;
    }

    const stored = out[index];
    const raised = rank(c.confidence) > rank(stored.confidence);
    const newCrisis = c.crisis && stored.crisis !== true;
    const confidence = raised ? c.confidence : stored.confidence;
    const crisis = stored.crisis === true || c.crisis;
    // The urgency after the merge (the more urgent side wins, see
    // ../detection/combine.js). 'urgent' when a counted support need became
    // priority without a change of confidence or crisis.
    const urgency = mergedUrgency({ ...stored, crisis: stored.crisis === true }, c, { ...stored, confidence, crisis });
    const urgent =
      !raised && !newCrisis && isSupportSignal(stored) && !urgency.urgency && rank(confidence) >= rank('medium');
    const changed = raised || newCrisis || urgent;

    const merged = {
      ...stored,
      confidence,
      crisis,
      commentEvidence: withCommentQuotes(stored, commentId, c.evidence, changed),
    };
    delete merged.reason;
    delete merged.urgency;
    Object.assign(merged, mergedReason({ ...stored, crisis: stored.crisis === true }, c), urgency);
    if (merged.commentEvidence.length === 0) delete merged.commentEvidence;
    if (changed) {
      // Tag what the comment changed. `fromComment` stays only when an
      // earlier comment added the category (it was copied from `stored`).
      if ((raised || urgent) && stored.fromComment !== true) merged.raisedByComment = true;
      if (newCrisis) merged.crisisFromComment = true;
      changes.push({
        category: c.category,
        kind: raised ? 'raised' : newCrisis ? 'crisis' : 'urgent',
        confidence: merged.confidence,
        crisis: merged.crisis,
        newCrisis,
      });
    }
    out[index] = merged;
  }

  // Harm or a plea for help in the comment (PR #52 review, item S2).
  if (record && record.harm === true) {
    for (const [index, signal] of out.entries()) {
      if (!isSupportSignal(signal) || rank(signal.confidence) < rank('medium')) continue;
      const upgraded = { ...signal };
      delete upgraded.urgency;
      if (upgraded.fromComment !== true) upgraded.raisedByComment = true;
      out[index] = upgraded;
      if (!changes.some((c) => c.category === signal.category)) {
        changes.push({ category: signal.category, kind: 'urgent', confidence: upgraded.confidence, crisis: upgraded.crisis === true, newCrisis: false });
      }
    }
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
 * Keep the comment quotes already stored on the ticket. Comment records hold
 * no quotes (see recordSignals), so when processIssue runs again and rebuilds
 * the signals from the ticket text plus the records, the quotes come from the
 * stored copy instead: for each category, the stored `commentEvidence` is put
 * back (merged with any the rebuild found, at most MAX_COMMENT_QUOTES, no
 * repeats). Returns a new list; with nothing stored, `signals` is returned.
 */
export const keepCommentEvidence = (signals, storedSignals) => {
  const stored = Array.isArray(storedSignals) ? storedSignals : [];
  if (!stored.some((s) => s && Array.isArray(s.commentEvidence) && s.commentEvidence.length)) return signals;
  return signals.map((signal) => {
    const old = stored.find((s) => s && s.category === signal.category);
    const kept = old && Array.isArray(old.commentEvidence) ? old.commentEvidence : [];
    if (kept.length === 0) return signal;
    const seen = new Set();
    const all = [...kept, ...(Array.isArray(signal.commentEvidence) ? signal.commentEvidence : [])].filter((e) => {
      if (!e || !isText(e.text) || seen.has(fold(e.text))) return false;
      seen.add(fold(e.text));
      return true;
    });
    return { ...signal, commentEvidence: all.slice(0, MAX_COMMENT_QUOTES) };
  });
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
 * Should this comment get a "Support needs" note (issue #39)? The same rule
 * as shouldEscalateComment, one tier down: only when the ticket's outcome
 * after the comment is "support", AND the comment took it there from "none"
 * or added a category. The priority is never raised for it. A comment that
 * makes the outcome priority or crisis escalates instead (see above).
 */
export const shouldNoteSupportComment = (before, after, changes) => {
  if (outcomeOf(after) !== 'support') return false;
  if (outcomeOf(before || []) === 'none') return true;
  return (changes || []).some((c) => c.kind === 'new');
};

/**
 * Should this comment re-open a dismissed ticket? Only for a change at
 * medium or high confidence, or a new crisis: a new low signal is not enough
 * to undo an agent's decision.
 */
export const shouldReopen = (changes) =>
  (changes || []).some((c) => rank(c.confidence) >= rank('medium') || c.newCrisis === true);
