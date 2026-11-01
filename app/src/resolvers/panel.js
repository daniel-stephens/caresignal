// Backend logic for the CareSignal agent panel (jira:issuePanel).
//
// The panel has three resolvers:
//   getPanel  read the `caresignal` issue property and add guidance;
//   decide    Confirm or Dismiss: store status, decidedBy and decidedAt;
//   check     run processIssue on a ticket that has no property yet.
//
// Every Jira call runs as the signed-in agent (`asUser()`), so Jira's own
// permission checks apply: an agent who cannot see or edit the ticket cannot
// read or change CareSignal data on it either.
//
// This module does not import @forge/api. Callers pass a `requestJira(path,
// init)` function (see ./index.js), so tests can use a fake Jira.
//
// Guidance (next steps and the suggested reply) is built from the stored
// signals every time the panel loads. It is never stored, so a change to the
// guidance wording shows on old tickets too.

import { buildGuidance } from '../detection/guidance.js';
import {
  processIssue as defaultProcessIssue,
  readProperty,
  isTrue,
  isTransientStatus,
  errorSummary,
  PROPERTY_KEY,
  DECIDED_STATUSES,
} from '../processing/processIssue.js';

// The panel states the frontend knows how to show.
export const STATE = {
  NOT_CHECKED: 'not-checked', // no property: offer "Check this ticket"
  NOT_SERVICE_DESK: 'not-service-desk', // CareSignal only checks JSM tickets
  CLEAR: 'clear', // checked, no signals found
  SIGNALS: 'signals', // signals found (pending, confirmed or dismissed)
};

// The decisions an agent can make in the panel, mapped to the stored status.
export const DECISIONS = { confirm: 'confirmed', dismiss: 'dismissed' };

// How many times `decide` re-applies a decision that a concurrent write
// (re-processing) replaced. A small number: the race is rare.
export const MAX_DECIDE_ATTEMPTS = 3;

// Error codes returned to the panel. The panel shows its own text for each, so
// no Jira response body ever reaches the screen or the logs.
export const ERROR = {
  NO_ISSUE: 'no-issue',
  NO_PERMISSION: 'no-permission',
  NOT_FOUND: 'not-found',
  TRY_AGAIN: 'try-again',
  NO_PROPERTY: 'no-property',
  NOTHING_TO_DECIDE: 'nothing-to-decide',
  BAD_DECISION: 'bad-decision',
  NOT_SIGNED_IN: 'not-signed-in',
  UNEXPECTED: 'unexpected',
};

const propertyPath = (issueId) =>
  `/rest/api/3/issue/${encodeURIComponent(issueId)}/properties/${encodeURIComponent(PROPERTY_KEY)}`;

const httpError = (what, status) => Object.assign(new Error(`${what} failed with HTTP ${status}`), { status });

