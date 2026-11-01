// Tests for time to first response in Rovo and MCP (issue #54): the
// get-response-times action and the caresignal_response_times tool. They
// check parity with the compliance evidence report's figures for the same
// tickets (both use src/report/), the JQL, the input checks, the deadline
// and cap wording, failed figures, and that no ticket text reaches an
// answer. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  createInsightsActions,
  lastDaysPeriod,
  UNAVAILABLE,
  ERROR_TEXT,
  RESPONSE_NOTE,
  BASELINE_NOTE,
  RESPONSE_ESCALATED_MS,
  RESPONSE_DEADLINE_MS,
} from '../src/rovo/insights.js';
import { createMcpTools, MCP_ERROR_TEXT } from '../src/rovo/mcp.js';
import { createReportResolvers } from '../src/resolvers/report.js';
import { FLAGGED_CAP, BASELINE_CAP } from '../src/report/source.js';
import { minutesWords } from '../src/shared/report.js';
import { minutesText } from '../src/frontend/reportView.js';
import { SEARCH_PATH } from '../src/resolvers/history.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';

const NOW = Date.parse('2026-11-01T12:00:00.000Z');

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
});
const quiet = () => {
  const errors = [];
  return { errors, log() {}, info() {}, warn() {}, error: (m) => errors.push(m) };
};

// Text that must never reach an answer.
const SECRET = {
  quote: 'SECRET QUOTE my husband died last week',
  summary: 'SECRET SUMMARY help with my bill',
  comment: 'SECRET COMMENT sorry to hear that',
  name: 'SECRET NAME Jane Customer',
  account: 'acc-secret-123',
};

const property = (extra = {}) => ({
  flagged: 'true',
  escalated: 'true',
  crisis: 'false',
  categories: ['bereavement'],
  signals: [{ category: 'bereavement', confidence: 'high', evidence: [SECRET.quote] }],
  status: 'pending',
  firstDetectedAt: '2026-10-01T10:00:00.000Z',
  ...extra,
});

const issue = (key, created, prop) => ({
  id: key.replace(/\D/g, ''),
  key,
  fields: {
    created,
    summary: SECRET.summary,
    reporter: { accountId: SECRET.account, accountType: 'customer', displayName: SECRET.name },
  },
  ...(prop ? { properties: { [PROPERTY_KEY]: prop } } : {}),
});

const comment = (created, author, extra = {}) => ({ id: '1', jsdPublic: true, created, author, body: SECRET.comment, ...extra });
const agent = (created, extra) => comment(created, { accountId: 'agent-1', accountType: 'atlassian', displayName: SECRET.name }, extra);
const customer = (created) => comment(created, { accountId: SECRET.account, accountType: 'customer', displayName: SECRET.name });
const app = (created) => comment(created, { accountId: 'app-1', accountType: 'app' });

/**
 * A fake Jira: flagged and baseline searches (by `caresignalFlagged`),
 * comments by key (undefined: HTTP 500), the project lookup, and counts
 * (always 3, for the report). Records every call.
 */
const fakeJira = ({ flagged = [], baseline = [], comments = {}, project = 200, failSearch = false, override } = {}) => {
  const calls = [];
  const requestJira = async (path, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, body });
    const own = override ? override(path, body) : undefined;
    if (own) return own;
    if (path.startsWith('/rest/api/3/project/')) return response(project, {});
    if (path === '/rest/api/3/search/approximate-count') return response(200, { count: 3 });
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
  const searches = () => calls.filter((c) => c.path === SEARCH_PATH);
  const commentKeys = () => calls.filter((c) => c.path.includes('/comment?')).map((c) => /issue\/([^/]+)\//.exec(c.path)[1]);
  return { requestJira, calls, searches, commentKeys };
};

const actionsFor = (jira, extra = {}) =>
  createInsightsActions({ requestJira: jira.requestJira, logger: quiet(), sleep: async () => {}, now: () => NOW, ...extra });
const toolsFor = (jira, extra = {}) =>
  createMcpTools({ requestJira: jira.requestJira, logger: quiet(), sleep: async () => {}, now: () => NOW, ...extra });

