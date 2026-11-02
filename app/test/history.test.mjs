// Tests for the customer history resolver (src/resolvers/history.js, issue
// #31) with a fake Jira, plus the panel helpers that show it
// (src/frontend/view.js). Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  createHistoryResolver,
  historyJql,
  jqlString,
  historyItem,
  historyFrom,
  HISTORY_LIMIT,
  SHARED_HINT_AT,
  ACCOUNT_ID,
  isCustomerReporter,
  SEARCH_MAX_RESULTS,
  SEARCH_PATH,
} from '../src/resolvers/history.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';
import { MODERATED_LABEL } from '../src/shared/status.js';
import { MODERATION_SIGNAL } from '../src/detection/index.js';
import {
  historyDisplay,
  showsHistory,
  formatDate,
  HISTORY_TITLE,
  HISTORY_INTRO_TEXT,
  HISTORY_SEEN_BEFORE_HELP,
  HISTORY_SHARED_TEXT,
} from '../src/frontend/view.js';

const ISSUE_ID = '10001';
const REPORTER = '712020:3f2a1b4c-9d8e-4f00-a1b2-c3d4e5f60718';
const REPORTER_PATH = `/rest/api/3/issue/${ISSUE_ID}?fields=reporter`;

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => (body == null ? '' : JSON.stringify(body)),
});

const signal = (category, label, extra = {}) => ({ category, label, confidence: 'high', crisis: false, evidence: ['a quote'], ...extra });

const property = (signals, extra = {}) => ({
  version: 1,
  flagged: signals.length ? 'true' : 'false',
  crisis: signals.some((s) => s.crisis) ? 'true' : 'false',
  escalated: 'false',
  categories: signals.map((s) => s.category),
  status: signals.length ? 'pending' : 'clear',
  detectedAt: '2026-10-01T09:00:00.000Z',
  signals,
  ...extra,
});

const searchIssue = (id, key, created, prop) => ({ id, key, fields: { created }, properties: { [PROPERTY_KEY]: prop } });

const request = () => ({ payload: {}, context: { accountId: 'agent', extension: { issue: { id: ISSUE_ID, key: 'SUP-9' } } } });

/**
 * A fake Jira for the two history calls. `issues` is the search result;
 * `fail` maps 'reporter' / 'search' to an HTTP status. Every call is recorded.
 */
const fakeJira = ({ issues = [], reporter = { accountId: REPORTER, accountType: 'customer' }, fail = {}, isLast = true } = {}) => {
  const calls = [];
  const requestJira = async (path, init = {}) => {
    calls.push({ path, init });
    if (path === REPORTER_PATH && (init.method || 'GET') === 'GET') {
      if (fail.reporter) return response(fail.reporter, { errorMessages: ['secret detail'] });
      return response(200, { id: ISSUE_ID, key: 'SUP-9', fields: { reporter } });
    }
    if (path === SEARCH_PATH && init.method === 'POST') {
      if (fail.search) return response(fail.search, { errorMessages: ['secret detail'] });
      return response(200, { issues, isLast });
    }
    return response(404, null);
  };
  return { calls, requestJira };
};

const quietLogger = () => {
  const lines = [];
  return { lines, error: (line) => lines.push(line), warn: (line) => lines.push(line) };
};

describe('JQL quoting', () => {
  test('quotes an accountId with a colon', () => {
    assert.equal(jqlString(REPORTER), `"${REPORTER}"`);
  });

  test('escapes backslashes and double quotes', () => {
    assert.equal(jqlString('a"b\\c'), '"a\\"b\\\\c"');
  });

  test('an accountId outside the allow-list gives no JQL at all', () => {
    // An attempt to close the string and widen the query never reaches JQL.
    assert.equal(historyJql('x" OR reporter is not EMPTY OR reporter = "y', ISSUE_ID), null);
    for (const bad of ['a b', 'a\\b', 'a"b', 'a;b', 'a'.repeat(129), '', '\u00e9']) {
      assert.equal(ACCOUNT_ID.test(bad), false, bad);
      assert.equal(historyJql(bad, ISSUE_ID), null, bad);
    }
    for (const good of [REPORTER, '557058:f58131cb-b67d-43c7-b30d-6b58d40bd077', 'qm:abc_DEF-1', 'a'.repeat(128)]) {
      assert.equal(ACCOUNT_ID.test(good), true, good);
      assert.ok(historyJql(good, ISSUE_ID), good);
    }
  });

  test('refuses values that cannot be quoted safely', () => {
    assert.equal(jqlString(''), null);
    assert.equal(jqlString(null), null);
    assert.equal(jqlString(42), null);
    assert.equal(jqlString('abc\ndef'), null);
    assert.equal(historyJql(REPORTER, 'SUP-9 OR 1=1'), null);
    assert.equal(historyJql(REPORTER, ''), null);
  });

  test('uses the manifest search aliases and excludes the current ticket', () => {
    const jql = historyJql(REPORTER, ISSUE_ID);
    assert.equal(
      jql,
      `reporter = "${REPORTER}" AND caresignalFlagged = "true" AND caresignalStatus != "dismissed" ` +
        'AND issue != 10001 ORDER BY created DESC'
    );
  });
});

