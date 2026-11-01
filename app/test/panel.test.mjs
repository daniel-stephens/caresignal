// Tests for the agent panel resolvers (src/resolvers/panel.js) with a fake,
// in-memory Jira. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { detectSignals } from '../src/detection/rules.js';
import { buildGuidance, CRISIS_STEP } from '../src/detection/guidance.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';
import {
  createPanelResolvers,
  buildView,
  cleanSignals,
  revisionOf,
  issueIdFrom,
  toPanelError,
  STATE,
  ERROR,
  MAX_DECIDE_ATTEMPTS,
} from '../src/resolvers/panel.js';

const ISSUE_ID = '10001';
const ACCOUNT = '5b10a2844c20165700ede21g';
const OTHER = '5b10ac8d82e05b22cc7d4ef5';
const NOW = new Date('2026-11-01T10:00:00.000Z');

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => (body == null ? '' : JSON.stringify(body)),
});

const PROPERTY_PATH = `/rest/api/3/issue/${ISSUE_ID}/properties/${PROPERTY_KEY}`;

/**
 * In-memory issue property store. `fail` maps 'get' / 'put' to an HTTP
 * status. `onPut(store)` runs after each successful PUT, so a test can play a
 * concurrent writer.
 */
const fakeJira = ({ value = null, fail = {}, onPut } = {}) => {
  const store = { value: value == null ? null : structuredClone(value), puts: [], calls: [] };
  store.requestJira = async (path, init = {}) => {
    const method = init.method || 'GET';
    store.calls.push({ method, path });
    if (path !== PROPERTY_PATH) return response(404, null);
    if (method === 'GET') {
      if (fail.get) return response(fail.get, { errorMessages: ['secret detail'] });
      return store.value == null ? response(404, null) : response(200, { key: PROPERTY_KEY, value: structuredClone(store.value) });
    }
    if (method === 'PUT') {
      if (fail.put) return response(fail.put, { errorMessages: ['secret detail'] });
      const body = JSON.parse(init.body);
      store.puts.push(body);
      store.value = body;
      if (onPut) onPut(store);
      return response(200, null);
    }
    return response(405, null);
  };
  return store;
};

const quietLogger = () => {
  const lines = [];
  const push = (m) => lines.push(String(m));
  return { lines, log: push, info: push, warn: push, error: push };
};

const context = (overrides = {}) => ({
  accountId: ACCOUNT,
  extension: { type: 'jira:issuePanel', issue: { id: ISSUE_ID, key: 'SUP-1' } },
  ...overrides,
});

const storedProperty = (text, extra = {}) => {
  const signals = detectSignals(text);
  return {
    version: 2,
    flagged: signals.length ? 'true' : 'false',
    escalated: 'true',
    crisis: signals.some((s) => s.crisis) ? 'true' : 'false',
    categories: signals.map((s) => s.category),
    signals,
    status: signals.length ? 'pending' : 'clear',
    detectedAt: '2026-10-31T09:00:00.000Z',
    priorityChecked: true,
    priorityRaised: true,
    noteCommentId: '20001',
    noteError: null,
    ...extra,
  };
};

const MEDICAL = 'I rely on my oxygen concentrator at home, please do not cut off my power.';
const CRISIS = "I can't go on anymore, I feel like ending it all.";
const BEREAVEMENT = 'My husband passed away last month and the bill is in his name.';

const setup = (jiraOptions, deps = {}) => {
  const jira = fakeJira(jiraOptions);
  const logger = quietLogger();
  const resolvers = createPanelResolvers({ requestJira: jira.requestJira, now: () => NOW, logger, ...deps });
  return { jira, logger, ...resolvers };
};

// ---------------------------------------------------------------------------