// The demo's tickets: escalated bereavement and medical tickets, one
// flagged but not escalated, and a baseline.
const FLAGGED = [
  issue('ES-1', '2026-10-10T09:00:00.000Z', property()),
  issue('ES-2', '2026-10-12T09:00:00.000Z', property({ categories: ['medical'] })),
  issue('ES-3', '2026-10-14T09:00:00.000Z', property()),
  issue('ES-4', '2026-10-15T09:00:00.000Z', property({ escalated: 'false' })),
  issue('ES-5', '2026-10-16T09:00:00.000Z', property({ categories: ['bereavement', 'financial'] })),
  issue('ES-6', '2026-10-18T08:00:00.000Z', property()),
];
const BASELINE = [
  issue('ES-10', '2026-10-11T09:00:00.000Z', null),
  issue('ES-11', '2026-10-12T09:00:00.000Z', null),
  issue('ES-12', '2026-10-13T09:00:00.000Z', null),
];
const COMMENTS = {
  // 30 min: the customer's own comment does not count.
  'ES-1': [customer('2026-10-10T09:10:00.000Z'), agent('2026-10-10T09:30:00.000Z')],
  // 3 h.
  'ES-2': [agent('2026-10-12T12:00:00.000Z')],
  // No reply yet.
  'ES-3': [],
  'ES-4': [agent('2026-10-15T09:01:00.000Z')],
  // ES-5: comments fail (HTTP 500), so "not checked".
  // 2 h: an app's reply and an internal note do not count.
  'ES-6': [app('2026-10-18T08:01:00.000Z'), agent('2026-10-18T08:05:00.000Z', { jsdPublic: false }), agent('2026-10-18T10:00:00.000Z')],
  'ES-10': [agent('2026-10-11T10:00:00.000Z')],
  'ES-11': [agent('2026-10-12T14:00:00.000Z')],
  'ES-12': [],
};
const demoJira = (extra = {}) => fakeJira({ flagged: FLAGGED, baseline: BASELINE, comments: COMMENTS, ...extra });

// The report's figures, in the action's shape.
const asAnswer = (f) => ({
  tickets: f.tickets,
  responded: f.responded,
  noReplyYet: f.noResponse,
  notChecked: f.notChecked,
  medianTimeToFirstResponse: minutesText(f.medianMinutes),
  p90TimeToFirstResponse: minutesText(f.p90Minutes),
  medianMinutes: f.medianMinutes,
  p90Minutes: f.p90Minutes,
});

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

describe('parity with the compliance report', () => {
  const PAYLOAD = { projectKey: 'ES', from: '2026-10-01', to: '2026-10-31', timeZone: 'UTC' };
  const report = async () => {
    const resolvers = createReportResolvers({ requestJira: demoJira().requestJira, logger: quiet(), sleep: async () => {} });
    const main = await resolvers.getReport({ payload: PAYLOAD });
    const { baseline } = await resolvers.getReportBaseline({
      payload: { ...PAYLOAD, baselineFrom: main.response.span.from, baselineTo: main.response.span.to },
    });
    return { main, baseline };
  };

  test('all escalated tickets: the same figures as the report page', async () => {
    const { main, baseline } = await report();
    const answer = await actionsFor(demoJira()).getResponseTimes({ projectKey: 'ES', period: 'this month' });
    assert.equal(answer.ok, true);
    assert.deepEqual(answer.figures.escalated, asAnswer(main.response.all));
    assert.deepEqual(answer.figures.baseline, asAnswer(baseline));
    // The values themselves, worked out by hand.
    assert.deepEqual(answer.figures.escalated, {
      tickets: 5,
      responded: 3,
      noReplyYet: 1,
      notChecked: 1,
      medianTimeToFirstResponse: '2 h 0 min',
      p90TimeToFirstResponse: '3 h 0 min',
      medianMinutes: 120,
      p90Minutes: 180,
    });
    assert.equal(answer.figures.baseline.medianMinutes, 180);
  });

  test('one category: the same figures as the report row for it', async () => {
    const { main, baseline } = await report();
    const answer = await actionsFor(demoJira()).getResponseTimes({ category: 'Bereavement', projectKey: 'ES' });
    const row = main.response.categories.find((c) => c.key === 'bereavement');
    assert.equal(answer.figures.category, 'bereavement');
    assert.equal(answer.figures.label, 'Bereavement');
    assert.deepEqual(answer.figures.escalated, asAnswer(row));
    assert.equal(answer.figures.escalated.tickets, 4);
    // The baseline is the report's: on all escalated tickets' dates.
    assert.deepEqual(answer.figures.baseline, asAnswer(baseline));
  });

  test("durations use the report page's words", () => {
    for (const m of [0, 45, 185, 3 * 24 * 60 + 120]) assert.equal(minutesWords(m), minutesText(m));
    assert.equal(minutesWords(null), null);
    assert.equal(minutesText(null), '—');
  });

  test('the MCP tool gives the Rovo answer, as JSON text', async () => {
    const payload = { category: 'bereavement', projectKey: 'ES', period: 30 };
    const text = await toolsFor(demoJira()).caresignal_response_times(payload);
    assert.equal(typeof text, 'string');
    assert.deepEqual(JSON.parse(text), await actionsFor(demoJira()).getResponseTimes(payload));
  });
});