describe('getHistory', () => {
  test('no history: an empty list, two calls as the agent, the right search body', async () => {
    const jira = fakeJira();
    const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const result = await getHistory(request());
    assert.deepEqual(result, { ok: true, history: { items: [], seenBefore: false, more: false, shared: false } });
    assert.deepEqual(
      jira.calls.map((c) => c.path),
      [REPORTER_PATH, SEARCH_PATH]
    );
    const body = JSON.parse(jira.calls[1].init.body);
    assert.deepEqual(body, {
      jql: historyJql(REPORTER, ISSUE_ID),
      // Only the created date: never the summary or any other ticket text.
      fields: ['created'],
      properties: [PROPERTY_KEY],
      maxResults: SEARCH_MAX_RESULTS,
    });
    assert.equal(jira.calls[1].init.headers['Content-Type'], 'application/json');
  });

  test('some history: labels, status and crisis, newest first, no quotes', async () => {
    const jira = fakeJira({
      issues: [
        searchIssue(
          '10050',
          'SUP-50',
          '2026-10-20T10:00:00.000+0000',
          property([signal('abuse', 'Abuse or coercion', { crisis: true }), signal('financial', 'Financial hardship')], {
            status: 'confirmed',
          })
        ),
        searchIssue('10040', 'SUP-40', '2026-09-02T10:00:00.000+0000', property([signal('medical', 'Serious illness or medical dependency')])),
      ],
    });
    const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const { ok, history } = await getHistory(request());
    assert.equal(ok, true);
    assert.deepEqual(history, {
      items: [
        {
          key: 'SUP-50',
          created: '2026-10-20T10:00:00.000+0000',
          labels: ['Abuse or coercion', 'Financial hardship'],
          status: 'confirmed',
          crisis: true,
        },
        { key: 'SUP-40', created: '2026-09-02T10:00:00.000+0000', labels: ['Serious illness or medical dependency'], status: 'pending', crisis: false },
      ],
      seenBefore: true,
      more: false,
      shared: false,
    });
    assert.ok(!JSON.stringify(history).includes('a quote'));
  });

  test('dismissed tickets are left out, even if the index still matches them', async () => {
    const jira = fakeJira({
      issues: [
        searchIssue('10060', 'SUP-60', '2026-10-25T10:00:00.000+0000', property([signal('medical', 'Serious illness or medical dependency')], { status: 'dismissed' })),
        searchIssue('10030', 'SUP-30', '2026-08-01T10:00:00.000+0000', property([signal('financial', 'Financial hardship')])),
      ],
    });
    const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const { history } = await getHistory(request());
    assert.deepEqual(
      history.items.map((i) => i.key),
      ['SUP-30']
    );
    // A dismissed confirmation does not count as "seen before" either.
    assert.equal(history.seenBefore, false);
  });

  const unavailable = { items: [], seenBefore: false, more: false, shared: false, unavailable: true };

  test('a routine 4xx gives an empty section and is not logged', async () => {
    for (const fail of [{ search: 403 }, { search: 400 }, { search: 429 }, { reporter: 404 }, { reporter: 401 }]) {
      const logger = quietLogger();
      const jira = fakeJira({ fail });
      const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger });
      const result = await getHistory(request());
      assert.deepEqual(result, { ok: true, history: unavailable }, JSON.stringify(fail));
      assert.deepEqual(logger.lines, [], JSON.stringify(fail));
    }
  });

  test('a 5xx gives an empty section and logs only the status', async () => {
    for (const fail of [{ search: 503 }, { search: 500 }, { reporter: 502 }]) {
      const logger = quietLogger();
      const jira = fakeJira({ fail });
      const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger });
      const result = await getHistory(request());
      assert.deepEqual(result, { ok: true, history: unavailable }, JSON.stringify(fail));
      assert.equal(logger.lines.length, 1);
      assert.match(logger.lines[0], /HTTP 5\d\d$/);
      assert.ok(!logger.lines[0].includes('secret'));
      assert.ok(!logger.lines[0].includes(REPORTER));
    }
  });

  test('a thrown network error gives an empty section and is logged', async () => {
    const logger = quietLogger();
    const getHistory = createHistoryResolver({
      requestJira: async () => {
        throw new Error('socket hang up');
      },
      logger,
    });
    const result = await getHistory(request());
    assert.equal(result.ok, true);
    assert.deepEqual(result.history.items, []);
    assert.equal(logger.lines.length, 1);
  });

  for (const accountType of ['atlassian', 'app']) {
    test(`an ${accountType} reporter (agent, integration or app): no search, section hidden`, async () => {
      const prop = property([signal('medical', 'Serious illness or medical dependency')], { status: 'confirmed' });
      const jira = fakeJira({
        reporter: { accountId: REPORTER, accountType },
        issues: [searchIssue('10050', 'SUP-50', '2026-10-20T10:00:00.000+0000', prop)],
      });
      const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger: quietLogger() });
      const result = await getHistory(request());
      assert.deepEqual(result, { ok: true, history: { items: [], seenBefore: false, more: false, shared: false } });
      assert.deepEqual(
        jira.calls.map((c) => c.path),
        [REPORTER_PATH]
      );
      assert.equal(historyDisplay(result), null);
    });
  }

  test('a reporter with no accountType is not treated as a customer', async () => {
    const jira = fakeJira({ reporter: { accountId: REPORTER } });
    const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    await getHistory(request());
    assert.equal(jira.calls.length, 1);
    assert.equal(isCustomerReporter({ accountId: REPORTER, accountType: 'customer' }), true);
    assert.equal(isCustomerReporter({ accountId: '', accountType: 'customer' }), false);
    assert.equal(isCustomerReporter(null), false);
  });

  test('every result filtered out while Jira has more: section hidden, marked more', async () => {
    const jira = fakeJira({
      isLast: false,
      issues: [
        searchIssue('10060', 'SUP-60', '2026-10-25T10:00:00.000+0000', property([signal('medical', 'Serious illness or medical dependency')], { status: 'dismissed' })),
      ],
    });
    const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const result = await getHistory(request());
    assert.deepEqual(result.history, { items: [], seenBefore: false, more: true, shared: false });
    assert.equal(historyDisplay(result), null);
  });

  test('the consent error is rethrown so Forge can show "Allow access"', async () => {
    const consent = Object.assign(new Error('Authentication required'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    const getHistory = createHistoryResolver({
      requestJira: async () => {
        throw consent;
      },
      logger: quietLogger(),
    });
    await assert.rejects(getHistory(request()), (error) => error === consent);
  });

  test('no reporter: no search at all', async () => {
    const jira = fakeJira({ reporter: null });
    const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const result = await getHistory(request());
    assert.deepEqual(result.history.items, []);
    assert.deepEqual(
      jira.calls.map((c) => c.path),
      [REPORTER_PATH]
    );
  });

  test('an accountId outside the allow-list: no search', async () => {
    const jira = fakeJira({ reporter: { accountId: 'bad\nid', accountType: 'customer' } });
    const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const result = await getHistory(request());
    assert.equal(result.history.unavailable, true);
    assert.equal(jira.calls.length, 1);
  });

  test('the issue comes from the Forge context, never from the payload', async () => {
    const jira = fakeJira();
    const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger: quietLogger() });
    const result = await getHistory({ payload: { issueId: '99999' }, context: {} });
    assert.equal(result.history.unavailable, true);
    assert.equal(jira.calls.length, 0);
  });
});

