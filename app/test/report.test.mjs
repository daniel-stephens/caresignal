// Tests for the compliance evidence report (issue #46): the period maths
// (src/shared/report.js), the figures (src/report/figures.js), the data
// source and resolvers with a fake Jira (src/report/source.js,
// src/resolvers/report.js), the page's view model and the CSV export
// (src/frontend/reportView.js, src/frontend/reportCsv.js), and the
// `firstDetectedAt` field (src/processing/processIssue.js). Run with
// `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  dateMs,
  addMonths,
  monthPeriod,
  lastFullMonth,
  checkPeriod,
  periodJql,
  todayIn,
  cleanTimeZone,
  periodWords,
} from '../src/shared/report.js';
import {
  isResponse,
  firstResponseAt,
  percentile,
  responseFigures,
  ticketFacts,
  decisionStart,
  reviewFigures,
  actionFigures,
  escalatedResponseFigures,
  ticketRow,
  sharePercent,
} from '../src/report/figures.js';
import {
  reportCountQueries,
  reportScope,
  flaggedJql,
  baselineJql,
  commentsPath,
  runPool,
  FLAGGED_CAP,
  RESPONSE_BUDGET_MS,
} from '../src/report/source.js';
import { createReportResolvers, reportInput } from '../src/resolvers/report.js';
import { COUNT_PATH, countQueries, periodQueries } from '../src/resolvers/dashboard.js';
import { SEARCH_PATH } from '../src/resolvers/history.js';
import { PROPERTY_KEY, processIssue, firstDetectedAtFor } from '../src/processing/processIssue.js';
import { processComment } from '../src/processing/processComment.js';
import { PSR_NEEDS } from '../src/detection/psr.js';
import { DEFAULT_SETTINGS } from '../src/shared/settings.js';
import {
  reportDisplay,
  baselineDisplay,
  summaryRows,
  requestFromForm,
  formDefaults,
  monthOptions,
  fieldValue,
  minutesText,
  dutyText,
  MISSING,
  BAD_PROJECT_TEXT,
  PERIOD_ERROR_TEXT,
  LOAD_FAILED_TEXT,
} from '../src/frontend/reportView.js';
import { csvField, toCsv, ticketsCsv, summaryCsv, csvFileName, TICKET_COLUMNS, BOM } from '../src/frontend/reportCsv.js';
import { snapshotJira } from '../scripts/energy-snapshot.mjs';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => (Object.prototype.hasOwnProperty.call(headers, name) ? headers[name] : null) },
  json: async () => body,
});
const quiet = { log() {}, info() {}, warn() {}, error() {} };

// Text that must never reach a report result or a CSV file.
const SECRET_QUOTE = 'my husband died last week SECRET-QUOTE';
const SECRET_SUMMARY = 'Help with my bill SECRET-SUMMARY';
const SECRET_COMMENT = 'Sorry to hear that SECRET-COMMENT';
const SECRET_NAME = 'Jane Customer SECRET-NAME';
const SECRET_ACCOUNT = 'acc-secret-123';

// --- Period maths --------------------------------------------------------------