describe('helpers', () => {
  test('issueIdFrom reads the issue id from the Forge context', () => {
    assert.equal(issueIdFrom(context()), ISSUE_ID);
    assert.equal(issueIdFrom({ extension: { issue: { key: 'SUP-2' } } }), 'SUP-2');
    assert.equal(issueIdFrom({ extension: {} }), null);
    assert.equal(issueIdFrom(undefined), null);
  });

  test('cleanSignals keeps only the shown fields and drops bad entries', () => {
    const cleaned = cleanSignals([
      { category: 'medical', label: 'Medical', confidence: 'high', crisis: false, evidence: ['oxygen', 3, ''], extra: 'x' },
      { category: 'abuse' },
      null,
      { label: 'no category' },
    ]);
    assert.deepEqual(cleaned, [
      { category: 'medical', label: 'Medical', confidence: 'high', crisis: false, evidence: ['oxygen'] },
      { category: 'abuse', label: 'abuse', confidence: 'low', crisis: false, evidence: [] },
    ]);
    assert.deepEqual(cleanSignals('nope'), []);
  });

  test('revisionOf changes when the status or decision changes', () => {
    const p = storedProperty(MEDICAL);
    assert.notEqual(revisionOf(p), revisionOf({ ...p, status: 'confirmed' }));
    assert.notEqual(revisionOf(p), revisionOf({ ...p, detectedAt: 'later' }));
    assert.equal(revisionOf(p), revisionOf({ ...p, noteCommentId: 'other' }));
    assert.equal(revisionOf(null), null);
  });

  test('toPanelError maps HTTP statuses to safe codes and never carries the message', () => {
    assert.deepEqual(toPanelError({ status: 403, message: 'body text' }), { code: ERROR.NO_PERMISSION, status: 403 });
    assert.deepEqual(toPanelError({ status: 401 }), { code: ERROR.NO_PERMISSION, status: 401 });
    assert.deepEqual(toPanelError({ status: 404 }), { code: ERROR.NOT_FOUND, status: 404 });
    assert.deepEqual(toPanelError({ status: 429 }), { code: ERROR.TRY_AGAIN, status: 429 });
    assert.deepEqual(toPanelError({ status: 503 }), { code: ERROR.TRY_AGAIN, status: 503 });
    assert.deepEqual(toPanelError({ status: 400 }), { code: ERROR.UNEXPECTED, status: 400 });
    assert.deepEqual(toPanelError(new Error('boom')), { code: ERROR.UNEXPECTED });
  });
});

describe('buildView', () => {
  test('no property means not checked yet', () => {
    assert.deepEqual(buildView(null), { state: STATE.NOT_CHECKED });
  });

  test('a property with no signals is the clear (empty) state', () => {
    const view = buildView(storedProperty('Please update my address.'));
    assert.equal(view.state, STATE.CLEAR);
    assert.equal(view.signals, undefined);
  });

  test('signals come with guidance built from the stored signals', () => {
    const property = storedProperty(MEDICAL);
    const view = buildView(property);
    const guidance = buildGuidance(property.signals);
    assert.equal(view.state, STATE.SIGNALS);
    assert.equal(view.status, 'pending');
    assert.equal(view.crisis, false);
    assert.equal(view.signals[0].category, 'medical');
    assert.ok(view.signals[0].evidence.length > 0);
    assert.deepEqual(view.nextSteps, guidance.nextSteps);
    assert.equal(view.reply, guidance.reply);
    assert.equal(view.priorityRaised, true);
    assert.equal(view.noteAdded, true);
    assert.equal(view.revision, revisionOf(property));
  });

  test('crisis is true when the property says so and puts the crisis step first', () => {
    const view = buildView(storedProperty(CRISIS));
    assert.equal(view.crisis, true);
    assert.equal(view.nextSteps[0], CRISIS_STEP);
  });

  test('the string "false" is not treated as a crisis', () => {
    const view = buildView({ ...storedProperty(MEDICAL), crisis: 'false' });
    assert.equal(view.crisis, false);
  });

  test('an unknown status shows as pending; decisions show who and when', () => {
    assert.equal(buildView({ ...storedProperty(MEDICAL), status: 'weird' }).status, 'pending');
    const view = buildView({ ...storedProperty(MEDICAL), status: 'dismissed', decidedBy: ACCOUNT, decidedAt: 'T' });
    assert.equal(view.status, 'dismissed');
    assert.equal(view.decidedBy, ACCOUNT);
    assert.equal(view.decidedAt, 'T');
  });

  test('the view never includes guidance in the stored property', () => {
    const property = storedProperty(MEDICAL);
    buildView(property);
    assert.equal(property.reply, undefined);
    assert.equal(property.nextSteps, undefined);
  });
});