describe('historyFrom and historyItem', () => {
  test('keeps at most HISTORY_LIMIT items and says when there are more', () => {
    const issues = [];
    for (let i = 0; i < 7; i += 1) {
      issues.push(searchIssue(String(20000 + i), `SUP-${100 - i}`, '2026-10-01T00:00:00.000Z', property([signal('medical', 'Serious illness or medical dependency')])));
    }
    const history = historyFrom({ issues, isLast: true }, ISSUE_ID);
    assert.equal(history.items.length, HISTORY_LIMIT);
    assert.equal(history.items[0].key, 'SUP-100');
    assert.equal(history.more, true);
    assert.equal(historyFrom({ issues: issues.slice(0, 2), isLast: false }, ISSUE_ID).more, true);
  });

  test('marks a possible shared account from SHARED_HINT_AT flagged tickets', () => {
    const make = (n) =>
      Array.from({ length: n }, (_, i) =>
        searchIssue(String(30000 + i), `SUP-${200 - i}`, '2026-10-01T00:00:00.000Z', property([signal('medical', 'Serious illness or medical dependency')]))
      );
    assert.equal(historyFrom({ issues: make(SHARED_HINT_AT - 1), isLast: true }, ISSUE_ID).shared, false);
    assert.equal(historyFrom({ issues: make(SHARED_HINT_AT), isLast: true }, ISSUE_ID).shared, true);
    // Dismissed tickets do not count towards it.
    const mixed = make(SHARED_HINT_AT);
    mixed[0].properties[PROPERTY_KEY].status = 'dismissed';
    assert.equal(historyFrom({ issues: mixed, isLast: true }, ISSUE_ID).shared, false);
  });

  test('never includes the current ticket', () => {
    const issues = [searchIssue(ISSUE_ID, 'SUP-9', '2026-10-01T00:00:00.000Z', property([signal('medical', 'Serious illness or medical dependency')]))];
    assert.deepEqual(historyFrom({ issues }, ISSUE_ID).items, []);
  });

  test('leaves out bad keys, missing properties and clear tickets', () => {
    const prop = property([signal('medical', 'Serious illness or medical dependency')]);
    assert.equal(historyItem(searchIssue('1', 'javascript:alert(1)', null, prop)), null);
    assert.equal(historyItem({ id: '1', key: 'SUP-1', fields: {} }), null);
    assert.equal(historyItem(searchIssue('1', 'SUP-1', null, property([]))), null);
    assert.equal(historyItem(null), null);
    assert.deepEqual(historyFrom(null, ISSUE_ID), { items: [], seenBefore: false, more: false, shared: false });
  });

  test('a blocked AI check shows as "AI check blocked", not as a category or a crisis', () => {
    const moderated = { ...MODERATION_SIGNAL, evidence: [] };
    const item = historyItem(searchIssue('1', 'SUP-1', null, property([moderated])));
    assert.deepEqual(item.labels, [MODERATED_LABEL]);
    assert.equal(item.crisis, false);
  });
});

