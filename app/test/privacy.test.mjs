// Tests for personal data reporting and closed-account erasure (issue #44):
// the reporter (src/privacy/reporter.js), its Forge wiring
// (src/privacyTrigger.js, src/index.js) and the manifest entries. Run with
// `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

import {
  CYCLE_KEY,
  CYCLE_DAYS,
  PAGE_SIZE,
  MAX_RETRIES,
  MAX_DELAY_SECONDS,
  UNKNOWN_UPDATED_AT,
  accountIdFromKey,
  updatedAtOf,
  cycleIsDue,
  isRetryable,
  retryDelaySeconds,
  settingsAccounts,
  createPrivacyReporter,
} from '../src/privacy/reporter.js';
import { KEY_PREFIX, preferencesKey } from '../src/shared/preferences.js';
import { isStorableAccountId } from '../src/shared/accountId.js';
import { SETTINGS_KEY, AUDIT_KEY, saveSettings } from '../src/settings/store.js';
import { DEFAULT_SETTINGS } from '../src/shared/settings.js';

const NOW = new Date('2026-11-01T09:30:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const NOTES = 'I have just come out of hospital and my son Sam helps me';
// The batch size of privacy.reportPersonalData in @forge/api 8.4.
const API_BATCH = 90;

const accountId = (n) => `712020:${String(n).padStart(8, '0')}-9d8e-4f00-a1b2-c3d4e5f60718`;
const record = (n, extra = {}) => ({
  version: 1,
  updatedAt: `2026-10-${String((n % 28) + 1).padStart(2, '0')}T08:00:00.000Z`,
  notes: NOTES,
  helper: { name: 'Sam', relationship: 'my son' },
  ...extra,
});

// The KVS condition we pass to where(): a plain marker the fake understands.
const beginsWith = (value) => ({ beginsWith: value });

// Let other pending async work run, like a real network round trip would.
const tick = () => new Promise((resolve) => setImmediate(resolve));

// A fake Forge KVS: a Map with get, set (including keyPolicy OVERRIDE with
// returnValue PREVIOUS, as in @forge/kvs 2.1), delete, transact and a query
// builder that pages in key order with an opaque cursor, like the real one.
// Deleting a key while paging does not move the cursor (it points at the
// last key seen). With `slow`, every call yields before it acts, so two
// concurrent callers interleave between a get and a set.
// `onGet(key)` runs after a get has read its value and before it returns,
// so a test can make something else happen between two of our reads.
const fakeKvs = (initial = {}, { failDelete = () => false, failQuery = () => false, slow = false, onGet = null } = {}) => {
  const data = new Map(Object.entries(initial));
  const calls = [];
  const pause = async () => {
    if (slow) await tick();
  };
  const kvs = {
    data,
    calls,
    get: async (key) => {
      calls.push(['get', key]);
      await pause();
      const value = data.has(key) ? structuredClone(data.get(key)) : undefined;
      if (onGet) await onGet(key);
      return value;
    },
    set: async (key, value, options) => {
      calls.push(['set', key]);
      await pause();
      // The swap itself is one step, as the real server write is.
      const had = data.has(key);
      const previous = had ? structuredClone(data.get(key)) : undefined;
      data.set(key, structuredClone(value));
      if (options && options.returnValue === 'PREVIOUS') {
        assert.equal(options.keyPolicy, 'OVERRIDE');
        return had ? { key, value: previous } : undefined;
      }
      return undefined;
    },
    delete: async (key) => {
      calls.push(['delete', key]);
      await pause();
      if (failDelete(key)) {
        const error = new Error(`could not delete ${key}`);
        error.name = 'KvsError';
        throw error;
      }
      data.delete(key);
    },
    transact: () => {
      const sets = [];
      const builder = {
        set: (key, value) => {
          sets.push([key, structuredClone(value)]);
          return builder;
        },
        execute: async () => {
          calls.push(['transact', sets.map(([k]) => k)]);
          for (const [key, value] of sets) data.set(key, value);
        },
      };
      return builder;
    },
    query: () => {
      const state = { prefix: null, limit: 10, after: null };
      const builder = {
        where: (field, condition) => {
          assert.equal(field, 'key');
          state.prefix = condition.beginsWith;
          return builder;
        },
        limit: (n) => {
          state.limit = n;
          return builder;
        },
        cursor: (c) => {
          state.after = Buffer.from(c, 'base64').toString();
          return builder;
        },
        getMany: async () => {
          calls.push(['query', state.after]);
          await pause();
          if (failQuery(state.after)) {
            const error = new Error('query failed for ' + NOTES);
            error.name = 'KvsQueryError';
            throw error;
          }
          const keys = [...data.keys()]
            .filter((k) => k.startsWith(state.prefix))
            .sort()
            .filter((k) => state.after === null || k > state.after);
          const page = keys.slice(0, state.limit);
          const results = page.map((key) => ({ key, value: structuredClone(data.get(key)) }));
          const more = keys.length > page.length;
          return more ? { results, nextCursor: Buffer.from(page[page.length - 1]).toString('base64') } : { results };
        },
      };
      return builder;
    },
  };
  return kvs;
};

// n preference records, plus the settings keys (with no accountIds unless
// given), which the preferences scan must ignore.
const records = (n, { settings = { version: 1 }, audit = [] } = {}) => {
  const initial = { [SETTINGS_KEY]: settings, [AUDIT_KEY]: audit };
  for (let i = 0; i < n; i += 1) initial[preferencesKey(accountId(i))] = record(i);
  return initial;
};

// A rejected report, like the real helper's: the HTTP Response itself.
const httpError = (status, retryAfter = null) => ({
  status,
  statusText: 'Error',
  url: '/app/report-accounts',
  headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? retryAfter : null) },
});