describe('period maths', () => {
  test('dates must be real calendar dates in YYYY-MM-DD form', () => {
    assert.equal(dateMs('2026-02-28'), Date.UTC(2026, 1, 28));
    assert.equal(dateMs('2028-02-29'), Date.UTC(2028, 1, 29));
    assert.equal(dateMs('2026-02-29'), null);
    assert.equal(dateMs('2026-13-01'), null);
    assert.equal(dateMs('2026-1-01'), null);
    assert.equal(dateMs('" OR 1=1'), null);
    assert.equal(dateMs(20261001), null);
  });

  test('a calendar month runs from its first to its last day', () => {
    assert.deepEqual(monthPeriod('2026-10'), { from: '2026-10-01', to: '2026-10-31' });
    assert.deepEqual(monthPeriod('2026-02'), { from: '2026-02-01', to: '2026-02-28' });
    assert.deepEqual(monthPeriod('2028-02'), { from: '2028-02-01', to: '2028-02-29' });
    assert.deepEqual(monthPeriod('2026-04'), { from: '2026-04-01', to: '2026-04-30' });
    assert.equal(monthPeriod('2026-13'), null);
  });

  test('the default is the last full month, across a year boundary too', () => {
    assert.deepEqual(lastFullMonth('2026-11-01'), { from: '2026-10-01', to: '2026-10-31' });
    assert.deepEqual(lastFullMonth('2026-11-30'), { from: '2026-10-01', to: '2026-10-31' });
    assert.deepEqual(lastFullMonth('2027-01-15'), { from: '2026-12-01', to: '2026-12-31' });
    assert.deepEqual(lastFullMonth('2028-03-01'), { from: '2028-02-01', to: '2028-02-29' });
  });

  test('adding months clamps to the last day of the month', () => {
    assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
    assert.equal(addMonths('2026-03-31', -1), '2026-02-28');
    assert.equal(addMonths('2026-10-01', 12), '2027-10-01');
  });

  test('the JQL end is the day after the last day, so the whole last day is in', () => {
    const checked = checkPeriod({ from: '2026-10-01', to: '2026-10-31' });
    assert.deepEqual(checked, { ok: true, period: { from: '2026-10-01', to: '2026-10-31', endExclusive: '2026-11-01', days: 31 } });
    assert.equal(periodJql(checked.period), 'created >= "2026-10-01" AND created < "2026-11-01"');
    assert.equal(checkPeriod({ from: '2026-12-31', to: '2026-12-31' }).period.endExclusive, '2027-01-01');
  });

  test('a custom range is at most 12 months', () => {
    assert.equal(checkPeriod({ from: '2025-11-01', to: '2026-10-31' }).ok, true);
    assert.deepEqual(checkPeriod({ from: '2025-11-01', to: '2026-11-01' }), { ok: false, code: 'too-long' });
    assert.deepEqual(checkPeriod({ from: '2026-10-31', to: '2026-10-01' }), { ok: false, code: 'end-before-start' });
    assert.deepEqual(checkPeriod({ from: '2026-10-01' }), { ok: false, code: 'bad-date' });
    assert.deepEqual(checkPeriod({ from: '2026-10-01', to: '2026-02-30' }), { ok: false, code: 'bad-date' });
  });

  test('"today" is worked out in the viewer\'s time zone, and UTC when it is unknown', () => {
    const now = new Date('2026-10-31T23:30:00Z');
    assert.equal(todayIn('UTC', now), '2026-10-31');
    assert.equal(todayIn('Europe/London', now), '2026-10-31'); // GMT after 25 Oct 2026
    assert.equal(todayIn('Asia/Tokyo', now), '2026-11-01');
    assert.equal(todayIn('America/Los_Angeles', now), '2026-10-31');
    assert.equal(todayIn('Not/AZone', now), '2026-10-31');
    assert.equal(todayIn(undefined, now), '2026-10-31');
    // So the default month differs at the turn of the month.
    assert.deepEqual(lastFullMonth(todayIn('Asia/Tokyo', now)), { from: '2026-10-01', to: '2026-10-31' });
    assert.deepEqual(lastFullMonth(todayIn('UTC', now)), { from: '2026-09-01', to: '2026-09-30' });
  });

  test('time zone names are checked before use', () => {
    assert.equal(cleanTimeZone('Europe/London'), 'Europe/London');
    assert.equal(cleanTimeZone('Not/AZone'), null);
    assert.equal(cleanTimeZone('Europe/London"; drop'), null);
    assert.equal(cleanTimeZone(42), null);
  });

  test('periods read as words', () => {
    assert.equal(periodWords({ from: '2026-10-01', to: '2026-10-31' }), '1 Oct 2026 to 31 Oct 2026');
  });
});

// --- First-response author rules --------------------------------------------------

describe('first response', () => {
  const reporter = { accountId: 'r1', accountType: 'customer' };
  const comment = (author, extra = {}) => ({ jsdPublic: true, created: '2026-10-02T10:00:00.000Z', author, ...extra });

  test('a public comment by an agent is a response', () => {
    assert.equal(isResponse(comment({ accountId: 'a1', accountType: 'atlassian' }), reporter), true);
  });

  test('the reporter, another portal customer, an app and an internal note are not', () => {
    assert.equal(isResponse(comment({ accountId: 'r1', accountType: 'customer' }), reporter), false);
    assert.equal(isResponse(comment({ accountId: 'c2', accountType: 'customer' }), reporter), false);
    assert.equal(isResponse(comment({ accountId: 'app1', accountType: 'app' }), reporter), false);
    assert.equal(isResponse(comment({ accountId: 'a1', accountType: 'atlassian' }, { jsdPublic: false }), reporter), false);
    assert.equal(isResponse(comment({ accountId: 'a1', accountType: 'atlassian' }, { jsdPublic: undefined }), reporter), false);
    assert.equal(isResponse(comment({ accountType: 'atlassian' }), reporter), false);
    assert.equal(isResponse(comment(null), reporter), false);
  });

  test('an agent who is also the reporter (raised on behalf) is customer side', () => {
    assert.equal(isResponse(comment({ accountId: 'a1', accountType: 'atlassian' }), { accountId: 'a1', accountType: 'atlassian' }), false);
  });

  test('the earliest response wins, whatever order Jira returns', () => {
    const at = firstResponseAt(
      [
        comment({ accountId: 'a1', accountType: 'atlassian' }, { created: '2026-10-03T10:00:00.000Z' }),
        comment({ accountId: 'r1', accountType: 'customer' }, { created: '2026-10-01T10:00:00.000Z' }),
        comment({ accountId: 'a2', accountType: 'atlassian' }, { created: '2026-10-02T09:00:00.000Z' }),
      ],
      reporter
    );
    assert.equal(at, '2026-10-02T09:00:00.000Z');
    assert.equal(firstResponseAt([comment({ accountId: 'r1', accountType: 'customer' })], reporter), null);
  });
});

// --- Median and 90th percentile -------------------------------------------------------

