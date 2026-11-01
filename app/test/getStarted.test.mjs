// Tests for "Get started" (issue #56): the shared "Check this ticket" core,
// the "Check recent tickets" queue worker (cap, skip rules, resumable,
// idempotent, settings), the admin-only resolvers and their health checks,
// the page wording, the README and the manifest. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

import { checkUncheckedTicket, ALREADY_CHECKED } from '../src/processing/checkTicket.js';
import {
  createBackfillWorker,
  newRunState,
  publicRunState,
  backfillJql,
  jqlDate,
  isStale,
  BACKFILL_KEY,
  STEP_BUDGET_MS,
  PAGE_SIZE,
} from '../src/backfill/run.js';
import {
  createGetStartedResolvers,
  checkLlm,
  checkIndex,
  checkLastChecked,
  GET_STARTED_ERROR,
  PROJECTS_PATH,
} from '../src/resolvers/getStarted.js';
import { ADMIN_PERMISSION_PATH } from '../src/resolvers/settings.js';
import { COUNT_PATH } from '../src/resolvers/dashboard.js';
import { SEARCH_PATH } from '../src/resolvers/history.js';
import { DEFAULT_SETTINGS } from '../src/shared/settings.js';
import {
  PRIORITY_CARE_JQL,
  CHECKED_JQL,
  HEALTH,
  BACKFILL_CAP,
  BACKFILL_STALE_MS,
  BACKFILL_STATUS,
  BACKFILL_REASON,
} from '../src/shared/getStarted.js';
import { healthRows, backfillDisplay, backfillTarget, projectOptions, getStartedErrorText, QUEUE_STEPS } from '../src/frontend/getStartedView.js';

const NOW = () => new Date('2026-11-01T09:00:00.000Z');

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => '',
});

const quiet = () => {
  const lines = [];
  const push = (m) => lines.push(String(m));
  return { lines, log: push, info: push, warn: push, error: push };
};

const fakeKvs = (initial = {}) => {
  const data = { ...initial };
  return {
    data,
    get: async (key) => (key in data ? structuredClone(data[key]) : undefined),
    set: async (key, value) => {
      data[key] = structuredClone(value);
    },
  };
};

const fakeQueue = ({ fail = false } = {}) => {
  const pushed = [];
  return {
    pushed,
    push: async (event) => {
      if (fail) throw new Error('queue down');
      pushed.push(event);
      return { jobId: 'job' };
    },
  };
};

const retryLater = (retryAfter) => ({ _retry: true, retryAfter });

/**
 * A fake Jira for the worker, as the app. `tickets` is the project's
 * tickets, oldest first: [{ id, property? }]. Search pages use the enhanced
 * search's nextPageToken; property reads answer 404 when there is none.
 */
const fakeJira = (tickets, { searchStatus = 200 } = {}) => {
  const props = Object.fromEntries(tickets.filter((t) => t.property).map((t) => [t.id, t.property]));
  const searches = [];
  const requestJira = async (path, init = {}) => {
    if (path === SEARCH_PATH) {
      const body = JSON.parse(init.body);
      searches.push(body);
      if (searchStatus !== 200) return response(searchStatus, {});
      const offset = body.nextPageToken ? Number(body.nextPageToken.slice(1)) : 0;
      const slice = tickets.slice(offset, offset + body.maxResults);
      const more = offset + body.maxResults < tickets.length;
      return response(200, {
        issues: slice.map((t) => ({
          id: t.id,
          fields: { created: '2026-10-20T10:00:00.000+0000' },
          // A real search only returns properties the ticket has, read at
          // search time; `hiddenProperty` simulates a property written after.
          ...(props[t.id] && !t.hiddenProperty ? { properties: { caresignal: props[t.id] } } : {}),
        })),
        ...(more ? { nextPageToken: `t${offset + body.maxResults}` } : { isLast: true }),
      });
    }
    const match = path.match(/^\/rest\/api\/3\/issue\/(\d+)\/properties\/caresignal$/);
    if (match) return props[match[1]] ? response(200, { value: props[match[1]] }) : response(404, null);
    return response(404, null);
  };
  return { requestJira, props, searches };
};

// A fake processIssue: stores a property and reports it. `flag` picks the
// ids that get a flagged/escalated result; `fail` maps ids to an HTTP status
// to throw; `tick` advances the fake clock per ticket.
const fakeProcess = (jira, { flag = [], fail = {}, clock, tick = 0, onCall } = {}) => {
  const calls = [];
  const fn = async (issueId, options) => {
    calls.push({ issueId, options });
    if (clock) clock.t += tick;
    if (onCall) await onCall(calls.length, issueId);
    if (fail[issueId]) {
      const status = fail[issueId];
      delete fail[issueId]; // fails once
      throw Object.assign(new Error(`HTTP ${status}`), { status, retryAfter: 30 });
    }
    const flagged = flag.includes(issueId);
    const property = { flagged: String(flagged), escalated: String(flagged), status: flagged ? 'pending' : 'clear', signals: [] };
    jira.props[issueId] = property;
    return { outcome: 'stored', property, errors: [] };
  };
  fn.calls = calls;
  return fn;
};

