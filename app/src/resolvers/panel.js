// Backend logic for the CareSignal agent panel (jira:issuePanel).
//
// The panel has four resolvers:
//   getPanel     read the `caresignal` issue property and add guidance;
//   decide       Confirm or Dismiss: store status, decidedBy and decidedAt;
//   markSupport  "Mark as support need" and its undo (issue #39): a person
//                takes the ticket out of Priority Care, or puts it back;
//   check        run processIssue on a ticket that has no property yet.
//
// Who each call runs as:
//   - getPanel, decide and markSupport run every Jira call as the signed-in agent
//     (`asUser()`), so Jira's own permission checks apply. These are the
//     agent's own actions, so Jira history shows the agent's name.
//   - check first proves, as the agent, that they can see the ticket and have
//     the EDIT_ISSUES permission on it. Only then does it run processIssue as
//     the app (`asApp()`), exactly like the issue-created trigger. That way:
//       * the internal note and the priority change are shown as made by the
//         app, not by the agent;
//       * one agent's missing permission (for example, they cannot edit the
//         priority) cannot stop CareSignal raising the priority for good;
//       * the JSM comment endpoint works even if the agent is not a JSM agent
//         on that service desk.
//     No extra scope is needed: GET /rest/api/3/mypermissions uses
//     read:jira-work, which the app already has.
//
// Consent: when the agent has not yet allowed the app to act for them, an
// `asUser()` call throws Forge's NeedsAuthenticationError. We let that error
// leave the resolver, because that is how Forge knows to show the
// "Allow access" prompt. Every other error becomes a safe error code.
//
// This module does not import @forge/api. Callers pass `requestJira(path,
// init)` functions (see ./index.js), so tests can use a fake Jira.
//
// Guidance (next steps and the suggested reply) is built from the stored
// signals every time the panel loads. It is never stored, so a change to the
// guidance wording shows on old tickets too.

import { buildGuidance, groupNextSteps, CRISIS_STEP } from '../detection/guidance.js';
import { suggestPsr, cleanPsr, psrSummaryText, psrNeedsFor } from '../detection/psr.js';
import { DEFAULT_SETTINGS, FALLBACK_SETTINGS, settingsOf, presetInfo } from '../shared/settings.js';
import {
  MODERATED_REASON,
  isModerated,
  SUPPORT_TITLE,
  SUGGESTION_TITLE,
  SUGGESTION_TEXT,
  LOWER_PRIORITY_HINT,
  supportText,
  markSupportConfirmText,
} from '../shared/status.js';
import { hasCrisis, shouldEscalate, outcomeOf } from '../detection/rules.js';
import {
  processIssue as defaultProcessIssue,
  readProperty,
  isTrue,
  isTransientStatus,
  errorSummary,
  PROPERTY_KEY,
  DECIDED_STATUSES,
  isMarkedSupport,
} from '../processing/processIssue.js';
import { MAX_HISTORY, SETTLE_MS } from '../processing/processComment.js';
import { fitProperty } from '../processing/propertySize.js';
import { decisionEvent, legacyDecisionEventId, supportEvent, noAudit } from '../audit/events.js';
import { checkUncheckedTicket, ALREADY_CHECKED } from '../processing/checkTicket.js';
import { CLOSED_ACCOUNT } from '../shared/accountId.js';

// The panel states the frontend knows how to show.
export const STATE = {
  NOT_CHECKED: 'not-checked', // no property: offer "Check this ticket"
  CHECKING: 'checking', // brand-new ticket: the trigger is probably still running
  NOT_SERVICE_DESK: 'not-service-desk', // CareSignal only checks JSM tickets
  CLEAR: 'clear', // checked, no signals found
  SIGNALS: 'signals', // signals found (pending, confirmed or dismissed)
};

// The decisions an agent can make in the panel, mapped to the stored status.
export const DECISIONS = { confirm: 'confirmed', dismiss: 'dismissed' };

// How many times `decide` re-applies a decision that a concurrent write
// (re-processing) replaced. A small number: the race is rare.
export const MAX_DECIDE_ATTEMPTS = 3;

// A ticket created less than this long ago, with no property yet, is most
// likely still being checked by the issue-created trigger. The panel says
// "still checking" and offers Reload instead of "Check this ticket", so the
// agent does not start a second run at the same time as the trigger.
export const NEW_TICKET_WINDOW_MS = 2 * 60 * 1000;

// The name Forge gives the error thrown when the user has not allowed access
// yet (see NeedsAuthenticationError in node_modules/@forge/api/out/api/errors.js
// and handleProxyResponseErrors in .../api/fetch.js).
export const NEEDS_AUTHENTICATION_ERR = 'NEEDS_AUTHENTICATION_ERR';

/**
 * True for Forge's "user has not allowed access" error. It must reach Forge
 * unchanged, so Forge can show the "Allow access" prompt. We check the name
 * (not `instanceof`) because this module does not import @forge/api.
 */
