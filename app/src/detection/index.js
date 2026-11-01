// One entry point for detection: phrase rules, plus the Forge LLM when asked,
// with a safe fallback to the rules alone.
//
// The rules always run first and never depend on the LLM. If the LLM call
// fails, times out or returns something invalid, the rule signals are used on
// their own and the failure is logged (without any ticket text, because
// tickets can hold health and abuse details).

import { detectSignals, shouldEscalate, hasCrisis, CATEGORIES, CONFIDENCE_LEVELS } from './rules.js';
import { detectWithLlm } from './llm.js';
import { combineSignals } from './combine.js';

export { detectSignals, detectWithLlm, combineSignals, shouldEscalate, hasCrisis, CATEGORIES, CONFIDENCE_LEVELS };

/**
 * Detect vulnerability signals in ticket text.
 *
 * Options:
 *   llm   false/undefined: rules only.
 *         true: rules + the real Forge LLM.
 *         an object: rules + LLM, passed to detectWithLlm as its options
 *         (for example { client, model, timeoutMs }).
 *   log   where to log a fallback; defaults to console.
 *
 * Returns { signals, llmStatus }:
 *   signals    merged signals, each with `source` ('rules', 'llm' or 'both')
 *   llmStatus  'off' (not asked), 'ok', or 'failed' (rules-only fallback used)
 */
export const detect = async (text, { llm = false, log = console } = {}) => {
  const ruleSignals = detectSignals(text);
  if (!llm) return { signals: combineSignals(ruleSignals, []), llmStatus: 'off' };

  try {
    const llmSignals = await detectWithLlm(text, llm === true ? {} : llm);
    return { signals: combineSignals(ruleSignals, llmSignals), llmStatus: 'ok' };
  } catch (error) {
    // Forge LLM errors carry a status and code (for example 429 rate limit,
    // or a request blocked by moderation). Log those, never the ticket.
    log.warn('CareSignal: LLM detection failed, using phrase rules only', {
      name: error?.name,
      message: error?.message,
      status: error?.status,
      code: error?.code,
    });
    return { signals: combineSignals(ruleSignals, []), llmStatus: 'failed' };
  }
};
