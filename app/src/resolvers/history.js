// Customer history for the CareSignal agent panel (issue #31).
//
// Vulnerable customers often raise several tickets, and each new agent starts
// from nothing. Ofgem's vulnerability guidance and the FCA's Consumer Duty
// both warn against making the customer explain their situation again ("tell
// us once"). This resolver lists the other tickets from the same reporter
// that CareSignal flagged, so the agent can see what the customer has
// already told us.
//
// Whose history it is: the reporter's, not necessarily the customer's.
//   - Only a `customer` (portal) reporter is looked up. An agent who raised
//     the ticket from the Jira "Create" button or forwarded an email, and an
//     integration user (both `atlassian` accounts), or an `app` account,
//     report tickets about many different people. Their history would put
//     other customers' health or crisis labels on this customer, so for them
//     there is no search at all. A customer with a full Atlassian account
//     loses the feature, which is the safer way to fail. This is stricter
//     than isCustomerSide in ../processing/processComment.js, which treats
//     the reporter as customer side whatever the account type: here that is
//     exactly the assumption we must not make.
//   - A `customer` account can still be shared (a debt advice charity, a
//     social worker, a household mailbox). We cannot tell that from Jira, so
//     when the search finds SHARED_HINT_AT or more flagged tickets the panel
//     adds a neutral note that they may be about different people, and the
//     wording always says "from this reporter", never "this customer".
//
// What it shows, and what it does not:
//   - Up to HISTORY_LIMIT tickets, newest first: the key (a link), the
//     created date, the category labels, the review status and a crisis
//     marker.
//   - Never any text from the other tickets: no quotes, no summary, no
//     description. We do not even ask Jira for the summary. The agent can
//     open a ticket to read it, and Jira's own permissions apply there.
//   - Dismissed tickets are left out. An agent looked at those signals and
//     decided they did not apply to this customer, so showing them again
//     would keep alive a label (often health or disability) that a person
//     already rejected. Showing them as "dismissed" would also nudge the
//     next agent to second-guess that decision on no new evidence.
//
// Who it runs as: the signed-in agent (`asUser()`), never the app. Jira's
// search only returns tickets the agent may browse, so the list can never
// show a ticket the agent could not open anyway.
//
// It is its own resolver, called by the panel after getPanel, rather than
// part of getPanel:
//   - getPanel is also used by the status context (../frontend/status.jsx),
//     which does not need history. Keeping the search out of it keeps that
//     small panel fast.
//   - If the search fails or is slow, the rest of the panel has already
//     rendered. A failure gives an empty section, never an error.
//
// Jira calls (two, both as the agent):
//   1. GET /rest/api/3/issue/{id}?fields=reporter
//      The reporter's accountId and this ticket's own id, as the agent.
//   2. POST /rest/api/3/search/jql (the enhanced search that replaced
//      /rest/api/3/search), body:
//        { jql, fields: ['created'], properties: ['caresignal'], maxResults }
//      Checked in the Jira Cloud REST API v3 OpenAPI spec (Nov 1, 2026):
//      `fields` defaults to `id` only, `properties` takes up to 5 issue
//      property keys and returns them as `issues[].properties.<key>`, and
//      the scope is read:jira-work, which the app already has.
//      POST keeps the JQL in the JSON body, so it never has to be escaped
//      for the URL (the path is a fixed string, wrapped by assumeTrustedRoute
//      in ./index.js). Only JQL quoting is needed; see jqlString.
//
// The JQL uses the search aliases from the `jira:entityProperty` module in
// manifest.yml (caresignalFlagged, caresignalStatus). The index stores
// booleans as the strings "true"/"false", so they are quoted.
//
// This module does not import @forge/api; ./index.js passes the requester in,
// so tests can use a fake Jira.

import { buildView, issueIdFrom, isConsentError } from './panel.js';
import { PROPERTY_KEY, errorSummary } from '../processing/processIssue.js';
import { MODERATED_LABEL, MODERATED_REASON, isModerationOnly } from '../shared/status.js';
import { DEFAULT_SETTINGS, FALLBACK_SETTINGS } from '../shared/settings.js';

// How many earlier tickets the panel shows.
export const HISTORY_LIMIT = 5;

// How many we ask Jira for. A little more than HISTORY_LIMIT, because the
// search index can lag behind a property write: a ticket dismissed a moment
// ago may still match the JQL, and is then dropped in code (see below).
export const SEARCH_MAX_RESULTS = 10;

export const SEARCH_PATH = '/rest/api/3/search/jql';

// From this many flagged tickets in the result set (after filtering, before
// the HISTORY_LIMIT cut), the panel adds the shared-account note.
export const SHARED_HINT_AT = 5;

const GET_JSON = { method: 'GET', headers: { Accept: 'application/json' } };

