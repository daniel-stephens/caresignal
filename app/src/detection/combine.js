// Merge phrase-rule signals with LLM signals into one list.
//
// Both detectors return the same shape. For each category:
//   - the higher confidence wins,
//   - evidence from both is combined (stronger side first, at most two quotes),
//   - crisis is OR'd: if either side saw a possible risk to life, it stays on,
//     and the crisis quote is kept first so it can never be crowded out,
//   - `source` records who found it: 'rules', 'llm' or 'both',
//   - `reason: 'moderated'` (a blocked AI check) is kept while the crisis
//     flag comes only from that block,
//   - urgency (issue #39, PR #52 reviews): the phrase rules never make a
//     support need. A merged signal is a support need (`urgency:
//     'support'`) only when the caller's support gate allows it (see
//     supportGate: the LLM ran, every sentence is on the allowlist and
//     nothing points to harm now), the LLM said "support" for the category,
//     the category is disability (or medical with register wording), and
//     the rules make no priority claim for it. Support is then all or
//     nothing for the ticket: if any other medium or high signal is
//     priority, no signal keeps its support mark. Without the gate (the AI
//     check off, the LLM failed or timed out) no signal is ever a support
//     need, exactly as before #39. A crisis or abuse signal never carries
//     `urgency` (see isSupportSignal in ./rules.js).

import { CATEGORIES, CONFIDENCE_LEVELS, SUPPORT_URGENCY, SUPPORT_CATEGORIES, isSupportSignal, outcomeOf } from './rules.js';
import { checkAllowlist, supportEligible } from './allowlist.js';
import { dropRepeatedQuotes } from './subject.js';
import { MODERATED_REASON, isModerated } from '../shared/status.js';

const MAX_SNIPPETS = 2;
const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);

// `{ urgency: 'support' }` for a support need, or nothing (priority). Only
// added when it is "support", so a priority signal has exactly the shape it
// had before issue #39.
export const urgencyField = (signal) => (isSupportSignal(signal) ? { urgency: SUPPORT_URGENCY } : {});

// Does this side ask for priority? Only a medium or high signal makes a
// claim about urgency: a low one never escalates on its own, so it cannot
// outvote the other side's "support".
const claimsPriority = (signal) => rank(signal.confidence) >= rank('medium') && !isSupportSignal(signal);

/**
 * The urgency of two signals for the same category, merged: "support" only
 * when neither side claims priority and at least one side says "support".
 * Exported for the comment merge (./commentMerge.js).
 */
export const mergedUrgency = (a, b, merged) => {
  if (claimsPriority(a) || claimsPriority(b)) return {};
  if (!isSupportSignal(a) && !isSupportSignal(b)) return {};
  // The merged signal itself must still qualify (not a crisis, not abuse).
  return urgencyField({ ...merged, urgency: SUPPORT_URGENCY });
};

/**
 * The support gate for combineSignals, for a ticket (or a comment) the LLM
 * checked successfully (PR #52 review round 2, the allowlist design):
 *   allowSupport  true only when `ticketEligible` is not false, every text
 *                 in `texts` is fully on the allowlist and none of them
 *                 points to harm now (see supportEligible in
 *                 ./allowlist.js). Unknown text means not support;
 *   registration  some text asks about the Priority Services Register (the
 *                 only way a medical need can be support);
 *   supportHints  the rules' hint (see scanRules in ./rules.js).
 * `ticketEligible` is for a comment: whether the stored ticket was eligible
 * (see processComment). A ticket passes nothing.
 */
export const supportGate = (texts, { supportHints = [], ticketEligible = true } = {}) => {
  const list = Array.isArray(texts) ? texts : [texts];
  return {
    allowSupport: ticketEligible === true && list.length > 0 && list.every(supportEligible),
    registration: list.some((text) => checkAllowlist(text).registration),
    supportHints,
  };
};

/** A copy of the signals with every support mark removed (all priority). */
export const withoutSupport = (signals) =>
  (Array.isArray(signals) ? signals : []).map((signal) => {
    if (!signal || typeof signal !== 'object' || !('urgency' in signal)) return signal;
    const copy = { ...signal };
    delete copy.urgency;
    return copy;
  });

// Support is all or nothing for a ticket: unless every medium or high signal
// is a support need (the outcome is "support"), no signal keeps the mark.
const allOrNothing = (signals) => (outcomeOf(signals) === 'support' ? signals : withoutSupport(signals));

