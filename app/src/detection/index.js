// One entry point for detection: phrase rules, plus the Forge LLM when asked,
// with a safe fallback to the rules alone.
//
// The rules always run first and never depend on the LLM. If the LLM call
// fails, times out or returns something invalid, the rule signals are used on
// their own and the failure is logged.
//
// Logging rule: tickets can hold health and abuse details, and the model's
// reply often quotes the ticket. So a failure log holds only the error class,
// HTTP status, a short code, the Forge trace id, the moderation code, the
// finish_reason and a few facts about the reply (its length, whether it starts
// with `{`, whether a JSON object can be found in it). Never an error
// `message`, which can contain the reply or a raw response body.
//
// Moderation (issue #19). When Atlassian moderation or a model safety refusal
// stops the LLM, `llmError` is "moderated" and we add one possible-crisis
// signal for a person to review (see MODERATION_SIGNAL). Trade-off:
//   - For: in this app the content most likely to be blocked is self-harm or
//     abuse, which is exactly what must not be missed. A blocked reply is
//     itself a sign that the ticket needs a careful human look.
//   - Against: moderation can block for other reasons (for example violent or
//     abusive language that is not about the customer), so some tickets get a
//     crisis banner they do not need. The signal has no evidence quote, a
//     person always confirms or dismisses it, and CareSignal only raises a
//     priority and adds an internal note, so a false alarm costs a few minutes
//     of an agent's time. A missed risk to life costs far more.
//   - The flag is shown as "The AI check was blocked. Please read the ticket
//     carefully." (never as a medical finding), and the guidance gives no
//     crisis reply for it, so the agent reads the ticket before replying.
//   - Only structured moderation signs count (see moderationMatch in
//     ./llm.js). A 401/403 setup error never counts, and several
//     moderation-like API errors in a row become "moderation-repeated", which
//     adds no signal, so one setup problem cannot flag every ticket.

import {
  detectSignals,
  scanRules,
  shouldEscalate,
  hasCrisis,
  outcomeOf,
  isEscalatedOutcome,
  OUTCOMES,
  CATEGORIES,
  CONFIDENCE_LEVELS,
} from './rules.js';
import { ticketText, rulesText, splitSubjectEvidence } from './subject.js';
import { detectWithLlm } from './llm.js';
import { combineSignals, supportGate, suggestsSupport } from './combine.js';
import { supportEligible } from './allowlist.js';
import { MODERATED_REASON } from '../shared/status.js';

export {
  detectSignals,
  detectWithLlm,
  combineSignals,
  shouldEscalate,
  hasCrisis,
  outcomeOf,
  isEscalatedOutcome,
  OUTCOMES,
  CATEGORIES,
  CONFIDENCE_LEVELS,
};

/**
 * The signal added when the LLM was blocked by moderation: a possible crisis,
 * high confidence so the ticket is escalated, and no evidence, because nothing
 * in the ticket was quoted. It is merged with the rule signals as an LLM
 * signal.
 *
 * `reason: 'moderated'` marks it as a "please check" flag, NOT a finding.
 * It is kept through combineSignals, the stored property, the panel, the
 * status context and the internal note, which all show
 * "The AI check was blocked. Please read the ticket carefully." instead of a
 * medical finding, and the guidance gives no crisis reply or medical steps for
 * it (see buildGuidance). The category is "medical" only because every signal
 * needs one (it is what the prompt uses for crisis when unsure); it is never
 * shown as a medical finding.
 */
export { MODERATED_REASON };
export const MODERATION_SIGNAL = Object.freeze({
  category: 'medical',
  label: CATEGORIES.medical,
  confidence: 'high',
  crisis: true,
  evidence: Object.freeze([]),
  reason: MODERATED_REASON,
});

// Only short identifier-like values are logged. Anything else is dropped.
const safeToken = (value, max = 64) =>
  typeof value === 'string' && value.length <= max && /^[A-Za-z0-9_.:-]+$/.test(value) ? value : undefined;

/**
 * A short, log-safe code for why the LLM step failed:
 *   our own codes ('timeout', 'invalid-json', 'empty-reply', 'no-signals',
 *   'truncated', 'moderated', 'moderation-repeated', 'model-unavailable'),
 *   'rate-limited' for HTTP 429,
 *   'http-<status>' for other HTTP errors, or 'error'.
 */
export const llmErrorCode = (error) => {
  if (error?.name === 'CareSignalLlmError' && safeToken(error.code)) return error.code;
  if (error?.status === 429) return 'rate-limited';
  if (Number.isInteger(error?.status)) return `http-${error.status}`;
  return 'error';
};

// The values `moderationMatch` may take in a log (see moderationMatch in
// ./llm.js, plus 'finish_reason' for a refusal-like stop reason).
const MODERATION_MATCHES = ['code', 'statusText', 'message', 'finish_reason'];