describe('getPanel', () => {
  test('returns the view for the issue in the context', async () => {
    const { getPanel, jira } = setup({ value: storedProperty(MEDICAL) });
    const result = await getPanel({ payload: { issueId: 'SOMETHING-ELSE' }, context: context() });
    assert.equal(result.ok, true);
    assert.equal(result.view.state, STATE.SIGNALS);
    // Only GETs, and only on the context issue (never the payload).
    assert.deepEqual(jira.calls, [{ method: 'GET', path: PROPERTY_PATH }]);
  });

  test('returns not-checked when the property is missing', async () => {
    const { getPanel } = setup({});
    assert.deepEqual(await getPanel({ context: context() }), { ok: true, view: { state: STATE.NOT_CHECKED } });
  });

  test('a missing issue in the context is an error, not a throw', async () => {
    const { getPanel, jira } = setup({});
    const result = await getPanel({ context: { accountId: ACCOUNT, extension: {} } });
    assert.deepEqual(result, { ok: false, error: { code: ERROR.NO_ISSUE } });
    assert.equal(jira.calls.length, 0);
  });

  test('a Jira error becomes a safe error code and the log has no body text', async () => {
    const { getPanel, logger } = setup({ value: storedProperty(MEDICAL), fail: { get: 403 } });
    const result = await getPanel({ context: context() });
    assert.deepEqual(result, { ok: false, error: { code: ERROR.NO_PERMISSION, status: 403 } });
    assert.ok(logger.lines.some((l) => l.includes('HTTP 403')));
    assert.ok(logger.lines.every((l) => !l.includes('secret detail')));
  });
});