const tickets = (n, { start = 1, withResult = [] } = {}) =>
  Array.from({ length: n }, (_, i) => {
    const id = String(10000 + start + i);
    return withResult.includes(id) ? { id, property: { flagged: 'false', status: 'clear' } } : { id };
  });

const seed = (kvs, overrides = {}) => {
  const state = { ...newRunState({ runId: 'run-1', projectKey: 'SUP', accountId: 'admin-1', now: NOW() }), ...overrides };
  kvs.data[BACKFILL_KEY] = state;
  return state;
};

const setup = ({ list, settings = DEFAULT_SETTINGS, llm = true, processOptions = {}, searchStatus, queueFail } = {}) => {
  const jira = fakeJira(list, { searchStatus });
  const kvs = fakeKvs();
  const queue = fakeQueue({ fail: queueFail });
  const clock = { t: 0 };
  const processIssue = fakeProcess(jira, { clock, ...processOptions });
  const logger = quiet();
  const worker = createBackfillWorker({
    kvs,
    requestJira: jira.requestJira,
    queue,
    loadSettings: async () => settings,
    retryLater,
    llm,
    processIssue,
    now: NOW,
    clock: () => clock.t,
    logger,
  });
  return { jira, kvs, queue, clock, processIssue, worker, logger };
};

// Deliver the first event, then every event the worker queues, like Forge.
const drive = async (ctx, first = { body: { runId: 'run-1', step: 1 } }, max = 50) => {
  let event = first;
  const results = [];
  for (let i = 0; i < max && event; i += 1) {
    const before = ctx.queue.pushed.length;
    results.push(await ctx.worker(event));
    event = ctx.queue.pushed.length > before ? ctx.queue.pushed[ctx.queue.pushed.length - 1] : null;
  }
  return results;
};

// ---------------------------------------------------------------------------

describe('checkUncheckedTicket (shared with the panel\'s Check this ticket)', () => {
  test('a ticket that already has a result is returned as it is, and never processed', async () => {
    const jira = fakeJira([{ id: '1', property: { status: 'confirmed', flagged: 'true' } }]);
    const processIssue = fakeProcess(jira);
    const result = await checkUncheckedTicket('1', { requestJira: jira.requestJira, processIssue });
    assert.equal(result.outcome, ALREADY_CHECKED);
    assert.equal(result.property.status, 'confirmed');
    assert.equal(processIssue.calls.length, 0);
  });

  test('an unchecked ticket goes to processIssue with the settings, and llm only when set', async () => {
    const jira = fakeJira([{ id: '1' }]);
    const processIssue = fakeProcess(jira);
    const settings = { ...DEFAULT_SETTINGS, preset: 'water' };
    await checkUncheckedTicket('1', { requestJira: jira.requestJira, processIssue, settings });
    assert.deepEqual(Object.keys(processIssue.calls[0].options).sort(), ['logger', 'requestJira', 'settings']);
    assert.equal(processIssue.calls[0].options.settings.preset, 'water');
    jira.props['1'] = undefined;
    await checkUncheckedTicket('1', { requestJira: jira.requestJira, processIssue, settings, llm: true });
    assert.equal(processIssue.calls[1].options.llm, true);
  });
});

describe('backfill run helpers', () => {
  test('the JQL is one project, a fixed start date, oldest first', () => {
    const since = new Date('2026-10-02T09:05:00.000Z');
    assert.equal(jqlDate(since), '2026/10/02 09:05');
    assert.equal(backfillJql('SUP', since), 'project = "SUP" AND created >= "2026/10/02 09:05" ORDER BY created ASC, key ASC');
    assert.equal(backfillJql('sup" OR x', since), null);
  });

  test('a new run starts 30 days back with the cap', () => {
    const state = newRunState({ runId: 'r', projectKey: 'SUP', accountId: 'a', now: NOW() });
    assert.equal(state.since, '2026-10-02T09:00:00.000Z');
    assert.equal(state.cap, BACKFILL_CAP);
    assert.equal(state.status, BACKFILL_STATUS.RUNNING);
    assert.equal(state.step, 1);
  });

  test('the public state has counts and times only: no ids, cursor, JQL or account', () => {
    const state = { ...newRunState({ runId: 'r', projectKey: 'SUP', accountId: 'acc-1', now: NOW() }), cursor: 'tok', pageDone: ['10001'] };
    const view = publicRunState(state, NOW());
    const text = JSON.stringify(view);
    for (const secret of ['acc-1', 'tok', '10001', 'created >=', '"r"']) assert.ok(!text.includes(secret), secret);
    assert.equal(view.checked, 0);
    assert.equal(publicRunState(null, NOW()), null);
  });

  test('a running run is stale after 20 minutes without an update', () => {
    const state = newRunState({ runId: 'r', projectKey: 'SUP', now: NOW() });
    assert.equal(isStale(state, new Date(NOW().getTime() + BACKFILL_STALE_MS - 1)), false);
    assert.equal(isStale(state, new Date(NOW().getTime() + BACKFILL_STALE_MS + 1)), true);
    assert.equal(isStale({ ...state, status: 'done' }, new Date(NOW().getTime() + BACKFILL_STALE_MS + 1)), false);
  });
});

