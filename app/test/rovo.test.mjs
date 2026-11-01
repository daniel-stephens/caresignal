// Tests for the CareSignal Insights Rovo agent (issue #42): the action inputs
// and period mapping, the JQL each action sends (checked against the
// dashboard gadget's, so the two stay in step), the answers, failed queries,
// data minimisation, and the manifest. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

import {
  createInsightsActions,
  actionPeriod,
  actionCategory,
  figure,
  PERIOD_PHRASES,
  UNAVAILABLE,
  COUNTS_NOTE,
  MEDIAN_NOTE,
  ERROR_TEXT,
} from '../src/rovo/insights.js';
import {
  countQueries,
  oldestWaitingJql,
  decidedJql,
  projectPath,
  COUNT_PATH,
  CATEGORY_KEYS,
  PERIODS,
  DEFAULT_PERIOD,
} from '../src/resolvers/dashboard.js';
import { SEARCH_PATH } from '../src/resolvers/history.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';
import { CATEGORIES } from '../src/detection/rules.js';
import * as rovoEntry from '../src/rovo/index.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-11-01T12:00:00.000Z');

const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => (Object.prototype.hasOwnProperty.call(headers, name) ? headers[name] : null) },
  json: async () => body,
});

const quietLogger = () => {
  const errors = [];
  return { errors, error: (m) => errors.push(m) };
};

// Ticket text that must never reach an answer: the fake Jira puts it in
// every search result, as Jira would if it were asked for it.
const SECRET = {
  summary: 'SECRET SUMMARY my husband died last week',
  quote: 'SECRET QUOTE I cannot afford my meter',
  name: 'SECRET NAME Mrs Example',
  comment: 'SECRET COMMENT please call me',
};

const leakyIssue = (key, created, property = {}) => ({
  id: key.replace(/\D/g, ''),
  key,
  fields: {
    created,
    summary: SECRET.summary,
    description: SECRET.comment,
    reporter: { displayName: SECRET.name, accountId: 'qm:1' },
    comment: { comments: [{ body: SECRET.comment }] },
  },
  properties: {
    [PROPERTY_KEY]: { signals: [{ category: 'bereavement', evidence: [SECRET.quote] }], ...property },
  },
});

/**
 * A fake Jira. `counts` maps JQL to a count, { fail: status }, an Error or a
 * function; anything else gets `defaultCount`. `search` answers the search
 * calls; `project` answers the project lookup.
 */
const fakeJira = ({
  counts = {},
  defaultCount = 0,
  search = () => response(200, { issues: [], isLast: true }),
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
  const jqls = (path) => calls.filter((c) => c.path === path).map((c) => c.body.jql);
  return { calls, requestJira, jqls };
};

const actionsFor = (jira, extra = {}) =>
  createInsightsActions({ requestJira: jira.requestJira, logger: quietLogger(), sleep: async () => {}, now: () => NOW, ...extra });

// Every key anywhere in an answer.
const allKeys = (value, keys = new Set()) => {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, keys));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      keys.add(k);
      allKeys(v, keys);
    }
  }
  return keys;
};

