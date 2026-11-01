// Tests for the CareSignal overview dashboard gadget (issue #33): the JQL
// builders and the getDashboard resolver (src/resolvers/dashboard.js) with a
// fake Jira, and the view model (src/frontend/dashboardView.js). Run with
// `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  createDashboardResolver,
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
  configToSave,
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

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
});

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
    assert.equal(q.escalated, `${scope} AND caresignalEscalated = "true"`);
    assert.equal(q.crisis, `${scope} AND caresignalCrisis = "true"`);
    assert.equal(q.pending, `${scope} AND caresignalFlagged = "true" AND caresignalStatus = "pending"`);
    assert.equal(q.confirmed, `${scope} AND caresignalFlagged = "true" AND caresignalStatus = "confirmed"`);
    assert.equal(q.dismissed, `${scope} AND caresignalFlagged = "true" AND caresignalStatus = "dismissed"`);
    assert.equal(q.waiting, `${scope} AND caresignalEscalated = "true" AND caresignalStatus = "pending"`);
    assert.equal(q['category:medical'], `${scope} AND caresignalFlagged = "true" AND caresignalCategory = "medical"`);
  });

  test('one category count per CareSignal category, and every query is bounded by the period', () => {
    assert.deepEqual(CATEGORY_KEYS, Object.keys(CATEGORIES));
    assert.equal(CATEGORY_KEYS.length, 6);
    const q = countQueries({ projectKey: '', days: 7 });
    assert.deepEqual(
      Object.keys(q).filter((k) => k.startsWith('category:')),
      CATEGORY_KEYS.map((k) => `category:${k}`)
    );
    for (const jql of Object.values(q)) assert.ok(jql.startsWith('created >= -7d AND '), jql);
  });

  test('oldest waiting: escalated and pending, oldest first; decided: confirmed OR dismissed, newest first', () => {
    assert.equal(
      oldestWaitingJql({ projectKey: '', days: 30 }),
      'created >= -30d AND caresignalEscalated = "true" AND caresignalStatus = "pending" ORDER BY created ASC'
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
// status code to fail with); searches are answered by `search(body)`.
const fakeJira = ({ counts = {}, search = () => response(200, { issues: [], isLast: true }), defaultCount = 0 } = {}) => {
  const calls = [];
  const requestJira = async (path, init) => {
    const body = JSON.parse(init.body);
    calls.push({ path, init, body });
    if (path === COUNT_PATH) {
      const answer = Object.prototype.hasOwnProperty.call(counts, body.jql) ? counts[body.jql] : defaultCount;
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
      [o.flagged, o.escalated, o.crisis, o.pending, o.confirmed, o.dismissed],
      [20, 8, 1, 10, 6, 4]
    );
    assert.deepEqual(
      o.categories.map((c) => [c.key, c.label, c.count]),
      CATEGORY_KEYS.map((k) => [k, CATEGORIES[k], k === 'medical' ? 9 : k === 'financial' ? 7 : 0])
    );
    assert.deepEqual(o.waiting, { count: 3, oldest: { key: 'SUP-5', created: '2026-10-20T10:00:00.000Z' } });
    assert.deepEqual(o.decision, { medianMs: 4 * HOUR, sample: 1, capped: false });
    // No ticket text ever leaves the resolver.
    assert.ok(!JSON.stringify(result).includes('secret quote'));

    // 13 counts, one oldest search, one decided search; all POST.
    assert.equal(jira.calls.filter((c) => c.path === COUNT_PATH).length, 7 + CATEGORY_KEYS.length);
    assert.equal(jira.calls.filter((c) => c.path === SEARCH_PATH).length, 2);
    assert.ok(jira.calls.every((c) => c.init.method === 'POST' && c.init.headers['Content-Type'] === 'application/json'));
    const oldest = jira.calls.find((c) => c.body.jql === oldestWaitingJql(config)).body;
    assert.deepEqual(oldest, { jql: oldestWaitingJql(config), fields: ['created'], maxResults: 1 });
    const decided = jira.calls.find((c) => c.body.jql === decidedJql(config)).body;
    assert.deepEqual(decided.properties, [PROPERTY_KEY]);
    assert.deepEqual(decided.fields, ['created']);
  });

  test('a bad project key calls Jira not at all', async () => {
    const jira = fakeJira();
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const result = await getDashboard({ payload: { projectKey: 'SUP" OR "x" = "x' } });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'bad-project');
    assert.equal(jira.calls.length, 0);
  });

  test('no payload means all projects over 30 days', async () => {
    const jira = fakeJira();
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const result = await getDashboard({});
    assert.equal(result.ok, true);
    assert.deepEqual(result.config, { projectKey: '', days: 30 });
    assert.ok(jira.calls.every((c) => c.body.jql.startsWith('created >= -30d AND ')));
  });

  test('a failed query gives null for that figure only; 4xx not logged, 5xx logged without the JQL', async () => {
    const logger = quietLogger();
    const jira = fakeJira({
      counts: { [q.crisis]: { fail: 400 }, [q.dismissed]: { fail: 503 }, [q['category:abuse']]: new Error('socket hang up') },
      defaultCount: 2,
      search: (body) => (body.jql === oldestWaitingJql(config) ? response(500, null) : response(429, null)),
    });
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger });
    const result = await getDashboard({ payload: config });
    assert.equal(result.ok, true);
    const o = result.overview;
    assert.equal(o.crisis, null);
    assert.equal(o.dismissed, null);
    assert.equal(o.flagged, 2);
    assert.equal(o.categories.find((c) => c.key === 'abuse').count, null);
    assert.equal(o.categories.find((c) => c.key === 'medical').count, 2);
    assert.deepEqual(o.waiting, { count: 2, oldest: null });
    assert.equal(o.decision, null);
    // 503, the thrown error and the 500 are logged; the 400 and 429 are not.
    assert.equal(logger.errors.length, 3);
    assert.ok(logger.errors.every((m) => m.startsWith('CareSignal dashboard: ') && !m.includes('SUP')));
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
    assert.deepEqual(overview.waiting, { count: 0, oldest: null });
  });

  test('the decision sample is paged with nextPageToken and capped', async () => {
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
    const getDashboard = createDashboardResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const { overview } = await getDashboard({ payload: config });
    const decided = jira.calls.filter((c) => c.path === SEARCH_PATH && c.body.maxResults !== 1);
    assert.equal(decided.length, DECISION_CAP / DECISION_PAGE_SIZE);
    assert.equal(decided[0].body.nextPageToken, undefined);
    assert.equal(decided[1].body.nextPageToken, 't1');
    assert.deepEqual(overview.decision, { medianMs: 249.5 * HOUR, sample: DECISION_CAP, capped: true });
  });

  test('needs a requester', () => {
    assert.throws(() => createDashboardResolver({}), TypeError);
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
      crisis: 1,
      pending: 10,
      confirmed: 6,
      dismissed: 2,
      categories: CATEGORY_KEYS.map((key, i) => ({ key, label: CATEGORIES[key], count: i === 0 ? null : i - 1 })),
      waiting: { count: 3, oldest: { key: 'SUP-5', created: '2026-10-29T10:00:00.000Z' } },
      decision: { medianMs: 5 * HOUR, sample: 8, capped: false },
    },
  };

  test('a full result', () => {
    const shown = dashboardDisplay(full, NOW);
    assert.equal(shown.state, 'ready');
    assert.equal(shown.scope, 'SUP · last 7 days');
    assert.deepEqual(shown.tiles, [
      { label: 'Flagged', value: '20', crisis: false },
      { label: 'Escalated', value: '8', crisis: false },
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
    assert.deepEqual(shown.waiting, { count: '3', oldest: { key: 'SUP-5', href: '/browse/SUP-5', age: '3 days' }, empty: false });
    assert.deepEqual(shown.decision, { text: '5 hours', sample: 8, capped: false });
  });

  test('missing figures show as a dash and nothing breaks', () => {
    const shown = dashboardDisplay({ ok: true, config: {}, overview: { categories: null, waiting: null, decision: null } }, NOW);
    assert.equal(shown.state, 'ready');
    assert.equal(shown.scope, 'All service desk projects · last 30 days');
    assert.ok(shown.tiles.every((t) => t.value === MISSING && t.crisis === false));
    assert.ok(shown.review.items.every((i) => i.value === MISSING));
    assert.equal(shown.review.dismissRate, MISSING);
    assert.deepEqual(shown.categories, { rows: [], chart: [], missing: [], empty: false });
    assert.deepEqual(shown.waiting, { count: MISSING, oldest: null, empty: false });
    assert.equal(shown.decision, null);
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
});