describe('median and p90', () => {
  test('nearest-rank 90th percentile', () => {
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
    assert.equal(percentile([10, 1, 5], 90), 10);
    assert.equal(percentile([7], 90), 7);
    assert.equal(percentile([], 90), null);
    assert.equal(percentile([1, 2], 50), 1);
  });

  test('response figures count no reply and not checked apart, and never drop a ticket', () => {
    const f = responseFigures([
      { state: 'responded', ms: 10 * MIN },
      { state: 'responded', ms: 30 * MIN },
      { state: 'responded', ms: 2 * HOUR },
      { state: 'none' },
      { state: 'unknown' },
      { state: 'responded', ms: -1 },
    ]);
    assert.deepEqual(f, { tickets: 6, responded: 3, noResponse: 1, notChecked: 2, medianMinutes: 30, p90Minutes: 120 });
    assert.deepEqual(responseFigures([]), { tickets: 0, responded: 0, noResponse: 0, notChecked: 0, medianMinutes: null, p90Minutes: null });
  });

  test('share of flagged tickets', () => {
    assert.equal(sharePercent(5, 40), 13);
    assert.equal(sharePercent(null, 40), null);
    assert.equal(sharePercent(5, 0), null);
  });
});

// --- Facts from a property ------------------------------------------------------------------

const LIFE_CHANGES = 'Temporary – Life changes (such as recent bereavement or redundancy)';

const property = (extra = {}) => ({
  version: 3,
  flagged: 'true',
  escalated: 'true',
  crisis: 'false',
  categories: ['bereavement'],
  signals: [
    { category: 'bereavement', label: 'Bereavement', confidence: 'high', evidence: [SECRET_QUOTE], crisis: false },
    { category: 'financial', label: 'Financial hardship', confidence: 'low', evidence: [SECRET_QUOTE], crisis: false },
  ],
  psr: [{ id: 'life-changes', need: LIFE_CHANGES, why: SECRET_QUOTE }, { id: 'x', need: 'Not one of our needs', why: SECRET_QUOTE }],
  status: 'pending',
  detectedAt: '2026-10-05T10:00:00.000Z',
  firstDetectedAt: '2026-10-01T10:00:00.000Z',
  priorityRaised: true,
  noteCommentId: '20001',
  ...extra,
});

const issue = (key, created, prop, reporter = { accountId: SECRET_ACCOUNT, accountType: 'customer', displayName: SECRET_NAME }) => ({
  id: key.replace(/\D/g, ''),
  key,
  fields: { created, reporter, summary: SECRET_SUMMARY },
  ...(prop ? { properties: { [PROPERTY_KEY]: prop } } : {}),
});

describe('ticket facts', () => {
  test('copies allow-listed fields only', () => {
    const f = ticketFacts(issue('ES-1', '2026-10-01T09:00:00.000+0100', property()), { psrNeeds: PSR_NEEDS });
    assert.equal(f.key, 'ES-1');
    assert.equal(f.created, '2026-10-01T08:00:00.000Z');
    assert.deepEqual(f.categories, ['bereavement']);
    assert.equal(f.highestConfidence, 'high');
    assert.equal(f.notes, 1);
    assert.equal(f.decisionStart, '2026-10-01T10:00:00.000Z');
    assert.ok(!JSON.stringify(f).includes('SECRET'));
  });

  test('unknown categories and a bad key are dropped', () => {
    assert.deepEqual(ticketFacts(issue('ES-1', '2026-10-01T09:00:00Z', property({ categories: ['bereavement', 'x" OR'] }))).categories, ['bereavement']);
    assert.equal(ticketFacts(issue('es 1', '2026-10-01T09:00:00Z', property())), null);
    assert.equal(ticketFacts(issue('ES-1', '2026-10-01T09:00:00Z', null)), null);
  });

  test('PSR needs only for a preset with a register', () => {
    const p = issue('ES-1', '2026-10-01T09:00:00Z', property());
    assert.deepEqual(ticketFacts(p, { psrNeeds: null }).psrNeeds, []);
  });

  test('decision clock: re-open, then firstDetectedAt, then detectedAt', () => {
    assert.deepEqual(decisionStart(property({ history: [{ reopenedAt: '2026-10-03T00:00:00Z' }, { reopenedAt: '2026-10-04T00:00:00Z' }] })), {
      at: '2026-10-04T00:00:00.000Z',
      source: 'reopened',
    });
    assert.deepEqual(decisionStart(property()), { at: '2026-10-01T10:00:00.000Z', source: 'first-detected' });
    assert.deepEqual(decisionStart(property({ firstDetectedAt: undefined })), { at: '2026-10-05T10:00:00.000Z', source: 'detected' });
  });

  test('review figures time decided tickets and count fallbacks and re-opens', () => {
    const facts = [
      ticketFacts(issue('ES-1', '2026-10-01T00:00:00Z', property({ status: 'confirmed', decidedAt: '2026-10-01T12:00:00Z' }))),
      ticketFacts(issue('ES-2', '2026-10-01T00:00:00Z', property({ status: 'dismissed', decidedAt: '2026-10-05T11:00:00Z', firstDetectedAt: undefined }))),
      ticketFacts(issue('ES-3', '2026-10-01T00:00:00Z', property({ history: [{ reopenedAt: '2026-10-02T00:00:00Z' }] }))),
    ];
    assert.deepEqual(reviewFigures(facts), { decidedRead: 2, medianMinutes: (2 * 60 + 60) / 2, fallback: 1, reopenedTickets: 1, reopenings: 1 });
  });

  test('actions count priority, notes (comment notes too) and PSR needs', () => {
    const facts = [
      ticketFacts(issue('ES-1', '2026-10-01T00:00:00Z', property({ comments: [{ id: '1', noteCommentId: '9' }] })), { psrNeeds: PSR_NEEDS }),
      ticketFacts(issue('ES-2', '2026-10-01T00:00:00Z', property({ priorityRaised: false, noteCommentId: null, psr: [] })), { psrNeeds: PSR_NEEDS }),
    ];
    const a = actionFigures(facts);
    assert.equal(a.tickets, 2);
    assert.equal(a.priorityRaised, 1);
    assert.equal(a.notes, 2);
    assert.equal(a.noteTickets, 1);
    assert.equal(a.psrTickets, 1);
    assert.deepEqual(a.psrNeeds, [{ need: LIFE_CHANGES, count: 1 }]);
  });

  test('escalated response groups by category; a ticket in two categories is in both', () => {
    const facts = [
      ticketFacts(issue('ES-1', '2026-10-01T00:00:00Z', property({ categories: ['bereavement', 'financial'] }))),
      ticketFacts(issue('ES-2', '2026-10-01T00:00:00Z', property({ escalated: 'false', categories: ['financial'] }))),
    ];
    const r = escalatedResponseFigures(facts, new Map([['ES-1', { state: 'responded', ms: 5 * MIN }]]));
    assert.equal(r.all.tickets, 1);
    assert.equal(r.categories.find((c) => c.key === 'financial').tickets, 1);
    assert.equal(r.categories.find((c) => c.key === 'medical').tickets, 0);
  });
});

