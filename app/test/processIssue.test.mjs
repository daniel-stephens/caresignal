// Tests for processIssue with a fake Jira requester. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { detectSignals, shouldEscalate, hasCrisis } from '../src/detection/rules.js';
import { combineSignals } from '../src/detection/combine.js';
import {
  processIssue,
  priorityIndex,
  shouldRaisePriority,
  buildNoteText,
  escapeWiki,
  isTrue,
  isTransientStatus,
  retryAfterSeconds,
  NOTE_MARKER,
  COMMENT_NOT_INTERNAL,
  PROPERTY_KEY,
  llmTimeBudget,
} from '../src/processing/processIssue.js';
import { DEFAULT_TIMEOUT_MS } from '../src/detection/llm.js';
import { MODERATION_SIGNAL } from '../src/detection/index.js';

// --- Fake Jira --------------------------------------------------------------

// The priorities a JSM issue may use, as editmeta lists them (highest first).
const PRIORITIES = [
  { id: '1', name: 'Highest' },
  { id: '2', name: 'High' },
  { id: '3', name: 'Medium' },
  { id: '4', name: 'Low' },
  { id: '5', name: 'Lowest' },
];

const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name] ?? headers[name.toLowerCase()] ?? null },
  json: async () => body,
  text: async () => (body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
});

const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

/**
 * A tiny in-memory Jira. Records every call. `fail` maps an action name to a
 * status code (or { status, headers }) to simulate API errors.
 *
 * Options:
 *   priorities      allowedValues returned by editmeta; null = field not editable
 *   commentPublic   what the JSM comment endpoint reports in `public`
 *   comments        comments already on the issue (platform API shape)
 */
