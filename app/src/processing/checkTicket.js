// "Check this ticket" for a ticket CareSignal has not checked yet.
//
// One function, shared by the two places that check a ticket on request
// rather than from the issue-created trigger:
//   - the panel's **Check this ticket** button (../resolvers/panel.js, step 4
//     and 5 of `check`, after it has checked the agent's own permissions);
//   - **Check recent tickets** on the admin page (issue #56,
//     ../backfill/run.js), for tickets created before the app was installed.
// Both must behave the same way, so neither has its own copy of this logic.
//
// What it does, as the app (`asApp()`), like the trigger:
//   1. Read the `caresignal` property. If the ticket already has one (the
//      trigger, a comment, an agent or an earlier backfill got there first),
//      do nothing and return it. So a ticket is never checked twice by this
//      path, and a confirmed or dismissed ticket is never touched.
//   2. Otherwise run processIssue through its normal entry point, with the
//      caller's settings (issue #37), so the industry preset and the
//      automatic actions are the admin's.
//
// processIssue also re-reads the property before it writes and never
// overwrites a decision, so a race with the trigger cannot undo an agent's
// Confirm or Dismiss (see processIssue.js).

import { processIssue as defaultProcessIssue, readProperty } from './processIssue.js';

// The outcome when the ticket already had a property in step 1.
export const ALREADY_CHECKED = 'already-checked';

/**
 * Check one ticket that may not have been checked yet.
 *
 * @param {string|number} issueId
 * @param {object} options
 * @param {Function} options.requestJira  (path, init) => Response, AS THE APP.
 * @param {Function} [options.processIssue]  Swappable for tests.
 * @param {object} [options.logger]
 * @param {object} [options.settings]  The CareSignal settings for this call.
 * @param {Function} [options.audit]  The audit log writer (issue #55),
 *        passed to processIssue only when set.
 * @param {boolean|object} [options.llm]  Passed to processIssue only when
 *        set, so the panel's call is exactly what it was before issue #56.
 * @returns {Promise<object>} processIssue's result, or
 *          { outcome: 'already-checked', property, errors: [] }.
 */
export const checkUncheckedTicket = async (issueId, { requestJira, processIssue = defaultProcessIssue, logger = console, settings, llm, audit } = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('checkUncheckedTicket needs requestJira');
  const latest = await readProperty(requestJira, issueId);
  if (latest) return { outcome: ALREADY_CHECKED, property: latest, errors: [] };
  return processIssue(issueId, { requestJira, logger, settings, ...(llm ? { llm } : {}), ...(audit ? { audit } : {}) });
};
