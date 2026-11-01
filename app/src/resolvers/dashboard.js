// CareSignal overview for team leads (jira:dashboardGadget, issue #33).
//
// Team leads and vulnerability champions need to see how the team treats
// customers in vulnerable situations as a whole, not one ticket at a time.
// Ofgem and the FCA (Consumer Duty outcomes monitoring) both expect firms to
// monitor this. This resolver works out a handful of figures for one period
// (the last 7, 30 or 90 days) and, optionally, one project:
//
//   - tickets flagged, escalated (medium/high confidence) and crisis;
//   - flagged tickets per category (the six CareSignal categories);
//   - review status: pending, confirmed, dismissed, and the dismiss rate
//     (dismissed / decided), a quality signal for the detector;
//   - "waiting for review": pending escalated tickets, with the oldest one's
//     key and created date, so a lead can act on it. These two use their own,
//     wider bound (tickets created in the last WAITING_DAYS days, not the
//     period), because the oldest backlog is exactly what a lead must see: a
//     ticket created 45 days ago and still pending (or escalated yesterday by
//     a customer comment, #27) must not drop out of a 30-day view (PR #34
//     review, item 1);
//   - the median time from ticket created to the agent's decision, for
//     decided tickets (from `decidedAt` in the property, capped sample).
//     This is a separate resolver, getDashboardMedian, which the gadget calls
//     after the counts have rendered, so the slower paged search never holds
//     up the rest (PR #34 review, item 4).
//
// What it never returns: quotes, summaries, customer names or any other
// ticket text. Only counts, ticket keys and dates. The property (which holds
// evidence quotes) is read for the median only, inside this function, and
// only `decidedAt` is used from it.
//
// Who it runs as: the signed-in user (`asUser()`), never the app. Jira's
// search only counts tickets the user may browse, so a lead never learns
// anything about a project they cannot see.
//
// Jira calls (all as the user, all with read:jira-work, which the app
// already has, so this adds no scope). Checked in the Jira Cloud REST API v3
// OpenAPI spec (Nov 1, 2026):
//   1. POST /rest/api/3/search/approximate-count, body { jql }, response
//      { count }. "Provide an estimated count of the issues that match the
//      JQL. Recent updates might not be immediately visible." The JQL must be
//      bounded; ours always has `created >= -Nd`, which bounds it. One call
//      per figure (13 in all), run in parallel. A count is an estimate, and
//      the index can lag a few seconds behind a property write, which is
//      fine for an overview. The gadget says the figures are approximate.
//   2. POST /rest/api/3/search/jql (the enhanced search), for the oldest
//      waiting ticket (maxResults 1, fields ['created']) and, in
//      getDashboardMedian, for the median (fields ['created'], properties
//      ['caresignal'], pages of DECISION_PAGE_SIZE, at most DECISION_CAP
//      tickets).
//   3. GET /rest/api/3/project/{key}, only when a project key is set, once,
//      before the counts (issue #35): 404 (or 403) means the project does
//      not exist or the user cannot browse it. Same scope, read:jira-work.
// POST keeps the JQL in the JSON body, so it never has to be escaped for the
// URL. Only JQL quoting is needed (jqlString in ./history.js).
//
// The JQL uses the search aliases from the `jira:entityProperty` module in
// manifest.yml. The index stores booleans as the strings "true"/"false", so
// they are quoted. `caresignalCategory` indexes the `categories` array: Jira
// indexes every element of an array path, so `caresignalCategory = "medical"`
// matches a ticket whose categories include "medical". The string type only
// supports `=` and `!=`, so a choice of statuses is written with OR, not IN.
// A ticket with signals in two categories counts once in each. A blocked AI
// check is stored as a medical crisis signal (MODERATION_SIGNAL in
// ../detection/index.js), so it counts under medical and under crisis; the
// index cannot tell it apart, and the agent's review settles it.
//
// Which projects: only service desk tickets ever get the `caresignal`
// property (processIssue skips the rest), so with no project key the
// figures cover every service desk project the user can see. With a key,
// `project = "KEY"` is added.
//
// Fail safe: every figure is fetched on its own. A figure whose query fails
// is null (the gadget shows "—"), and the rest still render. Exceptions:
//   - with a project key set, the project lookup (call 3) answers 404 or
//     403: the resolver returns { code: 'unknown-project' } without running
//     any count. This is the main check, because approximate-count answers
//     200 with a count of 0 for a project that does not exist (found live,
//     issue #35). If the lookup itself fails, the counts run anyway;
//   - with a project key set, when EVERY count fails with HTTP 400, the key
//     is almost certainly a project that does not exist or that the user
//     cannot browse (Jira answers "The value 'X' does not exist for the field
//     'project'"). The resolver then returns { code: 'unknown-project' } so
//     the gadget can say so, instead of a silent wall of "—" (review item 2);
//   - a 429 (rate limited, for example several leads opening the same
//     dashboard at 09:00) is retried once, after Retry-After but never longer
//     than MAX_RETRY_WAIT_MS, so the resolver stays well inside the Forge
//     function time limit (25 s). The 13 counts run in parallel, so their
//     waits overlap. A 429 is logged, like a 5xx (review item 3).
//
// Settings (issue #37): no setting changes these figures. They count what
// detection stored on each ticket (flagged, escalated, crisis, category,
// review status), which is the same for every preset and every on/off
// setting; the settings change only wording and whether CareSignal acts on
// a ticket (priority, note), comments and history. So the gadget does not
// read them.
//
// The CareSignal Insights Rovo agent (issue #42, ../rovo/insights.js) reuses
// this module's JQL builders, createDashboardQueries and the getDashboard
// resolver, so the agent and the gadget always give the same figures.
//
// This module does not import @forge/api; ./index.js passes the requester in,
// so tests can use a fake Jira.