export const isConsentError = (error) => Boolean(error && error.name === NEEDS_AUTHENTICATION_ERR);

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
  // "Mark as support need" on a ticket that cannot be one (a crisis, abuse,
  // dismissed or not in Priority Care), or undo on one that is not marked.
  NOT_ALLOWED: 'not-allowed',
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
    // Trimmed to fit Jira's 32 KB limit, like every other write (issue #27).
    body: JSON.stringify(fitProperty(value)),
  });
  if (!response.ok) throw httpError('Storing CareSignal property', response.status);
};

const read = readProperty;

const issueInfoPath = (issueId) => `/rest/api/3/issue/${encodeURIComponent(issueId)}?fields=project,created`;

const GET_JSON = { method: 'GET', headers: { Accept: 'application/json' } };

/**
 * Read the project type and created date of the issue. Run as the user, this
 * also proves the user can see the issue (Jira answers 404 if not).
 * Either value can be null if Jira leaves it out.
 */
export const readIssueInfo = async (requestJira, issueId) => {
  const response = await requestJira(issueInfoPath(issueId), GET_JSON);
  if (!response.ok) throw httpError('Reading issue', response.status);
  const body = (await response.json()) || {};
  const fields = body.fields || {};
  return {
    projectTypeKey: (fields.project && fields.project.projectTypeKey) || null,
    created: fields.created || null,
  };
};

/**
 * Does the user have EDIT_ISSUES on this issue? Jira answers 404 when the user
 * cannot see the issue at all; that becomes the not-found error.
 */
export const canEditIssue = async (requestJira, issueId) => {
  const response = await requestJira(
    `/rest/api/3/mypermissions?issueId=${encodeURIComponent(issueId)}&permissions=EDIT_ISSUES`,
    GET_JSON
  );
  if (!response.ok) throw httpError('Checking permissions', response.status);
  const body = (await response.json()) || {};
  const edit = body.permissions && body.permissions.EDIT_ISSUES;
  return Boolean(edit && edit.havePermission === true);
};

// Only say "not a service desk ticket" when Jira told us the type. If the
// type is missing, we do not guess.
const isOtherProjectType = (info) => Boolean(info.projectTypeKey) && info.projectTypeKey !== 'service_desk';

// Created within NEW_TICKET_WINDOW_MS of `nowDate`?
const isNewTicket = (info, nowDate) => {
  const created = info.created ? new Date(info.created).getTime() : NaN;
  if (Number.isNaN(created)) return false;
  return nowDate.getTime() - created < NEW_TICKET_WINDOW_MS;
};

/**
 * The view for a ticket with no property yet: not a service desk ticket,
 * still being checked (brand new), or simply not checked.
 */
export const viewWithoutProperty = (info, nowDate) => {
  if (isOtherProjectType(info)) return buildView(null, { state: STATE.NOT_SERVICE_DESK });
  if (isNewTicket(info, nowDate)) return buildView(null, { state: STATE.CHECKING });
  return buildView(null);
};

/** The issue id from the Forge resolver context, or null. */
export const issueIdFrom = (context) => {
  const issue = context && context.extension && context.extension.issue;
  const id = issue && (issue.id ?? issue.key);
  return id == null || id === '' ? null : String(id);
};

// The `subjectEvidence` field of a cleaned signal, or nothing when it has none.
const subjectQuotes = (signal) => {
  const quotes = (Array.isArray(signal.subjectEvidence) ? signal.subjectEvidence : []).filter(
    (e) => typeof e === 'string' && e
  );
  return quotes.length ? { subjectEvidence: quotes } : {};
};

// The `commentEvidence` of a cleaned signal (quotes from later customer
// comments, issue #27), or nothing when it has none.
const commentQuotes = (signal) => {
  const quotes = (Array.isArray(signal.commentEvidence) ? signal.commentEvidence : [])
    .filter((e) => e && typeof e === 'object' && typeof e.text === 'string' && e.text)
    .map((e) => ({ text: e.text, ...(typeof e.commentId === 'string' && e.commentId ? { commentId: e.commentId } : {}) }));
  return quotes.length ? { commentEvidence: quotes } : {};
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
      // Quotes found only in the ticket summary, shown as Summary: "...".
      // Only added when there are some, like `reason` below.
      ...subjectQuotes(s),
      // Quotes from later customer comments, shown as From a comment: "...",
      // and the tags for what a comment changed (issue #27): it added the
      // category, only raised its confidence, or added the crisis flag.
      ...commentQuotes(s),
      ...(s.fromComment === true ? { fromComment: true } : {}),
      ...(s.raisedByComment === true ? { raisedByComment: true } : {}),
      ...(s.crisisFromComment === true ? { crisisFromComment: true } : {}),
      // A blocked AI check (see MODERATION_SIGNAL). The panel shows
      // MODERATED_TEXT for it instead of a finding.
      ...(isModerated(s) ? { reason: MODERATED_REASON } : {}),
    }));

/**
 * Can an agent mark this ticket as a support need (issue #39)? Only a ticket
 * in Priority Care (escalated, not a crisis, no abuse signal, not dismissed)
 * that is not marked already. It does not need CareSignal's suggestion.
 */
