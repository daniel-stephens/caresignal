// Backend for the CareSignal status lozenge (the `dynamicProperties` function
// of the jira:issueContext module in manifest.yml).
//
// Jira calls this function itself, not the frontend, to get the lozenge shown
// next to "CareSignal" in the issue view. It receives a `payload` such as:
//   { cloudId, extension: { type, issue: { id, key, ... }, project: { id, key, type } } }
// and must return { status: { type: 'lozenge', value: { label, type } } }.
//
// Who it runs as: the Forge docs do not say that a user context is available
// to a dynamicProperties function, so it reads the property as the app
// (`asApp()`). That is safe here because:
//   - Jira only calls it for the issue that a signed-in user has open, and
//     the issue id comes from Jira (the payload), not from a user;
//   - it returns only a short label such as "Crisis" or "2 signals · Pending
//     review", never evidence, names or ticket text. The details stay in the
//     agent panel, which reads everything as the user.
//
// The property is parsed only once, in buildView (./panel.js), and the label
// comes from glanceStatus (../frontend/view.js), the same helper the status
// panel uses. This module does not import @forge/api; ./index.js passes the
// requester in, so tests can use a fake Jira.

import { readProperty, errorSummary } from '../processing/processIssue.js';
import { buildView, issueIdFrom, STATE } from './panel.js';
import { glanceStatus, dynamicStatus, GLANCE_UNAVAILABLE } from '../frontend/view.js';

/**
 * Build the dynamicProperties handler.
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the app.
 * @param {object} [deps.logger]
 * @returns {Function} async (payload) => { status }
 */
export const createStatusHandler = ({ requestJira, logger = console } = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createStatusHandler needs requestJira');

  return async (payload) => {
    try {
      // The payload has the same `extension` shape as a resolver context.
      const issueId = issueIdFrom(payload);
      if (!issueId) return dynamicStatus(GLANCE_UNAVAILABLE);

      // The display condition already limits the module to service desk
      // projects. This is a second check, in case it is ever not applied.
      const projectType = payload && payload.extension && payload.extension.project && payload.extension.project.type;
      if (projectType && projectType !== 'service_desk') {
        return dynamicStatus(glanceStatus(buildView(null, { state: STATE.NOT_SERVICE_DESK })));
      }

      const property = await readProperty(requestJira, issueId);
      return dynamicStatus(glanceStatus(buildView(property)));
    } catch (error) {
      // Never throw: Jira would then show no lozenge at all. Log only the
      // error code or HTTP status, never ticket content.
      logger.error(`CareSignal status: reading the status failed: ${errorSummary(error)}`);
      return dynamicStatus(GLANCE_UNAVAILABLE);
    }
  };
};