describe('inputs', () => {
  test('every documented phrase maps to one of the gadget periods', () => {
    assert.deepEqual(Object.keys(PERIOD_PHRASES).map(Number), PERIODS);
    for (const [days, phrases] of Object.entries(PERIOD_PHRASES)) {
      for (const phrase of phrases) assert.equal(actionPeriod(phrase).days, Number(days), phrase);
    }
  });

  test('the demo and common phrasings', () => {
    assert.equal(actionPeriod('this month').days, 30);
    assert.equal(actionPeriod('Last Month').days, 30);
    assert.equal(actionPeriod('  in the   last  month ').days, 30);
    assert.equal(actionPeriod('over the past week').days, 7);
    assert.equal(actionPeriod('the last quarter').days, 90);
    assert.equal(actionPeriod('last 3 months').days, 90);
    assert.equal(actionPeriod(7).days, 7);
    assert.equal(actionPeriod(90).days, 90);
    assert.equal(actionPeriod('30').days, 30);
  });

  test('no period is 30 days, and says so', () => {
    for (const value of [undefined, null, '', '   ']) {
      const period = actionPeriod(value);
      assert.equal(period.days, DEFAULT_PERIOD);
      assert.match(period.note, /No period was given, so this is the last 30 days/);
    }
  });

  test('a calendar phrase says it is counted back from now', () => {
    assert.equal(actionPeriod('this month').note, '"this month" is counted as the last 30 days up to now, not as a calendar month.');
    assert.equal(actionPeriod('last quarter').note, '"last quarter" is counted as the last 90 days up to now, not as a calendar quarter.');
    assert.equal(actionPeriod('last 30 days').note, null);
    assert.equal(actionPeriod('last 3 months').note, null);
  });

  test('anything else is refused, never guessed', () => {
    for (const value of ['today', 'yesterday', 'this year', '14', 14, 365, 0, -30, '30 days ago', 'since March', '7; DROP', {}, [], true]) {
      assert.equal(actionPeriod(value).days, null, String(value));
    }
  });

  test('categories: a key or a label, in any case; nothing else', () => {
    for (const key of CATEGORY_KEYS) {
      assert.equal(actionCategory(key), key);
      assert.equal(actionCategory(` ${key.toUpperCase()} `), key);
      assert.equal(actionCategory(CATEGORIES[key]), key);
    }
    assert.equal(actionCategory('Financial hardship'), 'financial');
    for (const value of [undefined, null, '', 'grief', 'bereavement" OR project = "X', 3, {}]) {
      assert.equal(actionCategory(value), null, String(value));
    }
  });

  test('figure: a count, or the unavailable text, never a made-up number', () => {
    assert.equal(figure(0), 0);
    assert.equal(figure(12), 12);
    for (const value of [null, undefined, -1, 1.5, NaN, '3']) assert.equal(figure(value), UNAVAILABLE);
  });
});

describe('JQL, in step with the gadget', () => {
  const config = { projectKey: 'ES', days: 30 };

  test('the category median adds the same category clause as its count; the gadget JQL is unchanged', () => {
    assert.equal(
      countQueries(config)['category:bereavement'],
      'project = "ES" AND created >= -30d AND caresignalFlagged = "true" AND caresignalCategory = "bereavement"'
    );
    assert.equal(
      decidedJql(config, 'bereavement'),
      'project = "ES" AND created >= -30d AND caresignalFlagged = "true" AND caresignalCategory = "bereavement" AND (caresignalStatus = "confirmed" OR caresignalStatus = "dismissed") ORDER BY created DESC'
    );
    assert.equal(
      decidedJql(config),
      'project = "ES" AND created >= -30d AND caresignalFlagged = "true" AND (caresignalStatus = "confirmed" OR caresignalStatus = "dismissed") ORDER BY created DESC'
    );
    assert.equal(decidedJql(config, 'grief'), null);
    assert.equal(decidedJql(config, 'bereavement" OR project = "X'), null);
    assert.equal(decidedJql({ projectKey: 'ES', days: 14 }, 'bereavement'), null);
  });

  test('get-overview sends exactly the gadget queries', async () => {
    const jira = fakeJira();
    await actionsFor(jira).getOverview({ projectKey: 'es', period: 'this month' });
    assert.equal(jira.calls[0].path, projectPath('ES'));
    assert.deepEqual(new Set(jira.jqls(COUNT_PATH)), new Set(Object.values(countQueries(config))));
    assert.equal(jira.jqls(COUNT_PATH).length, Object.keys(countQueries(config)).length);
    assert.deepEqual(jira.jqls(SEARCH_PATH), [oldestWaitingJql(config)]);
  });

  test('get-category-stats sends the gadget category count and the category median', async () => {
    const jira = fakeJira();
    await actionsFor(jira).getCategoryStats({ category: 'Bereavement', projectKey: 'ES', period: 'last month' });
    assert.equal(jira.calls[0].path, projectPath('ES'));
    assert.deepEqual(jira.jqls(COUNT_PATH), [countQueries(config)['category:bereavement']]);
    assert.deepEqual(jira.jqls(SEARCH_PATH), [decidedJql(config, 'bereavement')]);
    const search = jira.calls.find((c) => c.path === SEARCH_PATH).body;
    assert.deepEqual(search.fields, ['created']);
    assert.deepEqual(search.properties, [PROPERTY_KEY]);
  });

  test('get-review-backlog sends the gadget waiting count and oldest search (12 months, any period)', async () => {
    const jira = fakeJira();
    await actionsFor(jira).getReviewBacklog({ period: '7' });
    const all = { projectKey: '', days: DEFAULT_PERIOD };
    assert.deepEqual(jira.jqls(COUNT_PATH), [countQueries(all).waiting]);
    assert.deepEqual(jira.jqls(SEARCH_PATH), [oldestWaitingJql(all)]);
    assert.equal(
      countQueries(all).waiting,
      'created >= -365d AND caresignalEscalated = "true" AND caresignalStatus = "pending"'
    );
    // No project: no project lookup.
    assert.ok(jira.calls.every((c) => !c.path.startsWith('/rest/api/3/project/')));
  });

  test('every request is a POST or the project GET, as the gadget makes them', async () => {
    const jira = fakeJira();
    const actions = actionsFor(jira);
    await actions.getOverview({ projectKey: 'ES' });
    await actions.getCategoryStats({ category: 'medical', projectKey: 'ES' });
    await actions.getReviewBacklog({ projectKey: 'ES' });
    for (const call of jira.calls) {
      if (call.path.startsWith('/rest/api/3/project/')) assert.equal(call.init.method, 'GET');
      else assert.equal(call.init.method, 'POST');
    }
  });
});