// A fake privacy.reportPersonalData that behaves like the real helper in
// @forge/api 8.4: it splits the accounts into POSTs of 90 and runs them with
// Promise.all, so one failed POST rejects the whole call. `calls` lists the
// POSTs. `fail(n, batch)` decides POST number n: falsy to succeed, true for a
// 503, a number for that status, or a ready-made error.
const fakeReport = (statuses = {}, { fail = () => false } = {}) => {
  const calls = [];
  const post = async (batch) => {
    calls.push(structuredClone(batch));
    const failure = fail(calls.length, batch);
    if (failure) {
      if (failure === true) throw httpError(503);
      if (typeof failure === 'number') throw httpError(failure);
      throw failure;
    }
    return batch.filter((a) => statuses[a.accountId]).map((a) => ({ accountId: a.accountId, status: statuses[a.accountId] }));
  };
  const report = async (accounts) => {
    if (accounts.length === 0) return [];
    const batches = [];
    for (let i = 0; i < accounts.length; i += API_BATCH) batches.push(accounts.slice(i, i + API_BATCH));
    return (await Promise.all(batches.map(post))).flat();
  };
  report.calls = calls;
  return report;
};

const fakeLogger = () => {
  const lines = [];
  const log = (level) => (...args) => lines.push([level, args.map(String).join(' ')]);
  return { lines, info: log('info'), warn: log('warn'), error: log('error'), text: () => lines.map((l) => l[1]).join('\n') };
};

// No log line may contain an accountId, a key or customer text.
const assertNoPersonalData = (logger) => {
  const text = logger.text();
  assert.doesNotMatch(text, /712020:/);
  assert.doesNotMatch(text, /admin-/);
  assert.doesNotMatch(text, new RegExp(KEY_PREFIX));
  assert.doesNotMatch(text, /hospital|Sam|my son/);
};

const build = ({ kvs, report, logger = fakeLogger(), enqueued = [], clock, timeBudgetMs, enqueue, now = () => NOW } = {}) => ({
  logger,
  enqueued,
  reporter: createPrivacyReporter({
    kvs,
    beginsWith,
    reportPersonalData: report,
    enqueue: enqueue || (async (body, options) => enqueued.push({ body, ...options })),
    now,
    ...(clock ? { clock } : {}),
    ...(timeBudgetMs !== undefined ? { timeBudgetMs } : {}),
    logger,
  }),
});

// Deliver queued events the way the Forge consumer would, until none are
// left. Returns the result of the last one.
const drain = async (reporter, enqueued, limit = 50) => {
  let last = null;
  let delivered = 0;
  while (enqueued.length > 0) {
    delivered += 1;
    assert.ok(delivered <= limit, 'too many queue events');
    last = await reporter.continueCycle(enqueued.shift().body);
  }
  return last;
};

const reportedIds = (report) => report.calls.flat().map((a) => a.accountId);
const preferenceKeys = (kvs) => [...kvs.data.keys()].filter((k) => k.startsWith(KEY_PREFIX));

describe('helpers', () => {
  test('accountIdFromKey reads our keys only', () => {
    assert.equal(accountIdFromKey(preferencesKey(accountId(1))), accountId(1));
    assert.equal(accountIdFromKey('caresignal-settings'), null);
    assert.equal(accountIdFromKey(`${KEY_PREFIX}unidentified`), null);
    assert.equal(accountIdFromKey(`${KEY_PREFIX}unknown`), null);
    assert.equal(accountIdFromKey(`${KEY_PREFIX}bad id!`), null);
    assert.equal(accountIdFromKey(`${KEY_PREFIX}`), null);
    assert.equal(accountIdFromKey(undefined), null);
  });

  test('"unknown" and "unidentified" are never stored or reported', () => {
    assert.equal(preferencesKey('unknown'), null);
    assert.equal(preferencesKey('unidentified'), null);
    assert.equal(isStorableAccountId('unknown'), false);
    assert.equal(isStorableAccountId('unidentified'), false);
    assert.equal(isStorableAccountId(accountId(1)), true);
  });

  test('updatedAtOf gives an ISO time, or the epoch when there is none', () => {
    assert.equal(updatedAtOf({ updatedAt: '2026-10-01T08:00:00.000Z' }), '2026-10-01T08:00:00.000Z');
    assert.equal(updatedAtOf({ updatedAt: 'yesterday' }), UNKNOWN_UPDATED_AT);
    assert.equal(updatedAtOf({}), UNKNOWN_UPDATED_AT);
    assert.equal(updatedAtOf(null), UNKNOWN_UPDATED_AT);
  });

  test('a cycle is due 7 days after the last one started', () => {
    assert.equal(CYCLE_DAYS, 7);
    assert.equal(cycleIsDue(undefined, NOW), true);
    assert.equal(cycleIsDue({ startedAt: 'nonsense' }, NOW), true);
    assert.equal(cycleIsDue({ startedAt: new Date(NOW - 7 * DAY).toISOString() }, NOW), true);
    assert.equal(cycleIsDue({ startedAt: new Date(NOW - 7 * DAY + 60000).toISOString() }, NOW), false);
    assert.equal(cycleIsDue({ startedAt: NOW.toISOString() }, NOW), false);
  });

  test('429 and 5xx are retried; Retry-After is followed, capped at 900 s', () => {
    assert.equal(isRetryable(httpError(429)), true);
    assert.equal(isRetryable(httpError(500)), true);
    assert.equal(isRetryable(httpError(503)), true);
    assert.equal(isRetryable(httpError(400)), false);
    assert.equal(isRetryable(httpError(403)), false);
    assert.equal(isRetryable(new TypeError('x')), false);
    assert.equal(retryDelaySeconds(httpError(429, '30'), 1), 30);
    assert.equal(retryDelaySeconds(httpError(429, '5000'), 1), MAX_DELAY_SECONDS);
    assert.equal(retryDelaySeconds(httpError(503), 1), 60);
    assert.equal(retryDelaySeconds(httpError(503), 2), 120);
    assert.equal(retryDelaySeconds(httpError(503), 10), MAX_DELAY_SECONDS);
  });

  test('settingsAccounts: distinct accountIds with their latest time, never "unknown"', () => {
    const accounts = settingsAccounts(
      { updatedBy: 'admin-1', updatedAt: '2026-10-20T10:00:00.000Z' },
      [
        { at: '2026-10-01T10:00:00.000Z', by: 'admin-1' },
        { at: '2026-10-05T10:00:00.000Z', by: 'admin-2' },
        { at: '2026-10-06T10:00:00.000Z', by: 'unknown' },
        { at: '2026-10-07T10:00:00.000Z', by: 'unidentified' },
        { at: '2026-10-08T10:00:00.000Z', by: null },
      ]
    );
    assert.deepEqual(accounts, [
      { accountId: 'admin-1', updatedAt: '2026-10-20T10:00:00.000Z' },
      { accountId: 'admin-2', updatedAt: '2026-10-05T10:00:00.000Z' },
    ]);
  });

  test('createPrivacyReporter checks its dependencies', () => {
    assert.throws(() => createPrivacyReporter({}), TypeError);
    assert.throws(() => createPrivacyReporter({ kvs: fakeKvs(), beginsWith, reportPersonalData: fakeReport() }), TypeError);
  });

  test('the fake report splits at 90 like the real helper, and one failed POST rejects the call', async () => {
    const accounts = Array.from({ length: 100 }, (_, i) => ({ accountId: accountId(i), updatedAt: UNKNOWN_UPDATED_AT }));
    const report = fakeReport({}, { fail: (n) => n === 2 });
    await assert.rejects(report(accounts));
    assert.deepEqual(report.calls.map((c) => c.length), [90, 10]);
  });
});

