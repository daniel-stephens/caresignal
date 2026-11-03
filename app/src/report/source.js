// Where the compliance evidence report (issue #46) gets its data. All Jira
// access for the report is in this one small module, so the planned audit
// trail (a separate issue, Forge SQL) can replace it later without touching
// the figures (./figures.js) or the page.
//
// Today it reads what CareSignal already writes to Jira:
//   - counts through POST /rest/api/3/search/approximate-count, with the same
//     JQL clauses as the overview gadget (periodQueries and CLAUSES in
//     ../resolvers/dashboard.js), so the report and the gadget count the
//     same way;
//   - the flagged tickets of the period through POST /rest/api/3/search/jql
//     (fields `created` and `reporter`, property `caresignal`), at most
//     FLAGGED_CAP of them, oldest first;
//   - for the baseline, unflagged tickets of the period
//     (`caresignalFlagged = "false"`: tickets CareSignal checked and found
//     clear), at most BASELINE_CAP, fields `created` and `reporter` only;
//   - each of those tickets' comments, through
//     GET /rest/api/3/issue/{key}/comment?orderBy=created, for the time to
//     first response. Checked in the Jira Cloud REST API v3 OpenAPI spec
//     (1 Nov 2026): scope read:jira-work, `startAt`/`maxResults` paging
//     (default 100), `orderBy=created`; each comment has `author`
//     (accountId, accountType), `created` and `jsdPublic`. The body comes
//     back too (the API has no way to leave it out); it is never read.
// Every call runs as the viewer (`asUser()`, see ../resolvers/index.js), so
// the report only covers tickets and comments they can see. Every call needs
// only read:jira-work, which the app already has: no new scope.
//
// Shared code: the 429 retry, paging and error logging are the gadget's
// (createDashboardQueries), not a copy.
//
// Limits. A Forge function stops after 25 s. Reading comments is one call
// per ticket, so:
//   - the flagged and baseline tickets are read by two resolver calls (the
//     page asks for the baseline after the rest has rendered), each with
//     its own 25 s;
//   - each resolver call sets one deadline, REPORT_DEADLINE_MS after it
//     starts (createReportSource's `deadline`), and every Jira call checks
//     it: no search page, no ticket and no comment page is started once it
//     has passed, and a 429 retry whose wait would cross it is skipped. So
//     the work stops at about REPORT_DEADLINE_MS, plus at most one request
//     already in flight, well inside 25 s. Anything cut short is counted as
//     timed out (never dropped): a ticket as 'unknown' ("not checked"), a
//     search as `timedOut` with the tickets read so far;
//   - comments are read RESPONSE_CONCURRENCY tickets at a time;
//   - at most COMMENT_PAGES pages of comments per ticket. A ticket with no
//     response in its first COMMENT_PAGES * COMMENT_PAGE_SIZE comments, and
//     more comments after them, is 'unknown' too.

import { createDashboardQueries, periodQueries, CLAUSES, CATEGORY_KEYS, isDeadlineError } from '../resolvers/dashboard.js';
import { jqlString } from '../resolvers/history.js';
import { PROPERTY_KEY } from '../processing/processIssue.js';
import { ISSUE_KEY, firstResponseAt, isoOrNull, reporterOf } from './figures.js';

export const FLAGGED_CAP = 200;
export const BASELINE_CAP = 200;
export const PAGE_SIZE = 100;
export const COMMENT_PAGE_SIZE = 100;
export const COMMENT_PAGES = 3;
export const RESPONSE_CONCURRENCY = 8;
// From the start of a resolver call to the point where no new Jira call is
// started. 18 s leaves room for one request in flight and the reply under
// Forge's 25 s.
export const REPORT_DEADLINE_MS = 18000;

/** The path for one page of a ticket's comments, oldest first. */
export const commentsPath = (key, startAt = 0) =>
  `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=created&startAt=${Number(startAt) || 0}&maxResults=${COMMENT_PAGE_SIZE}`;

