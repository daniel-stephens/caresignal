// Tests for the CareSignal overview dashboard gadget (issue #33): the JQL
// builders and the getDashboard resolver (src/resolvers/dashboard.js) with a
// fake Jira, and the view model (src/frontend/dashboardView.js). Run with
// `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createDashboardResolver,
  createDashboardMedianResolver,
  projectPath,
  waitingScopeJql,
  retryWaitMs,
  WAITING_DAYS,
  MAX_RETRY_WAIT_MS,
  DEFAULT_RETRY_WAIT_MS,
  cleanProjectKey,
  cleanPeriod,
  cleanConfig,
  scopeJql,
  countQueries,
  oldestWaitingJql,
  decidedJql,
  countFrom,
  oldestFrom,
  decisionTimes,
  median,
  CATEGORY_KEYS,
  COUNT_PATH,
  DECISION_CAP,
  DECISION_PAGE_SIZE,
  PERIODS,
  DEFAULT_PERIOD,
} from '../src/resolvers/dashboard.js';
import { SEARCH_PATH } from '../src/resolvers/history.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';
import { CATEGORIES } from '../src/detection/rules.js';
import {
  dashboardDisplay,
  medianDisplay,
  hasSavedConfig,
  cancelConfig,
  unknownProjectText,
  waitingScopeText,
  MEDIAN_LABEL,
  WAITING_DAYS as VIEW_WAITING_DAYS,
  configToSave,
  configFromForm,
  editDefaults,
  fieldValue,
  savedConfig,
  scopeText,
  countText,
  dismissRate,
  durationText,
  periodOptions,
  MISSING,
  BAD_PROJECT_TEXT,
  LOAD_FAILED_TEXT,
  PROJECT_INVALID_TEXT,
} from '../src/frontend/dashboardView.js';

const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => (Object.prototype.hasOwnProperty.call(headers, name) ? headers[name] : null) },
  json: async () => body,
});

// A sleep that records its waits and returns at once.
const fakeSleep = () => {
  const waits = [];
  const sleep = async (ms) => {
    waits.push(ms);
  };
  return { waits, sleep };
};

