// Tests for the CareSignal Insights MCP tools (issue #47): each tool's
// manifest schema (the `rovo:mcp` module and its `action` entries), the
// input checks, parity with the Rovo action's answer for the same input,
// and data minimisation. The insight logic itself is tested in
// rovo.test.mjs; these tests check that the tools are a thin wrapper over
// it. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

import { createMcpTools, MCP_TOOLS, MCP_ERROR_TEXT } from '../src/rovo/mcp.js';
import { createInsightsActions, UNAVAILABLE, ERROR_TEXT } from '../src/rovo/insights.js';
import { countQueries, decidedJql, oldestWaitingJql, COUNT_PATH, CATEGORY_KEYS, PERIODS } from '../src/resolvers/dashboard.js';
import { SEARCH_PATH } from '../src/resolvers/history.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';
import * as rovoEntry from '../src/rovo/index.js';

const NOW = Date.parse('2026-11-01T12:00:00.000Z');
const TOOL_NAMES = ['caresignal_overview', 'caresignal_category_stats', 'caresignal_review_backlog', 'caresignal_response_times'];

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
});

// Ticket text that must never reach a tool's output: the fake Jira puts it
// in every search result, as Jira would if it were asked for it.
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
 * A fake Jira, as in rovo.test.mjs. `counts` maps JQL to a count or
 * { fail: status }; anything else gets `defaultCount`. `search` answers the
 * search calls; `project` the project lookup.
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
      return project(decodeURIComponent(path.slice('/rest/api/3/project/'.length)));
    }
    if (path === COUNT_PATH) {
      const answer = Object.prototype.hasOwnProperty.call(counts, body.jql) ? counts[body.jql] : defaultCount;
      if (answer && typeof answer === 'object' && answer.fail) return response(answer.fail, { errorMessages: ['x'] });
      return response(200, { count: answer });
    }
    if (path === SEARCH_PATH) return search(body);
    return response(404, null);
  };
  const jqls = (path) => calls.filter((c) => c.path === path).map((c) => c.body.jql);
  return { calls, requestJira, jqls };
};

const quietLogger = () => {
  const errors = [];
  return { errors, error: (m) => errors.push(m) };
};

const deps = (jira, extra = {}) => ({
  requestJira: jira.requestJira,
  logger: quietLogger(),
  sleep: async () => {},
  now: () => NOW,
  ...extra,
});

const toolsFor = (jira, extra) => createMcpTools(deps(jira, extra));
const actionsFor = (jira, extra) => createInsightsActions(deps(jira, extra));

// Call a tool and read its JSON text back.
const call = async (tools, name, payload) => {
  const text = await tools[name](payload);
  assert.equal(typeof text, 'string', `${name} returns text`);
  return JSON.parse(text);
};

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