describe('reporting cycle', () => {
  test('reports every record with its updatedAt; closed is erased, updated and unchanged are kept', async () => {
    const kvs = fakeKvs(records(3));
    const report = fakeReport({ [accountId(0)]: 'closed', [accountId(1)]: 'updated' });
    const { reporter, logger } = build({ kvs, report });

    const result = await reporter.startCycle();

    assert.equal(result.done, true);
    assert.deepEqual(report.calls, [
      [0, 1, 2].map((i) => ({ accountId: accountId(i), updatedAt: record(i).updatedAt })),
    ]);
    // Closed: the whole record is gone.
    assert.equal(kvs.data.has(preferencesKey(accountId(0))), false);
    // Updated and unchanged: untouched.
    assert.deepEqual(kvs.data.get(preferencesKey(accountId(1))), record(1));
    assert.deepEqual(kvs.data.get(preferencesKey(accountId(2))), record(2));
    // Only the closed account was deleted, and nothing outside our prefix.
    assert.deepEqual(kvs.calls.filter((c) => c[0] === 'delete'), [['delete', preferencesKey(accountId(0))]]);
    assert.ok(kvs.data.has(SETTINGS_KEY));
    assert.deepEqual(result.counts, {
      pages: 1,
      reported: 3,
      closed: 1,
      erased: 1,
      cleared: 0,
      clearSkipped: 0,
      updated: 1,
      skipped: 0,
      pagesSkipped: 0,
      deleteFailed: 0,
      staffPages: 1,
      alreadyReported: 0,
      staffErased: 0,
      ticketPages: 0,
      registered: 0,
      registerFailed: 0,
      ticketsErased: 0,
      ticketErrors: 0,
    });
    // The cycle is recorded, with no personal data in it.
    assert.deepEqual(kvs.data.get(CYCLE_KEY), { version: 1, startedAt: NOW.toISOString() });
    assert.match(logger.text(), /3 accounts reported, 1 closed, 1 erased/);
    assertNoPersonalData(logger);
  });

  test('pages of 90: each page is exactly one POST, and every record is reached', async () => {
    assert.equal(PAGE_SIZE, API_BATCH);
    const n = PAGE_SIZE * 2 + 37;
    const kvs = fakeKvs(records(n));
    // Every 50th account is closed, including ones on later pages.
    const statuses = {};
    for (let i = 0; i < n; i += 50) statuses[accountId(i)] = 'closed';
    const report = fakeReport(statuses);
    const { reporter } = build({ kvs, report });

    const result = await reporter.startCycle();

    assert.equal(result.counts.pages, 3);
    assert.deepEqual(report.calls.map((c) => c.length), [90, 90, 37]);
    const reported = reportedIds(report);
    assert.equal(reported.length, n);
    assert.equal(new Set(reported).size, n);
    assert.equal(result.counts.erased, Object.keys(statuses).length);
    for (const id of Object.keys(statuses)) assert.equal(kvs.data.has(preferencesKey(id)), false);
    assert.equal(preferenceKeys(kvs).length, n - Object.keys(statuses).length);
  });

  test('an empty store reports nothing and finishes', async () => {
    const kvs = fakeKvs({});
    const report = fakeReport();
    const { reporter } = build({ kvs, report });
    const result = await reporter.startCycle();
    assert.equal(result.done, true);
    assert.equal(report.calls.length, 0);
  });

  test('keys that are not a valid accountId ("unidentified", "unknown") are skipped, never reported or deleted', async () => {
    const kvs = fakeKvs({
      [`${KEY_PREFIX}unidentified`]: record(1),
      [`${KEY_PREFIX}unknown`]: record(2),
      [preferencesKey(accountId(1))]: record(1),
    });
    const report = fakeReport({ unidentified: 'closed', unknown: 'closed' });
    const { reporter } = build({ kvs, report });
    const result = await reporter.startCycle();
    assert.deepEqual(reportedIds(report), [accountId(1)]);
    assert.equal(result.counts.skipped, 2);
    assert.ok(kvs.data.has(`${KEY_PREFIX}unidentified`));
    assert.ok(kvs.data.has(`${KEY_PREFIX}unknown`));
  });

  test('answers for accounts we did not send, or with another status, delete nothing', async () => {
    const kvs = fakeKvs(records(2));
    const report = async () => [
      { accountId: accountId(99), status: 'closed' },
      { accountId: accountId(0), status: 'erased' },
      null,
    ];
    const { reporter } = build({ kvs, report });
    await reporter.startCycle();
    assert.equal(kvs.calls.filter((c) => c[0] === 'delete').length, 0);
  });

  test('a record without updatedAt is reported from the epoch, so a closure is still caught', async () => {
    const kvs = fakeKvs({ [preferencesKey(accountId(1))]: { version: 1, notes: NOTES } });
    const report = fakeReport();
    const { reporter } = build({ kvs, report });
    await reporter.startCycle();
    assert.deepEqual(report.calls[0], [{ accountId: accountId(1), updatedAt: UNKNOWN_UPDATED_AT }]);
  });
});

