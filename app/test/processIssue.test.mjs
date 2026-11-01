// Tests for processIssue with a fake Jira requester. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { detectSignals, shouldEscalate } from '../src/detection/rules.js';
import {
  processIssue,
  priorityIndex,
  shouldRaisePriority,
  buildNoteBody,
  isTrue,
  PROPERTY_KEY,
} from '../src/processing/processIssue.js';

// --- Fake Jira --------------------------------------------------------------

const PRIORITIES = [
  { id: '1', name: 'Highest' },
  { id: '2', name: 'High' },
  { id: '3', name: 'Medium' },
  { id: '4', name: 'Low' },
  { id: '5', name: 'Lowest' },
];

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => (body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
});

const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

/**
 * A tiny in-memory Jira. Records every call; individual endpoints can be
 * overridden with `fail` (status code per action) to simulate API errors.
 */
const fakeJira = ({
  summary = 'Help with my bill',
  description = adf('My husband passed away last week and I cannot pay the bill.'),
  priority = { id: '3', name: 'Medium' },
  projectTypeKey = 'service_desk',
  property = undefined,
  priorities = PRIORITIES,
  fail = {},
} = {}) => {
  const state = { property, priority, comments: [], calls: [] };

  const requestJira = async (path, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push({ method, path, body });

    if (method === 'GET' && /^\/rest\/api\/3\/issue\/[^/?]+\?fields=/.test(path)) {
      if (fail.issue) return response(fail.issue, 'nope');
      return response(200, {
        id: '10001',
        fields: { summary, description, priority: state.priority, project: { key: 'ES', projectTypeKey }, reporter: { accountId: 'r1' } },
      });
    }
    if (path === `/rest/api/3/issue/10001/properties/${PROPERTY_KEY}`) {
      if (method === 'GET') {
        if (fail.readProperty) return response(fail.readProperty, 'nope');
        return state.property === undefined ? response(404, 'not found') : response(200, { key: PROPERTY_KEY, value: state.property });
      }
      if (method === 'PUT') {
        if (fail.writeProperty) return response(fail.writeProperty, 'nope');
        state.property = body;
        return response(200, {});
      }
    }
    if (method === 'GET' && path === '/rest/api/3/priority') {
      if (fail.priorities) return response(fail.priorities, 'nope');
      return response(200, priorities);
    }
    if (method === 'GET' && path.startsWith('/rest/api/3/priority/search')) {
      if (fail.prioritySearch) return response(fail.prioritySearch, 'nope');
      return response(200, { values: priorities });
    }
    if (method === 'PUT' && path === '/rest/api/3/issue/10001') {
      if (fail.editIssue) return response(fail.editIssue, 'Field priority cannot be set');
      state.priority = priorities.find((p) => p.id === body.fields.priority.id);
      return response(204, null);
    }
    if (method === 'POST' && path === '/rest/api/3/issue/10001/comment') {
      if (fail.comment) return response(fail.comment, 'nope');
      const id = String(20000 + state.comments.length);
      state.comments.push({ id, ...body });
      return response(201, { id });
    }
    return response(404, `unexpected ${method} ${path}`);
  };

  return { state, requestJira };
};

// Silent logger that remembers what was logged.
const quietLogger = () => {
  const lines = { info: [], warn: [], error: [] };
  return {
    lines,
    info: (m) => lines.info.push(m),
    warn: (m) => lines.warn.push(m),
    error: (m) => lines.error.push(m),
    log: (m) => lines.info.push(m),
  };
};

const NOW = () => new Date('2026-11-01T09:00:00.000Z');
const run = (jira, logger = quietLogger()) => processIssue('10001', { requestJira: jira.requestJira, logger, now: NOW });
const callsTo = (jira, method, re) => jira.state.calls.filter((c) => c.method === method && re.test(c.path));

// --- Priority helpers ---------------------------------------------------------

describe('priority comparison', () => {
  test('priorityIndex matches by id or case-insensitive name', () => {
    assert.equal(priorityIndex({ id: '2', name: 'whatever' }, PRIORITIES), 1);
    assert.equal(priorityIndex('high', PRIORITIES), 1);
    assert.equal(priorityIndex({ name: 'LOWEST' }, PRIORITIES), 4);
    assert.equal(priorityIndex('Urgent', PRIORITIES), -1);
    assert.equal(priorityIndex(null, PRIORITIES), -1);
  });

  test('raises only when the current priority is lower than the target', () => {
    assert.equal(shouldRaisePriority({ id: '3', name: 'Medium' }, 'High', PRIORITIES), true);
    assert.equal(shouldRaisePriority({ id: '5', name: 'Lowest' }, 'High', PRIORITIES), true);
    assert.equal(shouldRaisePriority({ id: '2', name: 'High' }, 'High', PRIORITIES), false);
    assert.equal(shouldRaisePriority({ id: '1', name: 'Highest' }, 'High', PRIORITIES), false);
  });

  test('no current priority is raised; unknown current or missing target is left alone', () => {
    assert.equal(shouldRaisePriority(null, 'High', PRIORITIES), true);
    assert.equal(shouldRaisePriority({ id: '99', name: 'Custom' }, 'High', PRIORITIES), false);
    assert.equal(shouldRaisePriority({ id: '3', name: 'Medium' }, 'High', [{ id: '3', name: 'Medium' }]), false);
  });
});