import { jqlString, SEARCH_PATH } from './history.js';
import { isConsentError } from './panel.js';
import { PROPERTY_KEY, errorSummary, isTransientStatus, retryAfterSeconds } from '../processing/processIssue.js';
import { CATEGORIES } from '../detection/rules.js';
import {
  PERIODS,
  DEFAULT_PERIOD,
  WAITING_DAYS,
  PROJECT_KEY,
  cleanProjectKey,
  cleanPeriod,
} from '../shared/dashboard.js';

// Re-exported so tests and callers can import everything from here.
export { PERIODS, DEFAULT_PERIOD, WAITING_DAYS, PROJECT_KEY, cleanProjectKey, cleanPeriod };

export const COUNT_PATH = '/rest/api/3/search/approximate-count';

/**
 * The path that looks up one project: GET /rest/api/3/project/{key}. Only a
 * key that passes PROJECT_KEY (an uppercase letter, then letters, digits or
 * _) is ever put in the URL, and it is URI-encoded anyway; anything else
 * gives null and nothing is requested.
 */
export const projectPath = (projectKey) =>
  typeof projectKey === 'string' && PROJECT_KEY.test(projectKey)
    ? `/rest/api/3/project/${encodeURIComponent(projectKey)}`
    : null;

// The median is worked out from at most this many decided tickets (the most
// recently created first), fetched in pages of this size. Each result
// carries the whole `caresignal` property (Jira cannot return one field of
// it), so the cap is kept low (PR #34 review, item 4).
export const DECISION_CAP = 200;
export const DECISION_PAGE_SIZE = 100;

// A 429 is retried once, after Retry-After, but never waiting longer than
// this (ms). With no Retry-After header, DEFAULT_RETRY_WAIT_MS is used.
export const MAX_RETRY_WAIT_MS = 2000;
export const DEFAULT_RETRY_WAIT_MS = 1000;

// The six categories, in the order the detector uses.
export const CATEGORY_KEYS = Object.keys(CATEGORIES);

/**
 * The gadget configuration as the resolver uses it: { projectKey, days }.
 * projectKey is '' for all projects, or null when the stored key is not
 * valid (the gadget then asks the user to fix it, and nothing is searched).
 */
export const cleanConfig = (config) => {
  const raw = config && typeof config === 'object' ? config : {};
  return { projectKey: cleanProjectKey(raw.projectKey), days: cleanPeriod(raw.days) };
};

/**
 * The JQL that every figure starts from: the period, and the project if one
 * is set. `created >= -30d` is a Jira relative date ("30 days ago"). Returns
 * null when the config is not valid, so the caller searches nothing.
 */
export const scopeJql = ({ projectKey, days } = {}) => {
  if (!PERIODS.includes(days)) return null;
  return boundedScope(projectKey, days);
};