// --- firstDetectedAt ------------------------------------------------------------------

describe('firstDetectedAt is set once', () => {
  test('rules', () => {
    assert.deepEqual(firstDetectedAtFor({}, true, 'T2'), { firstDetectedAt: 'T2' });
    assert.deepEqual(firstDetectedAtFor({}, false, 'T2'), {});
    assert.deepEqual(firstDetectedAtFor({ firstDetectedAt: 'T0' }, true, 'T2'), { firstDetectedAt: 'T0' });
    assert.deepEqual(firstDetectedAtFor({ firstDetectedAt: 'T0' }, false, 'T2'), { firstDetectedAt: 'T0' });
    // A property written before #46: its last detectedAt.
    assert.deepEqual(firstDetectedAtFor({ flagged: 'true', detectedAt: 'T1' }, true, 'T2'), { firstDetectedAt: 'T1' });
    assert.deepEqual(firstDetectedAtFor({ flagged: 'false', detectedAt: 'T1' }, true, 'T2'), { firstDetectedAt: 'T2' });
  });

  test('a re-run moves detectedAt but not firstDetectedAt', async () => {
    const jira = snapshotJira({ summary: 'Help', description: 'My husband died last month and I cannot cope with the bills.' });
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: () => new Date('2026-10-01T09:00:00Z') });
    assert.equal(jira.state.property.firstDetectedAt, '2026-10-01T09:00:00.000Z');
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: () => new Date('2026-10-04T09:00:00Z') });
    assert.equal(jira.state.property.detectedAt, '2026-10-04T09:00:00.000Z');
    assert.equal(jira.state.property.firstDetectedAt, '2026-10-01T09:00:00.000Z');
  });

  test('a clear ticket gets none; a later comment with the first signal sets it', async () => {
    const jira = snapshotJira({ summary: 'Help', description: 'Please can you check my bill.', comment: 'My husband died last month and I cannot cope.' });
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: () => new Date('2026-10-01T09:00:00Z') });
    assert.equal(jira.state.property.firstDetectedAt, undefined);
    await processComment('10001', '30001', {
      requestJira: jira.requestJira,
      logger: quiet,
      now: () => new Date('2026-10-02T09:00:00Z'),
      clock: () => Date.parse('2026-10-02T09:00:00Z'),
      sleep: async () => {},
      token: 't',
      llm: false,
    });
    assert.equal(jira.state.property.flagged, 'true');
    assert.equal(jira.state.property.firstDetectedAt, '2026-10-02T09:00:00.000Z');
  });
});

// --- JQL ------------------------------------------------------------------------------