// An empty history. `unavailable` is true when we could not look (no
// reporter, or the search failed); the panel shows nothing in both cases.
const empty = (unavailable = false) => ({
  items: [],
  seenBefore: false,
  more: false,
  shared: false,
  ...(unavailable ? { unavailable } : {}),
});

// Atlassian accountIds only use these characters (for example
// "712020:3f2a1b4c-..." or "557058:..."). Anything else is not an accountId
// we expect, so the search is skipped rather than relying on JQL escapes.
export const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

/**
 * Is this reporter a portal customer, whose other tickets are about the same
 * person (as far as Jira can tell)? Only `accountType === 'customer'`; agents
 * and integration users (`atlassian`) and apps (`app`) are never looked up.
 */
export const isCustomerReporter = (reporter) =>
  Boolean(reporter) && reporter.accountType === 'customer' && typeof reporter.accountId === 'string' && reporter.accountId !== '';

// Control characters (newlines, tabs, NUL and so on) have no place in an
// accountId, and JQL has no documented escape for most of them.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * A JQL string literal: the value in double quotes, with every backslash and
 * double quote escaped. Quoting is needed because Atlassian accountIds can
 * contain a colon (for example "712020:3f2a..."), which JQL would otherwise
 * read as syntax. Returns null for a value that cannot be quoted safely (not
 * a string, empty, or with control characters), so the caller skips the
 * search instead of building a broken or widened query.
 */
export const jqlString = (value) => {
  if (typeof value !== 'string' || value === '' || CONTROL_CHARS.test(value)) return null;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
};

// A Jira issue id is a positive whole number.
const ISSUE_ID = /^\d+$/;

/**
 * The JQL for earlier flagged tickets from the same reporter, newest first,
 * without the current ticket. Dismissed tickets are left out here, and again
 * in code in case the index is behind. Returns null if either value is not
 * safe to use.
 */
export const historyJql = (reporterAccountId, currentIssueId) => {
  if (typeof reporterAccountId !== 'string' || !ACCOUNT_ID.test(reporterAccountId)) return null;
  const reporter = jqlString(reporterAccountId);
  const current = String(currentIssueId ?? '');
  if (!reporter || !ISSUE_ID.test(current)) return null;
  return (
    `reporter = ${reporter} AND caresignalFlagged = "true" AND caresignalStatus != "dismissed" ` +
    `AND issue != ${current} ORDER BY created DESC`
  );
};

// A Jira issue key, such as "SUP-123". Only keys of this shape become links,
// so a link always points at /browse/<key> on this site.
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/**
 * One search result turned into a history item, or null to leave it out.
 * Only labels and the status are kept: never evidence, quotes or the summary.
 * The property is read through buildView (./panel.js), so a crisis, a
 * blocked AI check and the status mean exactly what they mean in the panel.
 */
export const historyItem = (issue) => {
  if (!issue || typeof issue !== 'object') return null;
  const key = typeof issue.key === 'string' && ISSUE_KEY.test(issue.key) ? issue.key : null;
  if (!key) return null;
  const property = issue.properties && issue.properties[PROPERTY_KEY];
  if (!property || typeof property !== 'object') return null;
  const view = buildView(property);
  // Only tickets that still have signals: a ticket re-checked as clear, or
  // one an agent dismissed, is left out.
  if (view.state !== 'signals' || view.status === 'dismissed') return null;
  const labels = [];
  for (const signal of view.signals) {
    // A blocked AI check on its own is not a finding about the customer, so
    // it is shown as "AI check blocked", never as a category name.
    const label = isModerationOnly(signal) ? MODERATED_LABEL : signal.label;
    if (label && !labels.includes(label)) labels.push(label);
  }
  const created = issue.fields && typeof issue.fields.created === 'string' ? issue.fields.created : null;
  return {
    key,
    created,
    labels,
    status: view.status,
    // 'support' when an agent marked the ticket as a support need (issue
    // #39), so the panel shows "Support need", not "Confirmed". Absent
    // otherwise, so older items keep their exact shape.
    ...(view.outcome === 'support' ? { outcome: 'support' } : {}),
    // A real crisis only. A crisis that is only a blocked AI check already
    // shows as the "AI check blocked" label.
    crisis: Boolean(view.crisis) && view.crisisReason !== MODERATED_REASON,
  };
};

/**
 * Turn the search response body into the history the panel shows: up to
 * HISTORY_LIMIT items, newest first (the JQL already sorts them), the current
 * ticket never included. `seenBefore` is true when any earlier ticket has
 * confirmed signals, including one an agent marked as a support need (that
 * is an agent affirming a real, lasting need, which is what "tell us once"
 * is for); `more` when there were more than HISTORY_LIMIT (or
 * Jira has more pages). `shared` when SHARED_HINT_AT or more flagged tickets
 * came back, so the panel can say they may be about different people.
 *
 * If every result is filtered out (the index lags behind dismissals) while
 * Jira has more pages, the items are empty and `more` is true. The panel
 * still hides the section: hiding is the harmless failure, and a second
 * search is not worth it.
 */