describe('decide', () => {
  test('Confirm stores status, decidedBy and decidedAt and keeps every other field', async () => {
    const property = storedProperty(MEDICAL);
    const { decide, jira } = setup({ value: property });
    const result = await decide({ payload: { decision: 'confirm', revision: revisionOf(property) }, context: context() });
    assert.equal(result.ok, true);
    assert.equal(result.conflict, undefined);
    assert.equal(result.view.status, 'confirmed');
    assert.equal(result.view.decidedBy, ACCOUNT);
    assert.deepEqual(jira.puts, [{ ...property, status: 'confirmed', decidedBy: ACCOUNT, decidedAt: NOW.toISOString() }]);
  });

  test('Dismiss stores dismissed', async () => {
    const property = storedProperty(BEREAVEMENT);
    const { decide, jira } = setup({ value: property });
    const result = await decide({ payload: { decision: 'dismiss', revision: revisionOf(property) }, context: context() });
    assert.equal(result.view.status, 'dismissed');
    assert.equal(jira.value.status, 'dismissed');
    assert.equal(jira.value.decidedAt, NOW.toISOString());
  });

  test('an agent can change an earlier decision', async () => {
    const property = { ...storedProperty(MEDICAL), status: 'confirmed', decidedBy: OTHER, decidedAt: 'earlier' };
    const { decide, jira } = setup({ value: property });
    const result = await decide({ payload: { decision: 'dismiss', revision: revisionOf(property) }, context: context() });
    assert.equal(result.conflict, undefined);
    assert.equal(jira.value.status, 'dismissed');
    assert.equal(jira.value.decidedBy, ACCOUNT);
  });

  test('a stale revision writes nothing and returns the fresh view as a conflict', async () => {
    const seen = storedProperty(MEDICAL);
    const now = { ...seen, status: 'dismissed', decidedBy: OTHER, decidedAt: '2026-10-31T09:30:00.000Z' };
    const { decide, jira } = setup({ value: now });
    const result = await decide({ payload: { decision: 'confirm', revision: revisionOf(seen) }, context: context() });
    assert.equal(result.ok, true);
    assert.equal(result.conflict, true);
    assert.equal(result.view.status, 'dismissed');
    assert.equal(result.view.decidedBy, OTHER);
    assert.equal(jira.puts.length, 0);
  });

  test('re-applies the decision when re-processing overwrites it at the same moment', async () => {
    const property = storedProperty(MEDICAL);
    let overwritten = false;
    const { decide, jira } = setup({
      value: property,
      // processIssue's final write lands right after ours, without our
      // decision but with a new note id.
      onPut: (store) => {
        if (overwritten) return;
        overwritten = true;
        store.value = { ...property, noteCommentId: '20002' };
      },
    });
    const result = await decide({ payload: { decision: 'confirm', revision: revisionOf(property) }, context: context() });
    assert.equal(result.ok, true);
    assert.equal(result.conflict, undefined);
    assert.equal(jira.puts.length, 2);
    assert.equal(jira.value.status, 'confirmed');
    assert.equal(jira.value.decidedBy, ACCOUNT);
    // The newer field from the other writer is kept.
    assert.equal(jira.value.noteCommentId, '20002');
  });

  test('does not re-apply when the re-check found different signals', async () => {
    const property = storedProperty(MEDICAL);
    const { decide, jira } = setup({
      value: property,
      onPut: (store) => {
        store.value = storedProperty(BEREAVEMENT, { detectedAt: '2026-11-01T10:00:01.000Z' });
      },
    });
    const result = await decide({ payload: { decision: 'confirm', revision: revisionOf(property) }, context: context() });
    assert.equal(result.conflict, true);
    assert.equal(result.view.signals[0].category, 'bereavement');
    assert.equal(jira.puts.length, 1);
  });

  test('keeps another agent decision that landed at the same moment', async () => {
    const property = storedProperty(MEDICAL);
    const { decide, jira } = setup({
      value: property,
      onPut: (store) => {
        store.value = { ...store.value, status: 'dismissed', decidedBy: OTHER, decidedAt: '2026-11-01T10:00:00.500Z' };
      },
    });
    const result = await decide({ payload: { decision: 'confirm', revision: revisionOf(property) }, context: context() });
    assert.equal(result.conflict, true);
    assert.equal(result.view.decidedBy, OTHER);
    assert.equal(jira.puts.length, 1);
  });

  test('gives up with try-again after repeated overwrites', async () => {
    const property = storedProperty(MEDICAL);
    const { decide, jira } = setup({ value: property, onPut: (store) => (store.value = { ...property }) });
    const result = await decide({ payload: { decision: 'confirm', revision: revisionOf(property) }, context: context() });
    assert.deepEqual(result, { ok: false, error: { code: ERROR.TRY_AGAIN } });
    assert.equal(jira.puts.length, MAX_DECIDE_ATTEMPTS);
  });

  test('rejects an unknown decision, a missing user, a missing property and a clear ticket', async () => {
    const property = storedProperty(MEDICAL);
    let s = setup({ value: property });
    assert.equal((await s.decide({ payload: { decision: 'delete' }, context: context() })).error.code, ERROR.BAD_DECISION);
    assert.equal(
      (await s.decide({ payload: { decision: 'confirm' }, context: context({ accountId: undefined }) })).error.code,
      ERROR.NOT_SIGNED_IN
    );
    assert.equal(s.jira.puts.length, 0);

    s = setup({});
    assert.equal((await s.decide({ payload: { decision: 'confirm' }, context: context() })).error.code, ERROR.NO_PROPERTY);

    s = setup({ value: storedProperty('Please update my address.') });
    assert.equal((await s.decide({ payload: { decision: 'confirm' }, context: context() })).error.code, ERROR.NOTHING_TO_DECIDE);
    assert.equal(s.jira.puts.length, 0);
  });

  test('a failed write is a safe error', async () => {
    const property = storedProperty(MEDICAL);
    const { decide } = setup({ value: property, fail: { put: 403 } });
    const result = await decide({ payload: { decision: 'confirm', revision: revisionOf(property) }, context: context() });
    assert.deepEqual(result, { ok: false, error: { code: ERROR.NO_PERMISSION, status: 403 } });
  });

  test('works without a revision (older panel) and still writes once', async () => {
    const { decide, jira } = setup({ value: storedProperty(MEDICAL) });
    const result = await decide({ payload: { decision: 'confirm' }, context: context() });
    assert.equal(result.view.status, 'confirmed');
    assert.equal(jira.puts.length, 1);
  });
});