// The project (if any) and `created >= -Nd`, or null for a bad key.
const boundedScope = (projectKey, days) => {
  const period = `created >= -${days}d`;
  if (projectKey === '' || projectKey === undefined) return period;
  if (typeof projectKey !== 'string' || !PROJECT_KEY.test(projectKey)) return null;
  return `project = ${jqlString(projectKey)} AND ${period}`;
};

/**
 * The scope for "waiting for review": the same project rule, but tickets
 * created in the last WAITING_DAYS days, whatever the period. Still null for
 * a config that is not valid, so a bad period or key searches nothing.
 */
export const waitingScopeJql = ({ projectKey, days } = {}) => {
  if (!PERIODS.includes(days)) return null;
  return boundedScope(projectKey, WAITING_DAYS);
};

const FLAGGED = 'caresignalFlagged = "true"';
// The one place that says what "escalated" means in JQL. The gadget, the
// Rovo actions and the compliance report (issue #46) all count it from
// here, so a later switch (for example to an `outcome` field, issue #39)
// is one change.
const ESCALATED = 'caresignalEscalated = "true"';
// Escalated by CareSignal, including tickets an agent later marked as a
// support need (PR #52 review round 4, S2). Marking takes a ticket out of
// the Priority Care queue (`escalated` becomes "false"), but CareSignal did
// escalate it, so every escalated count and the escalated first-response
// figures keep it: a mark can never make those figures look better. Only a
// ticket in Priority Care can be marked, so outcome "support" means it was
// escalated. The queue itself ("waiting for review") still uses ESCALATED.
const ESCALATED_EVER = `(${ESCALATED} OR caresignalOutcome = "support")`;
const CRISIS = 'caresignalCrisis = "true"';
// A support need (issue #39): recorded, not escalated. Only a mark an agent
// made (`supportMarked`, round 4 N4), so a property from an earlier build
// with outcome "support" and no mark is not counted.
const SUPPORT = 'caresignalOutcome = "support" AND caresignalSupportMarked = "true"';
const status = (value) => `caresignalStatus = "${value}"`;
// One category. Only ever called with one of CATEGORY_KEYS, never with
// text from the user.
const inCategory = (category) => `caresignalCategory = "${category}"`;

/**
 * The JQL clauses above, for the compliance report (issue #46,
 * ../report/source.js), which adds them to its own date scope. `status`
 * and `inCategory` must only be given our own values (a status name, one
 * of CATEGORY_KEYS), never user text.
 */
export const CLAUSES = Object.freeze({ FLAGGED, ESCALATED, ESCALATED_EVER, CRISIS, SUPPORT, status, inCategory });

/**
 * The per-period figures for one scope (the period and project, as JQL),
 * by name: flagged, escalated, crisis, pending, confirmed, dismissed and
 * one `category:<key>` per category. Shared by countQueries (the gadget,
 * the Rovo actions) and the compliance report, so they always count the
 * same way.
 */
export const periodQueries = (scope) => ({
  flagged: `${scope} AND ${FLAGGED}`,
  escalated: `${scope} AND ${ESCALATED_EVER}`,
  // ANDed with FLAGGED like every other figure. Crisis implies flagged
  // today, but this keeps all counts on the same rule (review item 9).
  crisis: `${scope} AND ${FLAGGED} AND ${CRISIS}`,
  pending: `${scope} AND ${FLAGGED} AND ${status('pending')}`,
  confirmed: `${scope} AND ${FLAGGED} AND ${status('confirmed')}`,
  dismissed: `${scope} AND ${FLAGGED} AND ${status('dismissed')}`,
  ...Object.fromEntries(CATEGORY_KEYS.map((category) => [`category:${category}`, `${scope} AND ${FLAGGED} AND ${inCategory(category)}`])),
});

/**
 * The JQL for every count, by name. Returns null when the config is not
 * valid. Category names come from CATEGORY_KEYS, never from the user.
 */
export const countQueries = (config) => {
  const scope = scopeJql(config);
  const wide = waitingScopeJql(config);
  if (!scope || !wide) return null;
  const { flagged, escalated, crisis, pending, confirmed, dismissed, ...categories } = periodQueries(scope);
  return {
    flagged,
    escalated,
    crisis,
    pending,
    confirmed,
    dismissed,
    // Support needs (issue #39): marked by an agent. The aliases are
    // caresignalOutcome and caresignalSupportMarked from the
    // jira:entityProperty module. A ticket stored before #39 has no
    // `outcome`, so it never counts here; none of those were support needs.
    support: `${scope} AND ${FLAGGED} AND ${SUPPORT}`,
    // The wide bound, not the period (see WAITING_DAYS).
    waiting: `${wide} AND ${ESCALATED} AND ${status('pending')}`,
    ...categories,
  };
};