export const historyFrom = (body, currentIssueId) => {
  const issues = body && Array.isArray(body.issues) ? body.issues : [];
  const items = issues
    .filter((issue) => issue && String(issue.id) !== String(currentIssueId))
    .map(historyItem)
    .filter(Boolean);
  return {
    items: items.slice(0, HISTORY_LIMIT),
    seenBefore: items.some((item) => item.status === 'confirmed'),
    more: items.length > HISTORY_LIMIT || Boolean(body && body.isLast === false),
    shared: items.length >= SHARED_HINT_AT,
  };
};

const httpError = (what, status) => Object.assign(new Error(`${what} failed with HTTP ${status}`), { status });

// The reporter (accountId and accountType) and the ticket's own id, read as
// the agent. The same call already returns accountType, so the customer
// check costs nothing extra.
const readReporter = async (requestJira, issueId) => {
  const response = await requestJira(`/rest/api/3/issue/${encodeURIComponent(issueId)}?fields=reporter`, GET_JSON);
  if (!response.ok) throw httpError('Reading reporter', response.status);
  const body = (await response.json()) || {};
  const reporter = body.fields && body.fields.reporter;
  return {
    id: body.id != null ? String(body.id) : null,
    reporter: reporter && typeof reporter === 'object' ? reporter : null,
  };
};

/**
 * Build the getHistory resolver. It resolves to { ok: true, history } with
 * history = { items, seenBefore, more, shared, unavailable? }. Any failure (no
 * permission, Jira busy, a bad response) gives an empty history, so the panel
 * still renders; only the consent error is rethrown, so Forge can show
 * "Allow access" (see the top of ./panel.js).
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the USER.
 * @param {object} [deps.logger]
 * @param {Function} [deps.loadSettings]  Returns the CareSignal settings
 *   (issue #37). With "Show customer history" off, the resolver answers with
 *   an empty history (`off: true`) and makes no Jira call at all, and the
 *   panel shows no section. DEFAULT_SETTINGS by default.
 */
export const createHistoryResolver = ({ requestJira, logger = console, loadSettings = async () => DEFAULT_SETTINGS } = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createHistoryResolver needs requestJira');

  return async (req) => {
    try {
      // Always the ticket from the Forge context, never from the payload.
      // Turned off on the settings page (issue #37): no search at all. A
      // settings read that fails counts as OFF (FALLBACK_SETTINGS): an admin
      // may have turned the history off for data protection (PR #43 review,
      // item 4). The failure is logged like in the panel and the triggers
      // (item 13), without any value.
      let settings;
      try {
        settings = (await loadSettings()) || DEFAULT_SETTINGS;
      } catch {
        logger.error('CareSignal history: reading settings failed; customer history off');
        settings = FALLBACK_SETTINGS;
      }
      if (settings.showHistory === false) return { ok: true, history: { ...empty(), off: true } };

      const issueId = issueIdFrom(req && req.context);
      if (!issueId) return { ok: true, history: empty(true) };

      const { id, reporter } = await readReporter(requestJira, issueId);
      const currentId = id || issueId;
      // No reporter (an anonymous or deleted user), or a reporter who is not
      // a portal customer (an agent, an integration user, an app): their
      // other tickets may be about other people, so no search at all.
      if (!isCustomerReporter(reporter)) return { ok: true, history: empty() };
      // An accountId outside the allow-list: skip the search, never widen it.
      const jql = historyJql(reporter.accountId, currentId);
      if (!jql) return { ok: true, history: empty(true) };

      const response = await requestJira(SEARCH_PATH, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jql,
          fields: ['created'],
          properties: [PROPERTY_KEY],
          maxResults: SEARCH_MAX_RESULTS,
        }),
      });
      if (!response.ok) throw httpError('Searching customer history', response.status);
      const body = await response.json();
      return { ok: true, history: historyFrom(body, currentId) };
    } catch (error) {
      if (isConsentError(error)) throw error;
      // A 4xx is routine here (an agent who cannot see a ticket, a reporter
      // Jira will not show), so it is not logged on every panel load. Only
      // 5xx and unexpected errors are. Only the HTTP status or our code,
      // never ticket content or the JQL (it contains the accountId).
      const status = error && Number(error.status);
      if (!(status >= 400 && status < 500)) {
        logger.error(`CareSignal panel: getHistory failed: ${errorSummary(error)}`);
      }
      return { ok: true, history: empty(true) };
    }
  };
};
