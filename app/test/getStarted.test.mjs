// Tests for "Get started" (issue #56): the shared "Check this ticket" core,
// the "Check recent tickets" queue worker (cap, skip rules, resumable,
// idempotent, settings), the admin-only resolvers and their health checks,
// the page wording, the README and the manifest. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

import { checkUncheckedTicket, ALREADY_CHECKED } from '../src/processing/checkTicket.js';
import { actionsFor } from '../src/processing/processIssue.js';
import {
  createBackfillWorker,
  newRunState,
  publicRunState,
  backfillJql,
  jqlDate,
  validTimeZone,
  readTimeZone,
  stopKey,
  MYSELF_PATH,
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
  estimateUnchecked,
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
import {
  healthRows,
  backfillDisplay,
  backfillTarget,
  projectOptions,
  getStartedErrorText,
  confirmLines,
  CRISIS_CONFIRM_LINE,
  QUEUE_STEPS,
  BACKFILL_INTRO,
} from '../src/frontend/getStartedView.js';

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
const fakeJira = (allTickets, { searchStatus = 200, issueStatus = 200 } = {}) => {
  const props = Object.fromEntries(allTickets.filter((t) => t.property).map((t) => [t.id, t.property]));
  // `resolved`: resolved before the search (the JQL leaves it out).
  // `resolvedLater`: resolved after the search, before the worker reads it.
  const resolved = new Set(allTickets.filter((t) => t.resolved || t.resolvedLater).map((t) => t.id));
  const searches = [];
  const issueReads = [];
  const requestJira = async (path, init = {}) => {
    if (path === SEARCH_PATH) {
      const body = JSON.parse(init.body);
      searches.push(body);
      if (searchStatus !== 200) return response(searchStatus, {});
      const tickets = body.jql.includes('resolution = Unresolved') ? allTickets.filter((t) => !t.resolved) : allTickets;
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
    const read = path.match(/^\/rest\/api\/3\/issue\/(\d+)\?fields=resolution$/);
    if (read) {
      issueReads.push(read[1]);
      if (issueStatus !== 200) return response(issueStatus, {});
      return response(200, { id: read[1], fields: { resolution: resolved.has(read[1]) ? { name: 'Done' } : null } });
    }
    return response(404, null);
  };
  return { requestJira, props, searches, issueReads, resolved };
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

const setup = ({ list, settings = DEFAULT_SETTINGS, llm = true, processOptions = {}, searchStatus, issueStatus, queueFail, kvs = fakeKvs() } = {}) => {
  const jira = fakeJira(list, { searchStatus, issueStatus });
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
  test('the JQL is one project, unresolved only, a fixed start date, oldest first', () => {
    const since = new Date('2026-10-02T09:05:00.000Z');
    assert.equal(jqlDate(since), '2026/10/02 09:05');
    assert.equal(
      backfillJql('SUP', since),
      'project = "SUP" AND resolution = Unresolved AND created >= "2026/10/02 09:05" ORDER BY created ASC, key ASC'
    );
    assert.equal(backfillJql('sup" OR x', since), null);
  });

  test('the JQL date is written in the given time zone', () => {
    const since = new Date('2026-10-02T09:05:00.000Z');
    assert.equal(jqlDate(since, 'Pacific/Honolulu'), '2026/10/01 23:05');
    assert.equal(jqlDate(since, 'Pacific/Kiritimati'), '2026/10/02 23:05');
    assert.equal(jqlDate(since, 'Europe/London'), '2026/10/02 10:05');
    assert.equal(jqlDate(new Date('2026-10-02T00:30:00.000Z'), 'UTC'), '2026/10/02 00:30', 'midnight is 00, not 24');
    // An unknown zone falls back to UTC.
    assert.equal(jqlDate(since, 'Not/AZone'), '2026/10/02 09:05');
    assert.equal(validTimeZone('Not/AZone'), null);
  });

  test('a new run starts 30 days back in the app user\'s zone, or 29 days in UTC when the zone is unknown', () => {
    const known = newRunState({ runId: 'r', projectKey: 'SUP', accountId: 'a', now: NOW(), timeZone: 'Pacific/Honolulu' });
    assert.equal(known.since, '2026-10-02T09:00:00.000Z');
    assert.equal(known.timeZone, 'Pacific/Honolulu');
    assert.ok(known.jql.includes('created >= "2026/10/01 23:00"'), known.jql);
    const unknown = newRunState({ runId: 'r', projectKey: 'SUP', accountId: 'a', now: NOW() });
    assert.equal(unknown.since, '2026-10-03T09:00:00.000Z');
    assert.equal(unknown.timeZone, null);
    assert.ok(unknown.jql.includes('created >= "2026/10/03 09:00"'), unknown.jql);
    // Read as UTC-10 or UTC+14, the 29-day UTC literal still starts within 30 days.
    for (const offsetHours of [-10, 14]) {
      const start = Date.parse('2026-10-03T09:00:00.000Z') - offsetHours * 3600 * 1000;
      assert.ok(NOW().getTime() - start <= 30 * 24 * 3600 * 1000);
    }
    assert.equal(unknown.cap, BACKFILL_CAP);
    assert.equal(unknown.status, BACKFILL_STATUS.RUNNING);
    assert.equal(unknown.step, 1);
  });

  test('readTimeZone reads /myself, and gives null on any failure', async () => {
    const seen = [];
    assert.equal(
      await readTimeZone(async (path) => {
        seen.push(path);
        return response(200, { accountId: 'app', timeZone: 'Australia/Sydney' });
      }),
      'Australia/Sydney'
    );
    assert.deepEqual(seen, [MYSELF_PATH]);
    assert.equal(await readTimeZone(async () => response(200, { timeZone: 'Bogus/Zone' })), null);
    assert.equal(await readTimeZone(async () => response(500, {})), null);
    assert.equal(
      await readTimeZone(async () => {
        throw new Error('network');
      }),
      null
    );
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

  test('Stop (the stop key) takes effect after the current ticket, and keeps that ticket\'s counts', async () => {
    let kvsRef;
    const ctx = setup({
      list: tickets(10),
      processOptions: {
        onCall: async (n) => {
          if (n === 3) kvsRef.data[stopKey('run-1')] = { at: NOW().toISOString() };
        },
      },
    });
    kvsRef = ctx.kvs;
    seed(ctx.kvs);
    await drive(ctx);
    assert.equal(ctx.processIssue.calls.length, 3);
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(state.status, BACKFILL_STATUS.STOPPED);
    assert.equal(state.reason, BACKFILL_REASON.STOPPED);
    assert.equal(state.checked, 3, 'the ticket in progress is counted');
    assert.equal(ctx.queue.pushed.length, 0);
  });

  test('an event that arrives after Stop saves the run as stopped and checks nothing', async () => {
    const ctx = setup({ list: tickets(3) });
    seed(ctx.kvs);
    ctx.kvs.data[stopKey('run-1')] = { at: NOW().toISOString() };
    await ctx.worker({ body: { runId: 'run-1', step: 1 } });
    assert.equal(ctx.processIssue.calls.length, 0);
    assert.equal(ctx.kvs.data[BACKFILL_KEY].status, BACKFILL_STATUS.STOPPED);
  });

  test('the worker never writes the stop key', async () => {
    const ctx = setup({ list: tickets(5), processOptions: { tick: 50000 } });
    const writes = [];
    const set = ctx.kvs.set;
    ctx.kvs.set = async (key, value) => {
      writes.push(key);
      return set(key, value);
    };
    seed(ctx.kvs);
    ctx.kvs.data[stopKey('run-1')] = { at: 'x' };
    await ctx.worker({ body: { runId: 'run-1', step: 1 } });
    delete ctx.kvs.data[stopKey('run-1')];
    seed(ctx.kvs, { runId: 'run-2' });
    await drive(ctx, { body: { runId: 'run-2', step: 1 } });
    assert.ok(writes.length > 0);
    assert.deepEqual([...new Set(writes)], [BACKFILL_KEY]);
  });

  test('resolved tickets: left out of the search, and one resolved during the run is re-read and skipped', async () => {
    const list = [{ id: '1' }, { id: '2', resolved: true }, { id: '3', resolvedLater: true }, { id: '4' }];
    const ctx = setup({ list, processOptions: { flag: ['3'] } });
    seed(ctx.kvs);
    await drive(ctx);
    assert.ok(ctx.jira.searches[0].jql.includes('resolution = Unresolved'));
    assert.deepEqual(ctx.processIssue.calls.map((c) => c.issueId), ['1', '4']);
    // Read again as the app just before checking each unchecked ticket.
    assert.deepEqual(ctx.jira.issueReads, ['1', '3', '4']);
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.deepEqual([state.checked, state.resolved, state.skipped, state.escalated], [2, 1, 0, 0]);
    assert.equal(publicRunState(state, NOW()).resolved, 1);
  });

  test('a ticket resolved while the run is going (after the search page was read) is not changed', async () => {
    let jiraRef;
    const ctx = setup({
      list: tickets(4),
      processOptions: {
        onCall: async (n) => {
          // While ticket 1 is checked, an agent resolves ticket 3.
          if (n === 1) jiraRef.resolved.add('10003');
        },
      },
    });
    jiraRef = ctx.jira;
    seed(ctx.kvs);
    await drive(ctx);
    assert.deepEqual(ctx.processIssue.calls.map((c) => c.issueId), ['10001', '10002', '10004']);
    assert.equal(ctx.kvs.data[BACKFILL_KEY].resolved, 1);
  });

  test('re-reading the resolution: an outage retries the step, a lasting error counts the ticket as failed', async () => {
    let ctx = setup({ list: tickets(2), issueStatus: 503 });
    seed(ctx.kvs);
    const result = await ctx.worker({ body: { runId: 'run-1', step: 1 } });
    assert.equal(result._retry, true);
    assert.equal(ctx.processIssue.calls.length, 0);
    ctx = setup({ list: tickets(2), issueStatus: 404 });
    seed(ctx.kvs);
    await drive(ctx);
    assert.equal(ctx.processIssue.calls.length, 0);
    assert.equal(ctx.kvs.data[BACKFILL_KEY].failed, 2);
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

const resolversWith = ({ jira = adminJira(), kvs = fakeKvs(), queue = fakeQueue(), settings = DEFAULT_SETTINGS, llmClient, env = {}, appRequestJira } = {}) => ({
  jira,
  kvs,
  queue,
  resolvers: createGetStartedResolvers({
    requestJira: jira.requestJira,
    ...(appRequestJira ? { appRequestJira } : {}),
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
    for (const name of ['getGetStarted', 'getBackfill', 'previewBackfill', 'startBackfill', 'stopBackfill', 'resumeBackfill']) {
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

  test('the run state holds no accountId (PR #65 review, round 2)', async () => {
    const ctx = resolversWith();
    await ctx.resolvers.startBackfill(req({ projectKey: 'sup' }));
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal('startedBy' in state, false);
    assert.equal(JSON.stringify(state).includes('admin-1'), false);
    assert.equal('startedBy' in newRunState({ runId: 'r', projectKey: 'SUP', accountId: 'admin-1', now: NOW() }), false);
  });

  test('a run saved by #56 with startedBy loses it at its next save', async () => {
    const ctx = setup({ list: tickets(2) });
    seed(ctx.kvs, { startedBy: 'admin-1' });
    await drive(ctx);
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(state.status, BACKFILL_STATUS.DONE);
    assert.equal('startedBy' in state, false);
    assert.equal(JSON.stringify(state).includes('admin-1'), false);
  });

  test('the README lists the run state among the KVS records', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
    assert.match(readme, /`caresignal-backfill`\): the project key, the search and its cursor/);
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

  test('the estimate counts unresolved tickets only, with the same clause as the run', async () => {
    const jira = adminJira();
    const ctx = resolversWith({ jira });
    await ctx.resolvers.startBackfill(req({ projectKey: 'SUP' }));
    const counts = jira.calls.filter((c) => c.path === COUNT_PATH).map((c) => JSON.parse(c.init.body).jql);
    assert.equal(counts.length, 2);
    for (const jql of counts) assert.ok(jql.startsWith('project = "SUP" AND resolution = Unresolved AND created >= '), jql);
    assert.ok(ctx.kvs.data[BACKFILL_KEY].jql.includes('resolution = Unresolved'));
    let seen = [];
    await estimateUnchecked(async (path, init) => {
      seen.push(JSON.parse(init.body).jql);
      return response(200, { count: 1 });
    }, 'SUP', new Date('2026-10-02T09:05:00.000Z'), 'Europe/London');
    assert.equal(seen[0], 'project = "SUP" AND resolution = Unresolved AND created >= "2026/10/02 10:05"');
  });

  test('start reads the app user\'s time zone as the app and writes the JQL date in it', async () => {
    const appCalls = [];
    const appRequestJira = async (path) => {
      appCalls.push(path);
      return response(200, { accountId: 'app', timeZone: 'America/New_York' });
    };
    const ctx = resolversWith({ appRequestJira });
    await ctx.resolvers.startBackfill(req({ projectKey: 'SUP' }));
    assert.deepEqual(appCalls, [MYSELF_PATH]);
    const state = ctx.kvs.data[BACKFILL_KEY];
    assert.equal(state.timeZone, 'America/New_York');
    assert.equal(state.since, '2026-10-02T09:00:00.000Z');
    assert.ok(state.jql.includes('created >= "2026/10/02 05:00"'), state.jql);
    // Without it (here /myself fails): UTC, 29 days back.
    const fallback = resolversWith({ appRequestJira: async () => response(500, {}) });
    await fallback.resolvers.startBackfill(req({ projectKey: 'SUP' }));
    assert.equal(fallback.kvs.data[BACKFILL_KEY].timeZone, null);
    assert.ok(fallback.kvs.data[BACKFILL_KEY].jql.includes('created >= "2026/10/03 09:00"'));
  });

  test('an auth error on either /myself read never asks the admin to allow access again', async () => {
    const consent = Object.assign(new Error('auth'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    const admin = adminJira();
    const ctx = resolversWith({
      jira: {
        ...admin,
        requestJira: async (path, init) => {
          if (path === MYSELF_PATH) throw consent;
          return admin.requestJira(path, init);
        },
      },
      appRequestJira: async () => {
        throw consent;
      },
    });
    const preview = await ctx.resolvers.previewBackfill(req({ projectKey: 'SUP' }));
    assert.equal(preview.ok, true);
    const started = await ctx.resolvers.startBackfill(req({ projectKey: 'SUP' }));
    assert.equal(started.ok, true);
    // UTC, 29 days back, as when /myself fails.
    assert.equal(ctx.kvs.data[BACKFILL_KEY].timeZone, null);
    assert.ok(ctx.kvs.data[BACKFILL_KEY].jql.includes('created >= "2026/10/03 09:00"'));
  });

  test('previewBackfill is read only and gives what the confirmation needs', async () => {
    const kvs = fakeKvs();
    const writes = [];
    const set = kvs.set;
    kvs.set = async (key, value) => {
      writes.push(key);
      return set(key, value);
    };
    const ctx = resolversWith({
      kvs,
      jira: adminJira({ project: { key: 'SUP', name: 'Support', projectTypeKey: 'service_desk' } }),
      appRequestJira: async () => response(200, { timeZone: 'Europe/London' }),
    });
    const result = await ctx.resolvers.previewBackfill(req({ projectKey: 'sup' }));
    assert.equal(result.ok, true);
    assert.deepEqual(result.preview, {
      projectKey: 'SUP',
      projectName: 'Support',
      estimate: 12,
      atMost: 12,
      cap: BACKFILL_CAP,
      days: 30,
      raisePriority: true,
      targetPriority: 'High',
      addNote: true,
      aiCheck: true,
    });
    assert.deepEqual(writes, [], 'nothing is written');
    assert.equal(ctx.queue.pushed.length, 0, 'nothing is queued');
    // The AI check as the page will run it: off by setting or by variable.
    let off = resolversWith({ settings: { ...DEFAULT_SETTINGS, aiCheck: false } });
    assert.equal((await off.resolvers.previewBackfill(req({ projectKey: 'SUP' }))).preview.aiCheck, false);
    off = resolversWith({ env: { CARESIGNAL_LLM: 'off' } });
    assert.equal((await off.resolvers.previewBackfill(req({ projectKey: 'SUP' }))).preview.aiCheck, false);
    // At most the cap, and 29 days when the zone is unknown.
    const many = resolversWith({ jira: adminJira({ countStatus: 500 }) });
    const p = (await many.resolvers.previewBackfill(req({ projectKey: 'SUP' }))).preview;
    assert.deepEqual([p.estimate, p.atMost, p.days], [null, BACKFILL_CAP, 29]);
    // The same checks as start.
    assert.equal((await ctx.resolvers.previewBackfill(req({ projectKey: 'NOPE' }))).error.code, GET_STARTED_ERROR.PROJECT_NOT_FOUND);
    const busyKvs = fakeKvs();
    seed(busyKvs, { updatedAt: NOW().toISOString() });
    const busy = resolversWith({ kvs: busyKvs });
    assert.equal((await busy.resolvers.previewBackfill(req({ projectKey: 'SUP' }))).error.code, GET_STARTED_ERROR.ALREADY_RUNNING);
    // Admins only.
    const no = resolversWith({ jira: adminJira({ admin: false }) });
    assert.equal((await no.resolvers.previewBackfill(req({ projectKey: 'SUP' }))).error.code, GET_STARTED_ERROR.NOT_ADMIN);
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

  test('stop writes only the stop key; the page shows stopping until the worker saves it; resume gets a new run id and step', async () => {
    const kvs = fakeKvs();
    seed(kvs, { step: 4, cursor: 't25', checked: 6 });
    const before = structuredClone(kvs.data[BACKFILL_KEY]);
    const ctx = resolversWith({ kvs });
    assert.equal((await ctx.resolvers.resumeBackfill(req())).error.code, GET_STARTED_ERROR.NOTHING_TO_RESUME);
    const stopping = await ctx.resolvers.stopBackfill(req());
    assert.equal(stopping.ok, true);
    assert.equal(stopping.backfill.status, 'stopping');
    assert.deepEqual(kvs.data[BACKFILL_KEY], before, 'Stop never writes the run state');
    assert.ok(kvs.data[stopKey('run-1')]);
    assert.equal((await ctx.resolvers.getBackfill(req())).backfill.status, 'stopping');
    assert.equal(backfillDisplay((await ctx.resolvers.getBackfill(req())).backfill).canResume, false);
    // Not resumable until the worker has saved the run as stopped.
    assert.equal((await ctx.resolvers.resumeBackfill(req())).error.code, GET_STARTED_ERROR.NOTHING_TO_RESUME);

    // The worker's next event sees the stop key and saves the run as stopped.
    const worker = setup({ list: tickets(3), kvs });
    await worker.worker({ body: { runId: 'run-1', step: 4 } });
    assert.equal(worker.processIssue.calls.length, 0);
    assert.equal((await ctx.resolvers.getBackfill(req())).backfill.status, 'stopped');
    assert.equal((await ctx.resolvers.stopBackfill(req())).error.code, GET_STARTED_ERROR.NOTHING_TO_STOP);

    const resumed = await ctx.resolvers.resumeBackfill(req());
    assert.equal(resumed.ok, true);
    assert.equal(resumed.backfill.status, 'running');
    const state = kvs.data[BACKFILL_KEY];
    assert.equal(state.runId, 'run-new', 'a new run id, so the old stop key no longer applies');
    assert.equal(state.step, 5);
    assert.equal(state.cursor, 't25', 'carries on from its place');
    assert.equal(state.checked, 6);
    assert.deepEqual(ctx.queue.pushed[0].body, { runId: 'run-new', step: 5 });
    // An old event for the stopped run does nothing.
    await worker.worker({ body: { runId: 'run-1', step: 4 } });
    assert.equal(worker.processIssue.calls.length, 0);
  });

  // PR #63 review, item 3: Stop lands between the worker's read of the
  // state and its write. Before the fix the worker wrote `running` back and
  // carried on to the cap.
  for (const point of ['after the worker reads the state', 'just before the worker writes the state']) {
    test(`Stop interleaved with a worker save (${point}) is never undone`, async () => {
      const kvs = fakeKvs();
      const ctx = resolversWith({ kvs });
      const worker = setup({ list: tickets(10), kvs });
      seed(kvs);
      let saves = 0;
      let stopResult = null;
      let inStop = false;
      const stopNow = async () => {
        inStop = true;
        stopResult = await ctx.resolvers.stopBackfill(req());
        inStop = false;
      };
      const get = kvs.get;
      const set = kvs.set;
      if (point.startsWith('after')) {
        // The worker reads the state twice per ticket (event start, then each
        // save). Stop right after the read in the save for ticket 2.
        kvs.get = async (key) => {
          const value = await get(key);
          if (!inStop && key === BACKFILL_KEY && worker.processIssue.calls.length === 2 && !stopResult) await stopNow();
          return value;
        };
      } else {
        kvs.set = async (key, value) => {
          if (!inStop && key === BACKFILL_KEY && value.status === BACKFILL_STATUS.RUNNING) {
            saves += 1;
            if (saves === 2) await stopNow();
          }
          return set(key, value);
        };
      }
      await drive(worker);
      assert.equal(stopResult.ok, true);
      assert.equal(stopResult.backfill.status, 'stopping');
      const state = kvs.data[BACKFILL_KEY];
      assert.equal(state.status, BACKFILL_STATUS.STOPPED, 'the worker save did not put the run back to running');
      assert.equal(worker.processIssue.calls.length, 2, 'no ticket after the save that raced with Stop');
      assert.equal(state.checked, 2, 'the worker\'s counts survive');
      assert.equal(worker.queue.pushed.length, 0);
      assert.equal((await ctx.resolvers.getBackfill(req())).backfill.status, 'stopped');
    });
  }

  test('Stop interleaved with the step\'s last save: the run is stopped at once and no next step is queued', async () => {
    const kvs = fakeKvs();
    const ctx = resolversWith({ kvs });
    // 70 s per ticket: two tickets, then the step's time is up and the
    // worker saves the next step number (its last save) and queues it.
    const worker = setup({ list: tickets(10), kvs, processOptions: { tick: 70000 } });
    seed(kvs);
    let runningWrites = 0;
    const set = kvs.set;
    kvs.set = async (key, value) => {
      if (key === BACKFILL_KEY && value.status === BACKFILL_STATUS.RUNNING) {
        runningWrites += 1;
        // Stop lands after the worker read the state and the stop key, just
        // before it writes { step: 2, status: running }.
        if (runningWrites === 3) await ctx.resolvers.stopBackfill(req());
      }
      return set(key, value);
    };
    await worker.worker({ body: { runId: 'run-1', step: 1 } });
    assert.equal(runningWrites, 3);
    assert.equal(worker.processIssue.calls.length, 2);
    assert.equal(kvs.data[BACKFILL_KEY].status, BACKFILL_STATUS.STOPPED, 'not left running');
    assert.equal(kvs.data[BACKFILL_KEY].checked, 2);
    assert.equal(worker.queue.pushed.length, 0, 'no next step queued after Stop');
  });

  test('a stalled run that was asked to stop can be resumed', async () => {
    const kvs = fakeKvs();
    seed(kvs, { updatedAt: new Date(NOW().getTime() - BACKFILL_STALE_MS - 1000).toISOString() });
    kvs.data[stopKey('run-1')] = { at: 'x' };
    const ctx = resolversWith({ kvs });
    const view = (await ctx.resolvers.getBackfill(req())).backfill;
    assert.equal(backfillDisplay(view).canResume, true);
    assert.equal((await ctx.resolvers.resumeBackfill(req())).ok, true);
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

  test('the index check passes with "Jira knows the CareSignal search fields", and claims no more', () => {
    const row = healthRows({ index: { status: HEALTH.PASS, count: 40 } })[1];
    assert.ok(row.detail.startsWith('Jira knows the CareSignal search fields'), row.detail);
    assert.equal(/indexed|can search/i.test(row.detail), false);
    assert.equal(healthRows({ index: { status: HEALTH.PASS } })[1].detail, 'Jira knows the CareSignal search fields.');
  });

  test('resolved tickets: the intro says they are skipped, and the page shows how many', () => {
    assert.ok(BACKFILL_INTRO.includes('unresolved'));
    assert.ok(BACKFILL_INTRO.includes('Resolved tickets are skipped'));
    const base = publicRunState(newRunState({ runId: 'r', projectKey: 'SUP', now: NOW() }), NOW());
    const d = backfillDisplay({ ...base, status: 'done', reason: 'finished', checked: 3, resolved: 2 });
    assert.ok(d.lines[0].includes('2 skipped because they were resolved'), d.lines[0]);
    assert.equal(backfillDisplay({ ...base, checked: 3 }).lines[0].includes('resolved'), false);
  });

  test('stopping: no Start, Stop or Resume until the worker has stopped', () => {
    const base = publicRunState(newRunState({ runId: 'r', projectKey: 'SUP', now: NOW() }), NOW(), { stopRequested: true });
    assert.equal(base.status, 'stopping');
    const d = backfillDisplay(base);
    assert.deepEqual([d.canStart, d.canStop, d.canResume], [false, false, false]);
    assert.ok(d.title.includes('Stopping'));
    // Stop only matters for a running run.
    assert.equal(publicRunState({ ...newRunState({ runId: 'r', projectKey: 'SUP', now: NOW() }), status: 'done' }, NOW(), { stopRequested: true }).status, 'done');
  });

  test('the confirmation states the project, at most N, the window, the actions and the AI check', () => {
    const preview = {
      projectKey: 'SUP',
      projectName: 'Support',
      estimate: 12,
      atMost: 12,
      cap: 100,
      days: 30,
      raisePriority: true,
      targetPriority: 'High',
      addNote: true,
      aiCheck: true,
    };
    const lines = confirmLines(preview);
    const text = lines.join('\n');
    assert.ok(text.includes('Project: Support (SUP).'));
    assert.ok(text.includes('at most 12 tickets'));
    assert.ok(text.includes('unresolved tickets created in the last 30 days'));
    assert.ok(text.includes('Other tickets that need priority care may have their priority raised to High and get an internal note.'));
    assert.ok(text.includes('AI check'));
    assert.equal(confirmLines({ ...preview, aiCheck: false }).join('\n').includes('AI check'), false);
    // min(estimate, 100), and the cap when Jira could not count.
    assert.ok(confirmLines({ ...preview, estimate: 500, atMost: 100 }).join('\n').includes('at most 100 tickets'));
    assert.ok(confirmLines({ ...preview, estimate: null, atMost: 100 }).join('\n').includes('at most 100 tickets (Jira could not count them'));
    assert.ok(confirmLines({ ...preview, estimate: 1, atMost: 1 }).join('\n').includes('at most 1 ticket.'));
  });

  // PR #63 review round 2: a possible risk to life always gets both actions
  // (processIssue.js actionsFor), whatever the settings, so the confirmation
  // always says so, and the settings lines only speak for "other tickets".
  describe('the confirmation for each priority and note setting', () => {
    const preview = { projectKey: 'SUP', estimate: 3, atMost: 3, cap: 100, days: 30, targetPriority: 'High', aiCheck: false };
    const cases = [
      { raisePriority: true, addNote: true, expect: 'Other tickets that need priority care may have their priority raised to High and get an internal note.' },
      {
        raisePriority: true,
        addNote: false,
        expect: 'Other tickets that need priority care may have their priority raised to High. Internal notes are turned off for them in the settings.',
      },
      {
        raisePriority: false,
        addNote: true,
        expect: 'Other tickets that need priority care may get an internal note. Priority changes are turned off for them in the settings.',
      },
      {
        raisePriority: false,
        addNote: false,
        expect: 'Priority changes and internal notes are turned off in the settings, so other tickets only get a CareSignal result.',
      },
    ];
    for (const c of cases) {
      test(`raise priority ${c.raisePriority ? 'on' : 'off'}, internal note ${c.addNote ? 'on' : 'off'}`, () => {
        const lines = confirmLines({ ...preview, raisePriority: c.raisePriority, addNote: c.addNote });
        assert.ok(lines.includes(CRISIS_CONFIRM_LINE), 'the risk-to-life line is always there');
        assert.equal(
          CRISIS_CONFIRM_LINE,
          'Tickets with a possible risk to life always get an internal note and a priority of at least High, whatever these settings say.'
        );
        assert.ok(lines.includes(c.expect), lines.join('\n'));
        // No line claims that tickets in general (rather than other tickets)
        // escape the actions.
        for (const line of lines) {
          if (line === CRISIS_CONFIRM_LINE || line.startsWith('Project:') || line.startsWith('CareSignal will') || line.startsWith('Only ')) continue;
          assert.ok(/other tickets/i.test(line), line);
        }
      });
    }

    test('the risk-to-life line matches what processing does with both settings off', () => {
      const forced = actionsFor({ ...DEFAULT_SETTINGS, raisePriority: false, addNote: false }, { crisis: true });
      assert.deepEqual([forced.raisePriority, forced.addNote], [true, true]);
      const normal = actionsFor({ ...DEFAULT_SETTINGS, raisePriority: false, addNote: false });
      assert.deepEqual([normal.raisePriority, normal.addNote], [false, false]);
    });
  });

  test('the page asks for confirmation before it starts a run', () => {
    const jsx = readFileSync(new URL('../src/frontend/GetStarted.jsx', import.meta.url), 'utf8');
    // The primary button only previews; only the modal's button starts.
    assert.ok(jsx.includes("call('previewBackfill'"));
    assert.equal((jsx.match(/'startBackfill'/g) || []).length, 1);
    assert.ok(/confirmStart[\s\S]*act\('startBackfill'/.test(jsx));
    assert.ok(jsx.includes('<Modal ') && jsx.includes('{CONFIRM_START_TEXT}'));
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

  test('README step 3 says a possible risk to life always gets the note and at least High', () => {
    const step3 = readme.slice(readme.indexOf('3. **Check recent tickets.**'), readme.indexOf('4. **See the results**'));
    assert.ok(step3.includes('tickets with a possible risk to life always get an internal note and a priority of at least High, whatever the settings say'));
    assert.ok(step3.includes('other escalated tickets may have their priority raised'));
  });

  test('the queue consumer runs the backfill worker with a longer timeout', () => {
    assert.deepEqual(
      manifest.modules.consumer.find((c) => c.key === 'caresignal-backfill-consumer'),
      { key: 'caresignal-backfill-consumer', queue: 'caresignal-backfill', function: 'backfill-worker' },
    );
    const fn = manifest.modules.function.find((f) => f.key === 'backfill-worker');
    assert.deepEqual(fn, { key: 'backfill-worker', handler: 'index.backfillHandler', timeoutSeconds: 300 });
    assert.ok(STEP_BUDGET_MS + 60 * 1000 < fn.timeoutSeconds * 1000);
  });

  test('no new scopes', () => {
    // report:personal-data comes from #44 (personal data reporting), not from this feature.
    assert.deepEqual(manifest.permissions.scopes, ['read:jira-work', 'write:jira-work', 'write:servicedesk-request', 'storage:app', 'report:personal-data']);
  });
});