/**
 * The oldest pending escalated ticket, within the wide waiting bound (see
 * WAITING_DAYS): one result, oldest first.
 */
export const oldestWaitingJql = (config) => {
  const scope = waitingScopeJql(config);
  return scope ? `${scope} AND ${ESCALATED} AND ${status('pending')} ORDER BY created ASC` : null;
};

/**
 * Decided tickets in the scope, newest first (for the median). With a
 * category (the Rovo get-category-stats action, issue #42), only tickets in
 * that category, the same clause as its count; a category that is not one
 * of CATEGORY_KEYS gives null, so nothing is searched. Without one, the
 * gadget's JQL, unchanged.
 */
export const decidedJql = (config, category) => {
  const scope = scopeJql(config);
  if (!scope) return null;
  let filter = FLAGGED;
  if (category !== undefined) {
    if (!CATEGORY_KEYS.includes(category)) return null;
    filter = `${FLAGGED} AND ${inCategory(category)}`;
  }
  return `${scope} AND ${filter} AND (${status('confirmed')} OR ${status('dismissed')}) ORDER BY created DESC`;
};

/** The count from an approximate-count body, or null if it has none. */
export const countFrom = (body) => {
  const count = body && body.count;
  return Number.isInteger(count) && count >= 0 ? count : null;
};

// A Jira issue key, such as "SUP-123". Only keys of this shape are returned,
// because the gadget turns them into /browse/<key> links.
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** { key, created } of the first issue in a search body, or null. */
export const oldestFrom = (body) => {
  const issue = body && Array.isArray(body.issues) ? body.issues[0] : null;
  if (!issue || typeof issue.key !== 'string' || !ISSUE_KEY.test(issue.key)) return null;
  const created = issue.fields && typeof issue.fields.created === 'string' ? issue.fields.created : null;
  return { key: issue.key, created };
};

const timeOf = (iso) => {
  if (typeof iso !== 'string') return NaN;
  return new Date(iso).getTime();
};

/**
 * Decision times (ms from created to decidedAt) for the decided tickets in
 * a list of search results. Tickets without a usable created date or
 * decidedAt, or with a decision before creation, are skipped. Only
 * `decidedAt` and the status are read from the property.
 */
export const decisionTimes = (issues) => {
  const times = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    const property = issue && issue.properties && issue.properties[PROPERTY_KEY];
    if (!property || (property.status !== 'confirmed' && property.status !== 'dismissed')) continue;
    const created = timeOf(issue.fields && issue.fields.created);
    const decided = timeOf(property.decidedAt);
    if (Number.isNaN(created) || Number.isNaN(decided) || decided < created) continue;
    times.push(decided - created);
  }
  return times;
};