describe('settings and settings log accountIds', () => {
  const settings = { version: 1, preset: 'energy', revision: 3, updatedAt: '2026-10-20T10:00:00.000Z', updatedBy: 'admin-1' };
  const audit = [
    { at: '2026-10-01T10:00:00.000Z', by: 'admin-2', fields: ['preset'], changes: [] },
    { at: '2026-10-05T10:00:00.000Z', by: 'admin-1', fields: ['preset'], changes: [] },
    { at: '2026-10-06T10:00:00.000Z', by: 'unknown', fields: ['preset'], changes: [] },
  ];

  test('are reported in the same cycle; a closed one is set to null in both keys, the rest kept', async () => {
    const kvs = fakeKvs(records(2, { settings, audit }));
    const report = fakeReport({ 'admin-1': 'closed', [accountId(0)]: 'closed' });
    const { reporter, logger } = build({ kvs, report });

    const result = await reporter.startCycle();

    assert.equal(result.done, true);
    // First the settings call, then the preferences page.
    assert.deepEqual(report.calls[0], [
      { accountId: 'admin-1', updatedAt: '2026-10-20T10:00:00.000Z' },
      { accountId: 'admin-2', updatedAt: '2026-10-01T10:00:00.000Z' },
    ]);
    assert.deepEqual(report.calls[1].map((a) => a.accountId), [accountId(0), accountId(1)]);
    assert.ok(!reportedIds(report).includes('unknown'));
    // admin-1 is gone from both keys; everything else is as it was.
    assert.deepEqual(kvs.data.get(SETTINGS_KEY), { ...settings, updatedBy: null });
    assert.deepEqual(kvs.data.get(AUDIT_KEY), [audit[0], { ...audit[1], by: null }, audit[2]]);
    assert.ok(kvs.calls.some((c) => c[0] === 'transact'));
    assert.equal(result.counts.cleared, 1);
    assert.equal(result.counts.erased, 1);
    assert.equal(result.counts.reported, 4);
    assertNoPersonalData(logger);
  });

  test('an admin save between our read and the write is kept: the clear is skipped and done next cycle', async () => {
    const stored = { ...DEFAULT_SETTINGS, revision: 3, updatedAt: '2026-10-20T10:00:00.000Z', updatedBy: 'admin-1' };
    const log = [{ at: '2026-10-20T10:00:00.000Z', by: 'admin-1', fields: ['preset'], changes: [] }];
    let reads = 0;
    let saved = null;
    // Admin 3 saves right after the reporter has read the log to build the
    // cleared copy (its 2nd read of the log), before it writes.
    const kvs = fakeKvs(records(1, { settings: stored, audit: log }), {
      onGet: async (key) => {
        if (key !== AUDIT_KEY || saved) return;
        reads += 1;
        if (reads === 2) {
          saved = await saveSettings({
            kvs,
            logger: fakeLogger(),
            input: { ...DEFAULT_SETTINGS, aiCheck: false },
            revision: 3,
            accountId: 'admin-3',
            now: () => new Date('2026-11-01T09:30:01.000Z'),
          });
        }
      },
    });
    const report = fakeReport({ 'admin-1': 'closed' });
    const { reporter, logger } = build({ kvs, report });

    const result = await reporter.startCycle();

    assert.equal(saved.ok, true);
    // The admin's save and its log entry survive; admin-1 is not cleared yet.
    const settings = kvs.data.get(SETTINGS_KEY);
    assert.equal(settings.revision, 4);
    assert.equal(settings.aiCheck, false);
    assert.equal(settings.updatedBy, 'admin-3');
    assert.deepEqual(kvs.data.get(AUDIT_KEY).map((e) => e.by), ['admin-1', 'admin-3']);
    assert.equal(result.counts.clearSkipped, 1);
    assert.equal(result.counts.cleared, 0);
    assert.match(logger.text(), /1 settings clears skipped/);
    assertNoPersonalData(logger);

    // Next cycle: admin-1 is still closed and is cleared; admin-3's save stays.
    const later = new Date(NOW.getTime() + 7 * DAY);
    const next = await build({ kvs, report, now: () => later }).reporter.startCycle();
    assert.equal(next.counts.cleared, 1);
    assert.equal(kvs.data.get(SETTINGS_KEY).aiCheck, false);
    assert.equal(kvs.data.get(SETTINGS_KEY).updatedBy, 'admin-3');
    assert.deepEqual(kvs.data.get(AUDIT_KEY).map((e) => e.by), [null, 'admin-3']);
  });

  test('a failed settings report changes nothing there and the preferences are still reported', async () => {
    const kvs = fakeKvs(records(2, { settings, audit }));
    const report = fakeReport({ 'admin-1': 'closed' }, { fail: (n) => (n === 1 ? 400 : false) });
    const { reporter, logger } = build({ kvs, report });
    const result = await reporter.startCycle();
    assert.equal(result.done, true);
    assert.deepEqual(kvs.data.get(SETTINGS_KEY), settings);
    assert.equal(result.counts.pagesSkipped, 1);
    assert.equal(result.counts.reported, 2);
    assert.match(logger.text(), /HTTP 400/);
    assertNoPersonalData(logger);
  });
});