describe('what it reads', () => {
  test("the report's searches, on the action's period, and only escalated tickets' comments", async () => {
    const jira = demoJira();
    await actionsFor(jira).getResponseTimes({ projectKey: 'ES', period: 30 });
    const [flagged, baseline] = jira.searches();
    assert.equal(flagged.body.jql, 'project = "ES" AND created >= -30d AND caresignalFlagged = "true" ORDER BY created ASC');
    assert.deepEqual(flagged.body.fields, ['created', 'reporter']);
    assert.deepEqual(flagged.body.properties, [PROPERTY_KEY]);
    // The escalated tickets were created 10 to 18 Oct; the baseline searches
    // those dates, widened by a day (UTC), inside the period.
    assert.equal(
      baseline.body.jql,
      'project = "ES" AND created >= -30d AND created >= "2026-10-09" AND created < "2026-10-20" AND caresignalFlagged = "false" ORDER BY created ASC'
    );
    assert.deepEqual(baseline.body.fields, ['created', 'reporter']);
    assert.equal(baseline.body.properties, undefined);
    // ES-4 is flagged but not escalated: its comments are not read.
    assert.deepEqual(jira.commentKeys().sort(), ['ES-1', 'ES-10', 'ES-11', 'ES-12', 'ES-2', 'ES-3', 'ES-5', 'ES-6']);
    assert.equal(jira.calls[0].path, '/rest/api/3/project/ES');
  });

  test('with a category, only that category\'s escalated tickets\' comments', async () => {
    const jira = demoJira();
    await actionsFor(jira).getResponseTimes({ category: 'medical' });
    const flaggedKeys = jira.commentKeys().filter((k) => Number(k.slice(3)) < 10);
    assert.deepEqual(flaggedKeys, ['ES-2']);
  });

  test('all projects: no project clause and no project lookup', async () => {
    const jira = demoJira();
    const answer = await actionsFor(jira).getResponseTimes({ period: '7' });
    assert.equal(jira.searches()[0].body.jql, 'created >= -7d AND caresignalFlagged = "true" ORDER BY created ASC');
    assert.ok(!jira.calls.some((c) => c.path.startsWith('/rest/api/3/project/')));
    assert.equal(answer.scope.project, 'all service desk projects the person asking can see');
    assert.equal(answer.scope.period, 'tickets created in the last 7 days');
  });

  test('no escalated tickets: the baseline covers the whole period', async () => {
    const jira = fakeJira({ flagged: [], baseline: BASELINE, comments: COMMENTS });
    const answer = await actionsFor(jira).getResponseTimes({});
    assert.equal(jira.searches()[1].body.jql, 'created >= -30d AND caresignalFlagged = "false" ORDER BY created ASC');
    assert.equal(answer.figures.escalated.tickets, 0);
    assert.equal(answer.figures.escalated.medianTimeToFirstResponse, 'no tickets in this sample');
    assert.equal(answer.figures.escalated.medianMinutes, null);
    assert.equal(answer.sample.escalatedCreated, 'no escalated tickets read');
    assert.equal(answer.sample.baselineSearched, 'the whole period');
  });

  test('the period dates, in UTC', () => {
    assert.deepEqual(lastDaysPeriod(30, NOW), { from: '2026-10-02', to: '2026-11-01', endExclusive: '2026-11-02', days: 31 });
    assert.equal(lastDaysPeriod(7, NOW).from, '2026-10-25');
  });
});

