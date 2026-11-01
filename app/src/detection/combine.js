// Merge phrase-rule signals with LLM signals into one list.
//
// Both detectors return the same shape. For each category:
//   - the higher confidence wins,
//   - evidence from both is combined (stronger side first, at most two quotes),
//   - crisis is OR'd: if either side saw a possible risk to life, it stays on,
//     and the crisis quote is kept first so it can never be crowded out,
//   - `source` records who found it: 'rules', 'llm' or 'both'.

import { CATEGORIES, CONFIDENCE_LEVELS } from './rules.js';

const MAX_SNIPPETS = 2;
const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);

// Copy a signal and tag where it came from.
const tag = (signal, source) => ({
  category: signal.category,
  label: CATEGORIES[signal.category] || signal.label,
  confidence: signal.confidence,
  crisis: signal.crisis === true,
  evidence: Array.isArray(signal.evidence) ? signal.evidence.slice(0, MAX_SNIPPETS) : [],
  source,
});

// Merge two signals for the same category.
const mergePair = (rule, llm) => {
  const [strong, weak] = rank(llm.confidence) > rank(rule.confidence) ? [llm, rule] : [rule, llm];
  // If only the weaker side has the crisis flag, its quote goes first.
  const first = weak.crisis && !strong.crisis ? weak : strong;
  const second = first === strong ? weak : strong;
  const evidence = [];
  for (const quote of [...first.evidence, ...second.evidence]) {
    if (evidence.length < MAX_SNIPPETS && !evidence.includes(quote)) evidence.push(quote);
  }
  return {
    category: rule.category,
    label: rule.label,
    confidence: strong.confidence,
    crisis: rule.crisis || llm.crisis,
    evidence,
    source: 'both',
  };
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

  const categoryOrder = Object.keys(CATEGORIES);
  return Object.values(merged).sort(
    (a, b) => rank(b.confidence) - rank(a.confidence) || categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category)
  );
};