// Copy a signal and tag where it came from. A `reason` of "moderated" (the
// blocked-AI-check signal, see MODERATION_SIGNAL in ./index.js) is kept; any
// other reason value is dropped.
const tag = (signal, source, keepUrgency = false) => ({
  category: signal.category,
  label: CATEGORIES[signal.category] || signal.label,
  confidence: signal.confidence,
  crisis: signal.crisis === true,
  evidence: Array.isArray(signal.evidence) ? signal.evidence.slice(0, MAX_SNIPPETS) : [],
  source,
  ...(isModerated(signal) ? { reason: MODERATED_REASON } : {}),
  ...(keepUrgency ? urgencyField(signal) : {}),
});

// The merged signal keeps `reason: "moderated"` only when its crisis flag
// comes from the blocked AI check alone. If the other side found a crisis in
// the ticket text itself, that real crisis wins and the reason is dropped.
// Exported for the comment merge (./commentMerge.js), which applies the same
// rule when a comment signal meets a stored one.
export const mergedReason = (rule, llm) => {
  const moderated = [rule, llm].find(isModerated);
  if (!moderated) return {};
  const other = moderated === rule ? llm : rule;
  return other.crisis ? {} : { reason: MODERATED_REASON };
};

// Merge two signals for the same category.
const mergePair = (rule, llm) => {
  const [strong, weak] = rank(llm.confidence) > rank(rule.confidence) ? [llm, rule] : [rule, llm];
  // If only the weaker side has the crisis flag, its quote goes first.
  const first = weak.crisis && !strong.crisis ? weak : strong;
  const second = first === strong ? weak : strong;
  // The rules and the LLM often quote the same sentence, one with and one
  // without its full stop. Repeats are removed before the MAX_SNIPPETS limit,
  // so a repeat never takes the place of a different quote.
  const evidence = dropRepeatedQuotes([...first.evidence, ...second.evidence]).slice(0, MAX_SNIPPETS);
  const merged = {
    category: rule.category,
    label: rule.label,
    confidence: strong.confidence,
    crisis: rule.crisis || llm.crisis,
    evidence,
    source: 'both',
    ...mergedReason(rule, llm),
  };
  // The LLM side only carries "support" when combineSignals allowed it (the
  // rules never do), so the merged signal is a support need exactly when the
  // LLM side is one and the merged signal still qualifies (not a crisis).
  return { ...merged, ...(isSupportSignal(llm) ? urgencyField({ ...merged, urgency: SUPPORT_URGENCY }) : {}) };
};

/**
 * Combine rule signals and LLM signals by category.
 * Either list may be empty, null or undefined (for example when the LLM call
 * failed), in which case the other list is returned, tagged with its source.
 *
 * `options` (issue #39): { allowSupport, registration, supportHints } from
 * supportGate. Leave it out unless the LLM ran successfully: without it no
 * signal is a support need, whatever either list says, so a rules-only
 * result is exactly what it was before #39. With it, an LLM "support" is
 * kept only for disability, or for medical when `registration` is true, and
 * only when the rules make no priority claim for the category (they did not
 * find it at medium or high, or their hint covers it).
 */
export const combineSignals = (ruleSignals, llmSignals, { allowSupport = false, registration = false, supportHints = [] } = {}) => {
  const merged = {};
  // The rules never carry a support need (see the note at the top).
  for (const signal of ruleSignals || []) merged[signal.category] = tag(signal, 'rules');
  for (const signal of llmSignals || []) {
    const existing = merged[signal.category];
    // The rules claim priority for a category they found at medium or high,
    // unless their support hint covers it.
    const rulesClaimPriority = Boolean(existing) && claimsPriority(existing) && !supportHints.includes(signal.category);
    // Only these categories can ever be support (see SUPPORT_CATEGORIES).
    const categoryAllowed =
      SUPPORT_CATEGORIES.includes(signal.category) && (signal.category !== 'medical' || registration === true);
    const llm = tag(signal, 'llm', allowSupport === true && categoryAllowed && !rulesClaimPriority);
    merged[signal.category] = existing ? mergePair(existing, llm) : llm;
  }

  return sortSignals(allOrNothing(Object.values(merged)));
};

/**
 * Highest confidence first, then in the order of CATEGORIES. Returns a new
 * list. Also used by the comment merge, so a merged list has the same order.
 */
export const sortSignals = (signals) => {
  const categoryOrder = Object.keys(CATEGORIES);
  return [...signals].sort(
    (a, b) => rank(b.confidence) - rank(a.confidence) || categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category)
  );
};