export const canMarkSupport = (property) =>
  Boolean(property) &&
  isTrue(property.escalated) &&
  !isTrue(property.crisis) &&
  !hasCrisis(property.signals) &&
  !(Array.isArray(property.signals) && property.signals.some((s) => s && s.category === 'abuse')) &&
  property.status !== 'dismissed' &&
  !isMarkedSupport(property);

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
        // A checked customer comment can add signals without changing the
        // fields above, so the comment ids are part of the revision too
        // (only when there are some, so older revisions stay the same).
        // Only comments WITH signals have a record here; a "thanks" goes to
        // `quietComments`, which is left out, so it never makes an agent's
        // Confirm/Dismiss fail with a conflict.
        ...(Array.isArray(property.comments) && property.comments.length
          ? [property.comments.map((c) => (c && c.id != null ? String(c.id) : '')).join(',')]
          : []),
      ])
    : null;

// Same signals? Used to check that a decision still applies after a
// concurrent re-processing wrote the property again.
const signalsKey = (property) => JSON.stringify(cleanSignals(property && property.signals));

// Every comment CareSignal has seen on the ticket, quiet ones too, and
// whether a comment blocked the suggestion (PR #52 review round 4, B2).
const commentsKey = (property) =>
  JSON.stringify([
    (Array.isArray(property && property.comments) ? property.comments : []).map((c) => (c && c.id != null ? String(c.id) : '')),
    (Array.isArray(property && property.quietComments) ? property.quietComments : []).map(String),
    Boolean(property && property.supportBlockedByComment === true),
  ]);

/**
 * The revision "Mark as support need" checks (PR #52 review round 4, B2):
 * revisionOf plus the id of EVERY customer comment CareSignal has seen,
 * including quiet ones (`quietComments`, which revisionOf leaves out so a
 * "thanks" never fails a Confirm), and `supportBlockedByComment`. A mark
 * takes the ticket out of Priority Care, so it must not go through when a
 * comment arrived that the agent has not seen, even one with no signal
 * ("Is anyone there? My mum is 90 and on her own."): the panel gets a
 * conflict and the fresh view.
 */
export const supportRevisionOf = (property) => (property ? JSON.stringify([revisionOf(property), commentsKey(property)]) : null);

// Shown in the panel instead of the PSR section for the financial services
// preset (issue #37). FCA FG21/1 paragraphs 3.17 to 3.19: firms should
// record and use what customers tell them about their needs, so they do not
// have to repeat them. Paragraph 3.20, on data protection: the TEXAS model
// asks that "eXplicit consent is sought or cheXs made", and "the ICO is
// clear that firms need not rely on consent to process data". So the line
// says explicit consent OR the appropriate checks, and asks the agent to
// explain how the information will be used (PR #43 review, item 6).
export const FCA_REGISTER_TITLE = "Recording the customer's needs";
export const FCA_REGISTER_TEXT =
  "Record the customer's needs in line with FCA FG21/1, with their consent or after the appropriate checks, so they do not have to explain them again. Explain how the information will be used.";

/**
 * Turn a stored property (or null) into what the panel shows. Guidance is
 * generated here from the stored signals.
 *
 * `settings` (issue #37) picks the industry preset: its guidance wording,
 * and its register section (the PSR for energy and water, the FCA FG21/1
 * note for financial services as `registerNote`, nothing for telecoms).
 * With the default settings the view is exactly what it was before #37.
 */
