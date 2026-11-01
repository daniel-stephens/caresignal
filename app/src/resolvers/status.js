// Backend for the CareSignal status lozenge (the `dynamicProperties` function
// of the jira:issueContext module in manifest.yml).
//
// Jira calls this function itself to get the lozenge shown next to
// "CareSignal" in the issue view: when the issue view first loads, and again
// each time the panel is collapsed. It is called as `(payload, context)`.
//
// What we saw on the dev site (forge tunnel, Oct 31, 2026):
//   payload  = { contextToken, cloudId, extension: { type, issue, project },
//                context: { accountId, extension, ... } }
//   context  = { principal: { accountId }, installContext, installation,
//                workspaceId }  (no `extension` here)
//   api.asUser() works in this function: reading the property as the user
//   returned 200.
//
// Who it runs as: the signed-in user, never the app.
//   - `payload` is sent from the user's browser, so the issue id in it is not
//     trusted. A user could ask about any issue id.
//   - So every Jira call here runs as the user (`asUser()`). Jira then applies
//     its own permission checks: for an issue the user cannot see, Jira
//     answers 404, and we return a neutral grey "Status unavailable" that
//     says nothing about the ticket.
//   - If there is no user (no `context.principal.accountId`), or the user has
//     not allowed access yet, we do not read anything. We never fall back to
//     reading as the app.
//   - Display conditions only hide the module in the browser; the docs say
//     they are not a security control, so they are not relied on here.
//
// Lozenge rules (see headerStatus in ../shared/status.js):
//   - crisis: red "Crisis"; signals: "2 signals · Pending review" etc.;
//   - brand-new ticket still being checked: grey "Checking";
//   - clean, never checked, or not a service desk ticket: no lozenge;
//   - we could not check (Jira busy, no access yet, issue missing from the
//     request): yellow "Open to check", never grey. Jira does not keep the
//     last lozenge when this function fails or returns nothing (checked on
//     the dev site), so a grey label here could hide a crisis.
//
// Settings (issue #37): none of them changes the lozenge. The preset only
// changes wording (guidance, register section), which the lozenge does not
// show, and the on/off settings act when a ticket or comment is checked, so
// what is stored is already their result. So this function does not read
// the settings, which keeps it to one Jira call on every issue view. (The
// status panel's content uses getPanel, which does read them.)
//
// The property is parsed only once, in buildView (./panel.js). When there is
// no property yet, the same readIssueInfo + viewWithoutProperty steps as
// getPanel run, so the header and the panel content always agree. This
// module does not import @forge/api; ./index.js passes the requester in, so
// tests can use a fake Jira.

import { readProperty, errorSummary } from '../processing/processIssue.js';
import { buildView, issueIdFrom, readIssueInfo, viewWithoutProperty, isConsentError, STATE } from './panel.js';
import { headerStatus, dynamicStatus, GLANCE_UNAVAILABLE, GLANCE_OPEN_TO_CHECK } from '../shared/status.js';

// HTTP statuses that mean "this user may not see this issue". We answer with
// the same neutral label for all of them.
const NO_ACCESS_STATUSES = [401, 403, 404];

/**
 * The issue id. Jira normally puts the issue in `payload.extension`. A
 * community report says the call made on collapse sometimes leaves it out, so
 * we also look in `payload.context.extension`, which Jira also sends. Neither
 * is trusted: the id is only ever used in calls made as the user.
 */
const issueIdOf = (payload) => issueIdFrom(payload) || issueIdFrom(payload && payload.context);

const projectTypeOf = (payload) => {
  for (const source of [payload, payload && payload.context]) {
    const project = source && source.extension && source.extension.project;
    if (project && project.type) return project.type;
  }
  return null;
};

/**
 * Build the dynamicProperties handler.
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the USER.
 * @param {Function} [deps.now]        Returns a Date.
 * @param {object} [deps.logger]
 * @returns {Function} async (payload, context) => { status } or {}
 */
export const createStatusHandler = ({ requestJira, now = () => new Date(), logger = console } = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createStatusHandler needs requestJira');

  return async (payload, context) => {
    try {
      // No signed-in user: nothing can be checked as the user, and we never
      // read as the app.
      const accountId = context && context.principal && context.principal.accountId;
      if (!accountId) {
        logger.warn('CareSignal status: no signed-in user in the request');
        return dynamicStatus(GLANCE_OPEN_TO_CHECK);
      }

      const issueId = issueIdOf(payload);
      if (!issueId) {
        // Logged so we can see on the dev site how often this happens.
        logger.warn('CareSignal status: no issue in the request');
        return dynamicStatus(GLANCE_OPEN_TO_CHECK);
      }

      // The display condition already limits the module to service desk
      // projects. This is a second check, in case it is ever not applied.
      const projectType = projectTypeOf(payload);
      if (projectType && projectType !== 'service_desk') {
        return headerStatus(buildView(null, { state: STATE.NOT_SERVICE_DESK }));
      }

      // As the user: Jira answers 404 if the user cannot see the issue.
      const property = await readProperty(requestJira, issueId);
      if (property) return headerStatus(buildView(property));

      // No property yet: the same steps as getPanel (./panel.js). This GET
      // also runs as the user, so it is a permission check too: readProperty
      // treats 404 as "no property", and this call turns it into a 404 error.
      const info = await readIssueInfo(requestJira, issueId);
      return headerStatus(viewWithoutProperty(info, now()));
    } catch (error) {
      // Never throw: Jira would then show no lozenge at all. Log only the
      // error code or HTTP status, never ticket content.
      if (isConsentError(error)) {
        // The user has not allowed CareSignal to act for them yet. Opening
        // the panel shows Forge's "Allow access" prompt.
        logger.warn('CareSignal status: the user has not allowed access yet');
        return dynamicStatus(GLANCE_OPEN_TO_CHECK);
      }
      logger.error(`CareSignal status: reading the status failed: ${errorSummary(error)}`);
      if (error && NO_ACCESS_STATUSES.includes(error.status)) return dynamicStatus(GLANCE_UNAVAILABLE);
      return dynamicStatus(GLANCE_OPEN_TO_CHECK);
    }
  };
};