/** The fields of an LLM error that are safe to log. */
export const llmErrorLogFields = (error) => {
  const fields = {
    reason: llmErrorCode(error),
    name: safeToken(error?.name),
    status: Number.isInteger(error?.status) ? error.status : undefined,
    code: safeToken(error?.code),
    traceId: safeToken(error?.traceId),
    moderationCode: safeToken(error?.moderationCode),
    // Which field said "moderation": one of a fixed set of names, nothing else.
    moderationMatch: MODERATION_MATCHES.includes(error?.moderationMatch) ? error.moderationMatch : undefined,
    refusalCategory: safeToken(error?.refusalCategory, 40),
    finishReason: safeToken(error?.finishReason, 40),
    replyLength: Number.isInteger(error?.replyLength) ? error.replyLength : undefined,
    startsWithBrace: typeof error?.startsWithBrace === 'boolean' ? error.startsWithBrace : undefined,
    hasJsonObject: typeof error?.hasJsonObject === 'boolean' ? error.hasJsonObject : undefined,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
};

/**
 * Detect vulnerability signals in ticket text.
 *
 * `input` is either a string (any text, used as it is) or a ticket's
 * `{ summary, description }` (plain text). With a ticket, the summary and the
 * description are kept apart (see ./subject.js): description sentences are
 * preferred as evidence, a quote found only in the summary goes in the
 * signal's `subjectEvidence`, and no quote joins the two.
 *
 * Options:
 *   llm   false/undefined: rules only.
 *         true: rules + the real Forge LLM.
 *         an object: rules + LLM, passed to detectWithLlm as its options
 *         (for example { client, model, timeoutMs }).
 *   log   where to log a fallback; defaults to console.
 *
 * Returns { signals, llmStatus, llmError, supportEligible, suggestedOutcome }:
 *   signals    merged signals, each with `source` ('rules', 'llm' or 'both')
 *   llmStatus  'off' (not asked), 'ok', or 'failed' (rules-only fallback used)
 *   llmError   short code when llmStatus is 'failed' (see llmErrorCode), else null
 *
 * When llmError is 'moderated', MODERATION_SIGNAL is added to the signals so
 * the ticket is reviewed as a possible crisis (see the note at the top).
 *
 *   supportEligible  (issue #39) true when every sentence of the text is on
 *              the support allowlist and nothing points to harm now (see
 *              supportEligible in ./allowlist.js), whatever the LLM did.
 *              processIssue stores it.
 *   suggestedOutcome  'support' or null (issue #39). Only a SUGGESTION for
 *              the panel ("This looks like a request for an adjustment, not
 *              an emergency."). It never changes the signals, so escalation
 *              and the priority are exactly what they were before #39.
 *              'support' only when llmStatus is 'ok', the LLM said "support",
 *              the text is support-eligible, `ticketEligible` is not false,
 *              and the category limits hold (see suggestsSupport in
 *              ./combine.js). CareSignal never lowers urgency on its own:
 *              only an agent can, with "Mark as support need".
 *
 * `names` (optional): the reporter's name words (see reporterNames in
 * ./allowlist.js), so their own sign-off or email address can pass the
 * allowlist. `ticketEligible` (default true) is false when the suggestion is
 * already blocked for the ticket. `eligible` (optional) is supportEligible
 * for this same text, when the caller has worked it out already.
 */
export const detect = async (input, { llm = false, log = console, ticketEligible = true, names = [], eligible: known } = {}) => {
  const ticket = typeof input === 'string' ? null : input && typeof input === 'object' ? input : {};
  const { text, breaks } = ticket ? ticketText(ticket) : { text: input, breaks: [] };
  // With a ticket, quotes found only in the summary move to `subjectEvidence`.
  const finish = (signals) => (ticket ? splitSubjectEvidence(signals, ticket) : signals);

  const { signals: ruleSignals, supportHints } = scanRules(ticket ? rulesText(ticket) : text);
  // Whether the words alone allow the suggestion (the allowlist and the harm
  // veto). Stored by processIssue whatever the LLM does.
  // Worked out once (round 4, B1): `eligible` from a caller that already
  // has it for this exact text (processComment), otherwise here.
  const eligible = typeof known === 'boolean' ? known : supportEligible(text, { names });
  const result = (signals, llmStatus, llmError, suggested = false) => ({
    signals: finish(signals),
    llmStatus,
    llmError,
    supportEligible: eligible,
    suggestedOutcome: suggested ? 'support' : null,
  });
  if (!llm) return result(combineSignals(ruleSignals, []), 'off', null);

  try {
    const llmSignals = await detectWithLlm(text, { ...(llm === true ? {} : llm), breaks });
    const gate = supportGate(text, { supportHints, ticketEligible: ticketEligible === true, names, eligible });
    // The signals never carry a support mark (see combineSignals); the
    // suggestion is worked out on the side and changes nothing else.
    const suggested = eligible && suggestsSupport(ruleSignals, llmSignals, gate);
    return result(combineSignals(ruleSignals, llmSignals), 'ok', null, suggested);
  } catch (error) {
    const fields = llmErrorLogFields(error);
    log.warn('CareSignal: LLM detection failed, using phrase rules only', fields);
    const extra = fields.reason === 'moderated' ? [MODERATION_SIGNAL] : [];
    return result(combineSignals(ruleSignals, extra), 'failed', fields.reason);
  }
};