const fakeJira = ({
  summary = 'Help with my bill',
  description = adf('My husband passed away last week and I cannot pay the bill.'),
  priority = { id: '3', name: 'Medium' },
  projectTypeKey = 'service_desk',
  property = undefined,
  priorities = PRIORITIES,
  commentPublic = false,
  comments = [],
  fail = {},
} = {}) => {
  const state = { property, priority, comments: [...comments], deleted: [], calls: [], propertyWrites: [] };
  const failWith = (action) => {
    const f = fail[action];
    if (!f) return null;
    return typeof f === 'number' ? response(f, 'nope') : response(f.status, 'nope', f.headers);
  };

  const requestJira = async (path, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push({ method, path, body });

    if (method === 'GET' && /^\/rest\/api\/3\/issue\/[^/?]+\?fields=/.test(path)) {
      return (
        failWith('issue') ||
        response(200, {
          id: '10001',
          fields: { summary, description, priority: state.priority, project: { key: 'ES', projectTypeKey }, reporter: { accountId: 'r1' } },
        })
      );
    }
    if (path === `/rest/api/3/issue/10001/properties/${PROPERTY_KEY}`) {
      if (method === 'GET') {
        return (
          failWith('readProperty') ||
          (state.property === undefined ? response(404, 'not found') : response(200, { key: PROPERTY_KEY, value: state.property }))
        );
      }
      if (method === 'PUT') {
        const failed = failWith('writeProperty');
        if (failed) return failed;
        state.property = body;
        state.propertyWrites.push(body);
        return response(200, {});
      }
    }
    if (method === 'GET' && path === '/rest/api/3/issue/10001/editmeta') {
      return failWith('editmeta') || response(200, { fields: priorities ? { priority: { allowedValues: priorities } } : {} });
    }
    if (method === 'PUT' && path === '/rest/api/3/issue/10001') {
      if (fail.editIssue) return response(fail.editIssue, 'Field priority cannot be set');
      state.priority = PRIORITIES.find((p) => p.id === body.fields.priority.id) || { id: body.fields.priority.id };
      return response(204, null);
    }
    if (method === 'GET' && path.startsWith('/rest/api/3/issue/10001/comment?')) {
      return failWith('listComments') || response(200, { comments: state.comments });
    }
    if (method === 'POST' && path === '/rest/servicedeskapi/request/10001/comment') {
      const failed = failWith('comment');
      if (failed) return failed;
      const id = String(20000 + state.comments.length + state.deleted.length);
      // Store it the way the platform API would show it later.
      state.comments.push({ id, jsdPublic: commentPublic, body: adf(body.body), requested: body });
      return response(201, { id, body: body.body, public: commentPublic });
    }
    const del = method === 'DELETE' && path.match(/^\/rest\/api\/3\/issue\/10001\/comment\/(\d+)$/);
    if (del) {
      const failed = failWith('deleteComment');
      if (failed) return failed;
      state.deleted.push(del[1]);
      state.comments = state.comments.filter((c) => c.id !== del[1]);
      return response(204, null);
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

describe('internal note text', () => {
  const signal = { category: 'bereavement', label: 'Bereavement', confidence: 'high', crisis: false, evidence: ['my mum passed away'] };

  test('starts with the marker, names categories and evidence, points to the panel', () => {
    const text = buildNoteText([signal]);
    assert.ok(text.startsWith(`${NOTE_MARKER}:`));
    assert.match(text, /\* Bereavement \(high confidence\): "my mum passed away"/);
    assert.match(text, /CareSignal panel/);
    assert.doesNotMatch(text, /risk to life/);
  });

  test('adds a crisis line when any signal carries crisis', () => {
    const text = buildNoteText([signal, { category: 'medical', label: 'Medical', confidence: 'high', crisis: true, evidence: ['x'] }]);
    assert.match(text, /possible risk to life/);
  });

  test('escapes wiki markup characters in customer evidence', () => {
    assert.equal(escapeWiki('[link|http://x] {color} !img! a\\b'), '\\[link\\|http://x\\] \\{color\\} \\!img\\! a\\\\b');
    const text = buildNoteText([{ ...signal, evidence: ['see [here]'] }]);
    assert.match(text, /"see \\\[here\\\]"/);
  });

  test('a blocked AI check is written as "The AI check was blocked", not as a medical finding', () => {
    const text = buildNoteText([{ ...MODERATION_SIGNAL, source: 'llm' }]);
    assert.match(text, /\* The AI check was blocked\. Please read the ticket carefully\./);
    assert.doesNotMatch(text, /Serious illness|medical|high confidence/i);
    // The crisis line does not claim a risk was found.
    assert.doesNotMatch(text, /signals suggest a possible risk to life/);
    assert.match(text, /follow your crisis procedure if it is needed/);
  });

  test('a blocked AI check merged into a rule signal keeps the quotes and adds the blocked line', () => {
    const merged = { category: 'medical', label: 'Medical', confidence: 'high', crisis: true, evidence: ['my inhaler ran out'], reason: 'moderated' };
    const text = buildNoteText([merged]);
    assert.match(text, /\* Medical \(high confidence\): "my inhaler ran out" The AI check was blocked\. Please read the ticket carefully\./);
    assert.match(text, /follow your crisis procedure if it is needed/);
  });

  test('a real crisis next to a blocked AI check keeps the real crisis line', () => {
    const text = buildNoteText([{ ...MODERATION_SIGNAL }, { ...signal, crisis: true }]);
    assert.match(text, /signals suggest a possible risk to life/);
  });
});

describe('retry helpers', () => {
  test('isTransientStatus is true only for 429 and 5xx', () => {
    for (const s of [429, 500, 502, 503, 504]) assert.equal(isTransientStatus(s), true, String(s));
    for (const s of [400, 401, 403, 404, 409, undefined, null]) assert.equal(isTransientStatus(s), false, String(s));
  });

  test('retryAfterSeconds reads seconds or an HTTP date, and ignores junk', () => {
    assert.equal(retryAfterSeconds(response(429, '', { 'Retry-After': '12' })), 12);
    const now = Date.parse('2026-11-01T09:00:00Z');
    assert.equal(retryAfterSeconds(response(429, '', { 'Retry-After': 'Sun, 01 Nov 2026 09:01:00 GMT' }), now), 60);
    assert.equal(retryAfterSeconds(response(429, '', { 'Retry-After': 'soon' })), undefined);
    assert.equal(retryAfterSeconds(response(429, '', { 'Retry-After': '0' })), undefined);
    assert.equal(retryAfterSeconds(response(429, '')), undefined);
    assert.equal(retryAfterSeconds({}), undefined);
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
    assert.equal(prop.version, 3);
    assert.equal(prop.flagged, 'true');
    assert.equal(prop.escalated, 'true');
    assert.equal(prop.crisis, 'false');
    assert.equal(prop.status, 'pending');
    assert.ok(prop.categories.includes('bereavement'));
    assert.equal(prop.detectedAt, '2026-11-01T09:00:00.000Z');
    assert.equal(prop.priorityChecked, true);
    assert.equal(prop.priorityRaised, true);
    assert.equal(prop.noteCommentId, '20000');
    assert.equal(prop.noteError, null);

    // Signals are stored exactly as the detector returned them, tagged with
    // their source. The LLM is off unless the caller asks for it.
    const text = 'Help with my bill\nMy husband passed away last week and I cannot pay the bill.';
    assert.deepEqual(prop.signals, combineSignals(detectSignals(text), []));
    assert.equal(prop.llmStatus, 'off');
    assert.equal(prop.llmError, null);

    // Priority comes from editmeta, then is raised to High.
    assert.equal(callsTo(jira, 'GET', /\/editmeta$/).length, 1);
    assert.equal(jira.state.priority.name, 'High');
    const edit = callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/)[0];
    assert.deepEqual(edit.body, { fields: { priority: { id: '2' } } });

    // The note goes through the JSM endpoint with public: false.
    const posts = callsTo(jira, 'POST', /comment/);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, '/rest/servicedeskapi/request/10001/comment');
    assert.equal(posts[0].body.public, false);
    assert.equal(typeof posts[0].body.body, 'string');
    assert.match(posts[0].body.body, /passed away/);
    assert.match(posts[0].body.body, /CareSignal panel/);
    assert.equal(callsTo(jira, 'POST', /^\/rest\/api\/3\//).length, 0, 'never uses the platform comment API');
  });

  test('the property is written before any action, and again after', async () => {
    const jira = fakeJira();
    await run(jira);
    const order = jira.state.calls.map((c) => `${c.method} ${c.path.split('?')[0]}`);
    const firstWrite = order.indexOf(`PUT /rest/api/3/issue/10001/properties/${PROPERTY_KEY}`);
    assert.ok(firstWrite < order.indexOf('GET /rest/api/3/issue/10001/editmeta'));
    assert.ok(firstWrite < order.indexOf('POST /rest/servicedeskapi/request/10001/comment'));
    assert.equal(jira.state.propertyWrites.length, 2);
    assert.equal(jira.state.propertyWrites[0].status, 'pending');
    assert.equal(jira.state.propertyWrites[0].noteCommentId, null);
  });

  test('crisis signal is stored as crisis "true" and named in the note', async () => {
    const description = adf('I want to end my life, I cannot go on.');
    assert.ok(hasCrisis(detectSignals(description.content[0].content[0].text)));
    const jira = fakeJira({ summary: 'Account', description });
    await run(jira);
    assert.equal(jira.state.property.crisis, 'true');
    assert.match(jira.state.comments[0].requested.body, /possible risk to life/);
  });

  test('never stores the full ticket text', async () => {
    const filler = 'This sentence is unrelated filler about my account number and address. '.repeat(5);
    const jira = fakeJira({ description: adf(`${filler}My husband passed away last week.`) });
    await run(jira);
    const stored = JSON.stringify(jira.state.property);
    assert.ok(!stored.includes('unrelated filler'), 'filler text must not be stored');
  });

  test('ticket with no signals: stored once as clear, no priority or comment calls', async () => {
    const jira = fakeJira({ summary: 'Printer jammed', description: adf('The printer in the office is jammed again.') });
    const result = await run(jira);

    assert.equal(result.outcome, 'stored');
    assert.deepEqual(jira.state.property.signals, []);
    assert.equal(jira.state.property.flagged, 'false');
    assert.equal(jira.state.property.escalated, 'false');
    assert.equal(jira.state.property.crisis, 'false');
    assert.equal(jira.state.property.status, 'clear');
    assert.equal(jira.state.property.priorityChecked, false);
    assert.equal(jira.state.property.noteCommentId, null);
    assert.equal(jira.state.propertyWrites.length, 1);
    assert.equal(callsTo(jira, 'GET', /editmeta|comment/).length, 0);
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0);
    assert.equal(jira.state.comments.length, 0);
  });

  test('flagged but not escalated (low confidence only): no priority or comment', async () => {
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

  // --- Priority (review item 1 and 5) ---

  test('does not lower an existing higher priority, and marks it checked', async () => {
    const jira = fakeJira({ priority: { id: '1', name: 'Highest' } });
    const result = await run(jira);
    assert.deepEqual(result.errors, []);
    assert.equal(jira.state.priority.name, 'Highest');
    assert.equal(jira.state.property.priorityRaised, false);
    assert.equal(jira.state.property.priorityChecked, true);
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0);
    assert.equal(jira.state.comments.length, 1, 'still adds the note');
  });

  test('"High" not allowed for this issue: priority left alone, note still added', async () => {
    const jira = fakeJira({ priorities: [{ id: '10', name: 'P1' }, { id: '3', name: 'Medium' }] });
    const logger = quietLogger();
    const result = await run(jira, logger);
    assert.deepEqual(result.errors, []);
    assert.equal(jira.state.property.priorityRaised, false);
    assert.equal(jira.state.property.priorityChecked, true);
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0);
    assert.equal(jira.state.comments.length, 1);
    assert.ok(logger.lines.info.some((l) => /target-not-allowed/.test(l)));
  });

  test('priority not editable (missing from editmeta): no PUT, no error', async () => {
    const jira = fakeJira({ priorities: null });
    const logger = quietLogger();
    const result = await run(jira, logger);
    assert.deepEqual(result.errors, []);
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0);
    assert.ok(logger.lines.info.some((l) => /priority-not-editable/.test(l)));
  });

  test('current priority not in the allowed list is left alone', async () => {
    const jira = fakeJira({ priority: { id: '99', name: 'Custom urgent' } });
    await run(jira);
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0);
    assert.equal(jira.state.property.priorityChecked, true);
  });

  test('no deprecated /priority endpoints are called', async () => {
    const jira = fakeJira();
    await run(jira);
    assert.equal(callsTo(jira, 'GET', /^\/rest\/api\/3\/priority/).length, 0);
  });

  test('after the first run, a manual lowering is respected on re-run', async () => {
    // First run: Highest, so nothing changes but priorityChecked is stored.
    const jira = fakeJira({ priority: { id: '1', name: 'Highest' } });
    await run(jira);
    // An agent lowers it on purpose; the panel re-runs processing.
    jira.state.priority = { id: '4', name: 'Low' };
    await run(jira);
    assert.equal(jira.state.priority.name, 'Low');
    assert.equal(callsTo(jira, 'GET', /\/editmeta$/).length, 1, 'priority evaluated only once');
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0);
  });

  test('a v1 property with priorityRaised true counts as already checked', async () => {
    const v1 = { version: 1, status: 'pending', priorityRaised: true, noteCommentId: '5' };
    const jira = fakeJira({ property: v1, priority: { id: '4', name: 'Low' } });
    await run(jira);
    assert.equal(callsTo(jira, 'GET', /\/editmeta$/).length, 0);
    assert.equal(jira.state.property.priorityChecked, true);
    assert.equal(jira.state.property.version, 3);
  });

  test('a transient priority failure leaves priorityChecked false so a retry tries again', async () => {
    const jira = fakeJira({ fail: { editmeta: { status: 429, headers: { 'Retry-After': '7' } } } });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    assert.deepEqual(result.errors.map((e) => [e.action, e.status, e.retryAfter, e.transient]), [['priority', 429, 7, true]]);
    assert.equal(jira.state.property.priorityChecked, false);
    assert.equal(jira.state.comments.length, 1, 'the note still goes out');
  });

  test('a non-transient priority failure counts as our one try', async () => {
    const jira = fakeJira({ fail: { editIssue: 400 } });
    const result = await run(jira);
    assert.equal(result.errors[0].transient, false);
    assert.equal(jira.state.property.priorityChecked, true);
    assert.equal(jira.state.property.priorityRaised, false);
  });

  // --- Internal note (review items 2 and 4) ---

  test('note returned as public is deleted, logged as comment-not-internal, never retried', async () => {
    const jira = fakeJira({ commentPublic: true });
    const logger = quietLogger();
    const result = await run(jira, logger);

    assert.equal(result.outcome, 'stored');
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].action, 'comment');
    assert.equal(result.errors[0].code, COMMENT_NOT_INTERNAL);
    assert.equal(result.errors[0].transient, false);
    assert.deepEqual(jira.state.deleted, ['20000']);
    assert.equal(jira.state.comments.length, 0);
    assert.equal(jira.state.property.noteCommentId, null);
    assert.equal(jira.state.property.noteError, COMMENT_NOT_INTERNAL);
    assert.ok(logger.lines.error.some((l) => l.includes(COMMENT_NOT_INTERNAL)));

    // A later run must not try again (it could make another public comment).
    await run(jira);
    assert.equal(callsTo(jira, 'POST', /comment/).length, 1);
  });

  test('a response without `public: false` is treated as public', async () => {
    const jira = fakeJira({ commentPublic: null });
    const result = await run(jira);
    assert.equal(result.errors[0].code, COMMENT_NOT_INTERNAL);
    assert.deepEqual(jira.state.deleted, ['20000']);
  });

  test('a failed delete of a public note is still reported as comment-not-internal', async () => {
    const jira = fakeJira({ commentPublic: true, fail: { deleteComment: 403 } });
    const result = await run(jira);
    assert.equal(result.errors[0].code, COMMENT_NOT_INTERNAL);
    assert.match(result.errors[0].message, /DELETE FAILED/);
    assert.equal(jira.state.property.noteError, COMMENT_NOT_INTERNAL);
  });

  test('an existing internal note with our marker is reused, not duplicated', async () => {
    // The comment was posted, but the final property write was lost.
    const existing = { id: '777', jsdPublic: false, body: adf(`${NOTE_MARKER}: possible vulnerability signals`) };
    const jira = fakeJira({ comments: [existing], property: { version: 2, status: 'pending', priorityChecked: true } });
    const result = await run(jira);
    assert.deepEqual(result.errors, []);
    assert.equal(callsTo(jira, 'POST', /comment/).length, 0);
    assert.equal(jira.state.property.noteCommentId, '777');
  });

  test('a public comment that quotes our marker does not count as our note', async () => {
    const quoted = { id: '778', jsdPublic: true, body: adf(`Customer pasted: ${NOTE_MARKER}`) };
    const jira = fakeJira({ comments: [quoted] });
    await run(jira);
    assert.equal(callsTo(jira, 'POST', /comment/).length, 1);
    assert.equal(jira.state.property.noteCommentId, '20001');
  });

  test('re-running a pending escalated ticket does not add a second note or re-raise', async () => {
    const jira = fakeJira();
    await run(jira);
    jira.state.priority = { id: '4', name: 'Low' };
    const second = await run(jira);

    assert.equal(second.outcome, 'stored');
    assert.equal(jira.state.comments.length, 1);
    assert.equal(jira.state.property.noteCommentId, '20000');
    assert.equal(jira.state.priority.name, 'Low', 'we respect a manual change after our raise');
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 1);
    assert.equal(callsTo(jira, 'GET', /\/comment\?/).length, 1, 'stored id skips the comment search');
  });

  test('a failed comment search is recorded and no note is posted blind', async () => {
    const jira = fakeJira({ fail: { listComments: 503 } });
    const result = await run(jira);
    assert.deepEqual(result.errors.map((e) => [e.action, e.transient]), [['comment', true]]);
    assert.equal(callsTo(jira, 'POST', /comment/).length, 0);
  });

  test('JSM comment refusal (e.g. app is not an agent) is recorded, property still stored', async () => {
    const jira = fakeJira({ fail: { comment: 403 } });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    assert.deepEqual(result.errors.map((e) => [e.action, e.status, e.transient]), [['comment', 403, false]]);
    assert.equal(jira.state.property.noteCommentId, null);
    assert.equal(jira.state.property.noteError, null, 'a refusal is not a public comment, so a later run may try again');
  });

  test('a comment failure on the first run is retried on the next run', async () => {
    const jira = fakeJira({ fail: { comment: 500 } });
    await run(jira);
    assert.equal(jira.state.comments.length, 0);
    const healthy = fakeJira({ property: jira.state.property, priority: jira.state.priority });
    await run(healthy);
    assert.equal(healthy.state.comments.length, 1);
    assert.equal(healthy.state.property.noteCommentId, '20000');
  });

  // --- Errors and logs (review items 3 and 6) ---

  test('priority and comment failures are logged without response bodies', async () => {
    const jira = fakeJira({ fail: { editIssue: 400, comment: 403 } });
    const logger = quietLogger();
    const result = await run(jira, logger);

    assert.equal(result.outcome, 'stored');
    assert.deepEqual(result.errors.map((e) => e.action), ['priority', 'comment']);
    assert.equal(logger.lines.error.length, 2);
    for (const line of logger.lines.error) {
      assert.match(line, /HTTP \d{3}$/);
      assert.doesNotMatch(line, /nope|cannot be set/);
    }
  });

  test('no log line contains categories, labels or evidence', async () => {
    const jira = fakeJira({ fail: { editIssue: 400, comment: 403 } });
    const logger = quietLogger();
    await run(jira, logger);
    const all = [...logger.lines.info, ...logger.lines.warn, ...logger.lines.error].join('\n');
    assert.doesNotMatch(all, /bereavement|passed away|husband/i);
  });

  test('issue fetch, property read and property write failures throw with status and retryAfter', async () => {
    await assert.rejects(run(fakeJira({ fail: { issue: 404 } })), /Fetching issue 10001 failed with HTTP 404/);
    await assert.rejects(run(fakeJira({ fail: { readProperty: 500 } })), /Reading CareSignal property failed/);
    await assert.rejects(run(fakeJira({ fail: { writeProperty: 403 } })), /Storing CareSignal property failed/);
    await assert.rejects(run(fakeJira({ fail: { issue: { status: 429, headers: { 'Retry-After': '20' } } } })), (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.retryAfter, 20);
      return true;
    });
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

// --- Priority Services Register (issue #25) -----------------------------------

describe('processIssue: Priority Services Register suggestions', () => {
  test('stores PSR suggestions with the quote behind each, and lists them in the note', async () => {
    const jira = fakeJira({
      description: adf('I am on oxygen at home and my husband passed away last week. I cannot pay the bill.'),
    });
    await run(jira);
    const prop = jira.state.property;
    assert.equal(prop.version, 3);
    assert.ok(Array.isArray(prop.psr));
    const needs = prop.psr.map((p) => p.need);
    assert.ok(needs.includes('Oxygen use'));
    assert.ok(needs.includes('Temporary – Life changes (such as recent bereavement or redundancy)'));
    for (const p of prop.psr) {
      assert.equal(typeof p.why, 'string');
      // Every quote is one of the stored evidence quotes, never new text.
      assert.ok(prop.signals.some((s) => s.evidence.includes(p.why)));
      // No code numbers until two official sources agree (see psr.js).
      assert.equal(p.code, undefined);
    }

    const note = callsTo(jira, 'POST', /comment/)[0].body.body;
    assert.match(note, /Possible Priority Services Register needs to discuss with the customer \(only register with their consent\): .*Oxygen use/);
    // One line only.
    assert.equal(note.split('\n').filter((l) => l.includes('Priority Services Register')).length, 1);
  });

  test('a ticket with no PSR need stores an empty list and the note has no PSR line', async () => {
    const jira = fakeJira({ description: adf('I am in arrears and the bailiffs have written to me.') });
    await run(jira);
    assert.deepEqual(jira.state.property.psr, []);
    const note = callsTo(jira, 'POST', /comment/)[0].body.body;
    assert.doesNotMatch(note, /Priority Services Register/);
  });

  test('a clear ticket stores an empty list', async () => {
    const jira = fakeJira({ description: adf('Please update my email address.') });
    await run(jira);
    assert.deepEqual(jira.state.property.psr, []);
  });

  // Issue #28: oxygen in one sentence, a young child in another that is not
  // evidence for any signal.
  const LIVE_CASE =
    'Hello, I am on oxygen at home through the night and I am worried about the planned power cut next week. My 2 year old daughter lives with me as well. Thanks.';

  test('a young child in another sentence is suggested, quoting only that sentence', async () => {
    const jira = fakeJira({ summary: 'Planned power cut', description: adf(LIVE_CASE) });
    await run(jira);
    const prop = jira.state.property;
    assert.deepEqual(prop.categories, ['medical']);
    assert.deepEqual(
      prop.psr.map((p) => [p.id, p.why]),
      [
        ['oxygen-use', prop.signals[0].evidence[0]],
        ['young-children', 'My 2 year old daughter lives with me as well.'],
      ]
    );
    // Only the matching sentence is stored, never the rest of the ticket.
    assert.ok(!JSON.stringify(prop).includes(LIVE_CASE));
    assert.ok(!JSON.stringify(prop).includes('Thanks.'));
    // Detection and escalation are unchanged by the scan.
    assert.equal(prop.escalated, 'true');
    assert.equal(prop.signals.length, 1);
  });

  test('a ticket with no signals gets no PSR suggestion from its text', async () => {
    const jira = fakeJira({ description: adf('My 2 year old daughter lives with me. I am a pensioner. Please send my bill by email.') });
    await run(jira);
    assert.equal(jira.state.property.flagged, 'false');
    assert.deepEqual(jira.state.property.psr, []);
  });

  test('a run again keeps a suggestion that came from a customer comment', async () => {
    const fromComment = { id: 'young-children', need: 'Families with young children (5 or under)', why: 'We have a newborn.', comment: true };
    const notFromComment = { id: 'pensionable-age', need: 'Pensionable age', why: 'I am retired.' };
    const jira = fakeJira({
      description: adf('I am on oxygen at home.'),
      property: { status: 'pending', signals: [], psr: [fromComment, notFromComment] },
    });
    await run(jira);
    const ids = jira.state.property.psr.map((p) => p.id);
    // The comment's suggestion is kept (this run cannot read the comments);
    // the ticket's own text is scanned again, so the other one goes.
    assert.deepEqual(ids, ['oxygen-use', 'young-children']);
    assert.deepEqual(jira.state.property.psr[1], fromComment);
  });

  test('the PSR line escapes wiki markup in need names', () => {
    const signal = { category: 'medical', label: 'Medical', confidence: 'high', crisis: false, evidence: ['x'] };
    const text = buildNoteText([signal], { psr: [{ need: 'Oxygen *use* [x] -y-', why: 'x' }, { need: 'Blind', why: 'y' }] });
    assert.match(text, /: Oxygen \\\*use\\\* \\\[x\\\] \\-y\\-; Blind$/m);
    // The line is never a bullet, so it cannot be mistaken for a signal.
    assert.doesNotMatch(text, /^\* .*Priority Services Register/m);
    // No psr, or an empty or broken one, adds no line.
    for (const psr of [undefined, [], 'nope', [null, { need: '' }]]) {
      assert.doesNotMatch(buildNoteText([signal], { psr }), /Priority Services Register/);
    }
  });
});

// --- LLM wiring ---------------------------------------------------------------

describe('processIssue with the Forge LLM', () => {
  const llmClient = (signals, seen = []) => ({
    chat: async (prompt) => {
      seen.push(prompt);
      return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ signals }) } }] };
    },
  });
  const runWith = (jira, options) =>
    processIssue('10001', { requestJira: jira.requestJira, logger: quietLogger(), now: NOW, ...options });

  test('stores merged signals with their source and llmStatus "ok"', async () => {
    const jira = fakeJira();
    const client = llmClient([{ category: 'disability', confidence: 'medium', crisis: false, evidence: ['passed away last week'] }]);
    const result = await runWith(jira, { llm: { client } });
    const prop = jira.state.property;
    assert.equal(result.outcome, 'stored');
    assert.equal(prop.llmStatus, 'ok');
    assert.equal(prop.llmError, null);
    assert.ok(prop.signals.some((s) => s.category === 'disability' && s.source === 'llm'));
    assert.ok(prop.signals.some((s) => s.category === 'bereavement' && s.source === 'rules'));
    assert.ok(prop.categories.includes('disability'));
  });

  test('a failing LLM falls back to the rules and records why', async () => {
    const jira = fakeJira();
    const logger = quietLogger();
    const client = {
      chat: async () => {
        throw Object.assign(new Error('raw body with ticket text'), { status: 429 });
      },
    };
    await processIssue('10001', { requestJira: jira.requestJira, logger, now: NOW, llm: { client } });
    const prop = jira.state.property;
    assert.equal(prop.llmStatus, 'failed');
    assert.equal(prop.llmError, 'rate-limited');
    assert.ok(prop.signals.length > 0);
    assert.ok(prop.signals.every((s) => s.source === 'rules'));
    assert.ok(!JSON.stringify(logger.lines).includes('ticket text'));
  });

  test('a blocked AI check is stored with reason "moderated" and the note says the check was blocked', async () => {
    const jira = fakeJira({ summary: 'Direct debit', description: adf('Please update my direct debit date to the 5th.') });
    const client = { chat: async () => ({ choices: [{ finish_reason: 'refusal', message: { content: '' } }] }) };
    await runWith(jira, { llm: { client } });
    const prop = jira.state.property;
    assert.equal(prop.llmError, 'moderated');
    assert.equal(prop.crisis, 'true');
    assert.deepEqual(prop.signals.map((s) => [s.category, s.reason, s.evidence.length]), [['medical', 'moderated', 0]]);
    const note = jira.state.comments[0].requested.body;
    assert.match(note, /\* The AI check was blocked\. Please read the ticket carefully\./);
    assert.doesNotMatch(note, /Serious illness/);
  });

  test('the LLM only gets the time left in the budget', async () => {
    let t = 1000000;
    const client = { chat: () => new Promise(() => {}) };
    const jira = fakeJira();
    // Each Jira call "takes" 5 s on the injected clock.
    const requestJira = async (path, init) => {
      t += 5000;
      return jira.requestJira(path, init);
    };
    const start = Date.now();
    const result = await processIssue('10001', { requestJira, logger: quietLogger(), now: NOW, clock: () => t, llm: { client, timeoutMs: 8000 } });
    // Two Jira calls (issue + property) used 10 s of the 20 s budget and 8 s
    // are kept for the calls after detection, so the LLM got only 2 s.
    const took = Date.now() - start;
    assert.equal(result.property.llmStatus, 'failed');
    assert.equal(result.property.llmError, 'timeout');
    assert.ok(took < 4000, `took ${took} ms`);
  });

  test('with no time left the LLM is skipped and not called', async () => {
    let t = 0;
    const seen = [];
    const jira = fakeJira();
    const requestJira = async (path, init) => {
      t += 7000;
      return jira.requestJira(path, init);
    };
    await processIssue('10001', { requestJira, logger: quietLogger(), now: NOW, clock: () => t, llm: { client: llmClient([], seen) } });
    assert.equal(seen.length, 0);
    assert.equal(jira.state.property.llmStatus, 'skipped');
    assert.ok(jira.state.property.signals.length > 0);
  });

  test('llmTimeBudget caps the LLM at the default timeout', () => {
    assert.equal(llmTimeBudget(0, 0), DEFAULT_TIMEOUT_MS);
    assert.equal(llmTimeBudget(0, 10500), 1500);
    assert.equal(llmTimeBudget(0, 10501), 0);
  });
});