describe('answers', () => {
  test('scope, sample and notes: period, project and sample size are always stated', async () => {
    const answer = await actionsFor(demoJira()).getResponseTimes({ category: 'bereavement', projectKey: 'ES', period: 'last month' });
    assert.deepEqual(answer.scope, {
      project: 'project ES',
      period: 'tickets created in the last 30 days',
      periodNote: '"last month" is counted as the last 30 days up to now, not as a calendar month.',
      tickets: 'escalated tickets in the bereavement category (Bereavement), against the baseline',
    });
    assert.deepEqual(answer.sample, {
      flaggedTicketsRead: 6,
      flaggedCap: FLAGGED_CAP,
      escalatedCreated: '2026-10-10 to 2026-10-18',
      baselineSearched: "2026-10-09 to 2026-10-19 (UTC days, the escalated tickets' dates)",
      baselineCap: BASELINE_CAP,
    });
    // ES-5's comments fail (HTTP 500): said plainly, not hidden.
    assert.deepEqual(answer.limits, [
      '1 escalated ticket could not be checked: their comments could not be read (for example a Jira error or no permission) or there were too many to read. They are counted as not checked, not as having no reply.',
    ]);
    assert.ok(answer.notes.includes(RESPONSE_NOTE));
    assert.ok(answer.notes.includes(BASELINE_NOTE));
    assert.match(RESPONSE_NOTE, /time to decision .* is a different figure/i);
  });

  test('responses but none yet: says so, never 0', async () => {
    const jira = fakeJira({ flagged: [FLAGGED[2]], baseline: [], comments: { 'ES-3': [] } });
    const answer = await actionsFor(jira).getResponseTimes({});
    assert.equal(answer.figures.escalated.tickets, 1);
    assert.equal(answer.figures.escalated.noReplyYet, 1);
    assert.equal(answer.figures.escalated.medianTimeToFirstResponse, 'no ticket in this sample has a first response yet');
    assert.equal(answer.figures.escalated.p90Minutes, null);
  });

  test('every comment read fails (HTTP 500): unavailable, never "no first response yet", and limits say so', async () => {
    const two = [issue('ES-1', '2026-10-10T09:00:00.000Z', property()), issue('ES-3', '2026-10-14T09:00:00.000Z', property())];
    // No comments for any key: every comment read is HTTP 500.
    const answer = await actionsFor(fakeJira({ flagged: two, baseline: [BASELINE[0]] })).getResponseTimes({ category: 'bereavement' });
    for (const g of [answer.figures.escalated, answer.figures.baseline]) {
      assert.equal(g.responded, 0);
      assert.equal(g.noReplyYet, 0);
      assert.equal(g.notChecked, g.tickets);
      assert.equal(g.medianTimeToFirstResponse, UNAVAILABLE);
      assert.equal(g.p90TimeToFirstResponse, UNAVAILABLE);
      assert.equal(g.medianMinutes, null);
      assert.equal(g.p90Minutes, null);
    }
    assert.equal(answer.figures.escalated.tickets, 2);
    assert.ok(!JSON.stringify(answer).includes('has a first response yet'));
    assert.ok(answer.limits.includes('2 escalated tickets could not be checked: their comments could not be read (for example a Jira error or no permission) or there were too many to read. They are counted as not checked, not as having no reply.'), answer.limits.join(' | '));
    assert.ok(answer.limits.some((l) => l.startsWith('1 baseline ticket could not be checked')), answer.limits.join(' | '));
  });

  test('some checked with no reply and some not checked: the text names both counts', async () => {
    const two = [issue('ES-1', '2026-10-10T09:00:00.000Z', property()), issue('ES-3', '2026-10-14T09:00:00.000Z', property())];
    const answer = await actionsFor(fakeJira({ flagged: two, comments: { 'ES-3': [] } })).getResponseTimes({});
    const e = answer.figures.escalated;
    assert.equal(e.noReplyYet, 1);
    assert.equal(e.notChecked, 1);
    assert.equal(e.medianTimeToFirstResponse, 'no first response in the 1 ticket checked; 1 ticket could not be checked');
    assert.equal(e.medianMinutes, null);
    assert.ok(answer.limits.some((l) => l.startsWith('1 escalated ticket could not be checked')));
  });

  test('a failed search is "couldn\'t get this figure", never 0', async () => {
    const answer = await actionsFor(fakeJira({ failSearch: true })).getResponseTimes({ projectKey: 'ES' });
    assert.equal(answer.ok, true);
    assert.equal(answer.figures.escalated, UNAVAILABLE);
    assert.equal(answer.figures.baseline, UNAVAILABLE);
    assert.equal(answer.sample.flaggedTicketsRead, UNAVAILABLE);
  });

  test('a failed comment read is logged as Rovo or MCP, without ticket text', async () => {
    const logger = quiet();
    await actionsFor(demoJira(), { logger }).getResponseTimes({});
    assert.ok(logger.errors.some((e) => e.startsWith('CareSignal Rovo: comments failed')));
    const mcpLogger = quiet();
    await toolsFor(demoJira(), { logger: mcpLogger }).caresignal_response_times({});
    assert.ok(mcpLogger.errors.some((e) => e.startsWith('CareSignal MCP: comments failed')));
    for (const e of [...logger.errors, ...mcpLogger.errors]) assert.ok(!e.includes('SECRET') && !e.includes('ES-'), e);
  });
});