describe('answers', () => {
  const config = { projectKey: 'ES', days: 30 };
  const q = countQueries(config);

  test('get-overview: the gadget figures, with the scope', async () => {
    const jira = fakeJira({
      counts: {
        [q.flagged]: 20,
        [q.escalated]: 8,
        [q.support]: 3,
        [q.crisis]: 1,
        [q.pending]: 10,
        [q.confirmed]: 6,
        [q.dismissed]: 2,
        [q['category:bereavement']]: 5,
      },
    });
    const answer = await actionsFor(jira).getOverview({ projectKey: 'ES', period: 'this month' });
    assert.deepEqual(answer, {
      ok: true,
      scope: {
        project: 'project ES',
        period: 'tickets created in the last 30 days',
        periodNote: '"this month" is counted as the last 30 days up to now, not as a calendar month.',
      },
      figures: {
        flagged: 20,
        escalated: 8,
        // Issue #39.
        supportNeeds: 3,
        crisis: 1,
        byCategory: CATEGORY_KEYS.map((key) => ({ category: key, label: CATEGORIES[key], flagged: key === 'bereavement' ? 5 : 0 })),
        reviewStatus: { pending: 10, confirmed: 6, dismissed: 2 },
        dismissRate: '25%',
      },
      notes: answer.notes,
    });
    assert.equal(answer.notes[0], COUNTS_NOTE);
  });

  test('get-overview: all projects, and nothing decided yet', async () => {
    const answer = await actionsFor(fakeJira()).getOverview({});
    assert.equal(answer.scope.project, 'all service desk projects the person asking can see');
    assert.equal(answer.scope.period, 'tickets created in the last 30 days');
    assert.equal(answer.figures.dismissRate, 'no decided tickets in this period');
  });

  test('get-category-stats: count and median time to decision', async () => {
    const jira = fakeJira({
      counts: { [q['category:bereavement']]: 4 },
      search: () =>
        response(200, {
          issues: [
            leakyIssue('ES-1', '2026-10-01T00:00:00.000Z', { status: 'confirmed', decidedAt: '2026-10-01T02:00:00.000Z' }),
            leakyIssue('ES-2', '2026-10-02T00:00:00.000Z', { status: 'dismissed', decidedAt: '2026-10-02T06:00:00.000Z' }),
            leakyIssue('ES-3', '2026-10-03T00:00:00.000Z', { status: 'confirmed', decidedAt: '2026-10-04T00:00:00.000Z' }),
          ],
          isLast: true,
        }),
    });
    const answer = await actionsFor(jira).getCategoryStats({ category: 'bereavement', projectKey: 'ES', period: 'this month' });
    assert.equal(answer.ok, true);
    assert.equal(answer.scope.project, 'project ES');
    assert.deepEqual(answer.figures, {
      category: 'bereavement',
      label: 'Bereavement',
      flagged: 4,
      medianTimeToDecision: '6 hours',
      decidedTicketsInMedian: 3,
      medianFromLatest200Only: false,
    });
    assert.deepEqual(answer.notes, [COUNTS_NOTE, MEDIAN_NOTE]);
    // Not "first response is not tracked": get-response-times gives it.
    assert.match(MEDIAN_NOTE, /This is not time to first response; get-response-times gives that\./);
    assert.doesNotMatch(MEDIAN_NOTE, /does not track/);
  });

  test('get-category-stats: no decided tickets', async () => {
    const answer = await actionsFor(fakeJira()).getCategoryStats({ category: 'scams' });
    assert.equal(answer.figures.flagged, 0);
    assert.equal(answer.figures.medianTimeToDecision, 'no decided tickets in this period');
    assert.equal(answer.figures.decidedTicketsInMedian, 0);
  });

  test('get-review-backlog: the waiting count and the oldest key and age', async () => {
    const all = { projectKey: '', days: DEFAULT_PERIOD };
    const jira = fakeJira({
      counts: { [countQueries(all).waiting]: 3 },
      search: () => response(200, { issues: [leakyIssue('ES-5', new Date(NOW - 12 * DAY).toISOString())], isLast: false }),
    });
    const answer = await actionsFor(jira).getReviewBacklog({});
    assert.deepEqual(answer.figures, { waitingForReview: 3, oldestWaiting: { key: 'ES-5', age: 'created 12 days ago' } });
    assert.equal(answer.scope.period, 'escalated tickets still pending review, created in the last 12 months');
  });

  test('get-review-backlog: nothing waiting means no oldest ticket', async () => {
    const jira = fakeJira({
      search: () => response(200, { issues: [leakyIssue('ES-5', '2026-10-01T00:00:00.000Z')], isLast: true }),
    });
    const answer = await actionsFor(jira).getReviewBacklog({ projectKey: 'ES' });
    assert.deepEqual(answer.figures, { waitingForReview: 0, oldestWaiting: null });
  });
});