describe('check', () => {
  const stub = (result) => {
    const calls = [];
    const fn = async (issueId, options) => {
      calls.push({ issueId, options });
      return typeof result === 'function' ? result() : result;
    };
    return { calls, fn };
  };

  test('runs processIssue as the user for a ticket with no property', async () => {
    const property = storedProperty(MEDICAL);
    const processIssue = stub({ outcome: 'stored', property, errors: [] });
    const { check, jira } = setup({}, { processIssue: processIssue.fn });
    const result = await check({ context: context() });
    assert.equal(processIssue.calls.length, 1);
    assert.equal(processIssue.calls[0].issueId, ISSUE_ID);
    assert.equal(processIssue.calls[0].options.requestJira, jira.requestJira);
    assert.equal(result.ok, true);
    assert.equal(result.view.state, STATE.SIGNALS);
    assert.equal(result.actionErrors, undefined);
  });

  test('does not re-run when the ticket already has a property', async () => {
    const processIssue = stub({ outcome: 'stored', property: null, errors: [] });
    const { check } = setup({ value: storedProperty(MEDICAL) }, { processIssue: processIssue.fn });
    const result = await check({ context: context() });
    assert.equal(processIssue.calls.length, 0);
    assert.equal(result.view.state, STATE.SIGNALS);
  });

  test('shows a clear ticket as the empty state', async () => {
    const processIssue = stub({ outcome: 'stored', property: storedProperty('Please update my address.'), errors: [] });
    const { check } = setup({}, { processIssue: processIssue.fn });
    assert.equal((await check({ context: context() })).view.state, STATE.CLEAR);
  });

  test('reports a non service desk ticket', async () => {
    const processIssue = stub({ outcome: 'skipped', reason: 'not-service-desk', errors: [] });
    const { check } = setup({}, { processIssue: processIssue.fn });
    assert.deepEqual(await check({ context: context() }), { ok: true, view: { state: STATE.NOT_SERVICE_DESK } });
  });

  test('passes back a count of failed priority or note steps', async () => {
    const processIssue = stub({
      outcome: 'stored',
      property: storedProperty(MEDICAL),
      errors: [{ action: 'comment', message: 'secret', status: 403, transient: false }],
    });
    const { check } = setup({}, { processIssue: processIssue.fn });
    const result = await check({ context: context() });
    assert.equal(result.actionErrors, 1);
    assert.ok(!JSON.stringify(result).includes('secret'));
  });

  test('a processIssue failure is a safe error', async () => {
    const processIssue = stub(() => {
      throw Object.assign(new Error('Fetching issue failed with HTTP 404: secret'), { status: 404 });
    });
    const { check, logger } = setup({}, { processIssue: processIssue.fn });
    const result = await check({ context: context() });
    assert.deepEqual(result, { ok: false, error: { code: ERROR.NOT_FOUND, status: 404 } });
    assert.ok(logger.lines.every((l) => !l.includes('secret')));
  });

  test('works end to end with the real processIssue and a fake Jira', async () => {
    // A small fake Jira that serves the issue and stores the property.
    let stored = null;
    const requestJira = async (path, init = {}) => {
      const method = init.method || 'GET';
      if (path.startsWith(`/rest/api/3/issue/${ISSUE_ID}?fields=`)) {
        return response(200, {
          id: ISSUE_ID,
          fields: {
            summary: 'Bill question',
            description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: BEREAVEMENT }] }] },
            project: { projectTypeKey: 'service_desk' },
            priority: { id: '2', name: 'High' },
          },
        });
      }
      if (path === PROPERTY_PATH && method === 'GET') return stored ? response(200, { value: stored }) : response(404, null);
      if (path === PROPERTY_PATH && method === 'PUT') {
        stored = JSON.parse(init.body);
        return response(200, null);
      }
      if (path.endsWith('/editmeta')) {
        return response(200, { fields: { priority: { allowedValues: [{ id: '1', name: 'Highest' }, { id: '2', name: 'High' }] } } });
      }
      if (path.includes('/comment?')) return response(200, { comments: [] });
      if (path.startsWith('/rest/servicedeskapi/request/')) return response(201, { id: '30001', public: false });
      return response(404, null);
    };
    const { check } = createPanelResolvers({ requestJira, logger: quietLogger() });
    const result = await check({ context: context() });
    assert.equal(result.ok, true);
    assert.equal(result.view.state, STATE.SIGNALS);
    assert.equal(result.view.signals[0].category, 'bereavement');
    assert.equal(result.view.noteAdded, true);
    assert.equal(stored.status, 'pending');
  });
});

test('createPanelResolvers needs a requester', () => {
  assert.throws(() => createPanelResolvers({}), TypeError);
});