describe('manifest: the rovo:mcp module and its tools', () => {
  const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  const [mcp] = manifest.modules['rovo:mcp'];
  const actions = Object.fromEntries(manifest.modules.action.map((a) => [a.key, a]));
  const functions = Object.fromEntries(manifest.modules.function.map((f) => [f.key, f.handler]));
  const [agent] = manifest.modules['rovo:agent'];
  const entrySource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');

  test('one MCP server listing the four tools, within the documented limits', () => {
    assert.equal(manifest.modules['rovo:mcp'].length, 1);
    assert.match(mcp.key, /^[a-zA-Z0-9_-]+$/);
    assert.ok(mcp.name.length > 0 && mcp.name.length <= 30);
    assert.deepEqual(mcp.tools, TOOL_NAMES);
    assert.deepEqual(Object.keys(MCP_TOOLS), TOOL_NAMES);
  });

  test('each tool is a read-only action, wired to its own exported handler', () => {
    const handlers = new Set();
    for (const name of TOOL_NAMES) {
      const action = actions[name];
      assert.ok(action, name);
      assert.ok(name.length < 64);
      assert.equal(action.actionVerb, 'GET');
      assert.equal(action.endpoint, undefined);
      // forge lint (CLI 14.2.0) refuses action descriptions over 255 characters.
      assert.ok(action.description.length > 0 && action.description.length <= 255, name);
      assert.match(action.description, /Read-only/);
      const handler = functions[action.function];
      assert.ok(handler, action.function);
      handlers.add(handler);
      // src/index.js re-exports src/rovo/index.js (it uses directory
      // imports for the Forge bundler, so plain Node cannot import it).
      const exported = handler.replace(/^index\./, '');
      assert.equal(typeof rovoEntry[exported], 'function', exported);
      assert.match(entrySource, new RegExp(`export \\{[^}]*\\b${exported}\\b[^}]*\\} from './rovo'`));
      for (const input of Object.values(action.inputs)) assert.ok(input.title && input.description);
    }
    assert.equal(handlers.size, TOOL_NAMES.length);
  });

  test('input schemas: the allowed periods, categories and project key format are spelled out', () => {
    const overview = actions.caresignal_overview.inputs;
    const category = actions.caresignal_category_stats.inputs;
    const backlog = actions.caresignal_review_backlog.inputs;
    const responseTimes = actions.caresignal_response_times.inputs;
    assert.deepEqual(Object.keys(overview), ['period', 'projectKey']);
    assert.deepEqual(Object.keys(responseTimes), ['category', 'period', 'projectKey']);
    // The category is optional for response times: without one, all
    // escalated tickets.
    assert.equal(responseTimes.category.type, 'string');
    assert.equal(responseTimes.category.required, false);
    for (const key of CATEGORY_KEYS) assert.match(responseTimes.category.description, new RegExp(`\\b${key}\\b`));
    assert.deepEqual(Object.keys(category), ['category', 'period', 'projectKey']);
    assert.deepEqual(Object.keys(backlog), ['projectKey']);

    for (const period of [overview.period, category.period, responseTimes.period]) {
      assert.equal(period.type, 'integer');
      assert.equal(period.required, false);
      assert.match(period.description, new RegExp(`${PERIODS.slice(0, -1).join(', ')} or ${PERIODS.at(-1)} \\(as a number\\), default 30`));
      assert.doesNotMatch(period.description, /refused/);
    }
    assert.equal(category.category.type, 'string');
    assert.equal(category.category.required, true);
    for (const key of CATEGORY_KEYS) assert.match(category.category.description, new RegExp(`\\b${key}\\b`));
    for (const projectKey of [overview.projectKey, category.projectKey, backlog.projectKey, responseTimes.projectKey]) {
      assert.equal(projectKey.type, 'string');
      assert.equal(projectKey.required, false);
      assert.match(projectKey.description, /uppercase letter followed by uppercase letters, digits or underscores/);
      assert.match(projectKey.description, /Leave it out for every service desk project/);
    }
  });

  test('the Rovo agent keeps its own four actions; no new scope; nothing remote', () => {
    assert.deepEqual(agent.actions, ['get-overview', 'get-category-stats', 'get-review-backlog', 'get-response-times']);
    assert.deepEqual(Object.keys(actions).sort(), [...agent.actions, ...TOOL_NAMES].sort());
    assert.deepEqual(manifest.permissions.scopes, ['read:jira-work', 'write:jira-work', 'write:servicedesk-request', 'storage:app', 'report:personal-data']); // report:personal-data from #44
    assert.equal(manifest.remotes, undefined);
    assert.equal(manifest.permissions.external, undefined);
  });
});

