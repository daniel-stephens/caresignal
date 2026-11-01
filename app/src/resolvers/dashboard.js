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
//     key and created date, so a lead can act on it;
//   - the median time from ticket created to the agent's decision, for
//     decided tickets (from `decidedAt` in the property, capped sample).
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
//      waiting ticket (maxResults 1, fields ['created']) and for the median
//      (fields ['created'], properties ['caresignal'], pages of
//      DECISION_PAGE_SIZE, at most DECISION_CAP tickets).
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
// is null (the gadget shows "—"), and the rest still render.
//
// This module does not import @forge/api; ./index.js passes the requester in,
// so tests can use a fake Jira.

import { jqlString, SEARCH_PATH } from './history.js';
import { isConsentError } from './panel.js';
import { PROPERTY_KEY, errorSummary } from '../processing/processIssue.js';
import { CATEGORIES } from '../detection/rules.js';
import { PERIODS, DEFAULT_PERIOD, PROJECT_KEY, cleanProjectKey, cleanPeriod } from '../shared/dashboard.js';

// Re-exported so tests and callers can import everything from here.
export { PERIODS, DEFAULT_PERIOD, PROJECT_KEY, cleanProjectKey, cleanPeriod };

export const COUNT_PATH = '/rest/api/3/search/approximate-count';

// The median is worked out from at most this many decided tickets (the most
// recently created first), fetched in pages of this size.
export const DECISION_CAP = 500;
export const DECISION_PAGE_SIZE = 100;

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
  const period = `created >= -${days}d`;
  if (projectKey === '' || projectKey === undefined) return period;
  if (typeof projectKey !== 'string' || !PROJECT_KEY.test(projectKey)) return null;
  return `project = ${jqlString(projectKey)} AND ${period}`;
};

const FLAGGED = 'caresignalFlagged = "true"';
const ESCALATED = 'caresignalEscalated = "true"';
const status = (value) => `caresignalStatus = "${value}"`;

/**
 * The JQL for every count, by name. Returns null when the config is not
 * valid. Category names come from CATEGORY_KEYS, never from the user.
 */
export const countQueries = (config) => {
  const scope = scopeJql(config);
  if (!scope) return null;
  const queries = {
    flagged: `${scope} AND ${FLAGGED}`,
    escalated: `${scope} AND ${ESCALATED}`,
    crisis: `${scope} AND caresignalCrisis = "true"`,
    pending: `${scope} AND ${FLAGGED} AND ${status('pending')}`,
    confirmed: `${scope} AND ${FLAGGED} AND ${status('confirmed')}`,
    dismissed: `${scope} AND ${FLAGGED} AND ${status('dismissed')}`,
    waiting: `${scope} AND ${ESCALATED} AND ${status('pending')}`,
  };
  for (const category of CATEGORY_KEYS) {
    queries[`category:${category}`] = `${scope} AND ${FLAGGED} AND caresignalCategory = "${category}"`;
  }
  return queries;
};

/** The oldest pending escalated ticket in the scope: one result, oldest first. */
export const oldestWaitingJql = (config) => {
  const scope = scopeJql(config);
  return scope ? `${scope} AND ${ESCALATED} AND ${status('pending')} ORDER BY created ASC` : null;
};