describe('cycle period', () => {
  test('does nothing if the last cycle started less than 7 days ago (duplicate run, redeploy)', async () => {
    const marker = { version: 1, startedAt: new Date(NOW - 6 * DAY).toISOString() };
    const kvs = fakeKvs({ ...records(2), [CYCLE_KEY]: marker });
    const report = fakeReport();
    const { reporter } = build({ kvs, report });
    assert.deepEqual(await reporter.startCycle(), { skipped: true });
    assert.equal(report.calls.length, 0);
    assert.deepEqual(kvs.data.get(CYCLE_KEY), marker);
    // Nothing is written on a day with no cycle due.
    assert.equal(kvs.calls.filter((c) => c[0] === 'set').length, 0);
  });

  test('a second run on the same day after a cycle does nothing', async () => {
    const kvs = fakeKvs(records(2));
    const report = fakeReport();
    const { reporter } = build({ kvs, report });
    await reporter.startCycle();
    assert.deepEqual(await reporter.startCycle(), { skipped: true });
    assert.equal(report.calls.length, 1);
  });

  test('two concurrent runs: the atomic claim lets only one report', async () => {
    const previous = { version: 1, startedAt: new Date(NOW - 8 * DAY).toISOString() };
    // `slow` makes both runs read the old marker before either writes.
    const kvs = fakeKvs({ ...records(5), [CYCLE_KEY]: previous }, { slow: true });
    const report = fakeReport();
    const logger = fakeLogger();
    const a = build({ kvs, report, logger }).reporter;
    const b = build({ kvs, report, logger }).reporter;

    const results = await Promise.all([a.startCycle(), b.startCycle()]);

    // Both saw a due marker on the first read; only one won the swap.
    assert.equal(kvs.calls.filter((c) => c[0] === 'get' && c[1] === CYCLE_KEY).length, 2);
    assert.equal(results.filter((r) => r.skipped).length, 1);
    assert.equal(results.filter((r) => r.done).length, 1);
    const reported = reportedIds(report);
    assert.equal(reported.length, 5);
    assert.equal(new Set(reported).size, 5);
    assert.deepEqual(kvs.data.get(CYCLE_KEY), { version: 1, startedAt: NOW.toISOString() });
    assertNoPersonalData(logger);
  });

  test('a new cycle starts 7 days later', async () => {
    const kvs = fakeKvs({ ...records(2), [CYCLE_KEY]: { version: 1, startedAt: new Date(NOW - 7 * DAY).toISOString() } });
    const report = fakeReport();
    const { reporter } = build({ kvs, report });
    const result = await reporter.startCycle();
    assert.equal(result.done, true);
    assert.equal(report.calls.length, 1);
    assert.equal(kvs.data.get(CYCLE_KEY).startedAt, NOW.toISOString());
  });

  test('a failed read of the marker skips the run and logs only the error name', async () => {
    const kvs = fakeKvs(records(1));
    kvs.get = async () => {
      throw Object.assign(new Error(`boom ${accountId(1)}`), { name: 'KvsError' });
    };
    const report = fakeReport();
    const { reporter, logger } = build({ kvs, report });
    assert.deepEqual(await reporter.startCycle(), { skipped: true });
    assert.equal(report.calls.length, 0);
    assert.match(logger.text(), /KvsError/);
    assertNoPersonalData(logger);
  });
});

