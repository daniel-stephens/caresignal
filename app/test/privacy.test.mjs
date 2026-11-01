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
  UNKNOWN_UPDATED_AT,
  accountIdFromKey,
  updatedAtOf,
  cycleIsDue,
  createPrivacyReporter,
} from '../src/privacy/reporter.js';
import { KEY_PREFIX, preferencesKey } from '../src/shared/preferences.js';

const NOW = new Date('2026-11-01T09:30:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const NOTES = 'I have just come out of hospital and my son Sam helps me';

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

// A fake Forge KVS: a Map with get, set, delete and a query builder that
// pages in key order with an opaque cursor, like the real one. Deleting a
// key while paging does not move the cursor (it points at the last key seen).
const fakeKvs = (initial = {}, { failDelete = () => false, failQuery = () => false } = {}) => {
  const data = new Map(Object.entries(initial));
  const calls = [];
  const kvs = {
    data,
    calls,
    get: async (key) => {
      calls.push(['get', key]);
      return data.has(key) ? structuredClone(data.get(key)) : undefined;
    },
    set: async (key, value) => {
      calls.push(['set', key]);
      data.set(key, structuredClone(value));
    },
    delete: async (key) => {
      calls.push(['delete', key]);
      if (failDelete(key)) {
        const error = new Error(`could not delete ${key}`);
        error.name = 'KvsError';
        throw error;
      }
      data.delete(key);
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

// n preference records, plus the settings keys, which the scan must ignore.
const records = (n) => {
  const initial = { 'caresignal-settings': { version: 1 }, 'caresignal-settings-audit': [] };
  for (let i = 0; i < n; i += 1) initial[preferencesKey(accountId(i))] = record(i);
  return initial;
};

// A fake privacy.reportPersonalData: answers from a map accountId -> status.
const fakeReport = (statuses = {}, { fail = () => false } = {}) => {
  const calls = [];
  const report = async (accounts) => {
    calls.push(structuredClone(accounts));
    if (fail(calls.length)) {
      // Like the real helper: it rejects with the HTTP Response.
      throw { status: 503, statusText: 'Service Unavailable', url: '/app/report-accounts' };
    }
    return accounts.filter((a) => statuses[a.accountId]).map((a) => ({ accountId: a.accountId, status: statuses[a.accountId] }));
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
  assert.doesNotMatch(text, new RegExp(KEY_PREFIX));
  assert.doesNotMatch(text, /hospital|Sam|my son/);
};

const build = ({ kvs, report, logger = fakeLogger(), enqueued = [], clock, timeBudgetMs, enqueue } = {}) => ({
  logger,
  enqueued,
  reporter: createPrivacyReporter({
    kvs,
    beginsWith,
    reportPersonalData: report,
    enqueue: enqueue || (async (body) => enqueued.push(body)),
    now: () => NOW,
    ...(clock ? { clock } : {}),
    ...(timeBudgetMs !== undefined ? { timeBudgetMs } : {}),
    logger,
  }),
});

describe('helpers', () => {
  test('accountIdFromKey reads our keys only', () => {
    assert.equal(accountIdFromKey(preferencesKey(accountId(1))), accountId(1));
    assert.equal(accountIdFromKey('caresignal-settings'), null);
    assert.equal(accountIdFromKey(`${KEY_PREFIX}unidentified`), null);
    assert.equal(accountIdFromKey(`${KEY_PREFIX}bad id!`), null);
    assert.equal(accountIdFromKey(`${KEY_PREFIX}`), null);
    assert.equal(accountIdFromKey(undefined), null);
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

  test('createPrivacyReporter checks its dependencies', () => {
    assert.throws(() => createPrivacyReporter({}), TypeError);
    assert.throws(() => createPrivacyReporter({ kvs: fakeKvs(), beginsWith, reportPersonalData: fakeReport() }), TypeError);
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
    assert.ok(kvs.data.has('caresignal-settings'));
    assert.deepEqual(result.counts, { pages: 1, reported: 3, closed: 1, erased: 1, updated: 1, skipped: 0, deleteFailed: 0 });
    // The cycle is recorded, with no personal data in it.
    assert.deepEqual(kvs.data.get(CYCLE_KEY), { version: 1, startedAt: NOW.toISOString() });
    assert.match(logger.text(), /3 accounts reported, 1 closed, 1 erased, 1 updated/);
    assertNoPersonalData(logger);
  });

  test('pagination reaches every record, with pages of PAGE_SIZE', async () => {
    const n = PAGE_SIZE * 2 + 37;
    const kvs = fakeKvs(records(n));
    // Every 50th account is closed, including ones on later pages.
    const statuses = {};
    for (let i = 0; i < n; i += 50) statuses[accountId(i)] = 'closed';
    const report = fakeReport(statuses);
    const { reporter } = build({ kvs, report });

    const result = await reporter.startCycle();

    const reported = report.calls.flat().map((a) => a.accountId);
    assert.equal(report.calls.length, 3);
    assert.ok(report.calls.every((c) => c.length <= PAGE_SIZE));
    assert.equal(reported.length, n);
    assert.equal(new Set(reported).size, n);
    assert.equal(result.counts.erased, Object.keys(statuses).length);
    for (const id of Object.keys(statuses)) assert.equal(kvs.data.has(preferencesKey(id)), false);
    assert.equal([...kvs.data.keys()].filter((k) => k.startsWith(KEY_PREFIX)).length, n - Object.keys(statuses).length);
  });

  test('an empty store reports nothing and finishes', async () => {
    const kvs = fakeKvs({});
    const report = fakeReport();
    const { reporter } = build({ kvs, report });
    const result = await reporter.startCycle();
    assert.equal(result.done, true);
    assert.equal(report.calls.length, 0);
  });

  test('keys that are not a valid accountId are skipped, never reported or deleted', async () => {
    const kvs = fakeKvs({ [`${KEY_PREFIX}unidentified`]: record(1), [preferencesKey(accountId(1))]: record(1) });
    const report = fakeReport({ unidentified: 'closed' });
    const { reporter } = build({ kvs, report });
    const result = await reporter.startCycle();
    assert.deepEqual(report.calls[0].map((a) => a.accountId), [accountId(1)]);
    assert.equal(result.counts.skipped, 1);
    assert.ok(kvs.data.has(`${KEY_PREFIX}unidentified`));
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

describe('cycle period', () => {
  test('does nothing if the last cycle started less than 7 days ago (duplicate run, redeploy)', async () => {
    const marker = { version: 1, startedAt: new Date(NOW - 6 * DAY).toISOString() };
    const kvs = fakeKvs({ ...records(2), [CYCLE_KEY]: marker });
    const report = fakeReport();
    const { reporter } = build({ kvs, report });
    assert.deepEqual(await reporter.startCycle(), { skipped: true });
    assert.equal(report.calls.length, 0);
    assert.deepEqual(kvs.data.get(CYCLE_KEY), marker);
  });

  test('a second run on the same day after a cycle does nothing', async () => {
    const kvs = fakeKvs(records(2));
    const report = fakeReport();
    const { reporter } = build({ kvs, report });
    await reporter.startCycle();
    assert.deepEqual(await reporter.startCycle(), { skipped: true });
    assert.equal(report.calls.length, 1);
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
  test('a failed report deletes nothing, logs no personal data and lets tomorrow try again', async () => {
    const previous = { version: 1, startedAt: new Date(NOW - 8 * DAY).toISOString() };
    const kvs = fakeKvs({ ...records(3), [CYCLE_KEY]: previous });
    const report = fakeReport({ [accountId(0)]: 'closed' }, { fail: () => true });
    const { reporter, logger } = build({ kvs, report });

    const result = await reporter.startCycle();

    assert.equal(result.failed, true);
    assert.equal(kvs.calls.filter((c) => c[0] === 'delete').length, 0);
    assert.equal([...kvs.data.keys()].filter((k) => k.startsWith(KEY_PREFIX)).length, 3);
    // Nothing reached Atlassian: the old marker is back.
    assert.deepEqual(kvs.data.get(CYCLE_KEY), previous);
    assert.match(logger.text(), /HTTP 503/);
    assertNoPersonalData(logger);
  });

  test('a failed first report with no earlier cycle removes the marker', async () => {
    const kvs = fakeKvs(records(1));
    const report = fakeReport({}, { fail: () => true });
    const { reporter } = build({ kvs, report });
    await reporter.startCycle();
    assert.equal(kvs.data.has(CYCLE_KEY), false);
  });

  test('a report that fails on a later page keeps the earlier erasures and the cycle', async () => {
    const kvs = fakeKvs(records(PAGE_SIZE + 5));
    const report = fakeReport({ [accountId(0)]: 'closed', [accountId(PAGE_SIZE + 1)]: 'closed' }, { fail: (n) => n === 2 });
    const { reporter, logger } = build({ kvs, report });
    const result = await reporter.startCycle();
    assert.equal(result.failed, true);
    assert.equal(kvs.data.has(preferencesKey(accountId(0))), false);
    // The failed page deleted nothing.
    assert.equal(kvs.data.has(preferencesKey(accountId(PAGE_SIZE + 1))), true);
    // Something was reported this cycle, so the cycle stands.
    assert.equal(kvs.data.get(CYCLE_KEY).startedAt, NOW.toISOString());
    assertNoPersonalData(logger);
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

describe('time limit', () => {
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

    let result = await reporter.startCycle();
    assert.equal(result.done, false);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].cycle, NOW.toISOString());
    assert.equal(typeof enqueued[0].cursor, 'string');

    // Deliver the queued events the way the Forge consumer would.
    let guard = 0;
    while (!result.done && guard < 10) {
      guard += 1;
      result = await reporter.continueCycle(enqueued[enqueued.length - 1]);
    }
    assert.equal(result.done, true);
    const reported = report.calls.flat().map((a) => a.accountId);
    assert.equal(reported.length, n);
    assert.equal(new Set(reported).size, n);
    for (const id of Object.keys(statuses)) assert.equal(kvs.data.has(preferencesKey(id)), false);
    // The queue body has a cursor and a time, never an accountId.
    assert.ok(enqueued.every((body) => Object.keys(body).sort().join() === 'cursor,cycle'));
    assertNoPersonalData(logger);
  });

  test('a consumer event without a cursor does nothing', async () => {
    const kvs = fakeKvs(records(2));
    const report = fakeReport();
    const { reporter } = build({ kvs, report });
    const result = await reporter.continueCycle({});
    assert.equal(result.done, true);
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
});

describe('manifest and wiring', () => {
  const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  const fn = (key) => manifest.modules.function.find((f) => f.key === key);

  test('a daily scheduled trigger and a queue consumer, each on its own function', () => {
    const [trigger] = manifest.modules.scheduledTrigger;
    assert.equal(trigger.interval, 'day');
    assert.equal(fn(trigger.function).handler, 'index.privacyReportHandler');
    const [consumer] = manifest.modules.consumer;
    assert.equal(consumer.queue, 'caresignal-privacy');
    assert.equal(fn(consumer.function).handler, 'index.privacyContinueHandler');
  });

  test('the queue key in the code matches the manifest', () => {
    const source = readFileSync(new URL('../src/privacyTrigger.js', import.meta.url), 'utf8');
    assert.match(source, new RegExp(`PRIVACY_QUEUE_KEY = '${manifest.modules.consumer[0].queue}'`));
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