describe('report JQL', () => {
  const scope = reportScope('ES', 'created >= "2026-10-01" AND created < "2026-11-01"');

  test('scope is the project and the dates', () => {
    assert.equal(scope, 'project = "ES" AND created >= "2026-10-01" AND created < "2026-11-01"');
  });

  test('the report counts with the gadget\'s clauses', () => {
    const q = reportCountQueries(scope);
    const gadget = periodQueries(scope);
    for (const name of Object.keys(gadget)) assert.equal(q[name], gadget[name], name);
    assert.equal(q.total, scope);
    assert.equal(q['escalated:medical'], `${scope} AND caresignalEscalated = "true" AND caresignalCategory = "medical"`);
    assert.equal(q['crisis:abuse'], `${scope} AND caresignalFlagged = "true" AND caresignalCrisis = "true" AND caresignalCategory = "abuse"`);
    // The gadget's own queries are unchanged by the refactor.
    assert.equal(countQueries({ projectKey: 'ES', days: 30 }).escalated, 'project = "ES" AND created >= -30d AND caresignalEscalated = "true"');
  });

  test('flagged and baseline searches', () => {
    assert.equal(flaggedJql(scope), `${scope} AND caresignalFlagged = "true" ORDER BY created ASC`);
    assert.equal(baselineJql(scope), `${scope} AND caresignalFlagged = "false" ORDER BY created ASC`);
    assert.equal(commentsPath('ES-1', 100), '/rest/api/3/issue/ES-1/comment?orderBy=created&startAt=100&maxResults=100');
  });

  test('the payload is checked', () => {
    assert.deepEqual(reportInput({ projectKey: '', from: '2026-10-01', to: '2026-10-31' }), { ok: false, error: { code: 'bad-project' } });
    assert.deepEqual(reportInput({ projectKey: 'E S', from: '2026-10-01', to: '2026-10-31' }), { ok: false, error: { code: 'bad-project' } });
    assert.deepEqual(reportInput({ projectKey: 'ES', from: '2026-10-01', to: '2027-10-31' }), { ok: false, error: { code: 'too-long' } });
    const ok = reportInput({ projectKey: 'es', from: '2026-10-01', to: '2026-10-31', timeZone: 'Europe/London' });
    assert.equal(ok.input.projectKey, 'ES');
    assert.equal(ok.input.timeZone, 'Europe/London');
    assert.equal(reportInput({ projectKey: 'ES', from: '2026-10-01', to: '2026-10-31', timeZone: 'bad"zone' }).input.timeZone, null);
  });

  test('runPool keeps order, limits concurrency and stops starting work', async () => {
    let running = 0;
    let peak = 0;
    const out = await runPool([1, 2, 3, 4, 5], 2, async (n) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 1));
      running -= 1;
      return n * 10;
    });
    assert.deepEqual(out, [10, 20, 30, 40, 50]);
    assert.equal(peak, 2);
    let calls = 0;
    const stopped = await runPool([1, 2, 3], 1, async () => (calls += 1), { stop: () => calls >= 1, skipped: null });
    assert.deepEqual(stopped, [1, null, null]);
  });
});

// --- Resolvers with a fake Jira ---------------------------------------------------------

/**
 * A fake Jira: counts by JQL (a function), flagged and baseline issues, and
 * comments by key. Records every call.
 */
const fakeJira = ({ countOf = () => 3, flagged = [], baseline = [], comments = {}, project = 200, failSearch = false, rateLimitOnce = false } = {}) => {
  const calls = [];
  let limited = false;
  const requestJira = async (path, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init.method || 'GET', body });
    if (rateLimitOnce && !limited) {
      limited = true;
      return response(429, null, { 'Retry-After': '1' });
    }
    if (path === '/rest/api/3/project/ES') return response(project, {});
    if (path === COUNT_PATH) {
      const count = countOf(body.jql);
      return count === null ? response(500, null) : response(200, { count });
    }
    if (path === SEARCH_PATH) {
      if (failSearch) return response(503, null);
      const list = body.jql.includes('caresignalFlagged = "true"') ? flagged : baseline;
      const start = body.nextPageToken ? Number(body.nextPageToken) : 0;
      const page = list.slice(start, start + body.maxResults);
      const next = start + page.length;
      return response(200, { issues: page, ...(next < list.length ? { nextPageToken: String(next) } : { isLast: true }) });
    }
    const match = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/comment\?/.exec(path);
    if (match) {
      const list = comments[match[1]];
      if (list === undefined) return response(500, null);
      return response(200, { comments: list, total: list.length, startAt: 0, maxResults: 100 });
    }
    return response(404, null);
  };
  return { requestJira, calls };
};

const agentReply = (created) => ({
  id: '1',
  jsdPublic: true,
  created,
  author: { accountId: 'agent-1', accountType: 'atlassian', displayName: SECRET_NAME },
  body: SECRET_COMMENT,
});
const customerComment = (created) => ({
  id: '2',
  jsdPublic: true,
  created,
  author: { accountId: SECRET_ACCOUNT, accountType: 'customer', displayName: SECRET_NAME },
  body: SECRET_COMMENT,
});

const PAYLOAD = { projectKey: 'ES', from: '2026-10-01', to: '2026-10-31', timeZone: 'Europe/London' };
const resolvers = (jira, extra = {}) =>
  createReportResolvers({
    requestJira: jira.requestJira,
    logger: quiet,
    sleep: async () => {},
    now: () => new Date('2026-11-01T09:00:00Z'),
    ...extra,
  });