/** Decided tickets in the scope, newest first (for the median). */
export const decidedJql = (config) => {
  const scope = scopeJql(config);
  return scope
    ? `${scope} AND ${FLAGGED} AND (${status('confirmed')} OR ${status('dismissed')}) ORDER BY created DESC`
    : null;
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

/**
 * Build the getDashboard resolver. The payload is the gadget configuration
 * ({ projectKey, days }); it is cleaned and validated here, never trusted.
 *
 * Resolves to { ok: true, config, overview } where overview is
 *   { flagged, escalated, crisis, pending, confirmed, dismissed,
 *     categories: [{ key, label, count }, ...] (the six, in order),
 *     waiting: { count, oldest: { key, created } | null } ,
 *     decision: { medianMs, sample, capped } | null }
 * and every number is null when its query failed. With a project key that is
 * not valid it resolves to { ok: false, error: { code: 'bad-project' } }
 * without calling Jira. Only the consent error is thrown, so Forge can show
 * "Allow access".
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the USER.
 * @param {object} [deps.logger]
 */
export const createDashboardResolver = ({ requestJira, logger = console } = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createDashboardResolver needs requestJira');

  // Log a failed figure without the JQL (it holds the project key) or any
  // ticket content. A 4xx is often routine (for example a project the user
  // cannot see, which Jira reports as a JQL error), so only 5xx and
  // unexpected errors are logged.
  const fail = (name, error) => {
    if (isConsentError(error)) throw error;
    const statusCode = error && Number(error.status);
    if (!(statusCode >= 400 && statusCode < 500)) {
      logger.error(`CareSignal dashboard: ${name} failed: ${errorSummary(error)}`);
    }
    return null;
  };

  const count = async (name, jql) => {
    try {
      const response = await requestJira(COUNT_PATH, POST_JSON({ jql }));
      if (!response.ok) throw httpError('Counting', response.status);
      return countFrom(await response.json());
    } catch (error) {
      return fail(name, error);
    }
  };

  const search = async (body) => {
    const response = await requestJira(SEARCH_PATH, POST_JSON(body));
    if (!response.ok) throw httpError('Searching', response.status);
    return (await response.json()) || {};
  };

  const oldest = async (config) => {
    try {
      return oldestFrom(await search({ jql: oldestWaitingJql(config), fields: ['created'], maxResults: 1 }));
    } catch (error) {
      return fail('oldest waiting', error);
    }
  };

  // Pages through decided tickets until DECISION_CAP, then takes the median.
  const decision = async (config) => {
    try {
      const issues = [];
      let nextPageToken;
      let more = true;
      while (more && issues.length < DECISION_CAP) {
        const body = await search({
          jql: decidedJql(config),
          fields: ['created'],
          properties: [PROPERTY_KEY],
          maxResults: Math.min(DECISION_PAGE_SIZE, DECISION_CAP - issues.length),
          ...(nextPageToken ? { nextPageToken } : {}),
        });
        const page = Array.isArray(body.issues) ? body.issues : [];
        issues.push(...page);
        nextPageToken = typeof body.nextPageToken === 'string' ? body.nextPageToken : null;
        more = Boolean(nextPageToken) && body.isLast !== true && page.length > 0;
      }
      const times = decisionTimes(issues.slice(0, DECISION_CAP));
      return { medianMs: median(times), sample: times.length, capped: more };
    } catch (error) {
      return fail('decision time', error);
    }
  };

  return async (req) => {
    const config = cleanConfig(req && req.payload);
    if (config.projectKey === null) return { ok: false, error: { code: 'bad-project' }, config };
    const queries = countQueries(config);
    const names = Object.keys(queries);
    const [counts, oldestWaiting, decided] = await Promise.all([
      Promise.all(names.map((name) => count(name, queries[name]))),
      oldest(config),
      decision(config),
    ]);
    const byName = Object.fromEntries(names.map((name, i) => [name, counts[i]]));
    // In the detector's order, with the label agents see, so the gadget does
    // not need to import the detection rules.
    const categories = CATEGORY_KEYS.map((key) => ({ key, label: CATEGORIES[key], count: byName[`category:${key}`] }));
    return {
      ok: true,
      config,
      overview: {
        flagged: byName.flagged,
        escalated: byName.escalated,
        crisis: byName.crisis,
        pending: byName.pending,
        confirmed: byName.confirmed,
        dismissed: byName.dismissed,
        categories,
        // The oldest ticket is shown only when the count says something is
        // waiting (the two queries can disagree for a moment while the index
        // catches up; a count of 0 wins).
        waiting: { count: byName.waiting, oldest: byName.waiting === 0 ? null : oldestWaiting },
        decision: decided,
      },
    };
  };
};