export const buildView = (property, { state, settings } = {}) => {
  const { preset, monitorComments } = settingsOf(settings);
  const psrNeeds = psrNeedsFor(preset);
  if (!property) return { state: state || STATE.NOT_CHECKED };
  const signals = cleanSignals(property.signals);
  if (signals.length === 0) {
    return { state: STATE.CLEAR, detectedAt: property.detectedAt || null, revision: revisionOf(property) };
  }
  // Priority Services Register suggestions (issue #25). A property stored
  // before #25 has no `psr`, so they are worked out from its stored signals
  // (the matching is deterministic, so this gives what processIssue would
  // have stored from the evidence quotes; the full-text needs of issue #28
  // need the ticket text, which the panel does not read, so an old property
  // only gets those once a trigger stores `psr` again).
  // A preset with no register shows no PSR suggestions at all (issue #37).
  const psr = psrNeeds ? cleanPsr(property.psr, psrNeeds) ?? suggestPsr(signals, { needs: psrNeeds }) : [];
  // The stored top-level crisis flag is authoritative for the banner below,
  // so it also keeps the PSR offer out of the reply (see buildGuidance).
  const guidance = buildGuidance(signals, { psr, crisis: isTrue(property.crisis), preset });
  const crisis = isTrue(property.crisis) || guidance.crisis;
  // A support need an agent marked (issue #39): shown calmly in the panel
  // and the status lozenge, with "Move back to Priority Care". Never with a
  // crisis, and never on an escalated ticket, even if a partial write left a
  // stored `outcome` that disagrees (PR #52 review, item S5). Only present
  // when it applies, so every other view is exactly what it was before #39.
  const support = !crisis && !isTrue(property.escalated) && isMarkedSupport(property);
  // CareSignal's calm suggestion (never a decision): only on a ticket that
  // can be marked (see canMarkSupport) and whose suggestion no comment has
  // blocked.
  const markable = !crisis && canMarkSupport(property);
  const suggested = markable && property.suggestedOutcome === 'support' && property.supportBlockedByComment !== true;
  // Once an agent dismisses the signals, every PSR suggestion built from them
  // is unsupported, and "Copy PSR summary" would hand them a health or
  // disability label to paste into the CRM. So a dismissed ticket shows no
  // PSR section. (Next steps and the reply are draft wording and stay.)
  const showPsr = property.status !== 'dismissed';
  return {
    state: STATE.SIGNALS,
    status: DECIDED_STATUSES.includes(property.status) ? property.status : 'pending',
    crisis,
    // 'moderated' when the only crisis flag is a blocked AI check, so the
    // panel and the status context say "The AI check was blocked" instead of
    // reporting a risk the ticket text did not show. Otherwise null.
    crisisReason: crisis && guidance.moderatedOnly ? MODERATED_REASON : null,
    // The first thing to do in a crisis, shown inside the red banner so the
    // agent does not have to scroll to the next-steps list to find it.
    crisisStep: crisis ? guidance.crisisStep || CRISIS_STEP : null,
    escalated: isTrue(property.escalated),
    // On a marked ticket the panel shows "Move back to Priority Care" and
    // hides Confirm and Dismiss (`canDecide: false`, round 4 N3). The text
    // says what a later comment can still do, for the comment monitoring
    // setting (round 4, S1).
    ...(support
      ? {
          outcome: 'support',
          supportNote: { title: SUPPORT_TITLE, text: supportText(monitorComments), hint: LOWER_PRIORITY_HINT },
          canUndoSupport: true,
          canDecide: false,
        }
      : {}),
    // "Mark as support need" (issue #39), with the text of its inline
    // confirm, and CareSignal's suggestion when it has one. The mark sends
    // back `supportRevision` (see supportRevisionOf).
    ...(markable ? { canMarkSupport: true, markSupportConfirm: markSupportConfirmText(monitorComments) } : {}),
    ...(support || markable ? { supportRevision: supportRevisionOf(property) } : {}),
    ...(suggested ? { suggestion: { title: SUGGESTION_TITLE, text: SUGGESTION_TEXT } } : {}),
    signals,
    nextSteps: guidance.nextSteps,
    // The same steps grouped by category, for the panel's Next steps tab
    // (issue #71). Display only: the wording is exactly `nextSteps`.
    nextStepGroups: groupNextSteps(signals, guidance.nextSteps, { preset }),
    reply: guidance.reply,
    // [{ need, why, summary? }] and the text for "Copy PSR summary" ('' when
    // there are no suggestions, and both empty once the ticket is dismissed).
    psr: showPsr ? psr : [],
    psrSummary: showPsr ? psrSummaryText(psr) : '',
    // The FCA FG21/1 note for the financial services preset, in place of the
    // PSR section and hidden on a dismissed ticket like it. Only present
    // when there is one, so the energy view is unchanged.
    ...(presetInfo(preset).register === 'fca' && showPsr
      ? { registerNote: { title: FCA_REGISTER_TITLE, text: FCA_REGISTER_TEXT } }
      : {}),
    detectedAt: property.detectedAt || null,
    // A closed account's accountId is replaced by CLOSED_ACCOUNT (issue #62);
    // the panel then says "a former user".
    decidedBy: property.decidedBy && property.decidedBy !== CLOSED_ACCOUNT ? property.decidedBy : null,
    ...(property.decidedBy === CLOSED_ACCOUNT ? { decidedByFormer: true } : {}),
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

/**
 * The property with an agent's "Mark as support need" (issue #39). Pure.
 * A person's decision, recorded like Confirm: status "confirmed" (the agent
 * read the ticket and confirms the need is real), `decidedBy`/`decidedAt`,
 * and the earlier decision in `history`. `outcome: "support"` and
 * `escalated: "false"` take the ticket out of the Priority Care queue and
 * into the Support needs count. The Jira priority is NOT changed: the agent
 * can lower it themselves.
 * Why "confirmed" and not a new status: every guard that protects a human
 * decision (processIssue never overwrites it, "Check recent tickets" skips
 * it, the review-status counts and the dismiss rate) already knows
 * "confirmed", and `outcome` says which kind of confirmed need it is.
 */
export const markedAsSupport = (current, accountId, at) => ({
  ...current,
  outcome: 'support',
  // A string, like every indexed flag (see `bool` in
  // ../processing/processIssue.js): the index has no boolean type.
  supportMarked: 'true',
  escalated: 'false',
  status: 'confirmed',
  decidedBy: accountId,
  decidedAt: at,
  history: [
    ...(Array.isArray(current.history) ? current.history : []),
    {
      status: DECIDED_STATUSES.includes(current.status) ? current.status : 'pending',
      decidedBy: current.decidedBy || null,
      decidedAt: current.decidedAt || null,
      markedSupportAt: at,
      markedSupportBy: accountId,
    },
  ].slice(-MAX_HISTORY),
});

/**
 * The property with the support mark undone ("Move back to Priority Care"),
 * or without it for a Confirm or Dismiss on a marked ticket. Pure. The
 * outcome and `escalated` are worked out from the signals again (priority),
 * so the ticket is back in the queue. The status goes back to what it was
 * before the mark (pending or confirmed, from `history`); `decidedBy` and
 * `decidedAt` record who undid it and when. The priority is not changed.
 */
export const withoutSupportMark = (current, accountId, at, { decision } = {}) => {
  const history = Array.isArray(current.history) ? current.history : [];
  const markEntry = [...history].reverse().find((h) => h && h.markedSupportAt);
  const status = DECIDED_STATUSES.includes(decision) ? decision : markEntry && markEntry.status === 'confirmed' ? 'confirmed' : 'pending';
  const out = {
    ...current,
    outcome: outcomeOf(current.signals),
    escalated: shouldEscalate(Array.isArray(current.signals) ? current.signals : []) ? 'true' : 'false',
    status,
    decidedBy: accountId,
    decidedAt: at,
    history: [
      ...history,
      {
        status: 'support',
        decidedBy: current.decidedBy || null,
        decidedAt: current.decidedAt || null,
        undoneAt: at,
        undoneBy: accountId,
        // Round 4 (S3): the status after the undo, and the Confirm or
        // Dismiss that undid it (absent for "Move back to Priority Care"),
        // so a lost audit event can be rebuilt exactly (see
        // ensureDecisionEvent).
        undoneTo: status,
        ...(DECIDED_STATUSES.includes(decision) ? { undoneWith: decision } : {}),
      },
    ].slice(-MAX_HISTORY),
  };
  delete out.supportMarked;
  return out;
};

// Run one resolver body and turn any failure into { ok: false, error }.
// Logs carry only the error code or HTTP status, never ticket content.
// The one exception is the consent error, which is rethrown (see the top of
// this file).
const guarded = async (name, logger, fn) => {
  try {
    return await fn();
  } catch (error) {
    if (isConsentError(error)) throw error;
    const result = { ok: false, error: toPanelError(error) };
    logger.error(`CareSignal panel: ${name} failed: ${error && error.panelCode ? error.panelCode : errorSummary(error)}`);
    return result;
  }
};

/**
 * Build the three resolver functions. Each takes the Forge resolver request
 * ({ payload, context }) and resolves to { ok: true, ... } or
 * { ok: false, error: { code, status? } }. They throw only the consent error.
 *
 * @param {object} deps
 * @param {Function} deps.requestJira     (path, init) => Response, as the user.
 * @param {Function} deps.appRequestJira  (path, init) => Response, as the app.
 *        Used only by `check`, to run processIssue after the user check.
 * @param {Function} [deps.processIssue]
 * @param {Function} [deps.now]        Returns a Date.
 * @param {object} [deps.logger]
 * @param {Function} [deps.loadSettings]  Returns the CareSignal settings
 *        (issue #37); called once per resolver call. DEFAULT_SETTINGS by
 *        default; ./index.js passes the Forge storage loader.
 * @param {Function} [deps.audit]  The audit log writer (issue #55); never
 *        throws. Every Confirm and Dismiss is logged, including a switch
 *        from one to the other, and `check` passes it to processIssue.
 */
export const createPanelResolvers = ({
  requestJira,
  appRequestJira,
  processIssue = defaultProcessIssue,
  now = () => new Date(),
  logger = console,
  loadSettings = async () => DEFAULT_SETTINGS,
  audit = noAudit,
  // markSupport waits this long after its read-back and reads once more
  // (round 4, S4); swapped in tests.
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  settleMs = SETTLE_MS,
} = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createPanelResolvers needs requestJira');
  if (typeof appRequestJira !== 'function') throw new TypeError('createPanelResolvers needs appRequestJira');

  const issueOf = (req) => {
    // Always take the issue from the Forge context, never from the payload,
    // so the panel can only act on the ticket it is shown on.
    const issueId = issueIdFrom(req && req.context);
    if (!issueId) throw panelError(ERROR.NO_ISSUE);
    return issueId;
  };

  // The settings for one resolver call, read at most once (issue #37). A
  // loader that throws gives FALLBACK_SETTINGS (the defaults, with the AI
  // check and customer history off), so the panel always renders.
  const settingsFor = async () => {
    try {
      return (await loadSettings()) || DEFAULT_SETTINGS;
    } catch {
      logger.error('CareSignal panel: reading settings failed; using defaults, with the AI check off');
      return FALLBACK_SETTINGS;
    }
  };

  // Make sure a stored decision has its audit event (issue #55). `decide`
  // writes it after its read-back; if that read-back or the audit write
  // failed, the decision is on the ticket without an event. The event id
  // does not include the status before the decision, so it can be rebuilt
  // from decidedBy/decidedAt (with previous "unknown"): when the original
  // is there, this is one read and nothing is written. Never throws.
  // A dismissal that a customer comment later re-opened is no longer at the
  // top level: processComment moved its decidedBy/decidedAt into `history`
  // (status 'dismissed'). Those are rebuilt the same way, with the same ids
  // `decide` used, so a lost event is still repaired after a re-open.
  // Issue #39: the top-level decidedBy/decidedAt can also come from "Mark as
  // support need" or its undo. Those are rebuilt as support events (same
  // ids as markSupport wrote), never as a Confirm.
  const ensureDecisionEvent = async (issueId, property) => {
    if (!property) return;
    const isText = (value) => typeof value === 'string' && value !== '';
    // A closed account's accountId is replaced by CLOSED_ACCOUNT (issue
    // #62): nothing is rebuilt for it.
    const actor = (value) => isText(value) && value !== CLOSED_ACCOUNT;
    const decided = (entry) => entry && DECIDED_STATUSES.includes(entry.status) && actor(entry.decidedBy) && isText(entry.decidedAt);
    const history = (Array.isArray(property.history) ? property.history : []).filter((h) => h && typeof h === 'object');
    // Round 4 (S3): every event is rebuilt from the entry that names the
    // person who did it, with the same id as the live event, so a repair
    // never logs an event under the wrong agent and never adds a second
    // entry for one action:
    //   - a Confirm or Dismiss: the top-level decision, a decision kept in
    //     `history` (moved there by a re-open, or by "Mark as support
    //     need"), or the Confirm or Dismiss that undid a mark (`undoneWith`);
    //   - "Mark as support need": the marked top level, a `markedSupportBy`
    //     entry, or the mark kept in an undo or re-open entry (status
    //     "support", whose `decidedBy`/`decidedAt` are the agent who marked);
    //   - its undo (`undoneBy`/`undoneAt`): "Move back to Priority Care", or
    //     a Confirm or Dismiss on a marked ticket.
    const events = [];
    // `alsoKnownAs`: the id the #55 build used for a decision (issue #62),
    // so a decision it already logged is not logged again.
    const decision = (status, by, at, previous = 'unknown') => {
      const fields = { issueId, decision: status, previous, by, at };
      events.push({ ...decisionEvent(fields), alsoKnownAs: [legacyDecisionEventId(fields)] });
    };
    const support = (undo, by, at, previous, status) =>
      events.push(supportEvent({ issueId, undo, previous: previous || 'unknown', status, by, at }));
    // Round 5 (should-fix 1): a decision whose decidedBy/decidedAt is an
    // undo's undoneBy/undoneAt is that undo's restored status (copied into
    // `history` by a later mark), not a Confirm or Dismiss. A real Confirm
    // or Dismiss that undid a mark is rebuilt from `undoneWith` below.
    const undoneAs = (entry) => history.some((u) => u.undoneBy === entry.decidedBy && u.undoneAt === entry.decidedAt);
    for (const h of history) {
      if (decided(h) && !undoneAs(h)) decision(h.status, h.decidedBy, h.decidedAt);
      if (actor(h.markedSupportBy) && isText(h.markedSupportAt)) {
        support(false, h.markedSupportBy, h.markedSupportAt, DECIDED_STATUSES.includes(h.status) ? h.status : 'pending', 'support');
      }
      if (h.status === 'support' && actor(h.decidedBy) && isText(h.decidedAt)) support(false, h.decidedBy, h.decidedAt, 'unknown', 'support');
      if (actor(h.undoneBy) && isText(h.undoneAt)) {
        support(true, h.undoneBy, h.undoneAt, 'support', h.undoneWith || h.undoneTo || undefined);
        if (DECIDED_STATUSES.includes(h.undoneWith)) decision(h.undoneWith, h.undoneBy, h.undoneAt, 'support');
      }
    }
    if (isMarkedSupport(property)) {
      if (actor(property.decidedBy) && isText(property.decidedAt)) support(false, property.decidedBy, property.decidedAt, 'unknown', 'support');
    } else if (decided(property)) {
      // After an undo the top level is the undoing agent, rebuilt above
      // from the undo entry. Only a plain Confirm or Dismiss is added here.
      if (!undoneAs(property)) decision(property.status, property.decidedBy, property.decidedAt);
    }
    const seen = new Set();
    const unique = events.filter((e) => !seen.has(e.id) && seen.add(e.id));
    if (unique.length === 0) return;
    await audit(unique, { checkFirst: true });
  };

  const getPanel = (req) =>
    guarded('getPanel', logger, async () => {
      const issueId = issueOf(req);
      const property = await read(requestJira, issueId);
      await ensureDecisionEvent(issueId, property);
      if (property) return { ok: true, view: buildView(property, { settings: await settingsFor() }) };
      // No property yet. One more GET (as the user) tells us whether this is
      // a non-service-desk ticket or a brand-new one, so the panel can say so
      // straight away instead of offering "Check this ticket".
      const info = await readIssueInfo(requestJira, issueId);
      return { ok: true, view: viewWithoutProperty(info, now()) };
    });

  /**
   * Confirm or Dismiss. Payload: { decision: 'confirm' | 'dismiss', revision }.
   * `revision` is required: it is the token from the view the agent saw.
   *
   * Issue properties have no compare-and-set, so we guard against a
   * concurrent update in two ways:
   *   1. Before writing, the stored revision must match the one the agent
   *      saw. If not (another agent decided, or the ticket was re-checked),
   *      or no revision was sent (an old or broken panel), we write nothing
   *      and return { conflict: true } with the fresh view.
   *   2. After writing, we read the property back. If re-processing replaced
   *      it at the same moment (its final write does not know about our
   *      decision), we apply the decision again on top of the newer value,
   *      as long as the signals are the same AND nobody else has decided in
   *      the meantime. If another agent's decision is there, it stays and we
   *      return a conflict. We never overwrite someone else's decision.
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
      const settings = await settingsFor();

      for (let attempt = 0; attempt < MAX_DECIDE_ATTEMPTS; attempt += 1) {
        const current = await read(requestJira, issueId);
        if (!current) throw panelError(ERROR.NO_PROPERTY);
        if (cleanSignals(current.signals).length === 0) throw panelError(ERROR.NOTHING_TO_DECIDE);

        if (attempt === 0) {
          // An earlier decision on this ticket gets its event if it is missing.
          await ensureDecisionEvent(issueId, current);
          if (typeof payload.revision !== 'string' || payload.revision !== revisionOf(current)) {
            return { ok: true, conflict: true, view: buildView(current, { settings }) };
          }
          seenSignals = signalsKey(current);
        } else if (signalsKey(current) !== seenSignals || DECIDED_STATUSES.includes(current.status)) {
          // Either the ticket was re-checked and found different signals, or
          // another agent decided after our write was replaced. (Our own
          // decision cannot be here: the read-back showed it was replaced.)
          // Let the agent look again; never overwrite another decision.
          return { ok: true, conflict: true, view: buildView(current, { settings }) };
        }

        // A Confirm or Dismiss on a ticket an agent marked as a support need
        // (issue #39) replaces that mark: the ticket is back in Priority Care
        // with this decision. The panel hides these buttons on a marked
        // ticket and shows "Move back to Priority Care" (round 4, N3), so
        // this only comes from a panel opened before the mark.
        const wasMarked = isMarkedSupport(current);
        const base = wasMarked ? withoutSupportMark(current, accountId, decidedAt, { decision: status }) : current;
        await writeProperty(requestJira, issueId, { ...base, status, decidedBy: accountId, decidedAt });

        const after = await read(requestJira, issueId);
        if (after && after.status === status && after.decidedBy === accountId && after.decidedAt === decidedAt) {
          // The audit log (issue #55). `decidedAt` is the same on every
          // attempt of this call, so the event is written once. On a marked
          // ticket (round 4, S3) the decision also undid the mark: a
          // "support-undone" event, and the decision's previous state is
          // "support".
          await audit(
            wasMarked
              ? [
                  supportEvent({ issueId, undo: true, previous: 'support', status, by: accountId, at: decidedAt }),
                  decisionEvent({ issueId, decision: status, previous: 'support', by: accountId, at: decidedAt }),
                ]
              : decisionEvent({ issueId, decision: status, previous: current.status, by: accountId, at: decidedAt })
          );
          return { ok: true, view: buildView(after, { settings }) };
        }
        if (!after) throw panelError(ERROR.NO_PROPERTY);
        if (DECIDED_STATUSES.includes(after.status)) {
          // Someone else decided at the same moment. Their decision stays.
          return { ok: true, conflict: true, view: buildView(after, { settings }) };
        }
        // Re-processing replaced our write; try again on the newer value.
      }
      throw panelError(ERROR.TRY_AGAIN);
    });

  /**
   * "Mark as support need" and its undo, "Move back to Priority Care"
   * (issue #39). Payload: { revision, undo?: true }. CareSignal never lowers
   * urgency automatically; this is the person who does. Modelled on
   * `decide`: every Jira call runs as the agent (`asUser()`), the revision
   * the agent saw must still be current, the write is read back and applied
   * again on a newer value only when nothing a person decided changed, and
   * `decidedBy`/`decidedAt` and `history` record who and when (see
   * markedAsSupport and withoutSupportMark). The Jira priority is never
   * changed: the panel tells the agent they can lower it themselves.
   * Refused with NOT_ALLOWED for a crisis or abuse ticket, a dismissed
   * ticket or one not in Priority Care (see canMarkSupport), and for an undo
   * on a ticket that is not marked.
   */
  const markSupport = (req) =>
    guarded('markSupport', logger, async () => {
      const issueId = issueOf(req);
      const payload = (req && req.payload) || {};
      const undo = payload.undo === true;
      const accountId = req && req.context && req.context.accountId;
      if (!accountId) throw panelError(ERROR.NOT_SIGNED_IN);

      const at = now().toISOString();
      const settings = await settingsFor();
      // What a person decided, as seen at the start: a change here on a
      // retry means someone else acted, and their decision stays.
      const decisionKey = (p) => JSON.stringify([p.status || null, p.decidedBy || null, p.decidedAt || null, isMarkedSupport(p)]);
      let seenSignals = null;
      let seenDecision = null;
      let seenComments = null;
      // The mark checks every comment, quiet ones too (round 4, B2). The
      // undo only puts the ticket back in Priority Care, so revisionOf is
      // enough for it too (the panel sends `supportRevision` for both).
      const expected = (p) => (undo ? [revisionOf(p), supportRevisionOf(p)] : [supportRevisionOf(p)]);

      for (let attempt = 0; attempt < MAX_DECIDE_ATTEMPTS; attempt += 1) {
        const current = await read(requestJira, issueId);
        if (!current) throw panelError(ERROR.NO_PROPERTY);
        if (cleanSignals(current.signals).length === 0) throw panelError(ERROR.NOTHING_TO_DECIDE);

        if (attempt === 0) {
          if (typeof payload.revision !== 'string' || !expected(current).includes(payload.revision)) {
            return { ok: true, conflict: true, view: buildView(current, { settings }) };
          }
          if (undo ? !isMarkedSupport(current) : !canMarkSupport(current)) throw panelError(ERROR.NOT_ALLOWED);
          seenSignals = signalsKey(current);
          seenDecision = decisionKey(current);
          seenComments = commentsKey(current);
        } else if (
          signalsKey(current) !== seenSignals ||
          decisionKey(current) !== seenDecision ||
          (!undo && commentsKey(current) !== seenComments)
        ) {
          return { ok: true, conflict: true, view: buildView(current, { settings }) };
        }

        await writeProperty(
          requestJira,
          issueId,
          undo ? withoutSupportMark(current, accountId, at) : markedAsSupport(current, accountId, at)
        );

        const ours = (p) => Boolean(p) && p.decidedBy === accountId && p.decidedAt === at && isMarkedSupport(p) === !undo;
        let after = await read(requestJira, issueId);
        if (!after) throw panelError(ERROR.NO_PROPERTY);
        if (ours(after)) {
          // Round 4 (S4): a comment run that read the property just before
          // our write can still write its copy just after our read-back.
          // Its read-to-write gap is one GET and one PUT, far shorter than
          // SETTLE_MS, so one more read after SETTLE_MS shows whether our
          // change stayed. If not, the next attempt applies it again on the
          // newer value, or returns a conflict when a comment, the signals
          // or a decision changed.
          await sleep(settleMs);
          after = await read(requestJira, issueId);
          if (!after) throw panelError(ERROR.NO_PROPERTY);
        }
        if (ours(after)) {
          // The audit log (issue #55), only after the write is confirmed.
          // `at` is the same on every attempt of this call, so the event
          // (its id is built from fixed fields) is written once.
          await audit(
            supportEvent({
              issueId,
              undo,
              previous: undo ? 'support' : DECIDED_STATUSES.includes(current.status) ? current.status : 'pending',
              status: undo ? after.status : 'support',
              by: accountId,
              at,
            })
          );
          return { ok: true, view: buildView(after, { settings }) };
        }
        if (decisionKey(after) !== seenDecision) {
          // Someone else decided at the same moment. Their decision stays.
          return { ok: true, conflict: true, view: buildView(after, { settings }) };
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
   *
   * Steps:
   *   1. As the user: read the property. If it exists, just show it.
   *   2. As the user: read the issue (proves they can see it; gives the
   *      project type and created date). A non-service-desk ticket or a
   *      brand-new ticket is not processed (see viewWithoutProperty).
   *   3. As the user: ask Jira if they have EDIT_ISSUES on this issue. If
   *      not, return no-permission and write nothing.
   *   4. As the app: read the property again, right before processing. If
   *      the trigger stored it in the meantime, show that instead.
   *   5. As the app: run processIssue, the same way the trigger does.
   *
   * Remaining risk: if the trigger runs at the very same moment (after its
   * own property read but before its first write), both runs can post an
   * internal note. Steps 2 and 4 make this unlikely: it needs the trigger to
   * be late by more than NEW_TICKET_WINDOW_MS (for example, Forge retrying it
   * after a Jira outage) and the agent to click Check at that same moment.
   * Issue properties have no lock or compare-and-set, so it cannot be ruled
   * out fully. The cost is a second internal note on the ticket.
   */
  const check = (req) =>
    guarded('check', logger, async () => {
      const issueId = issueOf(req);
      const settings = await settingsFor();
      const existing = await read(requestJira, issueId);
      if (existing) return { ok: true, view: buildView(existing, { settings }) };

      const info = await readIssueInfo(requestJira, issueId);
      const early = viewWithoutProperty(info, now());
      if (early.state !== STATE.NOT_CHECKED) return { ok: true, view: early };

      if (!(await canEditIssue(requestJira, issueId))) throw panelError(ERROR.NO_PERMISSION);

      // Steps 4 and 5 live in ../processing/checkTicket.js, shared with
      // "Check recent tickets" on the admin page (issue #56), so both check
      // a ticket the same way. The same settings as this call's view (issue
      // #37), so the run and what the panel shows agree.
      const result = await checkUncheckedTicket(issueId, { requestJira: appRequestJira, processIssue, logger, settings, audit });
      if (result.outcome === ALREADY_CHECKED) return { ok: true, view: buildView(result.property, { settings }) };
      if (result.outcome === 'skipped' && result.reason === 'not-service-desk') {
        return { ok: true, view: buildView(null, { state: STATE.NOT_SERVICE_DESK }) };
      }
      // Priority or note failures do not stop the panel: the property is
      // stored. Only a count goes back; the panel says some steps failed.
      const actionErrors = (result.errors || []).length;
      return { ok: true, view: buildView(result.property || null, { settings }), ...(actionErrors ? { actionErrors } : {}) };
    });

  return { getPanel, decide, markSupport, check };
};