/**
 * The report's scope as JQL: one project and the period's dates. The key
 * has passed cleanProjectKey and is quoted anyway; the date clause comes
 * from periodJql (digits and dashes only).
 */
export const reportScope = (projectKey, dateJql) => {
  const project = jqlString(projectKey);
  return project && dateJql ? `project = ${project} AND ${dateJql}` : null;
};

/**
 * Every count the report shows, by name: the gadget's period figures
 * (periodQueries), plus `total` (every ticket created in the period),
 * `checked` (tickets CareSignal checked, flagged or not), `support`
 * (marked as a support need by an agent) and, per category,
 * `escalated:<key>` and `crisis:<key>`. Escalated counts keep tickets an
 * agent later marked as a support need (see ESCALATED_EVER in
 * ../resolvers/dashboard.js).
 */
export const reportCountQueries = (scope) => {
  const { FLAGGED, ESCALATED_EVER, CRISIS, SUPPORT, inCategory } = CLAUSES;
  const queries = {
    total: scope,
    checked: `${scope} AND (${FLAGGED} OR caresignalFlagged = "false")`,
    ...periodQueries(scope),
    // Marked as a support need by an agent (issue #39, PR #52 review round
    // 4, S2). These tickets are still in `escalated` (see ESCALATED_EVER).
    support: `${scope} AND ${FLAGGED} AND ${SUPPORT}`,
  };
  for (const key of CATEGORY_KEYS) {
    queries[`escalated:${key}`] = `${scope} AND ${ESCALATED_EVER} AND ${inCategory(key)}`;
    queries[`crisis:${key}`] = `${scope} AND ${CLAUSES.FLAGGED} AND ${CRISIS} AND ${inCategory(key)}`;
  }
  return queries;
};

export const flaggedJql = (scope) => `${scope} AND ${CLAUSES.FLAGGED} ORDER BY created ASC`;
export const baselineJql = (scope) => `${scope} AND caresignalFlagged = "false" ORDER BY created ASC`;

const defaultClock = () => Date.now();

/**
 * Run `work` over `items`, at most `limit` at a time, starting no new item
 * once `stop()` is true. Resolves to an array of results in item order;
 * an item never started gets `skipped`.
 */