const quietLogger = () => {
  const errors = [];
  return { errors, error: (m) => errors.push(m) };
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('config', () => {
  test('project keys are trimmed and upper-cased; empty means all projects', () => {
    assert.equal(cleanProjectKey(' sup '), 'SUP');
    assert.equal(cleanProjectKey('ENERGY_2'), 'ENERGY_2');
    assert.equal(cleanProjectKey(''), '');
    assert.equal(cleanProjectKey('   '), '');
    assert.equal(cleanProjectKey(undefined), '');
    assert.equal(cleanProjectKey(null), '');
  });

  test('project keys that could change the JQL are refused, never escaped', () => {
    for (const bad of [
      'SUP" OR project != "X',
      'SUP OR 1=1',
      '1SUP',
      '_SUP',
      'SU-P',
      'SUP\n',
      'SUP\\',
      'SÜP',
      'A'.repeat(256),
      42,
      {},
    ]) {
      assert.equal(cleanProjectKey(bad), bad === 'SUP\n' ? 'SUP' : null, JSON.stringify(bad));
    }
  });

  test('the period is 7, 30 or 90 days, defaulting to 30', () => {
    assert.deepEqual(PERIODS, [7, 30, 90]);
    assert.equal(DEFAULT_PERIOD, 30);
    assert.equal(cleanPeriod('7'), 7);
    assert.equal(cleanPeriod(90), 90);
    for (const bad of [undefined, null, '', 'abc', 14, -30, '30d', 30.5]) assert.equal(cleanPeriod(bad), 30);
  });

  test('cleanConfig keeps an invalid key as null so nothing is searched', () => {
    assert.deepEqual(cleanConfig({ projectKey: 'sup', days: '7' }), { projectKey: 'SUP', days: 7 });
    assert.deepEqual(cleanConfig(undefined), { projectKey: '', days: 30 });
    assert.deepEqual(cleanConfig({ projectKey: 'a b' }), { projectKey: null, days: 30 });
  });
});

describe('JQL builders', () => {
  test('scope: the period alone, or the quoted project and the period', () => {
    assert.equal(scopeJql({ projectKey: '', days: 30 }), 'created >= -30d');
    assert.equal(scopeJql({ days: 7 }), 'created >= -7d');
    assert.equal(scopeJql({ projectKey: 'SUP', days: 90 }), 'project = "SUP" AND created >= -90d');
  });

  test('scope refuses a bad period or key', () => {
    assert.equal(scopeJql({ projectKey: '', days: 14 }), null);
    assert.equal(scopeJql({ projectKey: 'sup', days: 30 }), null);
    assert.equal(scopeJql({ projectKey: 'SUP" OR "1"="1', days: 30 }), null);
    assert.equal(scopeJql({ projectKey: null, days: 30 }), null);
    assert.equal(scopeJql(), null);
    assert.equal(countQueries({ projectKey: 'bad key', days: 30 }), null);
    assert.equal(oldestWaitingJql({ projectKey: '', days: 1 }), null);
    assert.equal(decidedJql({ projectKey: '', days: 1 }), null);
  });

  test('counts use the search aliases, with booleans quoted', () => {
    const q = countQueries({ projectKey: 'SUP', days: 30 });
    const scope = 'project = "SUP" AND created >= -30d';
    assert.equal(q.flagged, `${scope} AND caresignalFlagged = "true"`);
    // PR #52 review round 4 (S2): escalated includes tickets an agent later
    // marked as a support need.
    assert.equal(q.escalated, `${scope} AND (caresignalEscalated = "true" OR caresignalOutcome = "support")`);
    // Review item 9: crisis is ANDed with FLAGGED like every other figure.
    assert.equal(q.crisis, `${scope} AND caresignalFlagged = "true" AND caresignalCrisis = "true"`);
    assert.equal(q.pending, `${scope} AND caresignalFlagged = "true" AND caresignalStatus = "pending"`);
    assert.equal(q.confirmed, `${scope} AND caresignalFlagged = "true" AND caresignalStatus = "confirmed"`);
    assert.equal(q.dismissed, `${scope} AND caresignalFlagged = "true" AND caresignalStatus = "dismissed"`);
    // Review item 1: waiting uses its own wide bound, not the period.
    assert.equal(
      q.waiting,
      'project = "SUP" AND created >= -365d AND caresignalEscalated = "true" AND caresignalStatus = "pending"'
    );
    assert.equal(q['category:medical'], `${scope} AND caresignalFlagged = "true" AND caresignalCategory = "medical"`);
  });

  test('one category count per CareSignal category, and every query but waiting is bounded by the period', () => {
    assert.deepEqual(CATEGORY_KEYS, Object.keys(CATEGORIES));
    assert.equal(CATEGORY_KEYS.length, 6);
    const q = countQueries({ projectKey: '', days: 7 });
    assert.deepEqual(
      Object.keys(q).filter((k) => k.startsWith('category:')),
      CATEGORY_KEYS.map((k) => `category:${k}`)
    );
    for (const [name, jql] of Object.entries(q)) {
      assert.ok(jql.startsWith(name === 'waiting' ? 'created >= -365d AND ' : 'created >= -7d AND '), jql);
    }
  });

  test('the waiting scope is 12 months for every period, and refuses what scopeJql refuses (review item 1)', () => {
    assert.equal(WAITING_DAYS, 365);
    assert.equal(VIEW_WAITING_DAYS, WAITING_DAYS);
    for (const days of PERIODS) {
      assert.equal(waitingScopeJql({ projectKey: '', days }), 'created >= -365d');
      assert.equal(waitingScopeJql({ projectKey: 'SUP', days }), 'project = "SUP" AND created >= -365d');
      assert.ok(oldestWaitingJql({ projectKey: '', days }).startsWith('created >= -365d AND '));
      // The trend figures keep the period.
      assert.ok(decidedJql({ projectKey: '', days }).startsWith(`created >= -${days}d AND `));
    }
    assert.equal(waitingScopeJql({ projectKey: '', days: 14 }), null);
    assert.equal(waitingScopeJql({ projectKey: 'bad key', days: 30 }), null);
    assert.equal(waitingScopeJql(), null);
  });

  test('oldest waiting: escalated and pending, oldest first; decided: confirmed OR dismissed, newest first', () => {
    assert.equal(
      oldestWaitingJql({ projectKey: '', days: 30 }),
      'created >= -365d AND caresignalEscalated = "true" AND caresignalStatus = "pending" ORDER BY created ASC'
    );
    assert.equal(
      decidedJql({ projectKey: 'SUP', days: 7 }),
      'project = "SUP" AND created >= -7d AND caresignalFlagged = "true" AND ' +
        '(caresignalStatus = "confirmed" OR caresignalStatus = "dismissed") ORDER BY created DESC'
    );
  });
});

describe('aggregation helpers', () => {
  test('countFrom reads { count } and nothing else', () => {
    assert.equal(countFrom({ count: 12 }), 12);
    assert.equal(countFrom({ count: 0 }), 0);
    for (const bad of [null, {}, { count: -1 }, { count: '3' }, { count: 1.5 }]) assert.equal(countFrom(bad), null);
  });

  test('oldestFrom keeps only a valid key and the created date', () => {
    assert.deepEqual(
      oldestFrom({ issues: [{ id: '1', key: 'SUP-7', fields: { created: '2026-10-01T09:00:00.000+0000', summary: 'x' } }] }),
      { key: 'SUP-7', created: '2026-10-01T09:00:00.000+0000' }
    );
    assert.equal(oldestFrom({ issues: [] }), null);
    assert.equal(oldestFrom({ issues: [{ key: 'javascript:alert(1)' }] }), null);
    assert.equal(oldestFrom(null), null);
  });

  test('decisionTimes uses decidedAt minus created, for decided tickets only', () => {
    const issue = (created, property) => ({ fields: { created }, properties: { [PROPERTY_KEY]: property } });
    const times = decisionTimes([
      issue('2026-10-01T00:00:00.000Z', { status: 'confirmed', decidedAt: '2026-10-01T02:00:00.000Z' }),
      issue('2026-10-01T00:00:00.000Z', { status: 'dismissed', decidedAt: '2026-10-02T00:00:00.000Z' }),
      issue('2026-10-01T00:00:00.000Z', { status: 'pending', decidedAt: '2026-10-02T00:00:00.000Z' }),
      issue('2026-10-01T00:00:00.000Z', { status: 'confirmed' }),
      issue('not a date', { status: 'confirmed', decidedAt: '2026-10-02T00:00:00.000Z' }),
      issue('2026-10-03T00:00:00.000Z', { status: 'confirmed', decidedAt: '2026-10-02T00:00:00.000Z' }),
      { fields: { created: '2026-10-01T00:00:00.000Z' } },
      null,
    ]);
    assert.deepEqual(times, [2 * HOUR, DAY]);
  });

  test('median of odd and even lists, and of nothing', () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 3, 2]), 2.5);
    assert.equal(median([]), null);
  });
});