/** The median of a list of numbers, or null for an empty list. */
export const median = (values) => {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const httpError = (what, statusCode) =>
  Object.assign(new Error(`${what} failed with HTTP ${statusCode}`), { status: statusCode });

const POST_JSON = (body) => ({
  method: 'POST',
  headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How long to wait before retrying a 429: Retry-After (seconds or a date),
 * or DEFAULT_RETRY_WAIT_MS without one, and never more than
 * MAX_RETRY_WAIT_MS, so the resolver stays inside its time limit.
 */
export const retryWaitMs = (response, nowMs = Date.now()) => {
  const seconds = retryAfterSeconds(response, nowMs);
  const wanted = seconds === undefined ? DEFAULT_RETRY_WAIT_MS : seconds * 1000;
  return Math.min(wanted, MAX_RETRY_WAIT_MS);
};

// The Jira calls and error handling that the gadget's resolvers and the Rovo
// actions (../rovo/insights.js) share. `source` names the caller in the logs
// ("dashboard" or "Rovo").
// Thrown when a 429 retry is skipped because its wait would cross the
// caller's deadline (the compliance report, issue #46). Tagged so the report
// can count the figure as timed out rather than failed.
export const DEADLINE_CODE = 'caresignal-deadline';
export const isDeadlineError = (error) => Boolean(error) && error.code === DEADLINE_CODE;
const deadlineError = (name) =>
  Object.assign(new Error(`${name} skipped its 429 retry: the report reached its time limit`), { code: DEADLINE_CODE });

const dashboardJira = ({ requestJira, logger, sleep, source, retryAllowed = () => true }) => {
  // Log a failed figure without the JQL (it holds the project key) or any
  // ticket content. A routine 4xx (for example a project the user cannot
  // see, which Jira reports as a JQL error) is not logged; a 429, a 5xx and
  // unexpected errors are (isTransientStatus).
  const fail = (name, error) => {
    if (isConsentError(error)) throw error;
    const statusCode = error && Number(error.status);
    if (!(statusCode >= 400 && statusCode < 500) || isTransientStatus(statusCode)) {
      logger.error(`CareSignal ${source}: ${name} failed: ${errorSummary(error)}`);
    }
    return null;
  };

  // One request, retried once on a 429 after a short, capped wait (review
  // item 3). The retry is logged with the figure's name and the wait only.
  // `retryAllowed(waitMs)` false (the report's deadline would pass during
  // the wait) skips the retry and throws a deadline error instead.
  const request = async (name, path, init) => {
    const response = await requestJira(path, init);
    if (!response || response.status !== 429) return response;
    const waitMs = retryWaitMs(response);
    if (!retryAllowed(waitMs)) throw deadlineError(name);
    logger.error(`CareSignal ${source}: ${name} rate limited (HTTP 429), retrying once in ${waitMs} ms`);
    await sleep(waitMs);
    return requestJira(path, init);
  };

  const post = (name, path, body) => request(name, path, POST_JSON(body));
  const get = (name, path) => request(name, path, { method: 'GET', headers: { Accept: 'application/json' } });

  const search = async (name, body) => {
    const response = await post(name, SEARCH_PATH, body);
    if (!response.ok) throw httpError('Searching', response.status);
    return (await response.json()) || {};
  };

  // Pages through a search (the enhanced search's nextPageToken) until `cap`
  // issues, in pages of at most `pageSize`. Resolves to { issues, capped }:
  // `capped` is true when Jira had more than `cap`, so a cap is never silent.
  // A failed page throws; the caller decides what that figure shows.
  //
  // `stop()` (the compliance report's deadline) is checked before every
  // page. Once it is true, or a page's 429 retry was skipped for the
  // deadline, paging ends with what was read so far and the result also has
  // `timedOut: true` (and `capped: true`: there may be more).
  const searchPages = async (name, body, { cap, pageSize, stop = () => false }) => {
    const issues = [];
    let nextPageToken;
    let more = true;
    while (more && issues.length < cap) {
      if (stop()) return { issues: issues.slice(0, cap), capped: true, timedOut: true };
      let page;
      try {
        page = await search(name, {
          ...body,
          maxResults: Math.min(pageSize, cap - issues.length),
          ...(nextPageToken ? { nextPageToken } : {}),
        });
      } catch (error) {
        if (isDeadlineError(error)) return { issues: issues.slice(0, cap), capped: true, timedOut: true };
        throw error;
      }
      const found = Array.isArray(page.issues) ? page.issues : [];
      issues.push(...found);
      nextPageToken = typeof page.nextPageToken === 'string' ? page.nextPageToken : null;
      more = Boolean(nextPageToken) && page.isLast !== true && found.length > 0;
    }
    return { issues: issues.slice(0, cap), capped: more };
  };

  return { fail, post, get, search, searchPages };
};

const checkDeps = (name, requestJira) => {
  if (typeof requestJira !== 'function') throw new TypeError(`${name} needs requestJira`);
};

/**
 * The figure-by-figure queries, shared by the gadget's resolvers below and
 * the Rovo actions (issue #42, ../rovo/insights.js), so both always ask Jira
 * the same thing. Every function runs one figure's request(s) through
 * `requestJira` (as the user) and gives null when that figure failed; only
 * the consent error is thrown.
 *
 *   count(name, jql)            { count, status }: the approximate count,
 *                               and the HTTP status of a failed call (or
 *                               null);
 *   projectFound(projectKey)    true, false (404/403: unknown to this user)
 *                               or null (the lookup itself failed);
 *   oldest(config)              { key, created } of the oldest pending
 *                               escalated ticket, or null;
 *   decision(config, category)  { medianMs, sample, capped } for decided
 *                               tickets (in one category, if one is given),
 *                               or null.
 *   get(name, path)             a GET, retried once on a 429 (throws
 *                               nothing itself; check `response.ok`);
 *   searchPages(name, body, { cap, pageSize, stop })
 *                               { issues, capped, timedOut? }; throws on
 *                               failure;
 *   fail(name, error)           logs a failure and gives null.
 *
 * The compliance report (issue #46) uses the last three.
 *
 * @param {object} deps  Same as createDashboardResolver, plus
 * @param {Function} [deps.retryAllowed]  (waitMs) => boolean: false skips a
 *   429 retry and throws a deadline error (isDeadlineError). Always true by
 *   default; the compliance report passes its deadline.
 */
export const createDashboardQueries = ({
  requestJira,
  logger = console,
  sleep = defaultSleep,
  source = 'dashboard',
  retryAllowed,
} = {}) => {
  checkDeps('createDashboardQueries', requestJira);
  const { fail, post, get, search, searchPages } = dashboardJira({ requestJira, logger, sleep, source, retryAllowed });

  // Resolves to { count, status }: status is the HTTP status of a failed
  // call (or null), so the caller can spot "every count was a 400".
  const count = async (name, jql) => {
    try {
      const response = await post(name, COUNT_PATH, { jql });
      if (!response.ok) throw httpError('Counting', response.status);
      return { count: countFrom(await response.json()), status: null };
    } catch (error) {
      return { count: fail(name, error), status: Number(error && error.status) || null };
    }
  };

  // Does the project exist for this user? (issue #35, item 2.) Jira's
  // approximate-count answers 200 with { count: 0 } for a project key that
  // does not exist, so the "every count a 400" rule below never saw it and
  // the gadget showed a wall of zeros. One GET /rest/api/3/project/{key}, as
  // the user, settles it. Per the Jira Cloud REST API v3 OpenAPI spec (Nov 1,
  // 2026) it needs read:jira-work (which the app has), the user needs Browse
  // projects for the project, and it returns "404 if the project is not
  // found or the user does not have permission to view it". A 403 is treated
  // the same, to be safe.
  //
  // Resolves to false (unknown to this user), true (found), or null when
  // the lookup itself failed (a 5xx, a second 429, a network error): then
  // the counts still run, and the old "every count a 400" rule still
  // applies. Only the consent error is thrown.
  const projectFound = async (projectKey) => {
    const path = projectPath(projectKey);
    if (!path) return false;
    try {
      const response = await get('project lookup', path);
      if (response.ok) return true;
      if (response.status === 404 || response.status === 403) return false;
      throw httpError('Looking up the project', response.status);
    } catch (error) {
      return fail('project lookup', error);
    }
  };

  const oldest = async (config) => {
    try {
      return oldestFrom(
        await search('oldest waiting', { jql: oldestWaitingJql(config), fields: ['created'], maxResults: 1 })
      );
    } catch (error) {
      return fail('oldest waiting', error);
    }
  };

  // Pages through decided tickets until DECISION_CAP, then takes the median.
  // A category that is not one of CATEGORY_KEYS searches nothing (null).
  const decision = async (config, category) => {
    const jql = decidedJql(config, category);
    if (!jql) return null;
    try {
      const { issues, capped } = await searchPages(
        'decision time',
        { jql, fields: ['created'], properties: [PROPERTY_KEY] },
        { cap: DECISION_CAP, pageSize: DECISION_PAGE_SIZE }
      );
      const times = decisionTimes(issues);
      return { medianMs: median(times), sample: times.length, capped };
    } catch (error) {
      return fail('decision time', error);
    }
  };

  // `get` and `searchPages` are for the compliance report (issue #46,
  // ../report/source.js), so it shares the 429 retry, the paging and the
  // error logging instead of copying them. Both throw on failure; `fail`
  // turns an error into null (and rethrows the consent error).
  return { count, projectFound, oldest, decision, get, searchPages, fail };
};

/**
 * Build the getDashboard resolver. The payload is the gadget configuration
 * ({ projectKey, days }); it is cleaned and validated here, never trusted.
 *
 * Resolves to { ok: true, config, overview } where overview is
 *   { flagged, escalated, support, crisis, pending, confirmed, dismissed,
 *     categories: [{ key, label, count }, ...] (the six, in order),
 *     waiting: { count, oldest: { key, created } | null, days } }
 * and every number is null when its query failed. `waiting.days` is
 * WAITING_DAYS, the wide bound the waiting figures use. The median is not
 * here: see createDashboardMedianResolver.
 *
 * Errors, as { ok: false, error: { code }, config }:
 *   'bad-project'      the key is not a valid project key (Jira not called);
 *   'unknown-project'  a key is set and GET /rest/api/3/project/{key}
 *                      answered 404 or 403 (no count is run), or every
 *                      count failed with HTTP 400: the project does not
 *                      exist or the user cannot see it.
 * Only the consent error is thrown, so Forge can show "Allow access".
 *
 * The Rovo get-overview action (../rovo/insights.js) calls this same
 * resolver, so the agent and the gadget always give the same figures.
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the USER.
 * @param {object} [deps.logger]
 * @param {Function} [deps.sleep]  (ms) => Promise, for the 429 retry (tests).
 * @param {string} [deps.source]  The caller's name in log lines, "dashboard"
 *   by default.
 */
export const createDashboardResolver = ({ requestJira, logger = console, sleep = defaultSleep, source } = {}) => {
  checkDeps('createDashboardResolver', requestJira);
  const { count, projectFound, oldest } = createDashboardQueries({ requestJira, logger, sleep, source });

  return async (req) => {
    const config = cleanConfig(req && req.payload);
    if (config.projectKey === null) return { ok: false, error: { code: 'bad-project' }, config };
    // With a project key, check the project first, so an unknown key costs
    // one request instead of fourteen, and says so instead of showing zeros.
    if (config.projectKey !== '' && (await projectFound(config.projectKey)) === false) {
      return { ok: false, error: { code: 'unknown-project' }, config };
    }
    const queries = countQueries(config);
    const names = Object.keys(queries);
    const [counts, oldestWaiting] = await Promise.all([
      Promise.all(names.map((name) => count(name, queries[name]))),
      oldest(config),
    ]);
    // Every count a 400 with a project set: the project is unknown to this
    // user (review item 2). Without a project the JQL is ours alone, so a
    // 400 there is not about the user's input, and is left to show "—".
    if (config.projectKey !== '' && counts.every((c) => c.status === 400)) {
      return { ok: false, error: { code: 'unknown-project' }, config };
    }
    const byName = Object.fromEntries(names.map((name, i) => [name, counts[i].count]));
    // In the detector's order, with the label agents see, so the gadget does
    // not need to import the detection rules.
    const categories = CATEGORY_KEYS.map((key) => ({ key, label: CATEGORIES[key], count: byName[`category:${key}`] }));
    return {
      ok: true,
      config,
      overview: {
        flagged: byName.flagged,
        escalated: byName.escalated,
        support: byName.support,
        crisis: byName.crisis,
        pending: byName.pending,
        confirmed: byName.confirmed,
        dismissed: byName.dismissed,
        categories,
        // The oldest ticket is shown only when the count says something is
        // waiting (the two queries can disagree for a moment while the index
        // catches up; a count of 0 wins).
        waiting: { count: byName.waiting, oldest: byName.waiting === 0 ? null : oldestWaiting, days: WAITING_DAYS },
      },
    };
  };
};

/**
 * Build the getDashboardMedian resolver: the median time from created to
 * decision for decided tickets in the period, from at most DECISION_CAP of
 * them (newest first). The gadget calls it after the counts have rendered
 * (review item 4), so this slower, paged search never holds them up.
 *
 * Resolves to { ok: true, config, decision } where decision is
 * { medianMs, sample, capped } or null when the search failed, or to
 * { ok: false, error: { code: 'bad-project' }, config } without calling
 * Jira. Only `decidedAt` and the status are read from each property, and
 * nothing from it is returned.
 *
 * @param {object} deps  Same as createDashboardResolver.
 */
export const createDashboardMedianResolver = ({ requestJira, logger = console, sleep = defaultSleep, source } = {}) => {
  checkDeps('createDashboardMedianResolver', requestJira);
  const { decision } = createDashboardQueries({ requestJira, logger, sleep, source });

  return async (req) => {
    const config = cleanConfig(req && req.payload);
    if (config.projectKey === null) return { ok: false, error: { code: 'bad-project' }, config };
    return { ok: true, config, decision: await decision(config) };
  };
};