describe('failures', () => {
  test('a 400 on the only page deletes nothing, logs no personal data and lets tomorrow try again', async () => {
    const previous = { version: 1, startedAt: new Date(NOW - 8 * DAY).toISOString() };
    const kvs = fakeKvs({ ...records(3), [CYCLE_KEY]: previous });
    const report = fakeReport({ [accountId(0)]: 'closed' }, { fail: () => 400 });
    const { reporter, logger, enqueued } = build({ kvs, report });

    const result = await reporter.startCycle();

    assert.equal(result.done, true);
    assert.equal(result.counts.pagesSkipped, 1);
    assert.equal(enqueued.length, 0);
    assert.equal(kvs.calls.filter((c) => c[0] === 'delete').length, 0);
    assert.equal(preferenceKeys(kvs).length, 3);
    // Nothing reached Atlassian: the old marker is back.
    assert.deepEqual(kvs.data.get(CYCLE_KEY), previous);
    assert.match(logger.text(), /HTTP 400/);
    assert.match(logger.text(), /1 pages skipped/);
    assertNoPersonalData(logger);
  });

  test('a failed first report with no earlier cycle removes the marker', async () => {
    const kvs = fakeKvs(records(1));
    const report = fakeReport({}, { fail: () => 400 });
    const { reporter } = build({ kvs, report });
    await reporter.startCycle();
    assert.equal(kvs.data.has(CYCLE_KEY), false);
  });

  test('a page that always fails with 400 is skipped; every other record is reached and erased, every cycle', async () => {
    // 250 records: pages of 90, 90 and 70. The page holding record 150 (the
    // second) always gets a 400. Closed accounts sit on pages 1 and 3.
    const n = 250;
    const kvs = fakeKvs(records(n));
    const closed = [accountId(10), accountId(200), accountId(249)];
    const statuses = Object.fromEntries(closed.map((id) => [id, 'closed']));
    const report = fakeReport(statuses, {
      fail: (_, batch) => (batch.some((a) => a.accountId === accountId(150)) ? 400 : false),
    });
    const failing = new Set(Array.from({ length: PAGE_SIZE }, (_, i) => accountId(PAGE_SIZE + i)));
    const logger = fakeLogger();

    for (let week = 0; week < 4; week += 1) {
      report.calls.length = 0;
      const enqueued = [];
      const at = new Date(NOW.getTime() + week * 7 * DAY);
      const { reporter } = build({ kvs, report, logger, enqueued, now: () => at });
      const stored = preferenceKeys(kvs).map(accountIdFromKey);
      const result = await reporter.startCycle();
      assert.equal(result.done, true, `week ${week}`);
      assert.equal(enqueued.length, 0);
      assert.equal(result.counts.pagesSkipped, 1);
      assert.equal(result.counts.pages, 3);
      // One POST failed; every other stored account was reported this
      // cycle, including all of those after the failing page.
      const failedPosts = report.calls.filter((c) => c.some((a) => a.accountId === accountId(150)));
      assert.equal(failedPosts.length, 1);
      const failedIds = new Set(failedPosts[0].map((a) => a.accountId));
      const succeeded = report.calls.filter((c) => c !== failedPosts[0]).flat().map((a) => a.accountId);
      assert.deepEqual(succeeded.sort(), stored.filter((id) => !failedIds.has(id)).sort(), `week ${week}`);
      assert.ok(succeeded.includes([...stored].sort().at(-1)), `week ${week}: the last record was reached`);
    }
    // The closed accounts after the failing page were erased in the first cycle.
    for (const id of closed) assert.equal(kvs.data.has(preferencesKey(id)), false);
    // The failing page deleted nothing.
    for (const id of failing) assert.equal(kvs.data.has(preferencesKey(id)), true);
    assert.match(logger.text(), /1 pages skipped/);
    assertNoPersonalData(logger);
  });

  test('a 429 hands the page to the queue with Retry-After, and the retry carries on to the end', async () => {
    const kvs = fakeKvs(records(PAGE_SIZE + 5));
    const statuses = { [accountId(1)]: 'closed', [accountId(PAGE_SIZE + 1)]: 'closed' };
    const report = fakeReport(statuses, { fail: (n) => (n === 1 ? httpError(429, '42') : false) });
    const { reporter, enqueued, logger } = build({ kvs, report });

    const first = await reporter.startCycle();
    assert.equal(first.done, false);
    assert.equal(first.failed, false);
    // Not rolled back: the cycle continues in the queue.
    assert.equal(kvs.data.get(CYCLE_KEY).startedAt, NOW.toISOString());
    assert.deepEqual(enqueued, [
      {
        body: { cursor: null, cycle: NOW.toISOString(), attempt: 1, reported: 0, previousMarker: null },
        delayInSeconds: 42,
      },
    ]);
    assert.equal(kvs.calls.filter((c) => c[0] === 'delete').length, 0);

    const last = await drain(reporter, enqueued);
    assert.equal(last.done, true);
    // Page 1 was reported once (after the 429), page 2 once.
    assert.equal(reportedIds(report).length, PAGE_SIZE * 2 + 5);
    assert.equal(new Set(reportedIds(report)).size, PAGE_SIZE + 5);
    for (const id of Object.keys(statuses)) assert.equal(kvs.data.has(preferencesKey(id)), false);
    assert.match(logger.text(), /HTTP 429; retry 1 of 3 in 42 s/);
    assertNoPersonalData(logger);
  });

  test('a page that keeps failing with 503 is retried MAX_RETRIES times, then skipped; later pages still go', async () => {
    const n = PAGE_SIZE * 2 + 10;
    const kvs = fakeKvs(records(n));
    const statuses = { [accountId(PAGE_SIZE * 2 + 3)]: 'closed' };
    // The second page (it holds account PAGE_SIZE) always gets a 503.
    const report = fakeReport(statuses, {
      fail: (_, batch) => batch.some((a) => a.accountId === accountId(PAGE_SIZE)),
    });
    const { reporter, enqueued, logger } = build({ kvs, report });

    await reporter.startCycle();
    const delays = [];
    let last = null;
    while (enqueued.length > 0) {
      const event = enqueued.shift();
      delays.push(event.delayInSeconds);
      last = await reporter.continueCycle(event.body);
    }

    assert.equal(last.done, true);
    assert.deepEqual(delays, [60, 120, 240]);
    const failingPosts = report.calls.filter((c) => c.some((a) => a.accountId === accountId(PAGE_SIZE)));
    assert.equal(failingPosts.length, MAX_RETRIES + 1);
    // The third page was reached, and its closed account erased.
    assert.ok(reportedIds(report).includes(accountId(n - 1)));
    assert.equal(kvs.data.has(preferencesKey(accountId(PAGE_SIZE * 2 + 3))), false);
    assert.equal(last.counts.pagesSkipped, 1);
    assert.match(logger.text(), /page skipped, nothing on it deleted/);
    assertNoPersonalData(logger);
  });

  test('every retry fails and nothing was reported: the consumer puts the old marker back, and the next day tries again', async () => {
    const previous = { version: 1, startedAt: new Date(NOW - 8 * DAY).toISOString() };
    const kvs = fakeKvs({ ...records(3), [CYCLE_KEY]: previous });
    const report = fakeReport({}, { fail: () => true });
    const { reporter, enqueued, logger } = build({ kvs, report });

    const first = await reporter.startCycle();
    assert.equal(first.done, false);
    // Not rolled back yet: the retries are in the queue.
    assert.equal(kvs.data.get(CYCLE_KEY).startedAt, NOW.toISOString());
    assert.deepEqual(enqueued[0].body.previousMarker, previous);

    const last = await drain(reporter, enqueued);
    assert.equal(report.calls.length, MAX_RETRIES + 1);
    assert.equal(last.done, true);
    assert.equal(last.counts.pagesSkipped, 1);
    assert.equal(last.rolledBack, true);
    assert.deepEqual(kvs.data.get(CYCLE_KEY), previous);
    assert.equal(kvs.calls.filter((c) => c[0] === 'delete').length, 0);

    // The next daily run starts a new cycle instead of waiting a week.
    const tomorrow = new Date(NOW.getTime() + DAY);
    const working = fakeReport();
    const next = await build({ kvs, report: working, now: () => tomorrow }).reporter.startCycle();
    assert.equal(next.done, true);
    assert.equal(working.calls.length, 1);
    assert.equal(kvs.data.get(CYCLE_KEY).startedAt, tomorrow.toISOString());
    assertNoPersonalData(logger);
  });

  test('every retry fails with no earlier cycle: the marker is removed', async () => {
    const kvs = fakeKvs(records(1));
    const report = fakeReport({}, { fail: () => true });
    const { reporter, enqueued } = build({ kvs, report });
    await reporter.startCycle();
    await drain(reporter, enqueued);
    assert.equal(kvs.data.has(CYCLE_KEY), false);
  });

  test('retries run out on a later page after earlier pages were reported: the cycle stands', async () => {
    const kvs = fakeKvs(records(PAGE_SIZE + 3));
    const report = fakeReport({}, { fail: (_, batch) => batch.some((a) => a.accountId === accountId(PAGE_SIZE)) });
    const { reporter, enqueued } = build({ kvs, report });
    await reporter.startCycle();
    assert.equal(enqueued[0].body.reported, PAGE_SIZE);
    const last = await drain(reporter, enqueued);
    assert.equal(last.rolledBack, undefined);
    assert.equal(kvs.data.get(CYCLE_KEY).startedAt, NOW.toISOString());
  });

  test('a failed KVS query deletes nothing and logs only the error name', async () => {
    const kvs = fakeKvs(records(2), { failQuery: () => true });
    const report = fakeReport();
    const { reporter, logger } = build({ kvs, report });
    const result = await reporter.startCycle();
    assert.equal(result.failed, true);
    assert.equal(report.calls.length, 0);
    assert.match(logger.text(), /KvsQueryError/);
    assertNoPersonalData(logger);
  });

  test('a failed delete is counted, the other closed records are still erased', async () => {
    const kvs = fakeKvs(records(3), { failDelete: (key) => key === preferencesKey(accountId(1)) });
    const report = fakeReport({ [accountId(0)]: 'closed', [accountId(1)]: 'closed', [accountId(2)]: 'closed' });
    const { reporter, logger } = build({ kvs, report });
    const result = await reporter.startCycle();
    assert.equal(result.done, true);
    assert.equal(result.counts.erased, 2);
    assert.equal(result.counts.deleteFailed, 1);
    assert.equal(kvs.data.has(preferencesKey(accountId(0))), false);
    assert.equal(kvs.data.has(preferencesKey(accountId(1))), true);
    assert.equal(kvs.data.has(preferencesKey(accountId(2))), false);
    assert.match(logger.text(), /KvsError/);
    assertNoPersonalData(logger);
  });
});