// A fake Jira for the resolver. `counts` maps a JQL string to a count (or a
// status code to fail with); searches are answered by `search(body)`. The
// project lookup (GET /rest/api/3/project/{key}, issue #35) is answered by
// `project(key)`, which finds every project unless a test says otherwise.
const fakeJira = ({
  counts = {},
  search = () => response(200, { issues: [], isLast: true }),
  defaultCount = 0,
  project = (key) => response(200, { id: '10000', key }),
} = {}) => {
  const calls = [];
  const requestJira = async (path, init) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ path, init, body });
    if (path.startsWith('/rest/api/3/project/')) {
      const answer = project(decodeURIComponent(path.slice('/rest/api/3/project/'.length)));
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (path === COUNT_PATH) {
      const answer = Object.prototype.hasOwnProperty.call(counts, body.jql) ? counts[body.jql] : defaultCount;
      if (typeof answer === 'function') return answer(body);
      if (answer && typeof answer === 'object' && answer.fail) return response(answer.fail, { errorMessages: ['x'] });
      if (answer instanceof Error) throw answer;
      return response(200, { count: answer });
    }
    if (path === SEARCH_PATH) return search(body);
    return response(404, null);
  };
  return { calls, requestJira };
};

describe('getDashboard', () => {
  const config = { projectKey: 'SUP', days: 30 };
  const q = countQueries(config);

  test('returns every figure, from POST requests as given', async () => {
    const counts = {
      [q.flagged]: 20,
      [q.escalated]: 8,
      [q.support]: 5,
      [q.crisis]: 1,
      [q.pending]: 10,
      [q.confirmed]: 6,
      [q.dismissed]: 4,
      [q.waiting]: 3,
      [q['category:medical']]: 9,
      [q['category:financial']]: 7,
    };
    const jira = fakeJira({
      counts,
      search: (body) => {
        if (body.jql === oldestWaitingJql(config)) {
          return response(200, { issues: [{ id: '5', key: 'SUP-5', fields: { created: '2026-10-20T10:00:00.000Z' } }], isLast: false });
        }
        return response(200, {
          issues: [
            {
              key: 'SUP-1',
              fields: { created: '2026-10-01T00:00:00.000Z' },
              properties: { [PROPERTY_KEY]: { status: 'confirmed', decidedAt: '2026-10-01T04:00:00.000Z', signals: [{ evidence: ['secret quote'] }] } },
            },
          ],
          isLast: true,
        });
      },
    });
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const result = await getDashboard({ payload: { projectKey: ' sup ', days: '30' } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.config, config);
    const o = result.overview;
    assert.deepEqual(
      [o.flagged, o.escalated, o.support, o.crisis, o.pending, o.confirmed, o.dismissed],
      [20, 8, 5, 1, 10, 6, 4]
    );
    assert.deepEqual(
      o.categories.map((c) => [c.key, c.label, c.count]),
      CATEGORY_KEYS.map((k) => [k, CATEGORIES[k], k === 'medical' ? 9 : k === 'financial' ? 7 : 0])
    );
    assert.deepEqual(o.waiting, { count: 3, oldest: { key: 'SUP-5', created: '2026-10-20T10:00:00.000Z' }, days: 365 });
    // The median is its own resolver now (review item 4).
    assert.equal('decision' in o, false);

    // First one project lookup (a GET, issue #35), then 14 counts (the
    // support count is issue #39) and one oldest search; no decided search;
    // all of those POST.
    assert.equal(jira.calls[0].path, projectPath('SUP'));
    assert.equal(jira.calls[0].init.method, 'GET');
    assert.equal(jira.calls.filter((c) => c.path === projectPath('SUP')).length, 1);
    const posts = jira.calls.slice(1);
    assert.equal(posts.filter((c) => c.path === COUNT_PATH).length, 8 + CATEGORY_KEYS.length);
    assert.equal(posts.filter((c) => c.path === SEARCH_PATH).length, 1);
    assert.equal(posts.length, 8 + CATEGORY_KEYS.length + 1);
    assert.ok(posts.every((c) => c.init.method === 'POST' && c.init.headers['Content-Type'] === 'application/json'));
    assert.ok(posts.every((c) => !c.body.properties));
    const oldest = posts.find((c) => c.body.jql === oldestWaitingJql(config)).body;
    assert.deepEqual(oldest, { jql: oldestWaitingJql(config), fields: ['created'], maxResults: 1 });

    // getDashboardMedian: one decided search with the property, nothing of
    // which leaves the resolver but the median.
    const getMedian = createDashboardMedianResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const before = jira.calls.length;
    const med = await getMedian({ payload: { projectKey: ' sup ', days: '30' } });
    assert.deepEqual(med, { ok: true, config, decision: { medianMs: 4 * HOUR, sample: 1, capped: false } });
    assert.ok(!JSON.stringify(med).includes('secret quote'));
    const medianCalls = jira.calls.slice(before);
    assert.equal(medianCalls.length, 1);
    assert.equal(medianCalls[0].path, SEARCH_PATH);
    assert.equal(medianCalls[0].body.jql, decidedJql(config));
    assert.deepEqual(medianCalls[0].body.properties, [PROPERTY_KEY]);
    assert.deepEqual(medianCalls[0].body.fields, ['created']);
  });

  test('a bad project key calls Jira not at all', async () => {
    const jira = fakeJira();
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const result = await getDashboard({ payload: { projectKey: 'SUP" OR "x" = "x' } });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'bad-project');
    const getMedian = createDashboardMedianResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const median = await getMedian({ payload: { projectKey: 'SUP" OR "x" = "x' } });
    assert.equal(median.ok, false);
    assert.equal(median.error.code, 'bad-project');
    assert.equal(jira.calls.length, 0);
  });

  test('no payload means all projects over 30 days (waiting over 12 months)', async () => {
    const jira = fakeJira();
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const result = await getDashboard({});
    assert.equal(result.ok, true);
    assert.deepEqual(result.config, { projectKey: '', days: 30 });
    const waitingJql = [countQueries(result.config).waiting, oldestWaitingJql(result.config)];
    for (const c of jira.calls) {
      assert.ok(c.body.jql.startsWith(waitingJql.includes(c.body.jql) ? 'created >= -365d AND ' : 'created >= -30d AND '));
    }
  });

  test('a waiting ticket created before the period still counts (review item 1)', async () => {
    // Jira here only answers the oldest search when the JQL reaches back 12
    // months, as a 45-day-old pending ticket would need on a 30-day view.
    const jira = fakeJira({
      counts: { [q.waiting]: 1 },
      search: (body) =>
        body.jql.includes('created >= -365d')
          ? response(200, { issues: [{ key: 'SUP-45', fields: { created: '2026-09-17T09:00:00.000Z' } }], isLast: true })
          : response(200, { issues: [], isLast: true }),
    });
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const { overview } = await getDashboard({ payload: config });
    assert.deepEqual(overview.waiting, { count: 1, oldest: { key: 'SUP-45', created: '2026-09-17T09:00:00.000Z' }, days: 365 });
  });

  test('every count a 400 with a project set gives unknown-project (review item 2)', async () => {
    const logger = quietLogger();
    const jira = fakeJira({ defaultCount: { fail: 400 }, search: () => response(400, { errorMessages: ['x'] }) });
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger });
    const result = await getDashboard({ payload: { projectKey: 'SUPP', days: 30 } });
    assert.deepEqual(result, { ok: false, error: { code: 'unknown-project' }, config: { projectKey: 'SUPP', days: 30 } });
    assert.equal(logger.errors.length, 0);
  });

  test('unknown-project needs a project key, and needs every count to be a 400', async () => {
    // No project: a 400 on everything is not about the user's input.
    const allBad = fakeJira({ defaultCount: { fail: 400 } });
    const noProject = await createDashboardResolver({ requestJira: allBad.requestJira, logger: quietLogger() })({ payload: { days: 7 } });
    assert.equal(noProject.ok, true);
    assert.equal(noProject.overview.flagged, null);
    // One count answered: the project exists, the 400s are figure by figure.
    const oneGood = fakeJira({ defaultCount: { fail: 400 }, counts: { [q.flagged]: 4 } });
    const partial = await createDashboardResolver({ requestJira: oneGood.requestJira, logger: quietLogger() })({ payload: config });
    assert.equal(partial.ok, true);
    assert.equal(partial.overview.flagged, 4);
    assert.equal(partial.overview.escalated, null);
    // A mix of 400 and 503: not a clean "unknown project".
    const mixed = fakeJira({ defaultCount: { fail: 400 }, counts: { [q.crisis]: { fail: 503 } } });
    const mixedResult = await createDashboardResolver({ requestJira: mixed.requestJira, logger: quietLogger() })({ payload: config });
    assert.equal(mixedResult.ok, true);
  });

  test('projectPath: only a valid key reaches the URL', () => {
    assert.equal(projectPath('SUP'), '/rest/api/3/project/SUP');
    assert.equal(projectPath('ES_2'), '/rest/api/3/project/ES_2');
    for (const bad of ['', 'sup', '../myself', 'SUP/1', 'SUP?x=1', 'S UP', null, undefined, 12]) {
      assert.equal(projectPath(bad), null, String(bad));
    }
  });

  test('a project Jira does not know gives unknown-project, even though the counts would say 0 (issue #35)', async () => {
    // As found live: approximate-count answers 200 { count: 0 } for key "S".
    const logger = quietLogger();
    const jira = fakeJira({ defaultCount: 0, project: () => response(404, { errorMessages: ['No project could be found with key \'S\'.'] }) });
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger });
    const result = await getDashboard({ payload: { projectKey: 's', days: '7' } });
    assert.deepEqual(result, { ok: false, error: { code: 'unknown-project' }, config: { projectKey: 'S', days: 7 } });
    // One GET, as given, and no count or search at all; nothing logged.
    assert.equal(jira.calls.length, 1);
    assert.equal(jira.calls[0].path, '/rest/api/3/project/S');
    assert.deepEqual(jira.calls[0].init, { method: 'GET', headers: { Accept: 'application/json' } });
    assert.equal(logger.errors.length, 0);
    // The gadget then names the key instead of showing zeros.
    const shown = dashboardDisplay(result);
    assert.equal(shown.state, 'unknown-project');
    assert.equal(shown.text, unknownProjectText('S'));
  });

  test('a 403 from the project lookup is unknown-project too', async () => {
    const jira = fakeJira({ project: () => response(403, null) });
    const result = await createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() })({ payload: config });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'unknown-project');
    assert.equal(jira.calls.length, 1);
  });

  test('no project key: no project lookup', async () => {
    const jira = fakeJira({ project: () => assert.fail('the project must not be looked up') });
    const result = await createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() })({ payload: { days: 30 } });
    assert.equal(result.ok, true);
    assert.ok(jira.calls.every((c) => c.init.method === 'POST'));
  });

  test('a failed project lookup is logged and the counts still run', async () => {
    const logger = quietLogger();
    const jira = fakeJira({ defaultCount: 5, project: () => response(503, null) });
    const result = await createDashboardResolver({ requestJira: jira.requestJira, logger })({ payload: config });
    assert.equal(result.ok, true);
    assert.equal(result.overview.flagged, 5);
    assert.equal(logger.errors.length, 1);
    assert.match(logger.errors[0], /^CareSignal dashboard: project lookup failed: .*503/);
    assert.ok(!logger.errors[0].includes('SUP'));
    // A thrown error (network) is the same: logged, and the counts run.
    const thrown = fakeJira({ defaultCount: 1, project: () => new Error('socket hang up') });
    const thrownResult = await createDashboardResolver({ requestJira: thrown.requestJira, logger: quietLogger() })({ payload: config });
    assert.equal(thrownResult.ok, true);
    // And when the lookup fails, every count a 400 still gives unknown-project.
    const allBad = fakeJira({ defaultCount: { fail: 400 }, project: () => response(500, null) });
    const allBadResult = await createDashboardResolver({ requestJira: allBad.requestJira, logger: quietLogger() })({ payload: config });
    assert.equal(allBadResult.error.code, 'unknown-project');
  });

  test('a 429 on the project lookup is retried once', async () => {
    const logger = quietLogger();
    const { waits, sleep } = fakeSleep();
    let tries = 0;
    const jira = fakeJira({
      project: () => {
        tries += 1;
        return tries === 1 ? response(429, null, { 'Retry-After': '1' }) : response(404, null);
      },
    });
    const result = await createDashboardResolver({ requestJira: jira.requestJira, logger, sleep })({ payload: config });
    assert.equal(result.error.code, 'unknown-project');
    assert.equal(tries, 2);
    assert.deepEqual(waits, [1000]);
    assert.match(logger.errors[0], /^CareSignal dashboard: project lookup rate limited \(HTTP 429\), retrying once in 1000 ms$/);
  });

  test('the consent error from the project lookup is rethrown', async () => {
    const consent = Object.assign(new Error('needs auth'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    const jira = fakeJira({ project: () => consent });
    await assert.rejects(
      () => createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() })({ payload: config }),
      consent
    );
  });

  test('a 429 is retried once after Retry-After, and logged (review item 3)', async () => {
    const logger = quietLogger();
    const { waits, sleep } = fakeSleep();
    let tries = 0;
    const jira = fakeJira({
      defaultCount: 1,
      counts: {
        [q.flagged]: () => {
          tries += 1;
          return tries === 1 ? response(429, null, { 'Retry-After': '1' }) : response(200, { count: 9 });
        },
      },
    });
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger, sleep });
    const { overview } = await getDashboard({ payload: config });
    assert.equal(overview.flagged, 9);
    assert.equal(tries, 2);
    assert.deepEqual(waits, [1000]);
    assert.equal(logger.errors.length, 1);
    assert.match(logger.errors[0], /^CareSignal dashboard: flagged rate limited \(HTTP 429\), retrying once in 1000 ms$/);
  });

  test('a second 429 gives "—" and is logged; the wait is capped', async () => {
    const logger = quietLogger();
    const { waits, sleep } = fakeSleep();
    let tries = 0;
    const jira = fakeJira({
      defaultCount: 1,
      counts: {
        [q.dismissed]: () => {
          tries += 1;
          return response(429, null, { 'Retry-After': '120' });
        },
      },
    });
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger, sleep });
    const { overview } = await getDashboard({ payload: config });
    assert.equal(overview.dismissed, null);
    assert.equal(overview.flagged, 1);
    assert.equal(tries, 2);
    assert.deepEqual(waits, [MAX_RETRY_WAIT_MS]);
    assert.equal(logger.errors.length, 2);
    assert.match(logger.errors[1], /^CareSignal dashboard: dismissed failed: .*429/);
    assert.ok(logger.errors.every((m) => !m.includes('SUP')));
  });

  test('retryWaitMs: Retry-After seconds or date, a default, and a cap', () => {
    const now = Date.parse('2026-11-01T12:00:00.000Z');
    assert.equal(retryWaitMs(response(429, null, { 'Retry-After': '1' }), now), 1000);
    assert.equal(retryWaitMs(response(429, null, {}), now), DEFAULT_RETRY_WAIT_MS);
    assert.equal(retryWaitMs(response(429, null, { 'Retry-After': '30' }), now), MAX_RETRY_WAIT_MS);
    assert.equal(retryWaitMs(response(429, null, { 'Retry-After': 'Sun, 01 Nov 2026 12:00:01 GMT' }), now), 1000);
    assert.equal(retryWaitMs(response(429, null, { 'Retry-After': 'soon' }), now), DEFAULT_RETRY_WAIT_MS);
    // Well inside the 25 s Forge function limit, even with every figure waiting.
    assert.ok(MAX_RETRY_WAIT_MS <= 2000);
  });

  test('the median search retries a 429 too', async () => {
    const { waits, sleep } = fakeSleep();
    let tries = 0;
    const jira = fakeJira({
      search: () => {
        tries += 1;
        return tries === 1 ? response(429, null) : response(200, { issues: [], isLast: true });
      },
    });
    const getMedian = createDashboardMedianResolver({ requestJira: jira.requestJira, logger: quietLogger(), sleep });
    const result = await getMedian({ payload: config });
    assert.deepEqual(result.decision, { medianMs: null, sample: 0, capped: false });
    assert.deepEqual(waits, [DEFAULT_RETRY_WAIT_MS]);
  });

  test('a failed query gives null for that figure only; 4xx not logged, 5xx logged without the JQL', async () => {
    const logger = quietLogger();
    const jira = fakeJira({
      counts: { [q.crisis]: { fail: 400 }, [q.dismissed]: { fail: 503 }, [q['category:abuse']]: new Error('socket hang up') },
      defaultCount: 2,
      search: (body) => (body.jql === oldestWaitingJql(config) ? response(500, null) : response(403, null)),
    });
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger, sleep: fakeSleep().sleep });
    const result = await getDashboard({ payload: config });
    assert.equal(result.ok, true);
    const o = result.overview;
    assert.equal(o.crisis, null);
    assert.equal(o.dismissed, null);
    assert.equal(o.flagged, 2);
    assert.equal(o.categories.find((c) => c.key === 'abuse').count, null);
    assert.equal(o.categories.find((c) => c.key === 'medical').count, 2);
    assert.deepEqual(o.waiting, { count: 2, oldest: null, days: 365 });
    // 503, the thrown error and the 500 are logged; the 400 is not.
    assert.equal(logger.errors.length, 3);
    assert.ok(logger.errors.every((m) => m.startsWith('CareSignal dashboard: ') && !m.includes('SUP')));
    // The median: a 403 gives null and is not logged.
    const medLogger = quietLogger();
    const med = await createDashboardMedianResolver({ requestJira: jira.requestJira, logger: medLogger })({ payload: config });
    assert.deepEqual(med, { ok: true, config, decision: null });
    assert.equal(medLogger.errors.length, 0);
  });

  test('the consent error is rethrown so Forge can ask for access', async () => {
    const consent = Object.assign(new Error('needs auth'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    const getDashboard = createDashboardResolver({
      requestJira: async () => {
        throw consent;
      },
      logger: quietLogger(),
    });
    await assert.rejects(() => getDashboard({ payload: config }), consent);
  });

  test('no oldest ticket when the waiting count is 0', async () => {
    const jira = fakeJira({
      counts: { [q.waiting]: 0 },
      search: () => response(200, { issues: [{ key: 'SUP-9', fields: { created: '2026-10-01T00:00:00.000Z' } }], isLast: true }),
    });
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const { overview } = await getDashboard({ payload: config });
    assert.deepEqual(overview.waiting, { count: 0, oldest: null, days: 365 });
  });

  test('the decision sample is paged with nextPageToken and capped at 200 (review item 4)', async () => {
    const pageOf = (n, start) =>
      Array.from({ length: n }, (_, i) => ({
        key: `SUP-${start + i}`,
        fields: { created: '2026-10-01T00:00:00.000Z' },
        properties: { [PROPERTY_KEY]: { status: 'confirmed', decidedAt: new Date(Date.parse('2026-10-01T00:00:00.000Z') + (start + i) * HOUR).toISOString() } },
      }));
    let page = 0;
    const jira = fakeJira({
      search: (body) => {
        if (body.maxResults === 1) return response(200, { issues: [], isLast: true });
        const issues = pageOf(body.maxResults, page * DECISION_PAGE_SIZE);
        page += 1;
        return response(200, { issues, nextPageToken: `t${page}`, isLast: false });
      },
    });
    const getMedian = createDashboardMedianResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const { decision } = await getMedian({ payload: config });
    assert.equal(DECISION_CAP, 200);
    const decided = jira.calls.filter((c) => c.path === SEARCH_PATH);
    assert.equal(decided.length, DECISION_CAP / DECISION_PAGE_SIZE);
    assert.equal(decided[0].body.nextPageToken, undefined);
    assert.equal(decided[1].body.nextPageToken, 't1');
    assert.deepEqual(decision, { medianMs: 99.5 * HOUR, sample: DECISION_CAP, capped: true });
  });

  test('needs a requester', () => {
    assert.throws(() => createDashboardResolver({}), TypeError);
    assert.throws(() => createDashboardMedianResolver({}), TypeError);
  });
});