describe('input checks', () => {
  test('the documented periods are counted; the JQL is the gadget JQL', async () => {
    for (const days of PERIODS) {
      const jira = fakeJira();
      const answer = await call(toolsFor(jira), 'caresignal_overview', { period: days, projectKey: 'ES' });
      assert.equal(answer.ok, true);
      assert.equal(answer.scope.period, `tickets created in the last ${days} days`);
      assert.equal(answer.scope.project, 'project ES');
      const config = { projectKey: 'ES', days };
      assert.deepEqual(new Set(jira.jqls(COUNT_PATH)), new Set(Object.values(countQueries(config))));
      assert.deepEqual(jira.jqls(SEARCH_PATH), [oldestWaitingJql(config)]);
    }
  });

  test('no period is 30 days, and the answer says so', async () => {
    const answer = await call(toolsFor(fakeJira()), 'caresignal_overview', {});
    assert.equal(answer.scope.period, 'tickets created in the last 30 days');
    assert.equal(answer.scope.project, 'all service desk projects the person asking can see');
    assert.match(answer.scope.periodNote, /No period was given/);
  });

  test('category stats send the gadget category count and the category median', async () => {
    const jira = fakeJira();
    await call(toolsFor(jira), 'caresignal_category_stats', { category: 'bereavement', period: 90, projectKey: 'ES' });
    const config = { projectKey: 'ES', days: 90 };
    assert.deepEqual(jira.jqls(COUNT_PATH), [countQueries(config)['category:bereavement']]);
    assert.deepEqual(jira.jqls(SEARCH_PATH), [decidedJql(config, 'bereavement')]);
  });

  test('a bad period, category or project key is refused, and Jira is not called', async () => {
    const cases = [
      ['caresignal_overview', { period: 14 }, 'bad-period'],
      ['caresignal_overview', { period: 'this year' }, 'bad-period'],
      ['caresignal_overview', { period: -30 }, 'bad-period'],
      ['caresignal_overview', { projectKey: 'ES" OR project = "X' }, 'bad-project'],
      ['caresignal_overview', { projectKey: 42 }, 'bad-project'],
      ['caresignal_category_stats', {}, 'bad-category'],
      ['caresignal_category_stats', { category: 'grief' }, 'bad-category'],
      ['caresignal_category_stats', { category: 'medical', period: 365 }, 'bad-period'],
      ['caresignal_review_backlog', { projectKey: '1ES' }, 'bad-project'],
    ];
    for (const [tool, payload, error] of cases) {
      const jira = fakeJira();
      const answer = await call(toolsFor(jira), tool, payload);
      assert.equal(answer.ok, false, `${tool} ${JSON.stringify(payload)}`);
      assert.equal(answer.error, error);
      assert.equal(typeof answer.message, 'string');
      assert.equal(jira.calls.length, 0);
    }
  });

  test('loose inputs a client may send are read as the Rovo action reads them', async () => {
    const ALL = 'all service desk projects the person asking can see';
    const days = (n) => `tickets created in the last ${n} days`;
    const cases = [
      ['caresignal_overview', { period: '30' }, days(30), ALL],
      ['caresignal_overview', { period: '7', projectKey: 'ES' }, days(7), 'project ES'],
      ['caresignal_overview', { period: null }, days(30), ALL],
      ['caresignal_overview', { projectKey: null }, days(30), ALL],
      ['caresignal_overview', { projectKey: 'es' }, days(30), 'project ES'],
      ['caresignal_overview', { projectKey: ' es ', period: 90 }, days(90), 'project ES'],
      ['caresignal_category_stats', { category: 'Medical', period: '90' }, days(90), ALL],
      ['caresignal_review_backlog', { projectKey: 'es' }, undefined, 'project ES'],
      ['caresignal_overview', null, days(30), ALL],
      ['caresignal_overview', undefined, days(30), ALL],
      ['caresignal_overview', 'period 30', days(30), ALL],
      ['caresignal_overview', 30, days(30), ALL],
      ['caresignal_overview', [30], days(30), ALL],
    ];
    for (const [tool, payload, period, project] of cases) {
      const jira = fakeJira();
      const answer = await call(toolsFor(jira), tool, payload);
      const label = `${tool} ${JSON.stringify(payload)}`;
      assert.equal(answer.ok, true, label);
      if (period) assert.equal(answer.scope.period, period, label);
      assert.equal(answer.scope.project, project, label);
      assert.ok(jira.calls.length > 0, label);
    }
  });

  test('loose inputs that cannot be read are refused, and Jira is not called', async () => {
    const cases = [
      ['caresignal_overview', { period: '30.5' }, 'bad-period'],
      ['caresignal_overview', { period: 0 }, 'bad-period'],
      ['caresignal_overview', { period: true }, 'bad-period'],
      ['caresignal_overview', { period: [30] }, 'bad-period'],
      ['caresignal_overview', { period: {} }, 'bad-period'],
      ['caresignal_overview', { projectKey: ['ES'] }, 'bad-project'],
      ['caresignal_overview', { projectKey: 'Support desk' }, 'bad-project'],
      ['caresignal_category_stats', { category: null }, 'bad-category'],
      ['caresignal_category_stats', { category: ['medical'] }, 'bad-category'],
      ['caresignal_category_stats', null, 'bad-category'],
      ['caresignal_category_stats', 'medical', 'bad-category'],
    ];
    for (const [tool, payload, error] of cases) {
      const jira = fakeJira();
      const answer = await call(toolsFor(jira), tool, payload);
      const label = `${tool} ${JSON.stringify(payload)}`;
      assert.equal(answer.ok, false, label);
      assert.equal(answer.error, error, label);
      assert.equal(jira.calls.length, 0, label);
    }
  });

  test('a refused period tells the client to send 7, 30 or 90 as a number', async () => {
    for (const payload of [{ period: 14 }, { period: 'this year' }, { period: '30.5' }]) {
      const answer = await call(toolsFor(fakeJira()), 'caresignal_overview', payload);
      assert.equal(answer.message, MCP_ERROR_TEXT['bad-period']);
    }
    const stats = await call(toolsFor(fakeJira()), 'caresignal_category_stats', { category: 'medical', period: 365 });
    assert.equal(stats.message, MCP_ERROR_TEXT['bad-period']);
    assert.match(MCP_ERROR_TEXT['bad-period'], /period set to 7, 30 or 90 as a number/);
    assert.doesNotMatch(MCP_ERROR_TEXT['bad-period'], /this month|this week|this quarter/);
  });

  test('the Rovo action keeps its own bad-period message', async () => {
    const answer = await actionsFor(fakeJira()).getOverview({ period: 14 });
    assert.deepEqual(answer, { ok: false, error: 'bad-period', message: ERROR_TEXT['bad-period']() });
    assert.equal(
      answer.message,
      'CareSignal counts tickets created in the last 7, 30 or 90 days. Ask again with one of those periods, for example "this week" (7 days), "this month" (30 days) or "this quarter" (90 days).'
    );
  });

  test('a project the caller cannot see gives no figures', async () => {
    const jira = fakeJira({ project: () => response(404, { errorMessages: ['No project'] }) });
    const tools = toolsFor(jira);
    for (const tool of TOOL_NAMES) {
      const answer = await call(tools, tool, { category: 'medical', projectKey: 'HR' });
      assert.equal(answer.ok, false);
      assert.equal(answer.error, 'unknown-project');
      assert.equal(answer.figures, undefined);
    }
  });

  test('the consent error is rethrown, as for the Rovo actions', async () => {
    const consent = Object.assign(new Error('needs auth'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    const tools = toolsFor({
      requestJira: async () => {
        throw consent;
      },
    });
    for (const tool of TOOL_NAMES) await assert.rejects(() => tools[tool]({ category: 'medical' }), consent);
  });

  test('failures are logged as MCP, and the Rovo actions still log as Rovo', async () => {
    const mcpLogger = quietLogger();
    const rovoLogger = quietLogger();
    const jira = fakeJira({ defaultCount: { fail: 500 } });
    await call(toolsFor(jira, { logger: mcpLogger }), 'caresignal_review_backlog', {});
    await actionsFor(jira, { logger: rovoLogger }).getReviewBacklog({});
    assert.ok(mcpLogger.errors.length > 0);
    assert.ok(mcpLogger.errors.every((m) => m.startsWith('CareSignal MCP:')));
    assert.ok(rovoLogger.errors.every((m) => m.startsWith('CareSignal Rovo:')));
  });
});

describe('parity with the Rovo actions', () => {
  const config = { projectKey: 'ES', days: 30 };
  const q = countQueries(config);
  // Some figures, one failed count, a decided ticket for the median and an
  // oldest waiting ticket.
  const busyJira = () =>
    fakeJira({
      counts: { [q.flagged]: 20, [q.escalated]: 8, [q.crisis]: { fail: 500 }, [q.confirmed]: 6, [q.dismissed]: 2 },
      defaultCount: 3,
      search: (body) =>
        response(200, {
          issues: [
            leakyIssue('ES-9', '2026-10-01T00:00:00.000Z', { status: 'confirmed', decidedAt: '2026-10-02T06:00:00.000Z' }),
          ],
          isLast: true,
        }),
    });

  const INPUTS = [
    ['caresignal_overview', 'getOverview', { projectKey: 'ES', period: 30 }],
    ['caresignal_overview', 'getOverview', {}],
    ['caresignal_overview', 'getOverview', { period: 7 }],
    ['caresignal_category_stats', 'getCategoryStats', { category: 'bereavement', projectKey: 'ES', period: 30 }],
    ['caresignal_category_stats', 'getCategoryStats', { category: 'medical', period: 90 }],
    ['caresignal_review_backlog', 'getReviewBacklog', { projectKey: 'ES' }],
    ['caresignal_review_backlog', 'getReviewBacklog', {}],
    ['caresignal_response_times', 'getResponseTimes', { category: 'bereavement', projectKey: 'ES', period: 30 }],
    ['caresignal_response_times', 'getResponseTimes', { period: 7 }],
    ['caresignal_response_times', 'getResponseTimes', { category: 'grief' }],
    ['caresignal_overview', 'getOverview', { period: 14 }],
    ['caresignal_category_stats', 'getCategoryStats', { category: 'grief' }],
  ];

  test('each tool gives exactly the Rovo action answer for the same input (bar the bad-period message)', async () => {
    for (const [tool, action, payload] of INPUTS) {
      const fromTool = await call(toolsFor(busyJira()), tool, payload);
      const fromAction = await actionsFor(busyJira())[action](payload);
      const expected = fromAction.error === 'bad-period' ? { ...fromAction, message: MCP_ERROR_TEXT['bad-period'] } : fromAction;
      assert.deepEqual(fromTool, expected, `${tool} ${JSON.stringify(payload)}`);
    }
  });

  test('a failed figure is "couldn\'t get this figure", never 0', async () => {
    const answer = await call(toolsFor(busyJira()), 'caresignal_overview', { projectKey: 'ES' });
    assert.equal(answer.ok, true);
    assert.equal(answer.figures.crisis, UNAVAILABLE);
    assert.equal(answer.figures.flagged, 20);
  });

  test('every answer says which project and period it covers', async () => {
    for (const [tool, , payload] of INPUTS.filter(([, , p]) => p.period !== 14 && p.category !== 'grief')) {
      const answer = await call(toolsFor(busyJira()), tool, payload);
      assert.equal(answer.ok, true);
      assert.equal(typeof answer.scope.project, 'string');
      assert.equal(typeof answer.scope.period, 'string');
    }
  });
});

describe('data minimisation', () => {
  test('no tool output contains ticket text, or quote, summary or comment fields', async () => {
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
    const tools = toolsFor(jira);
    const FORBIDDEN_KEYS = ['summary', 'quote', 'quotes', 'evidence', 'description', 'comment', 'comments', 'reporter', 'displayName', 'accountId', 'name', 'signals', 'properties', 'fields', 'text', 'body'];
    for (const tool of TOOL_NAMES) {
      const text = await tools[tool]({ category: 'bereavement', projectKey: 'ES' });
      assert.ok(!text.includes('SECRET'), tool);
      for (const secret of Object.values(SECRET)) assert.ok(!text.includes(secret), secret);
      const answer = JSON.parse(text);
      assert.equal(answer.ok, true, tool);
      const keys = allKeys(answer);
      for (const key of FORBIDDEN_KEYS) assert.ok(!keys.has(key), `${tool}: ${key}`);
    }
    // The searches never ask Jira for ticket text either: `created` only,
    // plus `reporter` for the response-times searches (the first-response
    // rules need the reporter's accountId; it is never returned).
    for (const c of jira.calls.filter((x) => x.path === SEARCH_PATH)) {
      const expected = c.body.jql.includes('ORDER BY created ASC') && !c.body.jql.includes('caresignalStatus') ? ['created', 'reporter'] : ['created'];
      assert.deepEqual(c.body.fields, expected, c.body.jql);
    }
  });
});