// Store the whole property value. `PUT .../properties/{key}` replaces it, so
// callers always pass the full object.
export const writeProperty = async (requestJira, issueId, value) => {
  const response = await requestJira(propertyPath(issueId), {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  if (!response.ok) throw httpError('Storing CareSignal property', response.status);
};

const read = readProperty;

/** The issue id from the Forge resolver context, or null. */
export const issueIdFrom = (context) => {
  const issue = context && context.extension && context.extension.issue;
  const id = issue && (issue.id ?? issue.key);
  return id == null || id === '' ? null : String(id);
};

/**
 * Keep only the signal fields the panel shows. Older or newer property
 * versions may carry more (or fewer) fields, so every field is checked.
 */
export const cleanSignals = (signals) =>
  (Array.isArray(signals) ? signals : [])
    .filter((s) => s && typeof s === 'object' && typeof s.category === 'string')
    .map((s) => ({
      category: s.category,
      label: typeof s.label === 'string' && s.label ? s.label : s.category,
      confidence: typeof s.confidence === 'string' ? s.confidence : 'low',
      crisis: s.crisis === true,
      evidence: (Array.isArray(s.evidence) ? s.evidence : []).filter((e) => typeof e === 'string' && e),
    }));

/**
 * A short token for the version of the property the agent is looking at. The
 * panel sends it back with a decision, so `decide` can tell when someone else
 * changed the ticket in the meantime.
 */
export const revisionOf = (property) =>
  property
    ? JSON.stringify([
        property.detectedAt || null,
        property.status || null,
        property.decidedBy || null,
        property.decidedAt || null,
      ])
    : null;

// Same signals? Used to check that a decision still applies after a
// concurrent re-processing wrote the property again.
const signalsKey = (property) => JSON.stringify(cleanSignals(property && property.signals));

/**
 * Turn a stored property (or null) into what the panel shows. Guidance is
 * generated here from the stored signals.
 */
export const buildView = (property, { state } = {}) => {
  if (!property) return { state: state || STATE.NOT_CHECKED };
  const signals = cleanSignals(property.signals);
  if (signals.length === 0) {
    return { state: STATE.CLEAR, detectedAt: property.detectedAt || null, revision: revisionOf(property) };
  }
  const guidance = buildGuidance(signals);
  return {
    state: STATE.SIGNALS,
    status: DECIDED_STATUSES.includes(property.status) ? property.status : 'pending',
    crisis: isTrue(property.crisis) || guidance.crisis,
    escalated: isTrue(property.escalated),
    signals,
    nextSteps: guidance.nextSteps,
    reply: guidance.reply,
    detectedAt: property.detectedAt || null,
    decidedBy: property.decidedBy || null,
    decidedAt: property.decidedAt || null,
    priorityRaised: property.priorityRaised === true,
    noteAdded: Boolean(property.noteCommentId),
    revision: revisionOf(property),
  };
};

// A safe error object for the panel. Only our code and the HTTP status.
export const toPanelError = (error) => {
  if (error && error.panelCode) return { code: error.panelCode };
  const status = error && error.status;
  if (status === 401 || status === 403) return { code: ERROR.NO_PERMISSION, status };
  if (status === 404) return { code: ERROR.NOT_FOUND, status };
  if (isTransientStatus(status)) return { code: ERROR.TRY_AGAIN, status };
  return { code: ERROR.UNEXPECTED, ...(status ? { status } : {}) };
};

const panelError = (code) => Object.assign(new Error(code), { panelCode: code });

// Run one resolver body and turn any failure into { ok: false, error }.
// Logs carry only the error code or HTTP status, never ticket content.
const guarded = async (name, logger, fn) => {
  try {
    return await fn();
  } catch (error) {
    const result = { ok: false, error: toPanelError(error) };
    logger.error(`CareSignal panel: ${name} failed: ${error && error.panelCode ? error.panelCode : errorSummary(error)}`);
    return result;
  }
};

/**
 * Build the three resolver functions. Each takes the Forge resolver request
 * ({ payload, context }) and resolves to { ok: true, ... } or
 * { ok: false, error: { code, status? } }; they never throw.
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the user.
 * @param {Function} [deps.processIssue]
 * @param {Function} [deps.now]        Returns a Date.
 * @param {object} [deps.logger]
 */
export const createPanelResolvers = ({
  requestJira,
  processIssue = defaultProcessIssue,
  now = () => new Date(),
  logger = console,
} = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createPanelResolvers needs requestJira');

  const issueOf = (req) => {
    // Always take the issue from the Forge context, never from the payload,
    // so the panel can only act on the ticket it is shown on.
    const issueId = issueIdFrom(req && req.context);
    if (!issueId) throw panelError(ERROR.NO_ISSUE);
    return issueId;
  };

  const getPanel = (req) =>
    guarded('getPanel', logger, async () => {
      const issueId = issueOf(req);
      return { ok: true, view: buildView(await read(requestJira, issueId)) };
    });

  /**
   * Confirm or Dismiss. Payload: { decision: 'confirm' | 'dismiss', revision }.
   *
   * Issue properties have no compare-and-set, so we guard against a
   * concurrent update in two ways:
   *   1. Before writing, the stored revision must match the one the agent
   *      saw. If not (another agent decided, or the ticket was re-checked),
   *      we write nothing and return { conflict: true } with the fresh view.
   *   2. After writing, we read the property back. If re-processing replaced
   *      it at the same moment (its final write does not know about our
   *      decision), we apply the decision again on top of the newer value,
   *      as long as the signals are the same. If another agent's decision
   *      won, we leave it and return a conflict.
   * Every other field in the property is kept as it is.
   */
  const decide = (req) =>
    guarded('decide', logger, async () => {
      const issueId = issueOf(req);
      const payload = (req && req.payload) || {};
      const status = DECISIONS[payload.decision];
      if (!status) throw panelError(ERROR.BAD_DECISION);
      const accountId = req && req.context && req.context.accountId;
      if (!accountId) throw panelError(ERROR.NOT_SIGNED_IN);

      const decidedAt = now().toISOString();
      let seenSignals = null;

      for (let attempt = 0; attempt < MAX_DECIDE_ATTEMPTS; attempt += 1) {
        const current = await read(requestJira, issueId);
        if (!current) throw panelError(ERROR.NO_PROPERTY);
        if (cleanSignals(current.signals).length === 0) throw panelError(ERROR.NOTHING_TO_DECIDE);

        if (attempt === 0) {
          if (payload.revision != null && payload.revision !== revisionOf(current)) {
            return { ok: true, conflict: true, view: buildView(current) };
          }
          seenSignals = signalsKey(current);
        } else if (signalsKey(current) !== seenSignals) {
          // The ticket was re-checked and found different signals: let the
          // agent look again before deciding.
          return { ok: true, conflict: true, view: buildView(current) };
        }

        await writeProperty(requestJira, issueId, { ...current, status, decidedBy: accountId, decidedAt });

        const after = await read(requestJira, issueId);
        if (after && after.status === status && after.decidedBy === accountId && after.decidedAt === decidedAt) {
          return { ok: true, view: buildView(after) };
        }
        if (!after) throw panelError(ERROR.NO_PROPERTY);
        if (DECIDED_STATUSES.includes(after.status)) {
          // Someone else decided at the same moment. Their decision stays.
          return { ok: true, conflict: true, view: buildView(after) };
        }
        // Re-processing replaced our write; try again on the newer value.
      }
      throw panelError(ERROR.TRY_AGAIN);
    });

  /**
   * "Check this ticket": run detection on a ticket that has no CareSignal
   * property yet (for example, one created before the app was installed).
   * A ticket that already has a property is not re-checked; the current view
   * is returned instead.
   */
  const check = (req) =>
    guarded('check', logger, async () => {
      const issueId = issueOf(req);
      const existing = await read(requestJira, issueId);
      if (existing) return { ok: true, view: buildView(existing) };

      const result = await processIssue(issueId, { requestJira, logger });
      if (result.outcome === 'skipped' && result.reason === 'not-service-desk') {
        return { ok: true, view: buildView(null, { state: STATE.NOT_SERVICE_DESK }) };
      }
      // Priority or note failures do not stop the panel: the property is
      // stored. Only a count goes back; the panel says some steps failed.
      const actionErrors = (result.errors || []).length;
      return { ok: true, view: buildView(result.property || null), ...(actionErrors ? { actionErrors } : {}) };
    });

  return { getPanel, decide, check };
};