describe('time limit and queue', () => {
  // A clock that moves on by `step` ms each time it is read.
  const ticking = (step) => {
    let t = 0;
    return () => (t += step);
  };

  test('out of time, the cursor goes onto the queue and the consumer carries on to the end', async () => {
    const n = PAGE_SIZE * 3 + 1;
    const kvs = fakeKvs(records(n));
    const statuses = { [accountId(5)]: 'closed', [accountId(PAGE_SIZE * 3)]: 'closed' };
    const report = fakeReport(statuses);
    // Each page "takes" longer than the budget, so every invocation does one page.
    const { reporter, enqueued, logger } = build({ kvs, report, clock: ticking(1000), timeBudgetMs: 500 });

    const result = await reporter.startCycle();
    assert.equal(result.done, false);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].body.cycle, NOW.toISOString());
    assert.equal(typeof enqueued[0].body.cursor, 'string');
    assert.equal(enqueued[0].body.attempt, 0);

    const bodies = [];
    let last = null;
    while (enqueued.length > 0) {
      const { body } = enqueued.shift();
      bodies.push(body);
      last = await reporter.continueCycle(body);
    }
    assert.equal(last.done, true);
    const reported = reportedIds(report);
    assert.equal(reported.length, n);
    assert.equal(new Set(reported).size, n);
    for (const id of Object.keys(statuses)) assert.equal(kvs.data.has(preferencesKey(id)), false);
    // The queue body has a cursor, times and counts, never an accountId. The
    // preferences events look as they did before #62; the last one starts
    // the staff register phase (issue #62).
    assert.ok(bodies.slice(0, 3).every((body) => Object.keys(body).sort().join() === 'attempt,cursor,cycle,previousMarker,reported'));
    assert.deepEqual(bodies[3], { cursor: null, attempt: 0, cycle: NOW.toISOString(), reported: n, previousMarker: null, phase: 'staff' });
    // `reported` is the running total of the cycle so far.
    assert.deepEqual(bodies.map((body) => body.reported), [PAGE_SIZE, PAGE_SIZE * 2, PAGE_SIZE * 3, n]);
    assertNoPersonalData(logger);
  });

  test('a stale or redelivered event from an earlier cycle is dropped', async () => {
    const n = PAGE_SIZE + 1;
    const kvs = fakeKvs(records(n));
    const report = fakeReport();
    const { reporter, enqueued, logger } = build({ kvs, report, clock: ticking(1000), timeBudgetMs: 500 });
    await reporter.startCycle();
    const [event] = enqueued;
    // A later cycle has started since.
    kvs.data.set(CYCLE_KEY, { version: 1, startedAt: new Date(NOW.getTime() + 7 * DAY).toISOString() });
    const before = report.calls.length;
    const result = await reporter.continueCycle(event.body);
    assert.equal(result.stale, true);
    assert.equal(report.calls.length, before);
    assert.match(logger.text(), /earlier report cycle; dropped/);
  });

  test("a duplicate run at a different time briefly writing its own marker does not make the winner's events stale", async () => {
    const old = { version: 1, startedAt: new Date(NOW - 8 * DAY).toISOString() };
    const kvs = fakeKvs({ ...records(PAGE_SIZE * 2 + 1), [CYCLE_KEY]: old });
    const report = fakeReport();
    // Run A at NOW claims the cycle and hands its cursor to the queue.
    const a = build({ kvs, report, clock: ticking(1000), timeBudgetMs: 500 });
    await a.reporter.startCycle();
    assert.equal(a.enqueued.length, 1);

    // Run B, 30 seconds later, had read the old marker before A's claim. Its
    // swap writes B's marker; its restore of A's marker then fails.
    const later = new Date(NOW.getTime() + 30 * 1000);
    let cycleReads = 0;
    let cycleSets = 0;
    const kvsB = {
      ...kvs,
      get: async (key) => (key === CYCLE_KEY && (cycleReads += 1) === 1 ? structuredClone(old) : kvs.get(key)),
      set: async (key, value, options) => {
        if (key === CYCLE_KEY && (cycleSets += 1) === 2) throw Object.assign(new Error('x'), { name: 'KvsError' });
        return kvs.set(key, value, options);
      },
    };
    const b = build({ kvs: kvsB, report, now: () => later });
    assert.deepEqual(await b.reporter.startCycle(), { skipped: true });
    assert.equal(kvs.data.get(CYCLE_KEY).startedAt, later.toISOString());

    // A's events are still delivered and the cycle reaches the end.
    const last = await drain(a.reporter, a.enqueued);
    assert.equal(last.done, true);
    assert.equal(last.stale, undefined);
    assert.equal(new Set(reportedIds(report)).size, PAGE_SIZE * 2 + 1);
  });

  test('an event is stale only if the marker is gone or more than an hour away from its cycle', async () => {
    const kvs = fakeKvs(records(PAGE_SIZE + 1));
    const report = fakeReport();
    const { reporter, enqueued } = build({ kvs, report, clock: ticking(1000), timeBudgetMs: 500 });
    await reporter.startCycle();
    const { body } = enqueued.shift();
    const at = (ms) => ({ version: 1, startedAt: new Date(NOW.getTime() + ms).toISOString() });
    const cases = [
      [at(59 * 60 * 1000), false],
      [at(-59 * 60 * 1000), false],
      [at(61 * 60 * 1000), true],
      [at(7 * DAY), true],
      [at(-8 * DAY), true],
      [undefined, true],
    ];
    for (const [marker, stale] of cases) {
      if (marker) kvs.data.set(CYCLE_KEY, marker);
      else kvs.data.delete(CYCLE_KEY);
      const before = report.calls.length;
      const result = await reporter.continueCycle(body);
      assert.equal(result.stale === true, stale, JSON.stringify(marker));
      assert.equal(report.calls.length > before, !stale);
      enqueued.length = 0;
    }
  });

  test('a consumer event without a cursor or cycle does nothing', async () => {
    const kvs = fakeKvs(records(2));
    const report = fakeReport();
    const { reporter } = build({ kvs, report });
    for (const body of [{}, { cycle: NOW.toISOString() }, { cursor: 'abc' }, undefined]) {
      const result = await reporter.continueCycle(body);
      assert.equal(result.done, true);
    }
    assert.equal(report.calls.length, 0);
    assert.equal(kvs.calls.length, 0);
  });

  test('a failed push onto the queue ends the cycle without throwing', async () => {
    const kvs = fakeKvs(records(PAGE_SIZE + 1));
    const report = fakeReport();
    const { reporter, logger } = build({
      kvs,
      report,
      clock: ticking(1000),
      timeBudgetMs: 500,
      enqueue: async () => {
        throw Object.assign(new Error('nope'), { name: 'InvalidQueueNameError' });
      },
    });
    const result = await reporter.startCycle();
    assert.equal(result.failed, true);
    assert.match(logger.text(), /InvalidQueueNameError/);
  });

  test('the Forge wiring passes delayInSeconds to Queue.push', () => {
    const source = readFileSync(new URL('../src/privacyTrigger.js', import.meta.url), 'utf8');
    assert.match(source, /push\(delayInSeconds > 0 \? \{ body, delayInSeconds \} : \{ body \}\)/);
  });
});