describe('getReport', () => {
  const flagged = [
    issue('ES-1', '2026-10-01T09:00:00.000Z', property({ status: 'confirmed', decidedAt: '2026-10-01T11:00:00.000Z' })),
    issue('ES-2', '2026-10-02T09:00:00.000Z', property({ categories: ['medical'], crisis: 'true' })),
    issue('ES-3', '2026-10-03T09:00:00.000Z', property({ escalated: 'false', priorityRaised: false, noteCommentId: null })),
  ];
  const comments = {
    'ES-1': [customerComment('2026-10-01T09:10:00.000Z'), agentReply('2026-10-01T09:30:00.000Z')],
    'ES-2': [customerComment('2026-10-02T09:10:00.000Z')],
    // ES-3 fails (500): "not checked".
  };

  test('builds every section, as the user, with no ticket text', async () => {
    const jira = fakeJira({ countOf: (jql) => (jql.endsWith('2026-11-01"') ? 40 : 3), flagged, comments });
    const result = await resolvers(jira).getReport({ payload: PAYLOAD });
    assert.equal(result.ok, true);
    assert.equal(result.identified.total, 40);
    assert.equal(result.identified.flagged, 3);
    assert.equal(result.identified.flaggedShare, 8);
    assert.deepEqual(result.sample, { read: 3, capped: false, cap: FLAGGED_CAP });
    assert.deepEqual(result.response.all, { tickets: 2, responded: 1, noResponse: 1, notChecked: 0, medianMinutes: 30, p90Minutes: 30 });
    assert.equal(result.review.medianMinutes, 60);
    assert.equal(result.actions.priorityRaised, 2);
    assert.equal(result.rows.length, 3);
    assert.deepEqual(
      result.rows.map((r) => [r.key, r.firstResponse, r.firstResponseMinutes]),
      [
        ['ES-1', 'responded', 30],
        ['ES-2', 'none', null],
        ['ES-3', 'unknown', null],
      ]
    );
    assert.equal(result.scope.timeZone, 'Europe/London');
    const text = JSON.stringify(result);
    for (const secret of ['SECRET', SECRET_ACCOUNT, 'agent-1']) assert.ok(!text.includes(secret), secret);
    // Every search and count used the date scope.
    for (const call of jira.calls.filter((c) => c.body && c.body.jql)) {
      assert.ok(call.body.jql.startsWith('project = "ES" AND created >= "2026-10-01" AND created < "2026-11-01"'), call.body.jql);
    }
  });

  test('a failed count is null (shown as —), never 0', async () => {
    const jira = fakeJira({ countOf: (jql) => (jql.includes('caresignalStatus = "dismissed"') ? null : 3), flagged, comments });
    const result = await resolvers(jira).getReport({ payload: PAYLOAD });
    assert.equal(result.review.dismissed, null);
    assert.equal(result.review.dismissRate, null);
    const display = reportDisplay(result);
    assert.equal(display.review.items.find((i) => i.label === 'Dismissed').value, MISSING);
    assert.equal(display.review.items.find((i) => i.label === 'Dismiss rate').value, MISSING);
  });

  test('a failed search: every sample figure is null, and the page says why', async () => {
    const jira = fakeJira({ failSearch: true });
    const result = await resolvers(jira).getReport({ payload: PAYLOAD });
    assert.equal(result.sample, null);
    assert.equal(result.response, null);
    assert.equal(result.actions, null);
    assert.equal(result.rows, null);
    assert.equal(result.review.medianMinutes, null);
    const display = reportDisplay(result);
    assert.ok(display.response.rows.every((r) => r.median === MISSING && r.tickets === MISSING));
    assert.ok(display.actions.items.every((i) => i.value === MISSING));
    assert.match(display.response.covers, /could not be read/);
  });

  test('the cap is reported, never silent', async () => {
    const many = Array.from({ length: FLAGGED_CAP + 5 }, (_, i) => issue(`ES-${i + 1}`, '2026-10-01T09:00:00.000Z', property()));
    const jira = fakeJira({ flagged: many, comments: Object.fromEntries(many.map((i) => [i.key, []])) });
    const result = await resolvers(jira).getReport({ payload: PAYLOAD });
    assert.deepEqual(result.sample, { read: FLAGGED_CAP, capped: true, cap: FLAGGED_CAP });
    assert.match(reportDisplay(result).actions.covers, /at most 200; there were more/);
  });

  test('tickets not reached in the time budget are counted as not checked', async () => {
    let t = 0;
    const jira = fakeJira({ flagged, comments: { 'ES-1': [], 'ES-2': [], 'ES-3': [] } });
    const result = await resolvers(jira, { clock: () => (t += RESPONSE_BUDGET_MS) }).getReport({ payload: PAYLOAD });
    assert.ok(result.response.timedOut > 0);
    assert.equal(result.response.all.notChecked + result.response.all.noResponse, result.response.all.tickets);
    assert.ok(reportDisplay(result).about.some((l) => l.includes('time limit')));
  });

  test('a 429 is retried once (the gadget\'s retry)', async () => {
    const jira = fakeJira({ flagged, comments, rateLimitOnce: true });
    const result = await resolvers(jira).getReport({ payload: PAYLOAD });
    assert.equal(result.ok, true);
    assert.equal(jira.calls[0].path, '/rest/api/3/project/ES');
    assert.equal(jira.calls[1].path, '/rest/api/3/project/ES');
  });

  test('unknown project and bad input run nothing else', async () => {
    const jira = fakeJira({ project: 404 });
    assert.deepEqual((await resolvers(jira).getReport({ payload: PAYLOAD })).error, { code: 'unknown-project' });
    assert.equal(jira.calls.length, 1);
    const none = fakeJira();
    assert.deepEqual(await resolvers(none).getReport({ payload: { ...PAYLOAD, projectKey: '' } }), { ok: false, error: { code: 'bad-project' } });
    assert.equal(none.calls.length, 0);
  });

  test('settings: PSR only with a register, and actions turned off are explained', async () => {
    const jira = fakeJira({ flagged, comments });
    const finance = await resolvers(jira, { loadSettings: async () => ({ ...DEFAULT_SETTINGS, preset: 'finance', raisePriority: false }) }).getReport({ payload: PAYLOAD });
    assert.equal(finance.settings.psrShown, false);
    assert.equal(finance.actions.psrTickets, 0);
    const display = reportDisplay(finance);
    assert.equal(display.actions.psr, null);
    assert.ok(display.actions.settingsNotes.some((n) => n.includes('Raising the priority is turned off')));
    assert.ok(!display.duty.some((p) => p.title.includes('Priority Services Register')));
    const energy = await resolvers(fakeJira({ flagged, comments })).getReport({ payload: PAYLOAD });
    assert.equal(energy.settings.psrShown, true);
    assert.ok(reportDisplay(energy).duty.some((p) => p.title.includes('Priority Services Register')));
  });
});