describe('view model', () => {
  const NOW = Date.parse('2026-11-01T12:00:00.000Z');
  const full = {
    ok: true,
    config: { projectKey: 'SUP', days: 7 },
    overview: {
      flagged: 20,
      escalated: 8,
      support: 4,
      crisis: 1,
      pending: 10,
      confirmed: 6,
      dismissed: 2,
      categories: CATEGORY_KEYS.map((key, i) => ({ key, label: CATEGORIES[key], count: i === 0 ? null : i - 1 })),
      waiting: { count: 3, oldest: { key: 'SUP-5', created: '2026-10-29T10:00:00.000Z' }, days: 365 },
    },
  };

  test('a full result', () => {
    const shown = dashboardDisplay(full, NOW);
    assert.equal(shown.state, 'ready');
    assert.equal(shown.scope, 'SUP · last 7 days');
    assert.deepEqual(shown.tiles, [
      { label: 'Flagged', value: '20', crisis: false },
      { label: 'Escalated', value: '8', crisis: false },
      { label: 'Support needs', value: '4', crisis: false },
      { label: 'Crisis', value: '1', crisis: true },
    ]);
    assert.deepEqual(
      shown.review.items.map((i) => [i.label, i.value]),
      [
        ['Pending review', '10'],
        ['Confirmed', '6'],
        ['Dismissed', '2'],
      ]
    );
    assert.equal(shown.review.dismissRate, '25%');
    assert.equal(shown.categories.rows[0].count, MISSING);
    assert.deepEqual(shown.categories.missing, [CATEGORIES[CATEGORY_KEYS[0]]]);
    // Only known counts above 0 go in the chart.
    assert.deepEqual(
      shown.categories.chart.map((c) => c.count),
      [1, 2, 3, 4]
    );
    assert.equal(shown.categories.empty, false);
    // Review items 1 and 6: the wide bound is labelled, and the age says
    // "created", not "waiting".
    assert.deepEqual(shown.waiting, {
      count: '3',
      scope: 'All pending (last 12 months)',
      oldest: { key: 'SUP-5', href: '/browse/SUP-5', age: 'created 3 days ago' },
      empty: false,
    });
    assert.equal('decision' in shown, false);
  });

  test('the oldest ticket age is "created ... ago", or says the date is unknown (review item 6)', () => {
    const at = (created) =>
      dashboardDisplay({ ...full, overview: { ...full.overview, waiting: { count: 1, oldest: { key: 'SUP-1', created }, days: 365 } } }, NOW)
        .waiting.oldest.age;
    assert.equal(at('2026-11-01T11:30:00.000Z'), 'created under 1 hour ago');
    assert.equal(at('2026-09-22T12:00:00.000Z'), 'created 40 days ago');
    assert.equal(at('not a date'), 'created date unknown');
    assert.equal(at(undefined), 'created date unknown');
    assert.equal(at('2026-11-02T12:00:00.000Z'), 'created date unknown');
  });

  test('the waiting scope label', () => {
    assert.equal(waitingScopeText(365), 'All pending (last 12 months)');
    assert.equal(waitingScopeText(), 'All pending (last 12 months)');
    assert.equal(waitingScopeText(180), 'All pending (last 180 days)');
    assert.equal(waitingScopeText('x'), 'All pending (last 12 months)');
  });

  test('the median line, from getDashboardMedian (review items 4 and 7)', () => {
    assert.equal(MEDIAN_LABEL, 'Median time to decision (decided tickets only)');
    assert.deepEqual(medianDisplay({ ok: true, decision: { medianMs: 5 * HOUR, sample: 8, capped: false } }), {
      label: MEDIAN_LABEL,
      text: '5 hours',
      note: '8 decided tickets',
    });
    assert.deepEqual(medianDisplay({ ok: true, decision: { medianMs: 2 * DAY, sample: 200, capped: true } }), {
      label: MEDIAN_LABEL,
      text: '2 days',
      note: 'latest 200 decided tickets',
    });
    assert.equal(medianDisplay({ ok: true, decision: { medianMs: HOUR, sample: 1, capped: false } }).note, '1 decided ticket');
    for (const none of [
      null,
      undefined,
      { ok: false, error: { code: 'bad-project' } },
      { ok: true, decision: null },
      { ok: true, decision: { medianMs: null, sample: 0, capped: false } },
      { ok: true, decision: { medianMs: NaN, sample: 3 } },
    ]) {
      assert.equal(medianDisplay(none), null, JSON.stringify(none));
    }
  });

  test('missing figures show as a dash and nothing breaks', () => {
    const shown = dashboardDisplay({ ok: true, config: {}, overview: { categories: null, waiting: null } }, NOW);
    assert.equal(shown.state, 'ready');
    assert.equal(shown.scope, 'All service desk projects · last 30 days');
    assert.ok(shown.tiles.every((t) => t.value === MISSING && t.crisis === false));
    assert.ok(shown.review.items.every((i) => i.value === MISSING));
    assert.equal(shown.review.dismissRate, MISSING);
    assert.deepEqual(shown.categories, { rows: [], chart: [], missing: [], empty: false });
    assert.deepEqual(shown.waiting, { count: MISSING, scope: 'All pending (last 12 months)', oldest: null, empty: false });
  });

  test('all categories zero is "empty"; zero waiting is "empty"', () => {
    const shown = dashboardDisplay(
      {
        ok: true,
        config: {},
        overview: { categories: CATEGORY_KEYS.map((key) => ({ key, label: CATEGORIES[key], count: 0 })), waiting: { count: 0, oldest: null } },
      },
      NOW
    );
    assert.equal(shown.categories.empty, true);
    assert.equal(shown.waiting.empty, true);
  });

  test('an unsafe oldest key is never linked', () => {
    const shown = dashboardDisplay({ ...full, overview: { ...full.overview, waiting: { count: 1, oldest: { key: '//evil.example' } } } }, NOW);
    assert.equal(shown.waiting.oldest, null);
  });

  test('errors', () => {
    assert.deepEqual(dashboardDisplay(null), { state: 'error', text: LOAD_FAILED_TEXT });
    assert.deepEqual(dashboardDisplay({ ok: false, error: { code: 'unexpected' } }), { state: 'error', text: LOAD_FAILED_TEXT });
    assert.deepEqual(dashboardDisplay({ ok: false, error: { code: 'bad-project' } }), { state: 'bad-project', text: BAD_PROJECT_TEXT });
  });

  test('unknown-project names the key (review item 2)', () => {
    const shown = dashboardDisplay({ ok: false, error: { code: 'unknown-project' }, config: { projectKey: 'SUPP', days: 30 } });
    assert.equal(shown.state, 'unknown-project');
    assert.equal(shown.text, unknownProjectText('SUPP'));
    assert.match(shown.text, /^Project SUPP not found, or you can't see it\./);
    assert.match(dashboardDisplay({ ok: false, error: { code: 'unknown-project' } }).text, /^Project in this gadget not found/);
  });

  test('small helpers', () => {
    assert.equal(countText(0), '0');
    assert.equal(countText(null), MISSING);
    assert.equal(dismissRate(0, 0), MISSING);
    assert.equal(dismissRate(1, null), MISSING);
    assert.equal(dismissRate(2, 1), '33%');
    assert.equal(durationText(30 * 60 * 1000), 'under 1 hour');
    assert.equal(durationText(HOUR), '1 hour');
    assert.equal(durationText(DAY + HOUR), '1 day');
    assert.equal(durationText(NaN), MISSING);
    assert.equal(durationText(-1), MISSING);
    assert.equal(scopeText({ projectKey: '', days: 90 }), 'All service desk projects · last 90 days');
    assert.deepEqual(periodOptions(), [
      { label: 'Last 7 days', value: '7' },
      { label: 'Last 30 days', value: '30' },
      { label: 'Last 90 days', value: '90' },
    ]);
  });

  test('edit: what is saved, and the saved config read back', () => {
    assert.deepEqual(configToSave({ projectKey: ' sup ', days: '7' }), { config: { projectKey: 'SUP', days: 7 } });
    assert.deepEqual(configToSave({ projectKey: '', days: '90' }), { config: { projectKey: '', days: 90 } });
    assert.deepEqual(configToSave({ projectKey: 'not valid', days: '7' }), { error: PROJECT_INVALID_TEXT });
    assert.deepEqual(savedConfig(undefined), { projectKey: '', days: 30 });
    assert.deepEqual(savedConfig({ projectKey: 'SUP', days: 90 }), { projectKey: 'SUP', days: 90 });
    assert.deepEqual(savedConfig({ projectKey: 5, days: 'x' }), { projectKey: '', days: 30 });
  });

  test('edit: Save submits the key as typed, from the form values (issue #35)', () => {
    // What useForm's handleSubmit passes to save() after typing "ES" and
    // choosing "Last 7 days".
    assert.deepEqual(configFromForm({ projectKey: 'ES', days: '7' }), { config: { projectKey: 'ES', days: 7 } });
    assert.deepEqual(configFromForm({ projectKey: ' es ', days: '90' }), { config: { projectKey: 'ES', days: 90 } });
    // Emptied: all projects.
    assert.deepEqual(configFromForm({ projectKey: '', days: '30' }), { config: { projectKey: '', days: 30 } });
    // If useForm ever stores the raw onChange event, its value is still used.
    assert.deepEqual(configFromForm({ projectKey: { target: { value: 'ES' } }, days: { target: { value: '90' } } }), {
      config: { projectKey: 'ES', days: 90 },
    });
    assert.deepEqual(configFromForm({ projectKey: 'E S', days: '7' }), { error: PROJECT_INVALID_TEXT });
    assert.deepEqual(configFromForm(undefined), { config: { projectKey: '', days: 30 } });
    assert.equal(fieldValue(7), '7');
    assert.equal(fieldValue(null), '');
    assert.equal(fieldValue({}), '');
    // The form starts from the saved values; the period as the radio's string.
    assert.deepEqual(editDefaults({ projectKey: 'SUP', days: 90 }), { projectKey: 'SUP', days: '90' });
    assert.deepEqual(editDefaults({}), { projectKey: '', days: '30' });
    // Round trip: the defaults, saved unchanged, give the same config.
    assert.deepEqual(configFromForm(editDefaults({ projectKey: 'SUP', days: 7 })), { config: { projectKey: 'SUP', days: 7 } });
  });

  test('edit: the project Textfield is uncontrolled, in a UI Kit Form (issue #35)', () => {
    // A controlled Textfield (`value` + onChange state) dropped keystrokes
    // live. Guard against it coming back: the edit form uses Form + useForm,
    // the fields get their props from register() (defaultValue, never
    // value), and Save is the Form's submit button.
    const source = readFileSync(new URL('../src/frontend/dashboard.jsx', import.meta.url), 'utf8');
    const textfields = source.match(/<Textfield\b[^>]*\/>/g) || [];
    assert.equal(textfields.length, 1);
    assert.match(textfields[0], /\{\.\.\.register\(PROJECT_FIELD\)\}/);
    assert.doesNotMatch(textfields[0], /\bvalue=/);
    const radio = source.match(/<RadioGroup\b[\s\S]*?\/>/)[0];
    assert.match(radio, /register\(PERIOD_FIELD\)/);
    assert.doesNotMatch(radio, /\bvalue=/);
    assert.match(source, /useForm\(\{ defaultValues: editDefaults\(initial\) \}\)/);
    assert.match(source, /<Form onSubmit=\{handleSubmit\(save\)\}>/);
    assert.match(source, /<Button appearance="primary" type="submit"/);
  });

  test('edit: Cancel resubmits the saved config unchanged, only when there is one (review item 8)', () => {
    assert.equal(hasSavedConfig(undefined), false);
    assert.equal(hasSavedConfig(null), false);
    assert.equal(hasSavedConfig({}), false);
    assert.equal(hasSavedConfig('x'), false);
    assert.equal(hasSavedConfig({ projectKey: '' }), true);
    assert.equal(hasSavedConfig({ days: 7 }), true);
    assert.equal(cancelConfig(undefined), null);
    assert.equal(cancelConfig({}), null);
    assert.deepEqual(cancelConfig({ projectKey: 'SUP', days: 90 }), { projectKey: 'SUP', days: 90 });
    assert.deepEqual(cancelConfig({ projectKey: '', days: 7, other: 'x' }), { projectKey: '', days: 7 });
    assert.deepEqual(cancelConfig({ days: 30 }), { days: 30 });
  });
});