describe('manifest and wiring', () => {
  const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  const fn = (key) => manifest.modules.function.find((f) => f.key === key);

  test('a daily scheduled trigger and a queue consumer, each on its own function', () => {
    const [trigger] = manifest.modules.scheduledTrigger;
    assert.equal(trigger.interval, 'day');
    assert.equal(fn(trigger.function).handler, 'index.privacyReportHandler');
    const consumer = manifest.modules.consumer.find((c) => c.key === 'caresignal-privacy-continue');
    assert.equal(consumer.queue, 'caresignal-privacy');
    assert.equal(fn(consumer.function).handler, 'index.privacyContinueHandler');
  });

  test('the queue key in the code matches the manifest', () => {
    const source = readFileSync(new URL('../src/privacyTrigger.js', import.meta.url), 'utf8');
    assert.match(source, new RegExp(`PRIVACY_QUEUE_KEY = '${manifest.modules.consumer.find((c) => c.key === 'caresignal-privacy-continue').queue}'`));
    const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    assert.match(index, /privacyReportHandler, privacyContinueHandler/);
  });

  test('report:personal-data is the only new scope, with no egress and no remote', () => {
    assert.deepEqual(manifest.permissions.scopes, [
      'read:jira-work',
      'write:jira-work',
      'write:servicedesk-request',
      'storage:app',
      'report:personal-data',
    ]);
    assert.equal(manifest.permissions.external, undefined);
    assert.equal(manifest.remotes, undefined);
  });
});