describe('getReportBaseline', () => {
  test('unflagged tickets in the same project and period', async () => {
    const baseline = [
      issue('ES-10', '2026-10-01T09:00:00.000Z', null),
      issue('ES-11', '2026-10-01T09:00:00.000Z', null),
      issue('ES-12', '2026-10-01T09:00:00.000Z', null),
    ];
    const jira = fakeJira({
      baseline,
      comments: { 'ES-10': [agentReply('2026-10-01T10:00:00.000Z')], 'ES-11': [agentReply('2026-10-01T13:00:00.000Z')], 'ES-12': [] },
    });
    const result = await resolvers(jira).getReportBaseline({ payload: PAYLOAD });
    assert.deepEqual(result.baseline, {
      tickets: 3,
      responded: 2,
      noResponse: 1,
      notChecked: 0,
      medianMinutes: 150,
      p90Minutes: 240,
      capped: false,
      cap: 200,
      timedOut: 0,
    });
    const search = jira.calls.find((c) => c.path === SEARCH_PATH);
    assert.match(search.body.jql, /caresignalFlagged = "false"/);
    assert.equal(search.body.properties, undefined);
    assert.ok(!JSON.stringify(result).includes('SECRET'));
  });

  test('a failed baseline shows — in its row', async () => {
    const result = await resolvers(fakeJira({ failSearch: true })).getReportBaseline({ payload: PAYLOAD });
    assert.equal(result.baseline, null);
    const display = baselineDisplay(result);
    assert.equal(display.state, 'failed');
    assert.equal(display.row.median, MISSING);
    assert.equal(baselineDisplay(undefined).state, 'loading');
  });
});

// --- Page view model and form ----------------------------------------------------

describe('report page', () => {
  test('form defaults to the current project and the last full month', () => {
    const d = formDefaults('ES', '2026-11-01');
    assert.deepEqual(requestFromForm(d), { request: { projectKey: 'ES', from: '2026-10-01', to: '2026-10-31' } });
    assert.equal(monthOptions('2026-11-01')[0].value, '2026-11');
    assert.equal(monthOptions('2026-11-01')[1].label, 'October 2026');
    assert.equal(monthOptions('2026-11-01').length, 24);
  });

  test('custom range and errors', () => {
    const range = { projectKey: 'es', periodType: 'range', from: '2026-01-01', to: '2026-06-30' };
    assert.deepEqual(requestFromForm(range), { request: { projectKey: 'ES', from: '2026-01-01', to: '2026-06-30' } });
    assert.deepEqual(requestFromForm({ ...range, to: '2027-06-30' }), { error: PERIOD_ERROR_TEXT['too-long'] });
    assert.deepEqual(requestFromForm({ ...range, projectKey: '' }), { error: BAD_PROJECT_TEXT });
    assert.equal(fieldValue({ label: 'October 2026', value: '2026-10' }), '2026-10');
    assert.equal(fieldValue({ target: { value: ' ES ' } }), 'ES');
  });

  test('error states', () => {
    assert.equal(reportDisplay(null).text, LOAD_FAILED_TEXT);
    assert.equal(reportDisplay({ ok: false, error: { code: 'unknown-project' }, scope: { projectKey: 'XX' } }).state, 'unknown-project');
    assert.equal(reportDisplay({ ok: false, error: { code: 'too-long' } }).text, PERIOD_ERROR_TEXT['too-long']);
  });

  test('minutes as text', () => {
    assert.equal(minutesText(45), '45 min');
    assert.equal(minutesText(185), '3 h 5 min');
    assert.equal(minutesText(3 * 24 * 60 + 120), '3 days 2 h');
    assert.equal(minutesText(null), MISSING);
  });

  test('the Consumer Duty text never says "compliant"', () => {
    for (const p of dutyText({ energy: true })) assert.ok(!/complian/i.test(p.text), p.title);
  });
});

