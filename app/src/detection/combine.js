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
//   - urgency (issue #39): the merged signal is a support need
//     (`urgency: 'support'`) only when no side that is medium or high says
//     "priority". When the rules and the LLM disagree, the more urgent one
//     wins. A crisis or abuse signal never carries `urgency` (see
//     isSupportSignal in ./rules.js).

import { CATEGORIES, CONFIDENCE_LEVELS, SUPPORT_URGENCY, isSupportSignal } from './rules.js';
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

// Copy a signal and tag where it came from. A `reason` of "moderated" (the
// blocked-AI-check signal, see MODERATION_SIGNAL in ./index.js) is kept; any
// other reason value is dropped.
const tag = (signal, source) => ({
  category: signal.category,
  label: CATEGORIES[signal.category] || signal.label,
  confidence: signal.confidence,
  crisis: signal.crisis === true,
  evidence: Array.isArray(signal.evidence) ? signal.evidence.slice(0, MAX_SNIPPETS) : [],
  source,
  ...(isModerated(signal) ? { reason: MODERATED_REASON } : {}),
  ...urgencyField(signal),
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
  return { ...merged, ...mergedUrgency(rule, llm, merged) };
};

/**
 * Combine rule signals and LLM signals by category.
 * Either list may be empty, null or undefined (for example when the LLM call
 * failed), in which case the other list is returned, tagged with its source.
 */
export const combineSignals = (ruleSignals, llmSignals) => {
  const merged = {};
  for (const signal of ruleSignals || []) merged[signal.category] = tag(signal, 'rules');
  for (const signal of llmSignals || []) {
    const llm = tag(signal, 'llm');
    merged[signal.category] = merged[signal.category] ? mergePair(merged[signal.category], llm) : llm;
  }

  return sortSignals(Object.values(merged));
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