export const runPool = async (items, limit, work, { stop = () => false, skipped = undefined } = {}) => {
  const results = new Array(items.length).fill(skipped);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stop()) {
      const index = next;
      next += 1;
      results[index] = await work(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

/**
 * Build the report's data source. Every function resolves to null (or an
 * 'unknown' entry) for a failed call and only throws the consent error, so
 * Forge can show "Allow access".
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the USER.
 * @param {object} [deps.logger]
 * @param {Function} [deps.sleep]  For the 429 retry (tests).
 * @param {Function} [deps.clock]  () => ms (tests).
 * @param {number} [deps.deadline]  Clock time (ms) after which no new Jira
 *   call is started; the resolver sets it from its own start. No deadline
 *   by default.
 * @param {string} [deps.source]  The caller's name in log lines: "report"
 *   by default; the response-times action (issue #54) passes "Rovo" or "MCP".
 */
export const createReportSource = ({
  requestJira,
  logger = console,
  sleep,
  clock = defaultClock,
  deadline = Infinity,
  source = 'report',
} = {}) => {
  const passed = () => clock() >= deadline;
  // Set once anything was cut short by the deadline, so the page can say so.
  let reached = false;
  const cutShort = () => {
    reached = true;
  };
  const jira = createDashboardQueries({
    requestJira,
    logger,
    ...(sleep ? { sleep } : {}),
    source,
    // A skipped retry (a count, a search page or a comment page) is cut
    // short by the deadline too; a count then shows "—".
    retryAllowed: (waitMs) => {
      const allowed = clock() + waitMs < deadline;
      if (!allowed) cutShort();
      return allowed;
    },
  });

  /** { name: count | null } for every reportCountQueries entry. */
  const counts = async (scope) => {
    const queries = reportCountQueries(scope);
    const names = Object.keys(queries);
    const results = await Promise.all(names.map((name) => jira.count(name, queries[name])));
    return Object.fromEntries(names.map((name, i) => [name, results[i].count]));
  };

  // { issues, capped, timedOut } or null. `timedOut` is true when the
  // deadline stopped the paging (searchPages checks it before every page).
  const tickets = async (name, body, cap) => {
    try {
      const result = await jira.searchPages(name, body, { cap, pageSize: PAGE_SIZE, stop: passed });
      if (result.timedOut) cutShort();
      return { ...result, timedOut: result.timedOut === true };
    } catch (error) {
      return jira.fail(name, error);
    }
  };

  /** { issues, capped, timedOut } of flagged tickets (with the property), or null. */
  const flaggedTickets = (scope) =>
    tickets('flagged tickets', { jql: flaggedJql(scope), fields: ['created', 'reporter'], properties: [PROPERTY_KEY] }, FLAGGED_CAP);

  /** { issues, capped, timedOut } of unflagged checked tickets (no property), or null. */
  const baselineTickets = (scope) =>
    tickets('baseline tickets', { jql: baselineJql(scope), fields: ['created', 'reporter'] }, BASELINE_CAP);

  // One ticket's first response, as an entry for responseFigures. An entry
  // cut short by the deadline is 'unknown' with `timedOut: true`.
  const timedOutEntry = () => {
    cutShort();
    return { state: 'unknown', timedOut: true };
  };
  const responseOf = async (issue) => {
    const key = issue && typeof issue.key === 'string' && ISSUE_KEY.test(issue.key) ? issue.key : null;
    const created = isoOrNull(issue && issue.fields && issue.fields.created);
    if (!key || !created) return { state: 'unknown' };
    const reporter = reporterOf(issue);
    try {
      for (let page = 0; page < COMMENT_PAGES; page += 1) {
        if (passed()) return timedOutEntry();
        const response = await jira.get('comments', commentsPath(key, page * COMMENT_PAGE_SIZE));
        if (!response.ok) throw Object.assign(new Error(`Reading comments failed with HTTP ${response.status}`), { status: response.status });
        const body = (await response.json()) || {};
        const comments = Array.isArray(body.comments) ? body.comments : [];
        const at = firstResponseAt(comments, reporter);
        if (at) {
          const ms = new Date(at).getTime() - new Date(created).getTime();
          return ms >= 0 ? { state: 'responded', ms } : { state: 'unknown' };
        }
        const read = page * COMMENT_PAGE_SIZE + comments.length;
        const total = Number.isInteger(body.total) ? body.total : read;
        if (comments.length === 0 || read >= total) return { state: 'none' };
      }
      // More comments than we read, and no response among them.
      return { state: 'unknown' };
    } catch (error) {
      if (isDeadlineError(error)) return timedOutEntry();
      jira.fail('comments', error);
      return { state: 'unknown' };
    }
  };

  /**
   * First responses for a list of search results: a Map from ticket key to
   * an entry ({ state: 'responded', ms } | { state: 'none' } |
   * { state: 'unknown' }), plus `timedOut`, the number of tickets the
   * deadline cut short: not started, or stopped before a comment page.
   */
  const firstResponses = async (issues) => {
    let timedOut = 0;
    const entries = await runPool(issues, RESPONSE_CONCURRENCY, responseOf, { stop: passed, skipped: null });
    const map = new Map();
    issues.forEach((issue, i) => {
      if (entries[i] === null) cutShort();
      if (entries[i] === null || (entries[i] && entries[i].timedOut)) timedOut += 1;
      if (issue && typeof issue.key === 'string') map.set(issue.key, entries[i] || { state: 'unknown' });
    });
    return { responses: map, timedOut };
  };

  return {
    projectFound: jira.projectFound,
    counts,
    flaggedTickets,
    baselineTickets,
    firstResponses,
    /** True once anything was cut short by the deadline. */
    deadlineReached: () => reached,
  };
};