// --- CSV ------------------------------------------------------------------------------

describe('CSV export', () => {
  test('escaping', () => {
    assert.equal(csvField('plain'), 'plain');
    assert.equal(csvField('a, b'), '"a, b"');
    assert.equal(csvField('say "hi"'), '"say ""hi"""');
    assert.equal(csvField('two\nlines'), '"two\nlines"');
    assert.equal(csvField('=SUM(A1)'), "'=SUM(A1)");
    assert.equal(csvField('-1'), "'-1");
    assert.equal(csvField(-1), '-1');
    assert.equal(csvField(null), '');
    assert.equal(csvField(true), 'yes');
    assert.equal(toCsv([['a', 'b'], [1, 2]]), `${BOM}a,b\r\n1,2\r\n`);
  });

  test('ticket columns', async () => {
    const jira = fakeJira({
      flagged: [issue('ES-1', '2026-10-01T09:00:00.000Z', property({ categories: ['bereavement', 'financial'] }))],
      comments: { 'ES-1': [agentReply('2026-10-01T09:45:00.000Z')] },
    });
    const result = await resolvers(jira).getReport({ payload: PAYLOAD });
    const csv = ticketsCsv(result.rows);
    const lines = csv.slice(1).split('\r\n');
    assert.equal(lines[0], TICKET_COLUMNS.join(','));
    assert.equal(lines[1], `ES-1,2026-10-01T09:00:00.000Z,Bereavement; Financial hardship,high,no,pending,,45,yes,yes,${LIFE_CHANGES}`);
    assert.equal(lines[1].split(',').length, TICKET_COLUMNS.length);
  });

  test('no CSV or page field can contain a quote, summary, name, account id or comment text', async () => {
    const flagged = [
      issue('ES-1', '2026-10-01T09:00:00.000Z', property({ status: 'dismissed', decidedAt: '2026-10-02T09:00:00Z', decidedBy: SECRET_ACCOUNT, history: [{ status: 'dismissed', decidedBy: SECRET_ACCOUNT, reopenedAt: '2026-10-01T10:00:00Z', commentId: '5' }], comments: [{ id: '5', signals: [{ category: 'bereavement', evidence: [SECRET_QUOTE] }] }], subjectEvidence: [SECRET_SUMMARY] })),
    ];
    const jira = fakeJira({ flagged, baseline: [issue('ES-9', '2026-10-01T09:00:00.000Z', null)], comments: { 'ES-1': [customerComment('2026-10-01T09:05:00Z'), agentReply('2026-10-01T10:00:00Z')], 'ES-9': [agentReply('2026-10-01T10:00:00Z')] } });
    const r = resolvers(jira);
    const result = await r.getReport({ payload: PAYLOAD });
    const base = await r.getReportBaseline({ payload: PAYLOAD });
    const display = reportDisplay(result);
    const baseline = baselineDisplay(base);
    const everything = [
      JSON.stringify(result),
      JSON.stringify(base),
      JSON.stringify(display),
      ticketsCsv(result.rows),
      summaryCsv(summaryRows(display, baseline, result)),
    ].join('\n');
    for (const secret of ['SECRET', SECRET_ACCOUNT, 'agent-1', 'husband']) assert.ok(!everything.includes(secret), secret);
  });

  test('the summary CSV states the scope and the cap, and leaves a failed figure empty with a reason', async () => {
    const jira = fakeJira({ countOf: (jql) => (jql.includes('caresignalCrisis') ? null : 2), flagged: [], comments: {} });
    const result = await resolvers(jira).getReport({ payload: PAYLOAD });
    const display = reportDisplay(result);
    const rows = summaryRows(display, baselineDisplay({ ok: true, baseline: { tickets: 0, responded: 0, noResponse: 0, notChecked: 0, medianMinutes: null, p90Minutes: null, capped: false, cap: 200, timedOut: 0 } }), result);
    const crisis = rows.find((r) => r[0] === 'Identified' && r[1] === 'Crisis');
    assert.equal(crisis[2], '');
    assert.match(crisis[3], /^couldn't load this figure/);
    assert.ok(rows.some((r) => r[1] === 'Flagged tickets read' && /At most 200/.test(r[3])));
    assert.ok(rows.some((r) => r[1] === 'Period' && r[2] === '2026-10-01 to 2026-10-31' && /Europe\/London/.test(r[3])));
    assert.equal(csvFileName(result.scope, 'summary'), 'caresignal-ES-2026-10-01-to-2026-10-31-summary.csv');
  });
});
