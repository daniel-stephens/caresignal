// Tests for the agent panel resolvers (src/resolvers/panel.js) with a fake,
// in-memory Jira. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { detectSignals } from '../src/detection/rules.js';
import { buildGuidance, CRISIS_STEP, MODERATED_STEP } from '../src/detection/guidance.js';
import { detect } from '../src/detection/index.js';
import { suggestPsr } from '../src/detection/psr.js';
import { signalDisplay, crisisBanner } from '../src/frontend/view.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';
import {
  createPanelResolvers,
  buildView,
  cleanSignals,
  revisionOf,
  issueIdFrom,
  toPanelError,
  isConsentError,
  viewWithoutProperty,
  STATE,
  ERROR,
  MAX_DECIDE_ATTEMPTS,
  NEW_TICKET_WINDOW_MS,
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
const ISSUE_INFO_PATH = `/rest/api/3/issue/${ISSUE_ID}?fields=project,created`;
const PERMISSIONS_PATH = `/rest/api/3/mypermissions?issueId=${ISSUE_ID}&permissions=EDIT_ISSUES`;

// An old ticket by default: created well before the new-ticket window.
const OLD_CREATED = '2026-10-01T09:00:00.000+0000';

/**
 * In-memory issue property store, plus the issue (project type and created
 * date) and the user's EDIT_ISSUES permission.
 *
 * `fail` maps 'get' / 'put' / 'issue' / 'permissions' to an HTTP status.
 * `onPut(store)` runs after each successful PUT, so a test can play a
 * concurrent writer. `onAppGet(store)` runs before each property GET made as
 * the app. Every call is recorded with `who` ('user' or 'app').
 */
const fakeJira = ({
  value = null,
  fail = {},
  onPut,
  onAppGet,
  projectTypeKey = 'service_desk',
  created = OLD_CREATED,
  canEdit = true,
} = {}) => {
  const store = { value: value == null ? null : structuredClone(value), puts: [], calls: [] };
  const handle = async (who, path, init = {}) => {
    const method = init.method || 'GET';
    store.calls.push({ who, method, path });
    if (path === ISSUE_INFO_PATH && method === 'GET') {
      if (fail.issue) return response(fail.issue, { errorMessages: ['secret detail'] });
      return response(200, { id: ISSUE_ID, fields: { project: { projectTypeKey }, created } });
    }
    if (path === PERMISSIONS_PATH && method === 'GET') {
      if (fail.permissions) return response(fail.permissions, { errorMessages: ['secret detail'] });
      return response(200, { permissions: { EDIT_ISSUES: { key: 'EDIT_ISSUES', havePermission: canEdit } } });
    }
    if (path !== PROPERTY_PATH) return response(404, null);
    if (who === 'app' && method === 'GET' && onAppGet) onAppGet(store);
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
  store.requestJira = (path, init) => handle('user', path, init);
  store.appRequestJira = (path, init) => handle('app', path, init);
  return store;
};

// An error shaped like Forge's NeedsAuthenticationError (see
// node_modules/@forge/api/out/api/errors.js): name NEEDS_AUTHENTICATION_ERR,
// status 401.
const consentError = () =>
  Object.assign(new Error('Authentication Required'), { name: 'NEEDS_AUTHENTICATION_ERR', status: 401 });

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
  const resolvers = createPanelResolvers({
    requestJira: jira.requestJira,
    appRequestJira: jira.appRequestJira,
    now: () => NOW,
    logger,
    ...deps,
  });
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

  test('isConsentError spots only the Forge consent error', () => {
    assert.equal(isConsentError(consentError()), true);
    assert.equal(isConsentError({ status: 401 }), false);
    assert.equal(isConsentError(new Error('NEEDS_AUTHENTICATION_ERR')), false);
    assert.equal(isConsentError(null), false);
  });

  test('viewWithoutProperty: other project types, brand-new tickets, and the rest', () => {
    const recent = new Date(NOW.getTime() - 30 * 1000).toISOString();
    const justOld = new Date(NOW.getTime() - NEW_TICKET_WINDOW_MS - 1000).toISOString();
    assert.equal(viewWithoutProperty({ projectTypeKey: 'software', created: recent }, NOW).state, STATE.NOT_SERVICE_DESK);
    assert.equal(viewWithoutProperty({ projectTypeKey: 'business', created: OLD_CREATED }, NOW).state, STATE.NOT_SERVICE_DESK);
    assert.equal(viewWithoutProperty({ projectTypeKey: 'service_desk', created: recent }, NOW).state, STATE.CHECKING);
    assert.equal(viewWithoutProperty({ projectTypeKey: 'service_desk', created: justOld }, NOW).state, STATE.NOT_CHECKED);
    // Missing values: do not guess.
    assert.equal(viewWithoutProperty({ projectTypeKey: null, created: null }, NOW).state, STATE.NOT_CHECKED);
    assert.equal(viewWithoutProperty({ projectTypeKey: 'service_desk', created: 'bad' }, NOW).state, STATE.NOT_CHECKED);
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
    // This stored property has no `psr` (as before issue #25), so the panel
    // works the PSR suggestions out from the signals.
    const guidance = buildGuidance(property.signals, { psr: suggestPsr(property.signals) });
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
    // The same step is given to the crisis banner.
    assert.equal(view.crisisStep, CRISIS_STEP);
    assert.equal(buildView(storedProperty(MEDICAL)).crisisStep, null);
  });

  test('a blocked AI check keeps its reason and gets the read-the-ticket step, no crisis reply', async () => {
    // The real path: a refusal from the LLM, through detect() and the stored property.
    const result = await detect('Please update my direct debit date to the 5th.', {
      llm: { client: { chat: async () => ({ choices: [{ finish_reason: 'refusal', message: { content: '' } }] }) } },
      log: { warn: () => {} },
    });
    const property = { ...storedProperty(''), signals: result.signals, crisis: 'true', flagged: 'true', status: 'pending', llmError: result.llmError };
    const view = buildView(property);
    assert.equal(view.state, STATE.SIGNALS);
    assert.equal(view.crisis, true);
    assert.equal(view.crisisReason, 'moderated');
    assert.equal(view.crisisStep, MODERATED_STEP);
    assert.deepEqual(view.nextSteps, [MODERATED_STEP]);
    assert.equal(view.reply, '');
    assert.deepEqual(view.signals, [
      { category: 'medical', label: 'Serious illness or medical dependency', confidence: 'high', crisis: true, evidence: [], reason: 'moderated' },
    ]);
    // What the panel shows for that signal: not a medical finding.
    const shown = signalDisplay(view.signals[0]);
    assert.equal(shown.title, 'AI check blocked');
    assert.equal(shown.note, 'The AI check was blocked. Please read the ticket carefully.');
    assert.equal(shown.confidence, null);
    assert.equal(shown.crisis, false);
    assert.equal(shown.emptyText, null);
    assert.deepEqual(crisisBanner(view), {
      title: 'AI check blocked',
      text: 'The AI check was blocked. Please read the ticket carefully.',
      moderated: true,
    });
  });

  test('cleanSignals keeps only the "moderated" reason', () => {
    const [kept, dropped] = cleanSignals([
      { category: 'medical', label: 'M', confidence: 'high', crisis: true, evidence: [], reason: 'moderated' },
      { category: 'medical', label: 'M', confidence: 'high', crisis: false, evidence: ['x'], reason: 'something else' },
    ]);
    assert.equal(kept.reason, 'moderated');
    assert.ok(!Object.hasOwn(dropped, 'reason'));
  });

  test('a normal crisis view has no crisis reason and the usual banner', () => {
    const view = buildView(storedProperty(CRISIS));
    assert.equal(view.crisisReason, null);
    assert.equal(crisisBanner(view).title, 'Possible risk to life (Serious illness or medical dependency)');
    assert.equal(signalDisplay(view.signals[0]).note, null);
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
    // Only GETs, as the user, and only on the context issue (never the payload).
    assert.deepEqual(jira.calls, [{ who: 'user', method: 'GET', path: PROPERTY_PATH }]);
  });

  test('returns not-checked for an older service desk ticket with no property', async () => {
    const { getPanel, jira } = setup({});
    assert.deepEqual(await getPanel({ context: context() }), { ok: true, view: { state: STATE.NOT_CHECKED } });
    assert.deepEqual(jira.calls, [
      { who: 'user', method: 'GET', path: PROPERTY_PATH },
      { who: 'user', method: 'GET', path: ISSUE_INFO_PATH },
    ]);
  });

  test('says "not a service desk ticket" straight away for other project types', async () => {
    const { getPanel } = setup({ projectTypeKey: 'software' });
    assert.deepEqual(await getPanel({ context: context() }), { ok: true, view: { state: STATE.NOT_SERVICE_DESK } });
  });

  test('says "still checking" for a brand-new ticket', async () => {
    const { getPanel } = setup({ created: new Date(NOW.getTime() - 20 * 1000).toISOString() });
    assert.deepEqual(await getPanel({ context: context() }), { ok: true, view: { state: STATE.CHECKING } });
  });

  test('rethrows the consent error so Forge shows "Allow access"', async () => {
    const logger = quietLogger();
    const { getPanel } = createPanelResolvers({
      requestJira: async () => {
        throw consentError();
      },
      appRequestJira: async () => response(200, null),
      logger,
    });
    await assert.rejects(getPanel({ context: context() }), (error) => error.name === 'NEEDS_AUTHENTICATION_ERR');
    // Not logged as a failure: it is the normal first-use flow.
    assert.equal(logger.lines.length, 0);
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

  test('never overwrites a decision another agent made during the retry', async () => {
    // The order from the review: our first PUT is replaced by re-processing,
    // then agent B dismisses before our next read.
    const property = storedProperty(MEDICAL);
    let puts = 0;
    let gets = 0;
    const jira = fakeJira({
      value: property,
      onPut: (store) => {
        puts += 1;
        if (puts === 1) store.value = { ...property, noteCommentId: '20002' };
      },
    });
    const userGet = jira.requestJira;
    const requestJira = async (path, init = {}) => {
      if ((init.method || 'GET') === 'GET' && path === PROPERTY_PATH) {
        gets += 1;
        // Read 1: before our write. Read 2: read-back (replaced). Read 3: the
        // retry, after agent B decided.
        if (gets === 3) {
          jira.value = { ...jira.value, status: 'dismissed', decidedBy: OTHER, decidedAt: '2026-11-01T10:00:00.700Z' };
        }
      }
      return userGet(path, init);
    };
    const { decide } = createPanelResolvers({
      requestJira,
      appRequestJira: jira.appRequestJira,
      now: () => NOW,
      logger: quietLogger(),
    });
    const result = await decide({ payload: { decision: 'confirm', revision: revisionOf(property) }, context: context() });
    assert.equal(result.ok, true);
    assert.equal(result.conflict, true);
    assert.equal(result.view.status, 'dismissed');
    assert.equal(result.view.decidedBy, OTHER);
    // Only our first (replaced) write; agent B's decision is kept.
    assert.equal(jira.puts.length, 1);
    assert.equal(jira.value.status, 'dismissed');
    assert.equal(jira.value.decidedBy, OTHER);
  });

  test('rethrows the consent error', async () => {
    const { decide } = createPanelResolvers({
      requestJira: async () => {
        throw consentError();
      },
      appRequestJira: async () => response(200, null),
      now: () => NOW,
      logger: quietLogger(),
    });
    await assert.rejects(
      decide({ payload: { decision: 'confirm', revision: 'x' }, context: context() }),
      (error) => error.name === 'NEEDS_AUTHENTICATION_ERR'
    );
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

  test('a missing revision writes nothing and returns the fresh view as a conflict', async () => {
    const { decide, jira } = setup({ value: storedProperty(MEDICAL) });
    for (const revision of [undefined, null, 42]) {
      const result = await decide({ payload: { decision: 'confirm', revision }, context: context() });
      assert.equal(result.ok, true);
      assert.equal(result.conflict, true);
      assert.equal(result.view.status, 'pending');
    }
    assert.equal(jira.puts.length, 0);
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

  test('checks the user first, then runs processIssue as the app', async () => {
    const property = storedProperty(MEDICAL);
    const processIssue = stub({ outcome: 'stored', property, errors: [] });
    const { check, jira } = setup({}, { processIssue: processIssue.fn });
    const result = await check({ context: context() });
    assert.equal(processIssue.calls.length, 1);
    assert.equal(processIssue.calls[0].issueId, ISSUE_ID);
    // processIssue gets the app requester, never the user one.
    assert.equal(processIssue.calls[0].options.requestJira, jira.appRequestJira);
    // The user checks come first, then the app re-reads the property.
    assert.deepEqual(jira.calls, [
      { who: 'user', method: 'GET', path: PROPERTY_PATH },
      { who: 'user', method: 'GET', path: ISSUE_INFO_PATH },
      { who: 'user', method: 'GET', path: PERMISSIONS_PATH },
      { who: 'app', method: 'GET', path: PROPERTY_PATH },
    ]);
    assert.equal(result.ok, true);
    assert.equal(result.view.state, STATE.SIGNALS);
    assert.equal(result.actionErrors, undefined);
  });

  test('a user without EDIT_ISSUES gets no-permission and nothing is written', async () => {
    const processIssue = stub({ outcome: 'stored', property: storedProperty(MEDICAL), errors: [] });
    const { check, jira } = setup({ canEdit: false }, { processIssue: processIssue.fn });
    const result = await check({ context: context() });
    assert.deepEqual(result, { ok: false, error: { code: ERROR.NO_PERMISSION } });
    assert.equal(processIssue.calls.length, 0);
    assert.equal(jira.puts.length, 0);
    assert.ok(jira.calls.every((c) => c.who === 'user' && c.method === 'GET'));
  });

  test('a user who cannot see the ticket gets not-found and nothing runs as the app', async () => {
    const processIssue = stub({ outcome: 'stored', property: storedProperty(MEDICAL), errors: [] });
    const { check, jira } = setup({ fail: { issue: 404 } }, { processIssue: processIssue.fn });
    const result = await check({ context: context() });
    assert.deepEqual(result, { ok: false, error: { code: ERROR.NOT_FOUND, status: 404 } });
    assert.equal(processIssue.calls.length, 0);
    assert.ok(jira.calls.every((c) => c.who === 'user'));
  });

  test('a brand-new ticket is not processed (the trigger is still running)', async () => {
    const processIssue = stub({ outcome: 'stored', property: storedProperty(MEDICAL), errors: [] });
    const { check } = setup(
      { created: new Date(NOW.getTime() - 10 * 1000).toISOString() },
      { processIssue: processIssue.fn }
    );
    assert.deepEqual(await check({ context: context() }), { ok: true, view: { state: STATE.CHECKING } });
    assert.equal(processIssue.calls.length, 0);
  });

  test('a non service desk ticket is reported without running processIssue', async () => {
    const processIssue = stub({ outcome: 'stored', property: storedProperty(MEDICAL), errors: [] });
    const { check } = setup({ projectTypeKey: 'software' }, { processIssue: processIssue.fn });
    assert.deepEqual(await check({ context: context() }), { ok: true, view: { state: STATE.NOT_SERVICE_DESK } });
    assert.equal(processIssue.calls.length, 0);
  });

  test('re-reads the property just before processing and shows it if the trigger got there first', async () => {
    const processIssue = stub({ outcome: 'stored', property: null, errors: [] });
    const fromTrigger = storedProperty(BEREAVEMENT);
    const { check } = setup(
      {
        // The trigger stores its result while the user checks run.
        onAppGet: (store) => {
          store.value = fromTrigger;
        },
      },
      { processIssue: processIssue.fn }
    );
    const result = await check({ context: context() });
    assert.equal(processIssue.calls.length, 0);
    assert.equal(result.view.state, STATE.SIGNALS);
    assert.equal(result.view.signals[0].category, 'bereavement');
  });

  test('rethrows the consent error from the user checks', async () => {
    const processIssue = stub({ outcome: 'stored', property: null, errors: [] });
    const { check } = createPanelResolvers({
      requestJira: async () => {
        throw consentError();
      },
      appRequestJira: async () => response(200, null),
      processIssue: processIssue.fn,
      logger: quietLogger(),
    });
    await assert.rejects(check({ context: context() }), (error) => error.name === 'NEEDS_AUTHENTICATION_ERR');
    assert.equal(processIssue.calls.length, 0);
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

  test('reports a non service desk ticket found by processIssue', async () => {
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
    // A small fake Jira that serves the issue and stores the property. The
    // user requester only answers the property read, the issue read and the
    // permission check; every write must go through the app requester.
    let stored = null;
    const userCalls = [];
    const userRequestJira = async (path, init = {}) => {
      const method = init.method || 'GET';
      userCalls.push({ method, path });
      if (method !== 'GET') return response(403, null);
      if (path === PROPERTY_PATH) return stored ? response(200, { value: stored }) : response(404, null);
      if (path === ISSUE_INFO_PATH) {
        return response(200, { fields: { project: { projectTypeKey: 'service_desk' }, created: OLD_CREATED } });
      }
      if (path === PERMISSIONS_PATH) return response(200, { permissions: { EDIT_ISSUES: { havePermission: true } } });
      return response(404, null);
    };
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
    const { check } = createPanelResolvers({
      requestJira: userRequestJira,
      appRequestJira: requestJira,
      now: () => NOW,
      logger: quietLogger(),
    });
    const result = await check({ context: context() });
    assert.equal(result.ok, true);
    assert.equal(result.view.state, STATE.SIGNALS);
    assert.equal(result.view.signals[0].category, 'bereavement');
    assert.equal(result.view.noteAdded, true);
    assert.equal(stored.status, 'pending');
    assert.ok(userCalls.every((c) => c.method === 'GET'));
  });
});

test('createPanelResolvers needs both requesters', () => {
  assert.throws(() => createPanelResolvers({}), TypeError);
  assert.throws(() => createPanelResolvers({ requestJira: async () => ({}) }), TypeError);
});
