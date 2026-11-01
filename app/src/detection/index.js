// One entry point for detection: phrase rules, plus the Forge LLM when asked,
// with a safe fallback to the rules alone.
//
// The rules always run first and never depend on the LLM. If the LLM call
// fails, times out or returns something invalid, the rule signals are used on
// their own and the failure is logged.
//
// Logging rule: tickets can hold health and abuse details, and the model's
// reply often quotes the ticket. So a failure log holds only the error class,
// HTTP status, a short code, the Forge trace id and the reply length. Never an
// error `message`, which can contain the reply or a raw response body.

import { detectSignals, shouldEscalate, hasCrisis, CATEGORIES, CONFIDENCE_LEVELS } from './rules.js';
import { detectWithLlm } from './llm.js';
import { combineSignals } from './combine.js';

export { detectSignals, detectWithLlm, combineSignals, shouldEscalate, hasCrisis, CATEGORIES, CONFIDENCE_LEVELS };

// Only short identifier-like values are logged. Anything else is dropped.
const safeToken = (value, max = 64) =>
  typeof value === 'string' && value.length <= max && /^[A-Za-z0-9_.:-]+$/.test(value) ? value : undefined;

/**
 * A short, log-safe code for why the LLM step failed:
 *   our own codes ('timeout', 'invalid-json', 'empty-reply', 'no-signals',
 *   'truncated', 'model-unavailable'), 'rate-limited' for HTTP 429,
 *   'http-<status>' for other HTTP errors, or 'error'.
 */
export const llmErrorCode = (error) => {
  if (error?.name === 'CareSignalLlmError' && safeToken(error.code)) return error.code;
  if (error?.status === 429) return 'rate-limited';
  if (Number.isInteger(error?.status)) return `http-${error.status}`;
  return 'error';
};

/** The fields of an LLM error that are safe to log. */
export const llmErrorLogFields = (error) => {
  const fields = {
    reason: llmErrorCode(error),
    name: safeToken(error?.name),
    status: Number.isInteger(error?.status) ? error.status : undefined,
    code: safeToken(error?.code),
    traceId: safeToken(error?.traceId),
    replyLength: Number.isInteger(error?.replyLength) ? error.replyLength : undefined,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
};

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
 * Returns { signals, llmStatus, llmError }:
 *   signals    merged signals, each with `source` ('rules', 'llm' or 'both')
 *   llmStatus  'off' (not asked), 'ok', or 'failed' (rules-only fallback used)
 *   llmError   short code when llmStatus is 'failed' (see llmErrorCode), else null
 */
export const detect = async (text, { llm = false, log = console } = {}) => {
  const ruleSignals = detectSignals(text);
  if (!llm) return { signals: combineSignals(ruleSignals, []), llmStatus: 'off', llmError: null };

  try {
    const llmSignals = await detectWithLlm(text, llm === true ? {} : llm);
    return { signals: combineSignals(ruleSignals, llmSignals), llmStatus: 'ok', llmError: null };
  } catch (error) {
    const fields = llmErrorLogFields(error);
    log.warn('CareSignal: LLM detection failed, using phrase rules only', fields);
    return { signals: combineSignals(ruleSignals, []), llmStatus: 'failed', llmError: fields.reason };
  }
};