describe('input checks', () => {
  test('a bad category, period or project key calls Jira not at all', async () => {
    const cases = [
      [{ category: 'grief' }, 'bad-category'],
      [{ category: 42 }, 'bad-category'],
      [{ period: 'this year' }, 'bad-period'],
      [{ period: 14 }, 'bad-period'],
      [{ projectKey: 'E S' }, 'bad-project'],
      [{ projectKey: 'x" OR 1=1' }, 'bad-project'],
    ];
    for (const [payload, code] of cases) {
      const jira = demoJira();
      const answer = await actionsFor(jira).getResponseTimes(payload);
      assert.equal(answer.ok, false, JSON.stringify(payload));
      assert.equal(answer.error, code);
      assert.equal(jira.calls.length, 0);
    }
    assert.equal((await actionsFor(demoJira()).getResponseTimes({ category: 'grief' })).message, ERROR_TEXT['bad-category']());
  });

  test('a blank category means all escalated tickets', async () => {
    for (const category of [undefined, null, '', '  ']) {
      const answer = await actionsFor(demoJira()).getResponseTimes({ category });
      assert.equal(answer.ok, true);
      assert.equal(answer.figures.category, undefined);
      assert.equal(answer.figures.escalated.tickets, 5);
    }
  });

  test('a project the person cannot see gives no figures (404 or 403)', async () => {
    for (const status of [404, 403]) {
      const jira = demoJira({ project: status });
      const answer = await actionsFor(jira).getResponseTimes({ projectKey: 'ES' });
      assert.deepEqual(answer, { ok: false, error: 'unknown-project', message: ERROR_TEXT['unknown-project']('ES') });
      assert.equal(jira.calls.length, 1);
    }
  });

  test('the MCP tool tells the client to send the period as a number', async () => {
    const answer = JSON.parse(await toolsFor(demoJira()).caresignal_response_times({ period: 14 }));
    assert.equal(answer.message, MCP_ERROR_TEXT['bad-period']);
  });

  test('the consent error is rethrown so Forge can ask for access', async () => {
    const consent = Object.assign(new Error('needs auth'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    const jira = demoJira();
    // Jira works until the first comment read, which needs consent.
    const requestJira = async (path, init) => {
      if (path.includes('/comment?')) throw consent;
      return jira.requestJira(path, init);
    };
    await assert.rejects(() => actionsFor({ requestJira }).getResponseTimes({}), (e) => e === consent);
  });
});

describe('deadline and caps', () => {
  test('both deadlines stay inside 25 s, the escalated one first', () => {
    assert.ok(RESPONSE_ESCALATED_MS < RESPONSE_DEADLINE_MS);
    assert.ok(RESPONSE_DEADLINE_MS <= 20000);
  });

  test('escalated tickets cut short by the deadline are not checked, and the answer says so', async () => {
    let t = NOW;
    const jira = demoJira({
      override: (path) => {
        // The first escalated comment read uses up the escalated phase.
        if (/issue\/ES-\d\//.test(path)) t = NOW + RESPONSE_ESCALATED_MS;
        return undefined;
      },
    });
    const answer = await actionsFor(jira, { now: () => t }).getResponseTimes({});
    const e = answer.figures.escalated;
    assert.equal(e.tickets, 5);
    assert.ok(e.notChecked >= 1);
    assert.equal(e.tickets, e.responded + e.noReplyYet + e.notChecked);
    assert.ok(answer.limits.some((l) => /escalated tickets? (was|were) not checked because CareSignal reached its time limit for the escalated tickets \(11 seconds\)/.test(l)), answer.limits.join(' | '));
    assert.ok(!answer.limits.some((l) => l.includes('(20 seconds)') && l.includes('escalated')), answer.limits.join(' | '));
    // The baseline still had its own time.
    assert.equal(answer.figures.baseline.tickets, 3);
    assert.equal(answer.figures.baseline.notChecked, 0);
  });

  test('a baseline search cut short says so, and its tickets are not checked', async () => {
    let t = NOW;
    const baseline = Array.from({ length: 150 }, (_, i) => issue(`ES-${100 + i}`, '2026-10-12T09:00:00.000Z', null));
    const jira = fakeJira({
      flagged: [FLAGGED[0]],
      baseline,
      comments: { 'ES-1': COMMENTS['ES-1'], ...Object.fromEntries(baseline.map((i) => [i.key, []])) },
      override: (path, body) => {
        if (path === SEARCH_PATH && body.jql.includes('caresignalFlagged = "false"')) t = NOW + RESPONSE_DEADLINE_MS;
        return undefined;
      },
    });
    const answer = await actionsFor(jira, { now: () => t }).getResponseTimes({});
    assert.equal(answer.figures.escalated.responded, 1);
    assert.equal(answer.figures.baseline.tickets, 100);
    assert.equal(answer.figures.baseline.notChecked, 100);
    // None could be checked: unavailable, never "no first response yet".
    assert.equal(answer.figures.baseline.medianTimeToFirstResponse, UNAVAILABLE);
    assert.equal(answer.figures.baseline.medianMinutes, null);
    assert.ok(answer.limits.some((l) => l.startsWith('CareSignal reached its time limit (20 seconds) before it had read every baseline ticket')));
    assert.ok(answer.limits.some((l) => l.startsWith('100 baseline tickets were not checked')));
  });

  test('slow early calls: the flagged search never starts, and the answer says so', async () => {
    let t = NOW;
    const jira = demoJira({
      override: (path) => {
        if (path === '/rest/api/3/project/ES') t = NOW + RESPONSE_ESCALATED_MS;
        return undefined;
      },
    });
    const answer = await actionsFor(jira, { now: () => t }).getResponseTimes({ projectKey: 'ES' });
    assert.equal(answer.figures.escalated.tickets, 0);
    assert.ok(answer.limits.some((l) => l.includes('before it had read every flagged ticket') && l.includes('0 flagged tickets') && l.includes('(11 seconds)')));
  });

  test('a capped sample is never silent', async () => {
    const many = Array.from({ length: FLAGGED_CAP + 5 }, (_, i) => issue(`ES-${i + 1}`, '2026-10-12T09:00:00.000Z', property()));
    const moreBaseline = Array.from({ length: BASELINE_CAP + 1 }, (_, i) => issue(`ES-${1000 + i}`, '2026-10-12T09:00:00.000Z', null));
    const comments = Object.fromEntries([...many, ...moreBaseline].map((i) => [i.key, []]));
    const answer = await actionsFor(fakeJira({ flagged: many, baseline: moreBaseline, comments })).getResponseTimes({});
    assert.equal(answer.sample.flaggedTicketsRead, FLAGGED_CAP);
    assert.equal(answer.figures.escalated.tickets, FLAGGED_CAP);
    assert.deepEqual(answer.limits, [
      `The escalated figures come from the oldest ${FLAGGED_CAP} flagged tickets in the period. There were more, so tickets created later in the period are not in them.`,
      `The baseline comes from the oldest ${BASELINE_CAP} unflagged tickets on its dates. There were more.`,
    ]);
  });
});

describe('data minimisation', () => {
  test('no answer contains ticket text, or quote, summary, comment or name fields', async () => {
    const FORBIDDEN_KEYS = ['summary', 'quote', 'quotes', 'evidence', 'description', 'comment', 'comments', 'reporter', 'displayName', 'accountId', 'author', 'name', 'signals', 'properties', 'fields', 'text', 'body', 'psr'];
    for (const payload of [{}, { category: 'bereavement', projectKey: 'ES' }]) {
      const fromAction = await actionsFor(demoJira()).getResponseTimes(payload);
      const text = await toolsFor(demoJira()).caresignal_response_times(payload);
      for (const output of [JSON.stringify(fromAction), text]) {
        assert.ok(!output.includes('SECRET'));
        assert.ok(!output.includes(SECRET.account));
        assert.ok(!output.includes('agent-1'));
        // No ticket keys either: counts and durations only.
        assert.ok(!/ES-\d/.test(output));
        const keys = allKeys(JSON.parse(output));
        for (const key of FORBIDDEN_KEYS) assert.ok(!keys.has(key), key);
      }
    }
  });
});