describe('backfill worker', () => {
  test('checks unchecked tickets, skips ones with a result, and finishes', async () => {
    const list = tickets(5, { withResult: ['10002', '10004'] });
    const ctx = setup({ list, processOptions: { flag: ['10003'] } });
    seed(ctx.kvs);
    await drive(ctx);
    assert.deepEqual(ctx.processIssue.calls.map((c) => c.issueId), ['10001', '10003', '10005']);
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(state.status, BACKFILL_STATUS.DONE);
    assert.equal(state.reason, BACKFILL_REASON.FINISHED);
    assert.deepEqual([state.checked, state.flagged, state.escalated, state.skipped, state.failed], [3, 1, 1, 2, 0]);
    assert.equal(ctx.jira.searches[0].jql, state.jql);
    assert.deepEqual(ctx.jira.searches[0].properties, ['caresignal']);
  });

  test('never re-runs a confirmed or dismissed ticket', async () => {
    const list = [
      { id: '1', property: { status: 'confirmed', flagged: 'true' } },
      { id: '2', property: { status: 'dismissed', flagged: 'true' } },
      { id: '3' },
    ];
    const ctx = setup({ list });
    seed(ctx.kvs);
    await drive(ctx);
    assert.deepEqual(ctx.processIssue.calls.map((c) => c.issueId), ['3']);
  });

  test('a ticket the trigger checked after the search is skipped, not processed again', async () => {
    const list = [{ id: '1', property: { status: 'pending', flagged: 'true' }, hiddenProperty: true }, { id: '2' }];
    const ctx = setup({ list });
    seed(ctx.kvs);
    await drive(ctx);
    assert.deepEqual(ctx.processIssue.calls.map((c) => c.issueId), ['2']);
    assert.equal(ctx.kvs.data[BACKFILL_KEY].skipped, 1);
  });

  test('stops at the cap, over several steps, and says more are left', async () => {
    const list = tickets(BACKFILL_CAP + 5);
    // 10 s per ticket: each step does 13 tickets, then queues the next.
    const ctx = setup({ list, processOptions: { tick: 10000 } });
    seed(ctx.kvs);
    await drive(ctx);
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(ctx.processIssue.calls.length, BACKFILL_CAP);
    assert.equal(new Set(ctx.processIssue.calls.map((c) => c.issueId)).size, BACKFILL_CAP);
    assert.equal(state.status, BACKFILL_STATUS.DONE);
    assert.equal(state.reason, BACKFILL_REASON.CAP);
    assert.equal(state.checked, BACKFILL_CAP);
    assert.ok(ctx.queue.pushed.length > 1, 'used more than one step');
    for (const event of ctx.queue.pushed) {
      assert.deepEqual(Object.keys(event.body).sort(), ['runId', 'step']);
      assert.deepEqual(event.concurrency, { key: 'caresignal-backfill', limit: 1 });
    }
  });

  test('tickets with a result do not count towards the cap', async () => {
    const withResult = tickets(BACKFILL_CAP + 10).map((t) => t.id);
    const list = [...tickets(BACKFILL_CAP + 10, { withResult }), ...tickets(3, { start: 500 })];
    const ctx = setup({ list });
    seed(ctx.kvs);
    await drive(ctx);
    assert.equal(ctx.processIssue.calls.length, 3);
    assert.equal(ctx.kvs.data[BACKFILL_KEY].reason, BACKFILL_REASON.FINISHED);
  });

  test('resumes mid-page after the time budget without checking a ticket twice', async () => {
    const list = tickets(PAGE_SIZE);
    // 50 s per ticket: the budget runs out after 3 tickets, in the middle of
    // the first page.
    const ctx = setup({ list, processOptions: { tick: 50000 } });
    seed(ctx.kvs);
    await ctx.worker({ body: { runId: 'run-1', step: 1 } });
    let state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(state.status, BACKFILL_STATUS.RUNNING);
    assert.equal(state.step, 2);
    assert.equal(state.cursor, null, 'still on the first page');
    assert.equal(state.pageDone.length, ctx.processIssue.calls.length);
    assert.ok(ctx.processIssue.calls.length * 50000 > STEP_BUDGET_MS - 50000);
    assert.deepEqual(ctx.queue.pushed[0].body, { runId: 'run-1', step: 2 });
    await drive(ctx, ctx.queue.pushed[0]);
    state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(ctx.processIssue.calls.length, PAGE_SIZE);
    assert.equal(new Set(ctx.processIssue.calls.map((c) => c.issueId)).size, PAGE_SIZE);
    assert.equal(state.checked, PAGE_SIZE);
    assert.equal(state.skipped, 0);
  });

  test('is idempotent: a repeated or late event does nothing, and a second run checks nothing', async () => {
    const list = tickets(4);
    const ctx = setup({ list });
    seed(ctx.kvs);
    await drive(ctx);
    assert.equal(ctx.processIssue.calls.length, 4);
    // The same event again (Forge delivers at least once).
    await ctx.worker({ body: { runId: 'run-1', step: 1 } });
    assert.equal(ctx.processIssue.calls.length, 4);
    // A new run over the same project: everything already has a result.
    seed(ctx.kvs, { runId: 'run-2' });
    await drive(ctx, { body: { runId: 'run-2', step: 1 } });
    assert.equal(ctx.processIssue.calls.length, 4);
    assert.equal(ctx.kvs.data[BACKFILL_KEY].skipped, 4);
  });

  test('an event for an old step or another run is ignored', async () => {
    const ctx = setup({ list: tickets(3) });
    seed(ctx.kvs, { step: 3 });
    await ctx.worker({ body: { runId: 'run-1', step: 2 } });
    await ctx.worker({ body: { runId: 'other', step: 3 } });
    await ctx.worker({});
    assert.equal(ctx.processIssue.calls.length, 0);
    assert.equal(ctx.queue.pushed.length, 0);
  });

  test('Stop takes effect after the current ticket', async () => {
    let kvsRef;
    const ctx = setup({
      list: tickets(10),
      processOptions: {
        onCall: async (n) => {
          if (n === 3) kvsRef.data[BACKFILL_KEY] = { ...kvsRef.data[BACKFILL_KEY], status: BACKFILL_STATUS.STOPPED };
        },
      },
    });
    kvsRef = ctx.kvs;
    seed(ctx.kvs);
    await drive(ctx);
    assert.equal(ctx.processIssue.calls.length, 3);
    assert.equal(ctx.kvs.data[BACKFILL_KEY].status, BACKFILL_STATUS.STOPPED);
    assert.equal(ctx.queue.pushed.length, 0);
  });

  test('a rate limit asks Forge to retry the step, and the retry checks the ticket', async () => {
    const ctx = setup({ list: tickets(3), processOptions: { fail: { 10002: 429 } } });
    seed(ctx.kvs);
    const first = await ctx.worker({ body: { runId: 'run-1', step: 1 } });
    assert.deepEqual(first, { _retry: true, retryAfter: 30 });
    assert.deepEqual(ctx.kvs.data[BACKFILL_KEY].pageDone, ['10001']);
    await drive(ctx, { body: { runId: 'run-1', step: 1 }, retryContext: { retryCount: 1 } });
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(state.checked, 3);
    assert.equal(state.status, BACKFILL_STATUS.DONE);
  });

  test('a ticket that fails for good is counted and the run goes on', async () => {
    const ctx = setup({ list: tickets(3), processOptions: { fail: { 10002: 403 } } });
    seed(ctx.kvs);
    await drive(ctx);
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.deepEqual([state.checked, state.failed], [2, 1]);
    // Logs carry the status only.
    assert.ok(ctx.logger.lines.some((l) => l.includes('HTTP 403')));
  });

  test('a refused search fails the run and keeps its place for Resume', async () => {
    const ctx = setup({ list: tickets(3), searchStatus: 400 });
    seed(ctx.kvs, { cursor: 't25' });
    await ctx.worker({ body: { runId: 'run-1', step: 1 } });
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(state.status, BACKFILL_STATUS.FAILED);
    assert.equal(state.reason, BACKFILL_REASON.SEARCH);
    assert.equal(state.cursor, 't25');
  });

  test('a search outage asks Forge to retry', async () => {
    const ctx = setup({ list: tickets(3), searchStatus: 503 });
    seed(ctx.kvs);
    const result = await ctx.worker({ body: { runId: 'run-1', step: 1 } });
    assert.equal(result._retry, true);
    assert.equal(ctx.kvs.data[BACKFILL_KEY].status, BACKFILL_STATUS.RUNNING);
  });

  test('if the next step cannot be queued, the run is marked failed (Resume offered)', async () => {
    const ctx = setup({ list: tickets(PAGE_SIZE), processOptions: { tick: 50000 }, queueFail: true });
    seed(ctx.kvs);
    await ctx.worker({ body: { runId: 'run-1', step: 1 } });
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(state.status, BACKFILL_STATUS.FAILED);
    assert.equal(state.reason, BACKFILL_REASON.QUEUE);
  });

  test('respects the admin settings: the settings go to processing, and the AI check setting turns the LLM off', async () => {
    const water = { ...DEFAULT_SETTINGS, preset: 'water', aiCheck: false };
    let ctx = setup({ list: tickets(1), settings: water });
    seed(ctx.kvs);
    await drive(ctx);
    assert.equal(ctx.processIssue.calls[0].options.settings.preset, 'water');
    assert.equal('llm' in ctx.processIssue.calls[0].options, false);

    ctx = setup({ list: tickets(1), settings: DEFAULT_SETTINGS, llm: true });
    seed(ctx.kvs);
    await drive(ctx);
    assert.equal(ctx.processIssue.calls[0].options.llm, true);

    // The CARESIGNAL_LLM kill switch still wins.
    ctx = setup({ list: tickets(1), settings: DEFAULT_SETTINGS, llm: false });
    seed(ctx.kvs);
    await drive(ctx);
    assert.equal('llm' in ctx.processIssue.calls[0].options, false);
  });

  test('a failed settings read uses the fallback settings (AI check off)', async () => {
    const ctx = setup({ list: tickets(1) });
    const worker = createBackfillWorker({
      kvs: ctx.kvs,
      requestJira: ctx.jira.requestJira,
      queue: ctx.queue,
      loadSettings: async () => {
        throw new Error('kvs down');
      },
      retryLater,
      llm: true,
      processIssue: ctx.processIssue,
      now: NOW,
      logger: quiet(),
    });
    seed(ctx.kvs);
    await worker({ body: { runId: 'run-1', step: 1 } });
    assert.equal(ctx.processIssue.calls[0].options.settings.aiCheck, false);
    assert.equal('llm' in ctx.processIssue.calls[0].options, false);
  });
});

