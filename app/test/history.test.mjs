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
  SEARCH_MAX_RESULTS,
  SEARCH_PATH,
} from '../src/resolvers/history.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';
import { MODERATED_LABEL } from '../src/shared/status.js';
import { MODERATION_SIGNAL } from '../src/detection/index.js';
import { historyDisplay, showsHistory, formatDate, HISTORY_TITLE } from '../src/frontend/view.js';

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
const fakeJira = ({ issues = [], reporter = { accountId: REPORTER }, fail = {}, isLast = true } = {}) => {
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
    // An attempt to close the string and widen the query stays inside it.
    const jql = historyJql('x" OR reporter is not EMPTY OR reporter = "y', ISSUE_ID);
    assert.equal(
      jql,
      'reporter = "x\\" OR reporter is not EMPTY OR reporter = \\"y" AND caresignalFlagged = "true" ' +
        'AND caresignalStatus != "dismissed" AND issue != 10001 ORDER BY created DESC'
    );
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
    assert.deepEqual(result, { ok: true, history: { items: [], seenBefore: false, more: false } });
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

  test('a permission error gives an empty section and logs only the status', async () => {
    for (const fail of [{ search: 403 }, { search: 400 }, { search: 503 }, { reporter: 404 }, { reporter: 401 }]) {
      const logger = quietLogger();
      const jira = fakeJira({ fail });
      const getHistory = createHistoryResolver({ requestJira: jira.requestJira, logger });
      const result = await getHistory(request());
      assert.deepEqual(result, { ok: true, history: { items: [], seenBefore: false, more: false, unavailable: true } }, JSON.stringify(fail));
      assert.equal(logger.lines.length, 1);
      assert.match(logger.lines[0], /HTTP \d+$/);
      assert.ok(!logger.lines[0].includes('secret'));
      assert.ok(!logger.lines[0].includes(REPORTER));
    }
  });

  test('a thrown network error also gives an empty section', async () => {
    const getHistory = createHistoryResolver({
      requestJira: async () => {
        throw new Error('socket hang up');
      },
      logger: quietLogger(),
    });
    const result = await getHistory(request());
    assert.equal(result.ok, true);
    assert.deepEqual(result.history.items, []);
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

  test('an accountId that cannot be quoted safely: no search', async () => {
    const jira = fakeJira({ reporter: { accountId: 'bad\nid' } });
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
    assert.deepEqual(historyFrom(null, ISSUE_ID), { items: [], seenBefore: false, more: false });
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

  test('the heading matches the issue', () => {
    assert.equal(HISTORY_TITLE, 'Earlier tickets from this customer');
  });
});