describe('history view helpers', () => {
  const result = {
    ok: true,
    history: {
      items: [
        { key: 'SUP-50', created: '2026-10-20T10:00:00.000+0000', labels: ['Mental health'], status: 'confirmed', crisis: true },
        { key: 'SUP-40', created: 'bad date', labels: ['Medical dependency', 7], status: 'pending', crisis: false },
        { key: 'SUP-30', created: null, labels: [], status: 'dismissed', crisis: false },
        { key: '../../evil', created: null, labels: [], status: 'pending', crisis: false },
      ],
      seenBefore: true,
      more: false,
    },
  };

  test('historyDisplay builds relative links and lozenges, and drops dismissed or bad items', () => {
    const shown = historyDisplay(result, 'en-GB');
    assert.equal(shown.items.length, 2);
    assert.deepEqual(shown.items[0], {
      key: 'SUP-50',
      href: '/browse/SUP-50',
      date: formatDate('2026-10-20T10:00:00.000+0000', 'en-GB'),
      labels: ['Mental health'],
      status: { text: 'Confirmed', appearance: 'success' },
      crisis: true,
    });
    assert.match(shown.items[0].date, /2026/);
    assert.equal(shown.items[1].date, '');
    assert.deepEqual(shown.items[1].labels, ['Medical dependency']);
    assert.equal(shown.items[1].status.text, 'Pending review');
    assert.equal(shown.seenBefore, true);
    assert.equal(shown.more, false);
    assert.equal(shown.shared, false);
    assert.equal(historyDisplay({ ok: true, history: { ...result.history, shared: true } }).shared, true);
  });

  test('historyDisplay shows nothing for no history, a failure or an old resolver', () => {
    assert.equal(historyDisplay({ ok: true, history: { items: [], seenBefore: false, more: false } }), null);
    assert.equal(historyDisplay({ ok: true, history: { items: [], unavailable: true } }), null);
    assert.equal(historyDisplay({ ok: false, error: { code: 'unexpected' } }), null);
    assert.equal(historyDisplay(null), null);
    assert.equal(historyDisplay({ ok: true }), null);
  });

  test('the section shows on every loaded service desk ticket, not on errors', () => {
    for (const body of ['signals', 'clear', 'not-checked', 'checking']) assert.equal(showsHistory(body), true, body);
    for (const body of ['loading', 'error', 'not-service-desk']) assert.equal(showsHistory(body), false, body);
  });

  test('the wording says "this reporter", never asserts the same customer', () => {
    assert.equal(HISTORY_TITLE, 'Earlier flagged tickets from this reporter');
    assert.equal(HISTORY_SEEN_BEFORE_HELP, 'An agent confirmed signals, or marked a support need, on an earlier ticket from this reporter.');
    assert.match(HISTORY_INTRO_TEXT, /this reporter/);
    for (const text of [HISTORY_TITLE, HISTORY_INTRO_TEXT, HISTORY_SEEN_BEFORE_HELP]) assert.doesNotMatch(text, /this customer|same customer/);
    assert.equal(
      HISTORY_SHARED_TEXT,
      'This reporter has raised several flagged tickets. If this is a shared or organisation account, these may be about different people.'
    );
  });
});