// ---------------------------------------------------------------------------

const ADMIN_YES = { permissions: { ADMINISTER: { havePermission: true } } };

// A fake Jira as the signed-in admin, for the resolvers.
const adminJira = ({ admin = true, project = { key: 'SUP', projectTypeKey: 'service_desk' }, countStatus = 200, searchBody, projects } = {}) => {
  const calls = [];
  const requestJira = async (path, init = {}) => {
    calls.push({ path, init });
    if (path === ADMIN_PERMISSION_PATH) return response(200, admin ? ADMIN_YES : { permissions: { ADMINISTER: { havePermission: false } } });
    if (path === '/rest/api/3/project/SUP') return project ? response(200, project) : response(404, {});
    if (path.startsWith('/rest/api/3/project/') && !path.startsWith('/rest/api/3/project/search')) return response(404, {});
    if (path === PROJECTS_PATH) return projects === null ? response(500, {}) : response(200, { values: projects || [{ key: 'SUP', name: 'Support' }] });
    if (path === COUNT_PATH) {
      const { jql } = JSON.parse(init.body);
      if (countStatus !== 200) return response(countStatus, {});
      return response(200, { count: jql.includes('caresignalFlagged') ? 40 : 52 });
    }
    if (path === SEARCH_PATH) {
      return response(
        200,
        searchBody || {
          issues: [{ id: '10001', key: 'SUP-1', fields: { created: '2026-10-31T08:00:00.000Z' }, properties: { caresignal: { detectedAt: '2026-10-31T08:00:05.000Z', signals: [{ evidence: ['secret quote'] }] } } }],
        }
      );
    }
    return response(404, {});
  };
  return { requestJira, calls };
};