describe('internal note body', () => {
  test('names categories and evidence and points to the panel', () => {
    const body = buildNoteBody([{ category: 'bereavement', label: 'Bereavement', confidence: 'high', evidence: ['my mum passed away'] }]);
    const flat = JSON.stringify(body);
    assert.equal(body.type, 'doc');
    assert.match(flat, /Bereavement/);
    assert.match(flat, /my mum passed away/);
    assert.match(flat, /CareSignal panel/);
  });
});

// --- processIssue flow --------------------------------------------------------

describe('processIssue', () => {
  test('escalated ticket: stores property, raises priority, adds one internal note', async () => {
    const jira = fakeJira();
    const result = await run(jira);

    assert.equal(result.outcome, 'stored');
    assert.deepEqual(result.errors, []);

    const prop = jira.state.property;
    assert.equal(prop.version, 1);
    assert.equal(prop.flagged, 'true');
    assert.equal(prop.escalated, 'true');
    assert.equal(prop.status, 'pending');
    assert.ok(prop.categories.includes('bereavement'));
    assert.equal(prop.detectedAt, '2026-11-01T09:00:00.000Z');
    assert.equal(prop.priorityRaised, true);
    assert.equal(prop.noteCommentId, '20000');

    // Signals are stored exactly as the detector returned them, so any extra
    // fields the detector adds later (e.g. `crisis: true`) pass through.
    const text = 'Help with my bill\nMy husband passed away last week and I cannot pay the bill.';
    assert.deepEqual(prop.signals, detectSignals(text));

    // Priority raised to High.
    assert.equal(jira.state.priority.name, 'High');
    const edit = callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/)[0];
    assert.deepEqual(edit.body, { fields: { priority: { id: '2' } } });

    // Comment is internal, in ADF, and mentions the evidence.
    assert.equal(jira.state.comments.length, 1);
    const comment = jira.state.comments[0];
    assert.deepEqual(comment.properties, [{ key: 'sd.public.comment', value: { internal: true } }]);
    assert.equal(comment.body.type, 'doc');
    assert.match(JSON.stringify(comment.body), /passed away/);
    assert.match(JSON.stringify(comment.body), /CareSignal panel/);
  });

  test('never stores the full ticket text', async () => {
    const filler = 'This sentence is unrelated filler about my account number and address. '.repeat(5);
    const jira = fakeJira({ description: adf(`${filler}My husband passed away last week.`) });
    await run(jira);
    const stored = JSON.stringify(jira.state.property);
    assert.ok(!stored.includes('unrelated filler'), 'filler text must not be stored');
    assert.ok(!stored.includes(filler.trim()));
  });

  test('ticket with no signals: stored as clear, no priority or comment calls', async () => {
    const jira = fakeJira({ summary: 'Printer jammed', description: adf('The printer in the office is jammed again.') });
    const result = await run(jira);

    assert.equal(result.outcome, 'stored');
    assert.deepEqual(jira.state.property.signals, []);
    assert.equal(jira.state.property.flagged, 'false');
    assert.equal(jira.state.property.escalated, 'false');
    assert.equal(jira.state.property.status, 'clear');
    assert.equal(jira.state.property.priorityRaised, false);
    assert.equal(jira.state.property.noteCommentId, null);
    assert.equal(callsTo(jira, 'GET', /\/priority/).length, 0);
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0);
    assert.equal(jira.state.comments.length, 0);
  });

  test('flagged but not escalated (low confidence only): no priority or comment', async () => {
    // Find a low-only text with the current rules; skip if rules change so
    // that none of these candidates is low-only.
    const candidates = ['There was a death in the street.', 'Someone died on the news.', 'death'];
    const text = candidates.find((c) => {
      const s = detectSignals(c);
      return s.length > 0 && !shouldEscalate(s);
    });
    if (!text) return;

    const jira = fakeJira({ summary: 'Query', description: adf(text) });
    await run(jira);
    assert.equal(jira.state.property.flagged, 'true');
    assert.equal(jira.state.property.escalated, 'false');
    assert.equal(jira.state.property.status, 'pending');
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0);
    assert.equal(jira.state.comments.length, 0);
  });

  test('null description still works (summary only)', async () => {
    const jira = fakeJira({ summary: 'My mum passed away', description: null });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    assert.equal(jira.state.property.escalated, 'true');
  });

  test('non-service-desk project is skipped with no writes', async () => {
    const jira = fakeJira({ projectTypeKey: 'software' });
    const result = await run(jira);
    assert.equal(result.outcome, 'skipped');
    assert.equal(result.reason, 'not-service-desk');
    assert.equal(jira.state.calls.length, 1, 'only the issue fetch');
    assert.equal(jira.state.property, undefined);
  });

  for (const status of ['confirmed', 'dismissed']) {
    test(`already ${status}: the decision is not overwritten and nothing else happens`, async () => {
      const decided = { version: 1, flagged: 'true', escalated: 'true', categories: ['medical'], signals: [], status, noteCommentId: '1' };
      const jira = fakeJira({ property: decided, priority: { id: '5', name: 'Lowest' } });
      const result = await run(jira);
      assert.equal(result.outcome, 'skipped');
      assert.equal(result.reason, 'already-decided');
      assert.deepEqual(jira.state.property, decided);
      assert.equal(callsTo(jira, 'PUT', /.*/).length, 0);
      assert.equal(jira.state.comments.length, 0);
    });
  }

  test('re-running a pending escalated ticket does not add a second note or re-raise', async () => {
    const jira = fakeJira();
    await run(jira);
    // Someone lowers the priority by hand after our first run.
    jira.state.priority = { id: '4', name: 'Low' };
    const second = await run(jira);

    assert.equal(second.outcome, 'stored');
    assert.equal(jira.state.comments.length, 1);
    assert.equal(jira.state.property.noteCommentId, '20000');
    assert.equal(jira.state.priority.name, 'Low', 'we respect a manual change after our raise');
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 1);
  });

  test('does not lower an existing higher priority', async () => {
    const jira = fakeJira({ priority: { id: '1', name: 'Highest' } });
    const result = await run(jira);
    assert.deepEqual(result.errors, []);
    assert.equal(jira.state.priority.name, 'Highest');
    assert.equal(jira.state.property.priorityRaised, false);
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0);
    assert.equal(jira.state.comments.length, 1, 'still adds the note');
  });

  test('site without a "High" priority: priority left alone, note still added', async () => {
    const jira = fakeJira({ priorities: [{ id: '10', name: 'P1' }, { id: '3', name: 'Medium' }] });
    const logger = quietLogger();
    const result = await run(jira, logger);
    assert.deepEqual(result.errors, []);
    assert.equal(jira.state.property.priorityRaised, false);
    assert.equal(jira.state.comments.length, 1);
    assert.ok(logger.lines.info.some((l) => /No "High" priority/.test(l)));
  });

  test('falls back to priority search when the priority list endpoint fails', async () => {
    const jira = fakeJira({ fail: { priorities: 404 } });
    await run(jira);
    assert.equal(jira.state.priority.name, 'High');
    assert.equal(callsTo(jira, 'GET', /\/priority\/search/).length, 1);
  });

  test('priority and comment failures are logged and the property is still stored', async () => {
    const jira = fakeJira({ fail: { editIssue: 400, comment: 403 } });
    const logger = quietLogger();
    const result = await run(jira, logger);

    assert.equal(result.outcome, 'stored');
    assert.deepEqual(result.errors.map((e) => e.action), ['priority', 'comment']);
    assert.equal(logger.lines.error.length, 2);
    assert.equal(jira.state.property.escalated, 'true');
    assert.equal(jira.state.property.priorityRaised, false);
    assert.equal(jira.state.property.noteCommentId, null);
  });

  test('a comment failure on the first run is retried on the next run', async () => {
    const jira = fakeJira({ fail: { comment: 500 } });
    await run(jira);
    assert.equal(jira.state.comments.length, 0);
    // Comment endpoint recovers.
    const healthy = fakeJira({ property: jira.state.property, priority: jira.state.priority });
    await run(healthy);
    assert.equal(healthy.state.comments.length, 1);
    assert.equal(healthy.state.property.noteCommentId, '20000');
  });

  test('a failed priority lookup is caught like other action errors', async () => {
    const jira = fakeJira({ fail: { priorities: 500, prioritySearch: 500 } });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    assert.deepEqual(result.errors.map((e) => e.action), ['priority']);
    assert.equal(jira.state.comments.length, 1);
  });

  test('issue fetch, property read and property write failures throw', async () => {
    await assert.rejects(run(fakeJira({ fail: { issue: 404 } })), /Fetching issue 10001 failed with HTTP 404/);
    await assert.rejects(run(fakeJira({ fail: { readProperty: 500 } })), /Reading CareSignal property failed/);
    await assert.rejects(run(fakeJira({ fail: { writeProperty: 403 } })), /Storing CareSignal property failed/);
  });

  test('rejects a missing requester or issue id', async () => {
    await assert.rejects(processIssue('10001', {}), TypeError);
    await assert.rejects(processIssue('', { requestJira: async () => response(200, {}) }), TypeError);
  });

  test('isTrue reads stored string booleans safely', () => {
    assert.equal(isTrue('true'), true);
    assert.equal(isTrue(true), true);
    assert.equal(isTrue('false'), false);
    assert.equal(isTrue(undefined), false);
  });
});