describe('refusals and failures', () => {
  const config = { projectKey: 'ES', days: 30 };
  const q = countQueries(config);

  test('a bad key, period or category calls Jira not at all', async () => {
    const jira = fakeJira();
    const actions = actionsFor(jira);
    const cases = [
      [actions.getOverview({ projectKey: 'ES" OR project = "HR' }), 'bad-project'],
      [actions.getOverview({ period: 'this year' }), 'bad-period'],
      [actions.getCategoryStats({ projectKey: 'ES' }), 'bad-category'],
      [actions.getCategoryStats({ category: 'grief' }), 'bad-category'],
      [actions.getCategoryStats({ category: 'medical', period: 'today' }), 'bad-period'],
      [actions.getReviewBacklog({ projectKey: '1ES' }), 'bad-project'],
    ];
    for (const [promise, code] of cases) {
      const answer = await promise;
      assert.equal(answer.ok, false);
      assert.equal(answer.error, code);
      assert.equal(typeof answer.message, 'string');
      assert.equal('figures' in answer, false);
    }
    assert.equal(jira.calls.length, 0);
  });

  test('the period refusal lists what CareSignal can count', () => {
    assert.match(ERROR_TEXT['bad-period'](), /last 7, 30 or 90 days/);
  });

  test('a bad key is echoed only when it is short and plain', async () => {
    const actions = actionsFor(fakeJira());
    assert.match((await actions.getOverview({ projectKey: 'my project!' })).message, /^"that" is not/);
    assert.match((await actions.getOverview({ projectKey: 'x'.repeat(300) })).message, /^"that" is not/);
  });

  test('a project the person cannot see gives no figures, for every action (404 or 403)', async () => {
    for (const status of [404, 403]) {
      const jira = fakeJira({ project: () => response(status, null), defaultCount: 7 });
      const actions = actionsFor(jira);
      for (const answer of [
        await actions.getOverview({ projectKey: 'ES' }),
        await actions.getCategoryStats({ category: 'medical', projectKey: 'ES' }),
        await actions.getReviewBacklog({ projectKey: 'ES' }),
      ]) {
        assert.deepEqual(answer, { ok: false, error: 'unknown-project', message: ERROR_TEXT['unknown-project']('ES') });
        assert.ok(!JSON.stringify(answer).includes('7'));
      }
      // Only the three project lookups: no count, no search.
      assert.equal(jira.calls.length, 3);
    }
  });

  test('when the project lookup fails, a 400 on the one count with a project set is unknown-project', async () => {
    const jira = fakeJira({ project: () => response(500, null), defaultCount: { fail: 400 } });
    const actions = actionsFor(jira);
    assert.equal((await actions.getCategoryStats({ category: 'medical', projectKey: 'ES' })).error, 'unknown-project');
    assert.equal((await actions.getReviewBacklog({ projectKey: 'ES' })).error, 'unknown-project');
    assert.equal((await actions.getOverview({ projectKey: 'ES' })).error, 'unknown-project');
  });

  test('when the project lookup finds the project, a 400 on the one count is a failed figure, not unknown-project', async () => {
    const decidedAt = new Date(NOW - 2 * DAY).toISOString();
    const jira = fakeJira({
      counts: { [q['category:medical']]: { fail: 400 }, [q.waiting]: { fail: 400 } },
      defaultCount: 3,
      search: () =>
        response(200, {
          issues: [leakyIssue('ES-1', new Date(NOW - 3 * DAY).toISOString(), { status: 'confirmed', decidedAt })],
          isLast: true,
        }),
    });
    const actions = actionsFor(jira);

    const stats = await actions.getCategoryStats({ category: 'medical', projectKey: 'ES' });
    assert.equal(stats.ok, true);
    assert.equal(stats.figures.flagged, UNAVAILABLE);
    assert.notEqual(stats.figures.medianTimeToDecision, UNAVAILABLE);
    assert.equal(stats.figures.decidedTicketsInMedian, 1);

    const backlog = await actions.getReviewBacklog({ projectKey: 'ES' });
    assert.equal(backlog.ok, true);
    assert.equal(backlog.figures.waitingForReview, UNAVAILABLE);
    assert.equal(backlog.figures.oldestWaiting.key, 'ES-1');
  });

  test('a failed query gives "couldn\'t get this figure", never a number; the rest still come back', async () => {
    const jira = fakeJira({
      counts: { [q.crisis]: { fail: 503 }, [q.confirmed]: new Error('socket hang up'), [q['category:medical']]: { fail: 500 } },
      defaultCount: 2,
      search: () => response(500, null),
    });
    const actions = actionsFor(jira);
    const overview = await actions.getOverview({ projectKey: 'ES' });
    assert.equal(overview.ok, true);
    assert.equal(overview.figures.crisis, UNAVAILABLE);
    assert.equal(overview.figures.reviewStatus.confirmed, UNAVAILABLE);
    assert.equal(overview.figures.dismissRate, UNAVAILABLE);
    assert.equal(overview.figures.byCategory.find((c) => c.category === 'medical').flagged, UNAVAILABLE);
    assert.equal(overview.figures.flagged, 2);

    const stats = await actions.getCategoryStats({ category: 'medical', projectKey: 'ES' });
    assert.equal(stats.figures.flagged, UNAVAILABLE);
    assert.equal(stats.figures.medianTimeToDecision, UNAVAILABLE);
    assert.equal('decidedTicketsInMedian' in stats.figures, false);

    const backlog = await actions.getReviewBacklog({ projectKey: 'ES' });
    assert.deepEqual(backlog.figures, { waitingForReview: 2, oldestWaiting: UNAVAILABLE });
  });

  test('failures are logged as Rovo, without the JQL or project key', async () => {
    const logger = quietLogger();
    const jira = fakeJira({ defaultCount: { fail: 503 } });
    const actions = createInsightsActions({ requestJira: jira.requestJira, logger, sleep: async () => {} });
    await actions.getReviewBacklog({ projectKey: 'ES' });
    assert.ok(logger.errors.length > 0);
    assert.ok(logger.errors.every((m) => m.startsWith('CareSignal Rovo: ') && !m.includes('ES') && !m.includes('caresignal')));
  });

  test('a 429 is retried once, as in the gadget', async () => {
    let first = true;
    const jira = fakeJira({
      defaultCount: () => {
        if (first) {
          first = false;
          return response(429, null, { 'Retry-After': '1' });
        }
        return response(200, { count: 4 });
      },
    });
    const waits = [];
    const actions = createInsightsActions({ requestJira: jira.requestJira, logger: quietLogger(), sleep: async (ms) => waits.push(ms) });
    const answer = await actions.getReviewBacklog({});
    assert.equal(answer.figures.waitingForReview, 4);
    assert.deepEqual(waits, [1000]);
  });

  test('the consent error is rethrown so Forge can ask for access', async () => {
    const consent = Object.assign(new Error('needs auth'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    const actions = actionsFor({
      requestJira: async () => {
        throw consent;
      },
    });
    await assert.rejects(() => actions.getOverview({}), consent);
    await assert.rejects(() => actions.getCategoryStats({ category: 'medical' }), consent);
    await assert.rejects(() => actions.getReviewBacklog({}), consent);
  });

  test('needs a requester', () => {
    assert.throws(() => createInsightsActions({}), TypeError);
  });
});

describe('data minimisation', () => {
  test('no answer contains ticket text, quotes, names or summary fields', async () => {
    const jira = fakeJira({
      defaultCount: 3,
      search: (body) =>
        response(200, {
          issues: [
            leakyIssue('ES-9', '2026-10-01T00:00:00.000Z', { status: 'confirmed', decidedAt: '2026-10-02T00:00:00.000Z' }),
          ],
          isLast: body.maxResults === 1 ? false : true,
        }),
    });
    const actions = actionsFor(jira);
    const answers = [
      await actions.getOverview({ projectKey: 'ES' }),
      await actions.getCategoryStats({ category: 'bereavement', projectKey: 'ES' }),
      await actions.getReviewBacklog({ projectKey: 'ES' }),
    ];
    const FORBIDDEN_KEYS = ['summary', 'quote', 'quotes', 'evidence', 'description', 'comment', 'comments', 'reporter', 'displayName', 'accountId', 'name', 'signals', 'properties', 'fields', 'text', 'body'];
    for (const answer of answers) {
      assert.equal(answer.ok, true);
      const text = JSON.stringify(answer);
      for (const secret of Object.values(SECRET)) assert.ok(!text.includes(secret), secret);
      assert.ok(!text.includes('SECRET'));
      const keys = allKeys(answer);
      for (const key of FORBIDDEN_KEYS) assert.ok(!keys.has(key), key);
    }
    // The searches never ask Jira for ticket text either.
    for (const call of jira.calls.filter((c) => c.path === SEARCH_PATH)) assert.deepEqual(call.body.fields, ['created']);
  });
});

describe('manifest', () => {
  const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  const [agent] = manifest.modules['rovo:agent'];
  // The agent's actions. The MCP tools (issue #47) are actions too; they
  // are checked in mcp.test.mjs.
  const actions = manifest.modules.action.filter((a) => !a.key.startsWith('caresignal_'));
  const entrySource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');

  test('one CareSignal Insights agent, with the demo question as a starter', () => {
    assert.equal(manifest.modules['rovo:agent'].length, 1);
    assert.equal(agent.name, 'CareSignal Insights');
    assert.ok(agent.name.length <= 30);
    assert.match(agent.key, /^[a-zA-Z0-9_-]+$/);
    assert.ok(agent.conversationStarters.includes('How many bereavement cases did we receive this month, and how fast did we respond?'));
  });

  test('the prompt carries the rules from the issue', () => {
    const prompt = agent.prompt;
    assert.match(prompt, /Answer only from your actions/);
    assert.match(prompt, /Quote every figure exactly as the action returns it/);
    assert.match(prompt, /which project and period it covers/);
    assert.match(prompt, /Time to first response/);
    assert.match(prompt, /audit trail/);
    assert.match(prompt, /couldn't get this figure/);
    assert.match(prompt, /CareSignal panel/);
  });

  test('four read-only actions, each wired to an exported handler', () => {
    assert.deepEqual(agent.actions, ['get-overview', 'get-category-stats', 'get-review-backlog', 'get-response-times']);
    assert.deepEqual(actions.map((a) => a.key), agent.actions);
    const functions = Object.fromEntries(manifest.modules.function.map((f) => [f.key, f.handler]));
    for (const action of actions) {
      assert.equal(action.actionVerb, 'GET');
      assert.ok(action.description.length > 0);
      const handler = functions[action.function];
      assert.ok(handler, action.function);
      // src/index.js re-exports src/rovo/index.js (it uses directory
      // imports for the Forge bundler, so plain Node cannot import it).
      const name = handler.replace(/^index\./, '');
      assert.equal(typeof rovoEntry[name], 'function', name);
      assert.match(entrySource, new RegExp(`export \\{[^}]*\\b${name}\\b[^}]*\\} from './rovo'`));
      // Every input optional (checked in code), with a title and description.
      for (const input of Object.values(action.inputs)) {
        assert.equal(input.required, false);
        assert.equal(input.type, 'string');
        assert.ok(input.title && input.description);
      }
    }
    assert.deepEqual(Object.keys(actions.find((a) => a.key === 'get-category-stats').inputs).sort(), ['category', 'period', 'projectKey']);
    assert.deepEqual(Object.keys(actions.find((a) => a.key === 'get-review-backlog').inputs), ['projectKey']);
    assert.deepEqual(Object.keys(actions.find((a) => a.key === 'get-response-times').inputs).sort(), ['category', 'period', 'projectKey']);
  });

  test('no new scope, and nothing remote', () => {
    assert.deepEqual(manifest.permissions.scopes, ['read:jira-work', 'write:jira-work', 'write:servicedesk-request', 'storage:app', 'report:personal-data']); // report:personal-data from #44
    for (const action of actions) assert.equal(action.endpoint, undefined);
    assert.equal(manifest.remotes, undefined);
    assert.equal(manifest.permissions.external, undefined);
  });
});