const resolversWith = ({ jira = adminJira(), kvs = fakeKvs(), queue = fakeQueue(), settings = DEFAULT_SETTINGS, llmClient, env = {} } = {}) => ({
  jira,
  kvs,
  queue,
  resolvers: createGetStartedResolvers({
    requestJira: jira.requestJira,
    kvs,
    queue: () => queue,
    loadSettings: async () => settings,
    loadLlmClient: async () => llmClient || { list: async () => ({ models: [{ model: 'claude-haiku', status: 'active' }] }) },
    env,
    now: NOW,
    newRunId: () => 'run-new',
    logger: quiet(),
  }),
});

const req = (payload = {}) => ({ payload, context: { accountId: 'admin-1' } });

describe('Get started resolvers: admins only', () => {
  test('every resolver refuses a non-admin and touches nothing', async () => {
    const kvs = fakeKvs();
    let kvsUsed = false;
    kvs.get = async () => {
      kvsUsed = true;
    };
    kvs.set = async () => {
      kvsUsed = true;
    };
    const ctx = resolversWith({ jira: adminJira({ admin: false }), kvs });
    for (const name of ['getGetStarted', 'getBackfill', 'startBackfill', 'stopBackfill', 'resumeBackfill']) {
      const result = await ctx.resolvers[name](req({ projectKey: 'SUP' }));
      assert.deepEqual(result, { ok: false, error: { code: GET_STARTED_ERROR.NOT_ADMIN } }, name);
    }
    assert.equal(kvsUsed, false);
    assert.equal(ctx.queue.pushed.length, 0);
  });

  test('a call without a signed-in user is refused', async () => {
    const ctx = resolversWith();
    const result = await ctx.resolvers.getGetStarted({ payload: {}, context: {} });
    assert.equal(result.error.code, GET_STARTED_ERROR.NOT_ADMIN);
  });

  test('the consent error reaches Forge', async () => {
    const consent = Object.assign(new Error('auth'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    const resolvers = createGetStartedResolvers({
      requestJira: async () => {
        throw consent;
      },
      kvs: fakeKvs(),
      queue: () => fakeQueue(),
      logger: quiet(),
    });
    await assert.rejects(resolvers.getGetStarted(req()), (e) => e === consent);
  });
});

describe('startBackfill, stopBackfill, resumeBackfill', () => {
  test('starts a run: saves the state, pushes one event, estimates the unchecked tickets', async () => {
    const ctx = resolversWith();
    const result = await ctx.resolvers.startBackfill(req({ projectKey: 'sup' }));
    assert.equal(result.ok, true);
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(state.runId, 'run-new');
    assert.equal(state.projectKey, 'SUP');
    assert.equal(state.estimate, 12);
    assert.deepEqual(ctx.queue.pushed, [{ body: { runId: 'run-new', step: 1 }, concurrency: { key: 'caresignal-backfill', limit: 1 } }]);
    assert.equal(result.backfill.status, 'running');
    assert.equal(JSON.stringify(result).includes('run-new'), false);
  });

  test('refuses a bad key, an unknown project and a project that is not a service project', async () => {
    let ctx = resolversWith();
    assert.equal((await ctx.resolvers.startBackfill(req({ projectKey: 'not a key!' }))).error.code, GET_STARTED_ERROR.BAD_PROJECT);
    assert.equal((await ctx.resolvers.startBackfill(req({ projectKey: 'NOPE' }))).error.code, GET_STARTED_ERROR.PROJECT_NOT_FOUND);
    ctx = resolversWith({ jira: adminJira({ project: { key: 'SUP', projectTypeKey: 'software' } }) });
    assert.equal((await ctx.resolvers.startBackfill(req({ projectKey: 'SUP' }))).error.code, GET_STARTED_ERROR.NOT_SERVICE_DESK);
    assert.equal(ctx.queue.pushed.length, 0);
    assert.equal(ctx.kvs.data[BACKFILL_KEY], undefined);
  });

  test('refuses a second run while one is going, but not when it is stalled', async () => {
    const kvs = fakeKvs();
    seed(kvs, { updatedAt: NOW().toISOString() });
    let ctx = resolversWith({ kvs });
    const busy = await ctx.resolvers.startBackfill(req({ projectKey: 'SUP' }));
    assert.equal(busy.error.code, GET_STARTED_ERROR.ALREADY_RUNNING);
    assert.equal(busy.backfill.status, 'running');
    seed(kvs, { updatedAt: new Date(NOW().getTime() - BACKFILL_STALE_MS - 1000).toISOString() });
    ctx = resolversWith({ kvs });
    assert.equal((await ctx.resolvers.startBackfill(req({ projectKey: 'SUP' }))).ok, true);
  });

  test('an estimate that cannot be counted is left out', async () => {
    const ctx = resolversWith({ jira: adminJira({ countStatus: 500 }) });
    await ctx.resolvers.startBackfill(req({ projectKey: 'SUP' }));
    assert.equal(ctx.kvs.data[BACKFILL_KEY].estimate, null);
  });

  test('a failed push marks the run failed and says so', async () => {
    const ctx = resolversWith({ queue: fakeQueue({ fail: true }) });
    const result = await ctx.resolvers.startBackfill(req({ projectKey: 'SUP' }));
    assert.equal(result.ok, false);
    assert.equal(result.error.code, GET_STARTED_ERROR.QUEUE);
    assert.equal(ctx.kvs.data[BACKFILL_KEY].status, BACKFILL_STATUS.FAILED);
  });

  test('stop, then resume on a new step', async () => {
    const kvs = fakeKvs();
    seed(kvs, { step: 4, cursor: 't25' });
    const ctx = resolversWith({ kvs });
    assert.equal((await ctx.resolvers.resumeBackfill(req())).error.code, GET_STARTED_ERROR.NOTHING_TO_RESUME);
    const stopped = await ctx.resolvers.stopBackfill(req());
    assert.equal(stopped.backfill.status, 'stopped');
    assert.equal((await ctx.resolvers.stopBackfill(req())).error.code, GET_STARTED_ERROR.NOTHING_TO_STOP);
    const resumed = await ctx.resolvers.resumeBackfill(req());
    assert.equal(resumed.ok, true);
    assert.equal(kvs.data[BACKFILL_KEY].step, 5);
    assert.equal(kvs.data[BACKFILL_KEY].cursor, 't25', 'carries on from its place');
    assert.deepEqual(ctx.queue.pushed[0].body, { runId: 'run-1', step: 5 });
  });

  test('getBackfill returns the public state only', async () => {
    const kvs = fakeKvs();
    seed(kvs, { checked: 7 });
    const ctx = resolversWith({ kvs });
    const result = await ctx.resolvers.getBackfill(req());
    assert.equal(result.backfill.checked, 7);
    assert.equal('jql' in result.backfill, false);
  });
});

describe('health checks', () => {
  test('getGetStarted: all pass, counts and times only, no ticket key or text', async () => {
    const ctx = resolversWith();
    const result = await ctx.resolvers.getGetStarted(req());
    assert.equal(result.ok, true);
    assert.deepEqual(result.health.llm, { status: HEALTH.PASS, models: 1 });
    assert.deepEqual(result.health.index, { status: HEALTH.PASS, count: 40 });
    assert.deepEqual(result.health.lastChecked, { status: HEALTH.PASS, at: '2026-10-31T08:00:05.000Z' });
    assert.equal(result.queueJql, PRIORITY_CARE_JQL);
    assert.deepEqual(result.projects, [{ key: 'SUP', name: 'Support' }]);
    assert.equal(result.backfill, null);
    const text = JSON.stringify(result.health);
    assert.equal(text.includes('SUP-1'), false);
    assert.equal(text.includes('secret quote'), false);
    assert.equal(text.includes('10001'), false);
  });

  test('the index check uses the alias, and a 400 means not indexed', async () => {
    let seen;
    const ok = await checkIndex(async (path, init) => {
      seen = JSON.parse(init.body).jql;
      return response(200, { count: 3 });
    });
    assert.equal(seen, CHECKED_JQL);
    assert.deepEqual(ok, { status: HEALTH.PASS, count: 3 });
    assert.deepEqual(await checkIndex(async () => response(400, { errorMessages: ['Field caresignalFlagged does not exist'] })), {
      status: HEALTH.FAIL,
      code: 'not-indexed',
    });
    assert.equal((await checkIndex(async () => response(503, {}))).status, HEALTH.UNKNOWN);
    assert.equal(
      (
        await checkIndex(async () => {
          throw new Error('network');
        })
      ).status,
      HEALTH.UNKNOWN
    );
  });

  test('last checked: none yet, or unknown when the search fails', async () => {
    assert.deepEqual(await checkLastChecked(async () => response(200, { issues: [] })), { status: HEALTH.NONE });
    assert.deepEqual(await checkLastChecked(async () => response(400, {})), { status: HEALTH.UNKNOWN });
  });

  test('the LLM check: off by setting or variable, fails on error or timeout, never sends a prompt', async () => {
    let chatCalled = false;
    const client = { list: async () => ({ models: [{ model: 'm', status: 'active' }] }), chat: async () => (chatCalled = true) };
    assert.deepEqual(await checkLlm({ env: {}, settings: { ...DEFAULT_SETTINGS, aiCheck: false }, loadClient: async () => client }), { status: HEALTH.OFF, code: 'setting' });
    assert.deepEqual(await checkLlm({ env: { CARESIGNAL_LLM: 'off' }, settings: DEFAULT_SETTINGS, loadClient: async () => client }), { status: HEALTH.OFF, code: 'variable' });
    assert.equal((await checkLlm({ env: {}, settings: DEFAULT_SETTINGS, loadClient: async () => client })).status, HEALTH.PASS);
    assert.equal(chatCalled, false);
    const broken = { list: async () => Promise.reject(new Error('Forge runtime not found')) };
    assert.deepEqual(await checkLlm({ env: {}, settings: DEFAULT_SETTINGS, loadClient: async () => broken }), { status: HEALTH.FAIL, code: 'unavailable' });
    const none = { list: async () => ({ models: [{ model: 'm', status: 'deprecated' }] }) };
    assert.deepEqual(await checkLlm({ env: {}, settings: DEFAULT_SETTINGS, loadClient: async () => none }), { status: HEALTH.FAIL, code: 'no-models' });
    const slow = { list: () => new Promise(() => {}) };
    assert.deepEqual(await checkLlm({ env: {}, settings: DEFAULT_SETTINGS, loadClient: async () => slow, timeoutMs: 10 }), { status: HEALTH.FAIL, code: 'timeout' });
  });

  test('a project list that cannot be read is null (the page offers a key field)', async () => {
    const ctx = resolversWith({ jira: adminJira({ projects: null }) });
    const result = await ctx.resolvers.getGetStarted(req());
    assert.equal(result.projects, null);
  });
});

// ---------------------------------------------------------------------------

describe('Get started page wording', () => {
  test('health rows show a lozenge, a detail and what to do', () => {
    const rows = healthRows(
      {
        llm: { status: HEALTH.OFF, code: 'setting' },
        index: { status: HEALTH.FAIL, code: 'not-indexed' },
        lastChecked: { status: HEALTH.PASS, at: '2026-11-01T06:00:00.000Z' },
      },
      { now: NOW(), locale: 'en-GB' }
    );
    assert.deepEqual(rows.map((r) => r.lozenge.text), ['Off', 'Needs attention', 'Working']);
    assert.ok(rows[1].action.includes('Check again'));
    assert.ok(rows[2].detail.includes('3 hours ago'));
    assert.equal(rows[2].action, null);
    assert.deepEqual(healthRows(undefined).map((r) => r.lozenge.text), ['Could not check', 'Could not check', 'Could not check']);
    assert.equal(healthRows({ lastChecked: { status: HEALTH.NONE } })[2].lozenge.text, 'Nothing yet');
  });

  test('backfill display for each state', () => {
    const base = publicRunState(newRunState({ runId: 'r', projectKey: 'SUP', now: NOW(), estimate: 40 }), NOW());
    let d = backfillDisplay({ ...base, checked: 10 });
    assert.equal(d.canStart, false);
    assert.equal(d.canStop, true);
    assert.equal(d.progress, 0.25);
    assert.ok(d.title.includes('10 of about 40'));
    d = backfillDisplay({ ...base, stale: true });
    assert.equal(d.canResume, true);
    d = backfillDisplay({ ...base, status: 'stopped', reason: 'stopped' });
    assert.deepEqual([d.canStart, d.canStop, d.canResume], [true, false, true]);
    d = backfillDisplay({ ...base, status: 'failed', reason: 'queue' });
    assert.equal(d.appearance, 'error');
    d = backfillDisplay({ ...base, status: 'done', reason: 'cap', checked: 100 });
    assert.ok(d.title.includes('More are left'));
    d = backfillDisplay({ ...base, status: 'done', reason: 'finished', checked: 3, flagged: 1, skipped: 2, failed: 1 });
    assert.ok(d.lines[0].startsWith('3 tickets checked, 1 flagged'));
    assert.ok(d.lines.some((l) => l.includes('1 ticket could not be checked')));
    assert.equal(backfillDisplay(null).canStart, true);
    assert.equal(backfillTarget({ cap: 100, estimate: null }), 100);
    assert.equal(backfillTarget({ cap: 100, estimate: 500 }), 100);
  });

  test('project options and error text', () => {
    assert.deepEqual(projectOptions([{ key: 'SUP', name: 'Support' }, { key: 'ES', name: 'ES' }]), [
      { label: 'Support (SUP)', value: 'SUP' },
      { label: 'ES', value: 'ES' },
    ]);
    assert.equal(getStartedErrorText({ code: 'not-admin' }), 'Only Jira admins can use this section.');
    assert.equal(getStartedErrorText({ code: 'whatever' }), getStartedErrorText({ code: 'unexpected' }));
  });
});

describe('README and manifest', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));

  test('the README has Getting started near the top and the same queue JQL as the page', () => {
    assert.ok(readme.indexOf('## Getting started') < readme.indexOf('## Setting up the Priority Care queue'));
    assert.ok(readme.includes(PRIORITY_CARE_JQL));
    assert.equal(QUEUE_STEPS.length, 5);
  });

  test('the queue consumer runs the backfill worker with a longer timeout', () => {
    assert.deepEqual(manifest.modules.consumer, [{ key: 'caresignal-backfill-consumer', queue: 'caresignal-backfill', function: 'backfill-worker' }]);
    const fn = manifest.modules.function.find((f) => f.key === 'backfill-worker');
    assert.deepEqual(fn, { key: 'backfill-worker', handler: 'index.backfillHandler', timeoutSeconds: 300 });
    assert.ok(STEP_BUDGET_MS + 60 * 1000 < fn.timeoutSeconds * 1000);
  });

  test('no new scopes', () => {
    assert.deepEqual(manifest.permissions.scopes, ['read:jira-work', 'write:jira-work', 'write:servicedesk-request', 'storage:app']);
  });
});