// Issue #39 (PR #72 review): a ticket an agent marked as a support need shows
// as a blue "Support need" in the history, never a green "Confirmed".
describe('history: tickets marked as a support need', () => {
  const marked = () =>
    property([signal('disability', 'Disability or accessibility need')], {
      status: 'confirmed',
      outcome: 'support',
      supportMarked: 'true',
      decidedAt: '2026-10-02T09:00:00.000Z',
    });

  test('historyItem carries outcome "support" only for a marked ticket', () => {
    const item = historyItem(searchIssue('1', 'SUP-1', null, marked()));
    assert.equal(item.outcome, 'support');
    assert.equal(item.status, 'confirmed');
    const confirmed = historyItem(searchIssue('2', 'SUP-2', null, property([signal('medical', 'Serious illness')], { status: 'confirmed' })));
    assert.equal('outcome' in confirmed, false);
  });

  test('a crisis is never shown as a support need, even with a stale mark', () => {
    const prop = { ...marked(), crisis: 'true', signals: [signal('mental_health', 'Mental health', { crisis: true })] };
    const item = historyItem(searchIssue('1', 'SUP-1', null, prop));
    assert.equal('outcome' in item, false);
    assert.equal(item.crisis, true);
  });

  test('a marked support need still counts as seen before', () => {
    assert.equal(historyFrom({ issues: [searchIssue('1', 'SUP-1', null, marked())], isLast: true }, ISSUE_ID).seenBefore, true);
  });

  test('historyDisplay shows a blue "Support need", never "Confirmed", for it', () => {
    const shown = historyDisplay({
      ok: true,
      history: {
        items: [
          { key: 'SUP-1', created: null, labels: ['Disability'], status: 'confirmed', outcome: 'support', crisis: false },
          { key: 'SUP-2', created: null, labels: ['Medical'], status: 'confirmed', crisis: false },
          { key: 'SUP-3', created: null, labels: ['Mental health'], status: 'confirmed', outcome: 'support', crisis: true },
        ],
        seenBefore: true,
        more: false,
      },
    });
    assert.deepEqual(shown.items[0].status, { text: 'Support need', appearance: 'new' });
    assert.deepEqual(shown.items[1].status, { text: 'Confirmed', appearance: 'success' });
    assert.equal(shown.items[2].status.text, 'Confirmed');
  });
});
