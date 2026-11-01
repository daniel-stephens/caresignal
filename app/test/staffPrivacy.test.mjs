// Tests for issue #62: staff accountIds in decisions, the audit log and the
// saved reports are reported to Atlassian and erased when the account is
// closed. Covers src/privacy/staff.js, src/privacy/tickets.js, the staff and
// tickets phases of src/privacy/reporter.js, and how the audit log, the
// saved reports and the panel read pseudonyms and the closed-account marker.
// Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

import { createStaffRegistry, staffKey, accountIdFromStaffKey, STAFF_PREFIX, PSEUDONYM_PREFIX, isPseudonym } from '../src/privacy/staff.js';
import {
  staffInProperty,
  eraseFromProperty,
  eraseTicket,
  readTicketPage,
  DECIDED_JQL,
  TICKET_PAGE_SIZE,
  PROPERTY_KEY as TICKETS_PROPERTY_KEY,
  STAFF_FIELDS,
} from '../src/privacy/tickets.js';
import { createPrivacyReporter, CLOSED_STAFF_KEY, CYCLE_KEY, PAGE_SIZE, PHASES } from '../src/privacy/reporter.js';
import { CLOSED_ACCOUNT, isStorableAccountId } from '../src/shared/accountId.js';
import { cleanEvent, decisionEvent, settingsEvent, legacyDecisionEventId } from '../src/audit/events.js';
import { createAuditWriter, AUDIT_ENTITY, SNAPSHOT_ENTITY } from '../src/audit/log.js';
import { createSnapshotStore, verifyCsv } from '../src/report/snapshot.js';
import { buildView, createPanelResolvers } from '../src/resolvers/panel.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';
import { preferencesKey } from '../src/shared/preferences.js';
import { SETTINGS_KEY, AUDIT_KEY } from '../src/settings/store.js';

const NOW = new Date('2026-11-01T09:30:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const AGENT_A = '712020:aaaaaaaa-1111-4f00-a1b2-c3d4e5f60718';
const AGENT_B = '712020:bbbbbbbb-2222-4f00-a1b2-c3d4e5f60718';
const ADMIN = '712020:cccccccc-3333-4f00-a1b2-c3d4e5f60718';
const ACCOUNT_SHAPE = /712020:/;

// --- Fakes --------------------------------------------------------------------

// An in-memory Forge KVS: plain keys (get, set with FAIL_IF_EXISTS and
// OVERRIDE/PREVIOUS, delete, transact, a beginsWith query paged in key order)
// and custom entities (get, set with FAIL_IF_EXISTS, index queries on a
// partition). `fail(op, key)` makes a call throw.
const fakeKvs = (initial = {}, { fail = () => false } = {}) => {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  const entities = new Map();
  const calls = [];
  const table = (name) => {
    if (!entities.has(name)) entities.set(name, new Map());
    return entities.get(name);
  };
  const boom = (op, key) => {
    if (fail(op, key)) throw Object.assign(new Error(`failed ${op} ${key}`), { name: 'KvsError' });
  };
  const kvs = {
    data,
    entities,
    calls,
    table,
    get: async (key) => {
      calls.push(['get', key]);
      boom('get', key);
      return data.has(key) ? structuredClone(data.get(key)) : undefined;
    },
    set: async (key, value, options = {}) => {
      calls.push(['set', key]);
      boom('set', key);
      if (options.keyPolicy === 'FAIL_IF_EXISTS' && data.has(key)) throw Object.assign(new Error('exists'), { code: 'KEY_EXISTS' });
      const had = data.has(key);
      const previous = had ? structuredClone(data.get(key)) : undefined;
      data.set(key, structuredClone(value));
      if (options.returnValue === 'PREVIOUS') return had ? { key, value: previous } : undefined;
      return undefined;
    },
    delete: async (key) => {
      calls.push(['delete', key]);
      boom('delete', key);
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
          for (const [key, value] of sets) data.set(key, value);
        },
      };
      return builder;
    },
    query: () => {
      const state = { prefix: null, limit: 10, after: null };
      const builder = {
        where: (field, condition) => {
          state.prefix = condition.beginsWith;
          return builder;
        },
        limit: (n) => {
          state.limit = n;
          return builder;
        },
        // An opaque cursor, like the fake in privacy.test.mjs.
        cursor: (c) => {
          state.after = Buffer.from(c, 'base64').toString();
          return builder;
        },
        getMany: async () => {
          const keys = [...data.keys()]
            .filter((k) => k.startsWith(state.prefix))
            .sort()
            .filter((k) => state.after === null || k > state.after);
          const page = keys.slice(0, state.limit);
          const results = page.map((key) => ({ key, value: structuredClone(data.get(key)) }));
          return keys.length > page.length ? { results, nextCursor: Buffer.from(page[page.length - 1]).toString('base64') } : { results };
        },
      };
      return builder;
    },
    entity: (name) => ({
      get: async (key) => structuredClone(table(name).get(key)),
      set: async (key, value, options = {}) => {
        if (options.keyPolicy === 'FAIL_IF_EXISTS' && table(name).has(key)) throw Object.assign(new Error('exists'), { code: 'KEY_EXISTS' });
        table(name).set(key, structuredClone(value));
      },
      query: () => {
        const q = { partition: null, index: null, sort: 'ASC', limit: 10 };
        const builder = {
          index: (index, opts) => {
            q.index = index;
            q.partition = opts && opts.partition;
            return builder;
          },
          sort: (s) => {
            q.sort = s;
            return builder;
          },
          limit: (n) => {
            q.limit = n;
            return builder;
          },
          getMany: async () => {
            const fields = { 'by-project': ['projectKey'], 'by-saver': ['projectKey', 'savedBy'] }[q.index] || [];
            const rows = [...table(name)]
              .filter(([, v]) => fields.every((f, i) => v[f] === q.partition[i]))
              .sort(([, a], [, b]) => (a.savedAt < b.savedAt ? -1 : 1));
            if (q.sort === 'DESC') rows.reverse();
            return { results: rows.slice(0, q.limit).map(([key, value]) => ({ key, value: structuredClone(value) })) };
          },
        };
        return builder;
      },
    }),
  };
  return kvs;
};

const beginsWith = (value) => ({ beginsWith: value });

const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => body,
});

// A fake Jira with `caresignal` issue properties, the enhanced search (JQL
// on the indexed status, paged with nextPageToken) and property GET/PUT.
// `beforePut(issueId, state)` runs just before a PUT is applied, so a test
// can make a concurrent write happen. `onGet(issueId, n)` runs on each GET.
const fakeJira = (properties, { failSearch = () => false, failPut = () => false, onGet = null } = {}) => {
  const state = new Map(Object.entries(properties).map(([id, p]) => [id, structuredClone(p)]));
  const calls = [];
  let gets = 0;
  const requestJira = async (path, init = {}) => {
    const method = init.method || 'GET';
    calls.push([method, path]);
    if (path === '/rest/api/3/search/jql') {
      const body = JSON.parse(init.body);
      if (failSearch(body)) return response(503, null);
      assert.equal(body.jql, DECIDED_JQL);
      assert.deepEqual(body.properties, [PROPERTY_KEY]);
      const ids = [...state.keys()]
        .filter((id) => ['confirmed', 'dismissed', 'pending'].includes(state.get(id).status))
        .sort((a, b) => Number(a) - Number(b));
      const start = body.nextPageToken ? Number(body.nextPageToken) : 0;
      const page = ids.slice(start, start + body.maxResults);
      const more = start + body.maxResults < ids.length;
      return response(200, {
        issues: page.map((id) => ({ id, properties: { [PROPERTY_KEY]: structuredClone(state.get(id)) } })),
        ...(more ? { nextPageToken: String(start + body.maxResults) } : { isLast: true }),
      });
    }
    const match = path.match(/^\/rest\/api\/3\/issue\/(\d+)\/properties\/caresignal$/);
    if (!match) return response(404, null);
    const id = match[1];
    if (method === 'GET') {
      gets += 1;
      if (onGet) onGet(id, gets, state);
      return state.has(id) ? response(200, { key: PROPERTY_KEY, value: structuredClone(state.get(id)) }) : response(404, null);
    }
    if (method === 'PUT') {
      if (failPut(id)) return response(500, null);
      state.set(id, JSON.parse(init.body));
      return response(200, {});
    }
    return response(405, null);
  };
  return { state, calls, requestJira };
};

// privacy.reportPersonalData, split at 90 like the real helper.
const fakeReport = (statuses = {}) => {
  const calls = [];
  const report = async (accounts) => {
    for (let i = 0; i < accounts.length; i += 90) calls.push(structuredClone(accounts.slice(i, i + 90)));
    return accounts.filter((a) => statuses[a.accountId]).map((a) => ({ accountId: a.accountId, status: statuses[a.accountId] }));
  };
  report.calls = calls;
  return report;
};

const fakeLogger = () => {
  const lines = [];
  const log = (...args) => lines.push(args.map(String).join(' '));
  return { lines, log, info: log, warn: log, error: log, text: () => lines.join('\n') };
};

const reportedIds = (report) => report.calls.flat().map((a) => a.accountId);

const build = ({ kvs, report, jira, now = () => NOW, logger = fakeLogger(), clock, timeBudgetMs } = {}) => {
  const enqueued = [];
  const reporter = createPrivacyReporter({
    kvs,
    beginsWith,
    reportPersonalData: report,
    enqueue: async (body, options) => enqueued.push({ body, ...options }),
    requestJira: jira ? jira.requestJira : undefined,
    now,
    logger,
    ...(clock ? { clock } : {}),
    ...(timeBudgetMs !== undefined ? { timeBudgetMs } : {}),
  });
  return { reporter, enqueued, logger };
};

const drain = async (reporter, enqueued) => {
  let last = null;
  for (let n = 0; enqueued.length > 0; n += 1) {
    assert.ok(n < 100, 'too many queue events');
    last = await reporter.continueCycle(enqueued.shift().body);
  }
  return last;
};

// Run one full cycle at `at` (the marker is moved back so it is due).
const cycleAt = async ({ kvs, report, jira, at, logger }) => {
  const built = build({ kvs, report, jira, now: () => at, logger });
  const first = await built.reporter.startCycle();
  const last = await drain(built.reporter, built.enqueued);
  return { first, last: last || first, ...built };
};

const decided = (status, by, at, extra = {}) => ({
  version: 3,
  status,
  flagged: 'true',
  categories: ['medical'],
  signals: [{ category: 'medical', confidence: 'high', evidence: ['a quote'] }],
  detectedAt: '2026-10-01T08:00:00.000Z',
  decidedBy: by,
  decidedAt: at,
  ...extra,
});

// --- The staff register ---------------------------------------------------------

describe('staff register (src/privacy/staff.js)', () => {
  test('one random pseudonym per person, kept for good; updatedAt only moves forward', async () => {
    const kvs = fakeKvs();
    const staff = createStaffRegistry({ kvs, now: () => NOW });
    const p1 = await staff.pseudonymFor(AGENT_A, '2026-10-01T10:00:00.000Z');
    assert.ok(isPseudonym(p1));
    assert.doesNotMatch(p1, /aaaaaaaa/);
    const p2 = await staff.pseudonymFor(AGENT_A, '2026-10-05T10:00:00.000Z');
    assert.equal(p2, p1);
    assert.equal(kvs.data.get(staffKey(AGENT_A)).updatedAt, '2026-10-05T10:00:00.000Z');
    await staff.pseudonymFor(AGENT_A, '2026-09-01T10:00:00.000Z');
    assert.equal(kvs.data.get(staffKey(AGENT_A)).updatedAt, '2026-10-05T10:00:00.000Z');
    // An older time writes nothing.
    const sets = kvs.calls.filter((c) => c[0] === 'set').length;
    await staff.pseudonymFor(AGENT_A, '2026-10-02T10:00:00.000Z');
    assert.equal(kvs.calls.filter((c) => c[0] === 'set').length, sets);
    assert.notEqual(await staff.pseudonymFor(AGENT_B), p1);
    assert.equal(await staff.resolve(p1), AGENT_A);
    assert.equal(await staff.lookup(AGENT_A), p1);
    assert.equal(await staff.lookup('712020:nobody'), null);
  });

  test('two first events at the same moment agree on one pseudonym', async () => {
    const kvs = fakeKvs();
    let n = 0;
    const staff = createStaffRegistry({ kvs, randomId: () => `0000000${(n += 1)}-0000-4000-8000-000000000000` });
    // Both read "missing" before either writes.
    const realGet = kvs.get;
    let gate;
    const waiting = new Promise((resolve) => (gate = resolve));
    let reads = 0;
    kvs.get = async (key) => {
      const value = await realGet(key);
      reads += 1;
      if (reads === 2) gate();
      if (reads <= 2) await waiting;
      return value;
    };
    const [a, b] = await Promise.all([staff.pseudonymFor(AGENT_A), staff.pseudonymFor(AGENT_A)]);
    assert.equal(a, b);
    // Only the winner's link exists.
    assert.deepEqual([...kvs.data.keys()].filter((k) => k.startsWith(PSEUDONYM_PREFIX)), [`${PSEUDONYM_PREFIX}${a}`]);
  });

  test('erase deletes the link first, then the record; afterwards the pseudonym resolves to nobody', async () => {
    const kvs = fakeKvs();
    const staff = createStaffRegistry({ kvs });
    const p = await staff.pseudonymFor(AGENT_A);
    assert.equal(await staff.erase(AGENT_A), true);
    assert.deepEqual(kvs.calls.filter((c) => c[0] === 'delete').map((c) => c[1]), [`${PSEUDONYM_PREFIX}${p}`, staffKey(AGENT_A)]);
    assert.equal(await staff.resolve(p), null);
    assert.equal(kvs.data.size, 0);
    // Nothing to erase: nothing written.
    assert.equal(await staff.erase(AGENT_B), false);
  });

  test('keys and accountIds: never "unknown", "unidentified", the marker or a pseudonym', () => {
    assert.equal(accountIdFromStaffKey(staffKey(AGENT_A)), AGENT_A);
    for (const bad of ['unknown', 'unidentified', CLOSED_ACCOUNT, `staff-${'a'.repeat(32)}`, '', null]) {
      assert.equal(staffKey(bad), null);
      assert.equal(isStorableAccountId(bad), false);
    }
    assert.equal(accountIdFromStaffKey(`${STAFF_PREFIX}bad id!`), null);
    assert.equal(accountIdFromStaffKey(`${PSEUDONYM_PREFIX}x`), null);
  });
});

// --- Audit log and saved reports --------------------------------------------------

describe('audit log and saved reports hold pseudonyms', () => {
  test('an event never holds an accountId, and no event id is computed from one', async () => {
    const at = '2026-11-01T10:00:00.000Z';
    const a = decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'pending', by: AGENT_A, at });
    const b = decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'pending', by: AGENT_B, at });
    assert.equal(a.id, b.id);
    assert.equal(cleanEvent(a).by, undefined, 'cleanEvent drops a raw accountId');
    assert.equal(cleanEvent({ ...a, by: `staff-${'a'.repeat(32)}` }).by, `staff-${'a'.repeat(32)}`);
  });

  test('closing an account leaves its events byte for byte, but anonymous', async () => {
    const kvs = fakeKvs();
    const audit = createAuditWriter({ kvs, logger: fakeLogger() });
    const at = '2026-11-01T10:00:00.000Z';
    await audit(decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'pending', by: AGENT_A, at }));
    await audit(settingsEvent({ entry: { at, by: ADMIN, fields: ['preset'], changes: [] }, revision: 2 }));
    const before = JSON.stringify([...kvs.table(AUDIT_ENTITY)]);
    assert.doesNotMatch(before, ACCOUNT_SHAPE);
    const staff = createStaffRegistry({ kvs });
    const events = [...kvs.table(AUDIT_ENTITY).values()].map((r) => r.details);
    assert.deepEqual((await Promise.all(events.map((e) => staff.resolve(e.by)))).sort(), [AGENT_A, ADMIN].sort());
    await staff.erase(AGENT_A);
    assert.equal(JSON.stringify([...kvs.table(AUDIT_ENTITY)]), before, 'the log is unchanged');
    const decision = events.find((e) => e.type === 'decision');
    assert.equal(await staff.resolve(decision.by), null, 'nobody is behind it any more');
    assert.doesNotMatch(JSON.stringify([...kvs.data]), /aaaaaaaa/);
  });

  test('if the pseudonym cannot be made, the event is not written (never with the accountId)', async () => {
    const kvs = fakeKvs({}, { fail: (op, key) => op === 'set' && String(key).startsWith(STAFF_PREFIX) });
    const logger = fakeLogger();
    const audit = createAuditWriter({ kvs, logger });
    const result = await audit(decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'pending', by: AGENT_A, at: '2026-11-01T10:00:00.000Z' }));
    assert.deepEqual(result, { written: 0, duplicate: 0, failed: 1 });
    assert.equal(kvs.table(AUDIT_ENTITY).size, 0);
    assert.match(logger.text(), /1 of 1 events not written \(pseudonym\)/);
    assert.doesNotMatch(logger.text(), ACCOUNT_SHAPE);
  });

  test('the panel re-checking a stored decision is one read, and makes no pseudonym', async () => {
    const kvs = fakeKvs();
    const audit = createAuditWriter({ kvs, logger: fakeLogger() });
    const event = decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'unknown', by: AGENT_A, at: '2026-11-01T10:00:00.000Z' });
    await audit(event);
    const calls = kvs.calls.length;
    assert.deepEqual(await audit(event, { checkFirst: true }), { written: 0, duplicate: 1, failed: 0 });
    assert.equal(kvs.calls.length, calls, 'no register read or write');
  });

  const okResult = () => ({
    ok: true,
    ranAt: '2026-11-01T09:00:00.000Z',
    scope: { projectKey: 'ES', period: { from: '2026-10-01', to: '2026-10-31' }, timeZone: 'Europe/London' },
    figures: {},
    rows: [],
  });

  test('a saved report stores who saved it as a pseudonym; the CSV and its hash never change, and a closed saver shows as a former user', async () => {
    const kvs = fakeKvs();
    let n = 0;
    const store = createSnapshotStore({ kvs, now: () => NOW, randomId: () => `00000000-0000-4000-8000-00000000000${(n += 1)}` });
    const draftId = await store.saveDraft(AGENT_A, okResult());
    const saved = await store.save(draftId, AGENT_A);
    assert.equal(saved.ok, true);
    assert.equal(saved.snapshot.savedBy, AGENT_A);
    const [[id, record]] = [...kvs.table(SNAPSHOT_ENTITY)];
    assert.ok(isPseudonym(record.savedBy));
    assert.equal(record.details.savedBy, record.savedBy);
    assert.doesNotMatch(JSON.stringify(record), ACCOUNT_SHAPE);
    const stored = JSON.stringify(record);

    // The saver and Jira admins can list it.
    assert.equal((await store.list('ES', { savedBy: AGENT_A }))[0].savedBy, AGENT_A);
    assert.equal((await store.list('ES'))[0].savedBy, AGENT_A);
    assert.deepEqual(await store.list('ES', { savedBy: AGENT_B }), []);

    await createStaffRegistry({ kvs }).erase(AGENT_A);
    assert.equal(JSON.stringify(kvs.table(SNAPSHOT_ENTITY).get(id)), stored, 'the snapshot is unchanged');
    const after = await store.get(id);
    assert.equal(after.savedBy, null);
    assert.equal(after.savedByFormer, true);
    assert.equal(after.verified, true, 'the sealed hash still verifies');
    for (const file of after.files) assert.equal(verifyCsv(file.text).ok, true);
    assert.equal((await store.list('ES'))[0].savedByFormer, true);
  });

  test('a report saved before #62 (accountId in savedBy) is still listed for its saver and admins', async () => {
    const kvs = fakeKvs();
    const store = createSnapshotStore({ kvs, now: () => NOW });
    const id = 'a'.repeat(64);
    const details = { id, projectKey: 'ES', period: { from: '2026-10-01', to: '2026-10-31' }, ranAt: 'x', savedAt: '2026-10-31T10:00:00.000Z', savedBy: AGENT_B, files: {} };
    kvs.table(SNAPSHOT_ENTITY).set(id, { projectKey: 'ES', savedAt: details.savedAt, savedBy: AGENT_B, details });
    assert.deepEqual((await store.list('ES', { savedBy: AGENT_B })).map((r) => r.savedBy), [AGENT_B]);
    assert.deepEqual((await store.list('ES')).map((r) => r.savedBy), [AGENT_B]);
  });
});

// --- The issue property -------------------------------------------------------------

describe('decidedBy in the issue property (src/privacy/tickets.js)', () => {
  test('the property key is the one processIssue uses', () => {
    assert.equal(TICKETS_PROPERTY_KEY, PROPERTY_KEY);
    assert.equal(TICKET_PAGE_SIZE, 100);
    assert.match(DECIDED_JQL, /caresignalStatus in \("confirmed", "dismissed", "pending"\)/);
  });

  test('staffInProperty finds decidedBy and history[].decidedBy, with the latest time, never the marker', () => {
    const property = decided('confirmed', AGENT_A, '2026-10-20T10:00:00.000Z', {
      history: [
        { status: 'dismissed', decidedBy: AGENT_A, decidedAt: '2026-10-25T10:00:00.000Z', reopenedAt: 'x', commentId: '1' },
        { status: 'dismissed', decidedBy: AGENT_B, decidedAt: null, reopenedAt: 'x', commentId: '2' },
        { status: 'dismissed', decidedBy: CLOSED_ACCOUNT, decidedAt: '2026-10-01T10:00:00.000Z' },
        { status: 'dismissed', decidedBy: 'unknown', decidedAt: '2026-10-01T10:00:00.000Z' },
      ],
    });
    assert.deepEqual(staffInProperty(property), [
      { accountId: AGENT_A, at: '2026-10-25T10:00:00.000Z' },
      { accountId: AGENT_B, at: null },
    ]);
    assert.deepEqual(staffInProperty(null), []);
  });

  test('eraseFromProperty replaces only the closed accountIds, keeping the decision, its time and every other field', () => {
    const property = decided('dismissed', AGENT_A, '2026-10-20T10:00:00.000Z', {
      comments: [{ id: '9', at: 'y' }],
      history: [
        { status: 'dismissed', decidedBy: AGENT_A, decidedAt: '2026-10-10T10:00:00.000Z', reopenedAt: 'x', commentId: '1' },
        { status: 'dismissed', decidedBy: AGENT_B, decidedAt: '2026-10-11T10:00:00.000Z', reopenedAt: 'x', commentId: '2' },
      ],
    });
    const out = eraseFromProperty(property, new Set([AGENT_A]));
    assert.deepEqual(out, {
      ...property,
      decidedBy: CLOSED_ACCOUNT,
      history: [{ ...property.history[0], decidedBy: CLOSED_ACCOUNT }, property.history[1]],
    });
    assert.equal(eraseFromProperty(property, new Set([ADMIN])), null);
    assert.equal(eraseFromProperty(property, new Set()), null);
  });

  test('eraseTicket re-reads before writing: a decision made in the meantime is never overwritten', async () => {
    const jira = fakeJira({ 1: decided('dismissed', AGENT_A, '2026-10-20T10:00:00.000Z') });
    // Between our first read and the check read, AGENT_B confirms.
    const realRequest = jira.requestJira;
    let reads = 0;
    const requestJira = async (path, init = {}) => {
      if ((init.method || 'GET') === 'GET') {
        reads += 1;
        if (reads === 2) jira.state.set('1', decided('confirmed', AGENT_B, '2026-11-01T09:00:00.000Z', { history: [{ status: 'dismissed', decidedBy: AGENT_A, decidedAt: 'z' }] }));
      }
      return realRequest(path, init);
    };
    assert.equal(await eraseTicket(requestJira, '1', new Set([AGENT_A])), 'erased');
    const now = jira.state.get('1');
    assert.equal(now.status, 'confirmed');
    assert.equal(now.decidedBy, AGENT_B, "the new agent's decision stays");
    assert.equal(now.history[0].decidedBy, CLOSED_ACCOUNT);
  });

  test('eraseTicket gives up after MAX_ERASE_ATTEMPTS when the ticket keeps changing', async () => {
    let n = 0;
    const jira = fakeJira({ 1: decided('dismissed', AGENT_A, 'a') }, { onGet: (id, count, state) => state.set(id, decided('dismissed', AGENT_A, `t${(n += 1)}`)) });
    assert.equal(await eraseTicket(jira.requestJira, '1', new Set([AGENT_A])), 'busy');
    assert.equal(jira.calls.filter((c) => c[0] === 'PUT').length, 0);
    assert.equal(await eraseTicket(fakeJira({}).requestJira, '1', new Set([AGENT_A])), 'gone');
  });

  test('readTicketPage pages with nextPageToken and returns the property with each issue', async () => {
    const properties = {};
    for (let i = 1; i <= 150; i += 1) properties[i] = decided('confirmed', AGENT_A, '2026-10-20T10:00:00.000Z');
    const jira = fakeJira(properties);
    const first = await readTicketPage(jira.requestJira, null);
    assert.equal(first.issues.length, 100);
    assert.equal(first.issues[0].property.decidedBy, AGENT_A);
    const second = await readTicketPage(jira.requestJira, first.nextCursor);
    assert.equal(second.issues.length, 50);
    assert.equal(second.nextCursor, null);
    await assert.rejects(readTicketPage(fakeJira({}, { failSearch: () => true }).requestJira, null), (e) => e.status === 503);
  });
});

// --- The reporting cycle ----------------------------------------------------------------

describe('the staff and tickets phases of the reporting cycle', () => {
  // 120 decided tickets (two search pages): AGENT_A decided most, AGENT_B a
  // few, and one re-opened ticket has AGENT_A only in its history.
  const tickets = () => {
    const properties = {};
    for (let i = 1; i <= 120; i += 1) {
      properties[i] = decided(i % 2 ? 'confirmed' : 'dismissed', i % 10 === 0 ? AGENT_B : AGENT_A, `2026-10-${String((i % 28) + 1).padStart(2, '0')}T10:00:00.000Z`);
    }
    properties[121] = {
      ...decided('pending', undefined, undefined),
      history: [{ status: 'dismissed', decidedBy: AGENT_A, decidedAt: '2026-10-30T10:00:00.000Z', reopenedAt: 'x', commentId: '5' }],
    };
    delete properties[121].decidedBy;
    delete properties[121].decidedAt;
    properties[122] = { ...decided('clear', undefined, undefined) };
    return properties;
  };

  test('decidedBy is found, reported once per cycle with the latest decision, and a closed account is replaced everywhere', async () => {
    const kvs = fakeKvs();
    const jira = fakeJira(tickets());
    const audit = createAuditWriter({ kvs, logger: fakeLogger() });
    await audit(decisionEvent({ issueId: '7', decision: 'confirmed', previous: 'pending', by: AGENT_A, at: '2026-10-08T10:00:00.000Z' }));
    const eventBefore = JSON.stringify([...kvs.table(AUDIT_ENTITY)]);
    const logger = fakeLogger();

    // Cycle 1: AGENT_A is in the register from the audit log, so it is
    // reported; the tickets phase adds AGENT_B for the next cycle.
    const report1 = fakeReport();
    const c1 = await cycleAt({ kvs, report: report1, jira, at: NOW, logger });
    assert.equal(c1.last.done, true);
    assert.deepEqual(reportedIds(report1), [AGENT_A]);
    assert.equal(kvs.data.get(staffKey(AGENT_A)).updatedAt, '2026-10-30T10:00:00.000Z', 'the latest decision, from the history');
    assert.ok(kvs.data.has(staffKey(AGENT_B)));

    // Cycle 2: each person once, however many tickets they decided.
    const report2 = fakeReport({ [AGENT_A]: 'closed' });
    const before = structuredClone(Object.fromEntries(jira.state));
    const c2 = await cycleAt({ kvs, report: report2, jira, at: new Date(NOW.getTime() + 8 * DAY), logger });
    assert.equal(c2.last.done, true);
    assert.deepEqual(reportedIds(report2).sort(), [AGENT_A, AGENT_B].sort());
    assert.ok(report2.calls.every((call) => call.length <= PAGE_SIZE));

    // AGENT_A: gone from the register and every ticket; the decision and its
    // time stay, and nothing else on any ticket changed.
    assert.equal(kvs.data.has(staffKey(AGENT_A)), false);
    for (const [id, property] of jira.state) {
      const expected = eraseFromProperty(before[id], new Set([AGENT_A])) || before[id];
      assert.deepEqual(property, expected, `ticket ${id}`);
      assert.doesNotMatch(JSON.stringify(property), /aaaaaaaa/);
    }
    assert.equal(jira.state.get('1').decidedBy, CLOSED_ACCOUNT);
    assert.equal(jira.state.get('1').decidedAt, before['1'].decidedAt);
    assert.equal(jira.state.get('121').history[0].decidedBy, CLOSED_ACCOUNT);
    assert.equal(jira.state.get('10').decidedBy, AGENT_B);
    // The audit event is unchanged and anonymous now.
    assert.equal(JSON.stringify([...kvs.table(AUDIT_ENTITY)]), eventBefore);
    // The list of closed accounts is gone once every ticket was done.
    assert.equal(kvs.data.has(CLOSED_STAFF_KEY), false);
    assert.doesNotMatch(JSON.stringify([...kvs.data]), /aaaaaaaa/);
    assert.match(logger.text(), /tickets: \d+ pages, \d+ accounts registered, 0 failed, 109 erased, 0 errors/);
    assert.doesNotMatch(logger.text(), ACCOUNT_SHAPE);

    // Cycle 3: AGENT_A is not found again (the marker is not an accountId).
    const report3 = fakeReport();
    await cycleAt({ kvs, report: report3, jira, at: new Date(NOW.getTime() + 16 * DAY), logger });
    assert.deepEqual(reportedIds(report3), [AGENT_B]);
  });

  test('an admin in the settings and the register, or an agent with preferences, is reported once', async () => {
    const kvs = fakeKvs({
      [SETTINGS_KEY]: { version: 1, revision: 2, updatedAt: '2026-10-20T10:00:00.000Z', updatedBy: ADMIN },
      [AUDIT_KEY]: [{ at: '2026-10-20T10:00:00.000Z', by: ADMIN, fields: ['preset'], changes: [] }],
      [preferencesKey(AGENT_B)]: { version: 1, updatedAt: '2026-10-21T10:00:00.000Z', notes: 'x' },
    });
    const staff = createStaffRegistry({ kvs });
    for (const id of [ADMIN, AGENT_A, AGENT_B]) await staff.pseudonymFor(id, '2026-10-22T10:00:00.000Z');
    const report = fakeReport();
    const { last } = await cycleAt({ kvs, report, jira: fakeJira({}), at: NOW });
    const ids = reportedIds(report);
    assert.equal(ids.length, new Set(ids).size, 'no accountId twice');
    assert.deepEqual(ids.sort(), [ADMIN, AGENT_A, AGENT_B].sort());
    assert.equal(last.counts.alreadyReported, 2);
  });

  test('closed in the settings step: also erased from the register, the preferences and the tickets', async () => {
    const kvs = fakeKvs({
      [SETTINGS_KEY]: { version: 1, revision: 2, updatedAt: '2026-10-20T10:00:00.000Z', updatedBy: ADMIN },
      [AUDIT_KEY]: [],
      [preferencesKey(ADMIN)]: { version: 1, updatedAt: '2026-10-21T10:00:00.000Z', notes: 'x' },
    });
    await createStaffRegistry({ kvs }).pseudonymFor(ADMIN, '2026-10-22T10:00:00.000Z');
    const jira = fakeJira({ 1: decided('confirmed', ADMIN, '2026-10-22T10:00:00.000Z') });
    const report = fakeReport({ [ADMIN]: 'closed' });
    await cycleAt({ kvs, report, jira, at: NOW });
    assert.deepEqual(reportedIds(report), [ADMIN]);
    assert.equal(kvs.data.get(SETTINGS_KEY).updatedBy, null);
    assert.equal(kvs.data.has(preferencesKey(ADMIN)), false);
    assert.equal(kvs.data.has(staffKey(ADMIN)), false);
    assert.equal(jira.state.get('1').decidedBy, CLOSED_ACCOUNT);
    assert.doesNotMatch(JSON.stringify([...kvs.data]), /cccccccc/);
  });

  test('a ticket that cannot be written keeps the closed account listed, and the next cycle finishes the job', async () => {
    const kvs = fakeKvs();
    await createStaffRegistry({ kvs }).pseudonymFor(AGENT_A, '2026-10-22T10:00:00.000Z');
    let broken = true;
    const jira = fakeJira(
      { 1: decided('confirmed', AGENT_A, '2026-10-22T10:00:00.000Z'), 2: decided('dismissed', AGENT_A, '2026-10-23T10:00:00.000Z') },
      { failPut: (id) => broken && id === '2' }
    );
    const logger = fakeLogger();
    await cycleAt({ kvs, report: fakeReport({ [AGENT_A]: 'closed' }), jira, at: NOW, logger });
    assert.equal(jira.state.get('1').decidedBy, CLOSED_ACCOUNT);
    assert.equal(jira.state.get('2').decidedBy, AGENT_A);
    assert.deepEqual(kvs.data.get(CLOSED_STAFF_KEY).accountIds, [AGENT_A]);
    // Not added back to the register while it waits.
    assert.equal(kvs.data.has(staffKey(AGENT_A)), false);
    assert.match(logger.text(), /replacing a closed account on a ticket failed: HTTP 500/);
    assert.doesNotMatch(logger.text(), ACCOUNT_SHAPE);

    broken = false;
    const report = fakeReport();
    await cycleAt({ kvs, report, jira, at: new Date(NOW.getTime() + 8 * DAY), logger });
    assert.deepEqual(reportedIds(report), [], 'not reported again');
    assert.equal(jira.state.get('2').decidedBy, CLOSED_ACCOUNT);
    assert.equal(kvs.data.has(CLOSED_STAFF_KEY), false);
  });

  test('out of time: the phases continue through the queue; events carry no accountId', async () => {
    const kvs = fakeKvs();
    const staff = createStaffRegistry({ kvs });
    for (let i = 0; i < PAGE_SIZE + 5; i += 1) await staff.pseudonymFor(`712020:${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, '2026-10-01T10:00:00.000Z');
    const properties = {};
    for (let i = 1; i <= 250; i += 1) properties[i] = decided('confirmed', AGENT_A, '2026-10-20T10:00:00.000Z');
    const jira = fakeJira(properties);
    // Each KVS page "takes" longer than the budget; the ticket search does
    // not (the next test covers running out of time inside a tickets page).
    let t = 0;
    const realQuery = kvs.query;
    kvs.query = () => {
      t += 1000;
      return realQuery();
    };
    const report = fakeReport({ [AGENT_A]: 'closed' });
    const built = build({ kvs, report, jira, clock: () => t, timeBudgetMs: 500 });
    await built.reporter.startCycle();
    const bodies = [];
    while (built.enqueued.length > 0) {
      const { body } = built.enqueued.shift();
      bodies.push(body);
      await built.reporter.continueCycle(body);
    }
    assert.deepEqual(bodies.map((b) => b.phase || 'prefs'), ['staff', 'staff', 'tickets']);
    assert.deepEqual(PHASES, ['prefs', 'staff', 'tickets']);
    assert.deepEqual(bodies.filter((b) => b.phase === 'tickets').map((b) => b.ticketPages), [0]);
    assert.doesNotMatch(JSON.stringify(bodies), ACCOUNT_SHAPE);
    // Every staff record was reported once; AGENT_A is not in the register
    // (only on tickets), so it is registered for the next cycle.
    assert.equal(reportedIds(report).length, PAGE_SIZE + 5);
    assert.ok(kvs.data.has(staffKey(AGENT_A)));
    assert.equal(kvs.data.get(CYCLE_KEY).startedAt, NOW.toISOString());
  });

  test('a failed ticket search ends the cycle without touching anything, and logs no accountId', async () => {
    const kvs = fakeKvs();
    await createStaffRegistry({ kvs }).pseudonymFor(AGENT_A, '2026-10-22T10:00:00.000Z');
    const logger = fakeLogger();
    const { last } = await cycleAt({ kvs, report: fakeReport({ [AGENT_A]: 'closed' }), jira: fakeJira({}, { failSearch: () => true }), at: NOW, logger });
    assert.equal(last.failed, true);
    assert.deepEqual(kvs.data.get(CLOSED_STAFF_KEY).accountIds, [AGENT_A]);
    assert.match(logger.text(), /report cycle stopped: HTTP 503/);
    assert.doesNotMatch(logger.text(), ACCOUNT_SHAPE);
  });
});

// --- The panel ---------------------------------------------------------------------------

describe('the panel shows a closed account as a former user', () => {
  test('buildView gives no accountId and decidedByFormer', () => {
    const view = buildView(decided('confirmed', CLOSED_ACCOUNT, '2026-10-20T10:00:00.000Z'));
    assert.equal(view.decidedBy, null);
    assert.equal(view.decidedByFormer, true);
    assert.equal(view.decidedAt, '2026-10-20T10:00:00.000Z');
    const normal = buildView(decided('confirmed', AGENT_A, '2026-10-20T10:00:00.000Z'));
    assert.equal(normal.decidedBy, AGENT_A);
    assert.equal('decidedByFormer' in normal, false);
  });

  test('opening the panel never logs a decision event for the marker', async () => {
    const property = decided('dismissed', CLOSED_ACCOUNT, '2026-10-20T10:00:00.000Z', {
      history: [{ status: 'dismissed', decidedBy: CLOSED_ACCOUNT, decidedAt: '2026-10-10T10:00:00.000Z' }],
    });
    const jira = fakeJira({ 10001: property });
    const written = [];
    const panel = createPanelResolvers({
      requestJira: jira.requestJira,
      appRequestJira: jira.requestJira,
      logger: fakeLogger(),
      audit: async (events) => {
        written.push(events);
        return { written: 0, duplicate: 0, failed: 0 };
      },
    });
    const result = await panel.getPanel({ context: { accountId: AGENT_B, extension: { issue: { id: '10001' } } } });
    assert.equal(result.ok, true);
    assert.equal(result.view.decidedByFormer, true);
    assert.deepEqual(written, []);
  });

  test('the frontends say "a former user"', () => {
    assert.match(readFileSync(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8'), /decidedByFormer \? 'a former user'/);
    assert.match(readFileSync(new URL('../src/frontend/report.jsx', import.meta.url), 'utf8'), /savedByFormer \? <Text>a former user<\/Text>/);
  });
});

// --- Manifest ----------------------------------------------------------------------------

describe('manifest', () => {
  test('no new scope, and the JQL alias the tickets phase uses is indexed', () => {
    const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
    assert.deepEqual(manifest.permissions.scopes, ['read:jira-work', 'write:jira-work', 'write:servicedesk-request', 'storage:app', 'report:personal-data']);
    assert.equal(manifest.permissions.external, undefined, 'no egress');
    const values = manifest.modules['jira:entityProperty'][0].values;
    assert.ok(values.some((v) => v.path === 'status' && v.searchAlias === 'caresignalStatus'));
  });
});

// --- PR #65 review fixes --------------------------------------------------------------

describe('PR #65 review fixes', () => {
  const linkKeys = (kvs) => [...kvs.data.keys()].filter((k) => k.startsWith(PSEUDONYM_PREFIX));
  const panelFor = (jira, kvs) =>
    createPanelResolvers({ requestJira: jira.requestJira, appRequestJira: jira.requestJira, logger: fakeLogger(), audit: createAuditWriter({ kvs, logger: fakeLogger() }) });
  const open = (panel) => panel.getPanel({ context: { accountId: AGENT_B, extension: { issue: { id: '10001' } } } });

  test('item 1: a closed account is never registered again; its rebuilt decision event has no `by`', async () => {
    const kvs = fakeKvs();
    const staff = createStaffRegistry({ kvs });
    await staff.pseudonymFor(AGENT_A, '2026-10-01T10:00:00.000Z');
    // What the reporter does on "closed": list it first, then erase.
    kvs.data.set(CLOSED_STAFF_KEY, { version: 1, accountIds: [AGENT_A] });
    await staff.erase(AGENT_A);
    assert.equal(await staff.pseudonymFor(AGENT_A), null);

    // A ticket A decided, whose event is missing, opened before the tickets
    // phase replaced A.
    const jira = fakeJira({ 10001: decided('confirmed', AGENT_A, '2026-10-20T10:00:00.000Z') });
    const result = await open(panelFor(jira, kvs));
    assert.equal(result.ok, true);
    assert.equal(kvs.data.has(staffKey(AGENT_A)), false, 'not registered again');
    assert.deepEqual(linkKeys(kvs), []);
    const events = [...kvs.table(AUDIT_ENTITY).values()].map((r) => r.details);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'decision');
    assert.equal('by' in events[0], false);
  });

  test('item 1: a write that read the record just before erase() is taken back out', async () => {
    const kvs = fakeKvs();
    const staff = createStaffRegistry({ kvs });
    await staff.pseudonymFor(AGENT_A, '2026-10-01T10:00:00.000Z');
    // Right after pseudonymFor reads A's record, the reporter lists A as
    // closed and erases it. pseudonymFor then writes the record back.
    const realGet = kvs.get;
    let raced = false;
    kvs.get = async (key) => {
      const value = await realGet(key);
      if (!raced && key === staffKey(AGENT_A)) {
        raced = true;
        await kvs.set(CLOSED_STAFF_KEY, { version: 1, accountIds: [AGENT_A] });
        await createStaffRegistry({ kvs: { ...kvs, get: realGet } }).erase(AGENT_A);
      }
      return value;
    };
    assert.equal(await staff.pseudonymFor(AGENT_A, '2026-11-01T10:00:00.000Z'), null);
    assert.ok(raced);
    assert.equal(kvs.data.has(staffKey(AGENT_A)), false);
    assert.deepEqual(linkKeys(kvs), [], 'the old link is not back');
  });

  test('item 2: a decision the #55 build logged (accountId in its id) is not logged again', async () => {
    const kvs = fakeKvs();
    const at = '2026-10-20T10:00:00.000Z';
    const legacyId = legacyDecisionEventId({ issueId: '10001', decision: 'confirmed', by: AGENT_A, at });
    kvs.table(AUDIT_ENTITY).set(legacyId, { kind: 'decision', at, subject: 'issue:10001', details: { id: legacyId, type: 'decision', by: AGENT_A, at } });
    const jira = fakeJira({ 10001: decided('confirmed', AGENT_A, at) });
    await open(panelFor(jira, kvs));
    assert.deepEqual([...kvs.table(AUDIT_ENTITY).keys()], [legacyId], 'no second entry to match it against');
    assert.equal(kvs.data.has(staffKey(AGENT_A)), false, 'and no pseudonym made for it');
    assert.notEqual(legacyId, decisionEvent({ issueId: '10001', decision: 'confirmed', by: AGENT_A, at }).id);
  });

  test('item 3: a 429 or 5xx from the ticket search puts the same nextPageToken back on the queue', async () => {
    const kvs = fakeKvs();
    await createStaffRegistry({ kvs }).pseudonymFor(AGENT_A, '2026-10-01T10:00:00.000Z');
    const properties = {};
    for (let i = 1; i <= 150; i += 1) properties[i] = decided('confirmed', AGENT_A, '2026-10-20T10:00:00.000Z');
    let failures = 0;
    // The second page fails twice, then works.
    const jira = fakeJira(properties, { failSearch: (body) => body.nextPageToken === '100' && (failures += 1) <= 2 });
    const report = fakeReport({ [AGENT_A]: 'closed' });
    const built = build({ kvs, report, jira });
    await built.reporter.startCycle();
    const first = built.enqueued[0];
    assert.equal(first.body.phase, 'tickets');
    assert.equal(first.body.cursor, '100');
    assert.equal(first.body.attempt, 1);
    assert.equal(first.delayInSeconds, 60);
    const retries = [first];
    let last = null;
    while (built.enqueued.length > 0) {
      const { body } = built.enqueued.shift();
      last = await built.reporter.continueCycle(body);
      if (built.enqueued[0]) retries.push(built.enqueued[0]);
    }
    assert.deepEqual(retries.map((r) => [r.body.cursor, r.body.attempt, r.delayInSeconds]), [
      ['100', 1, 60],
      ['100', 2, 120],
    ]);
    assert.equal(last.done, true);
    assert.ok([...jira.state.values()].every((p) => p.decidedBy === CLOSED_ACCOUNT), 'every ticket reached');
    assert.equal(kvs.data.has(CLOSED_STAFF_KEY), false);
  });

  test('item 3: after MAX_RETRIES failed searches the cycle stops and keeps the closed list', async () => {
    const kvs = fakeKvs();
    await createStaffRegistry({ kvs }).pseudonymFor(AGENT_A, '2026-10-01T10:00:00.000Z');
    const jira = fakeJira({ 1: decided('confirmed', AGENT_A, 'x') }, { failSearch: () => true });
    const { last } = await cycleAt({ kvs, report: fakeReport({ [AGENT_A]: 'closed' }), jira, at: NOW });
    assert.equal(last.failed, true);
    assert.equal(jira.calls.filter((c) => c[1] === '/rest/api/3/search/jql').length, 4);
    assert.deepEqual(kvs.data.get(CLOSED_STAFF_KEY).accountIds, [AGENT_A]);
  });

  test('item 4: out of time inside a tickets page, the same page carries on after the last ticket done; none skipped or done twice', async () => {
    const kvs = fakeKvs();
    await createStaffRegistry({ kvs }).pseudonymFor(AGENT_A, '2026-10-01T10:00:00.000Z');
    const properties = {};
    for (let i = 1; i <= 7; i += 1) properties[i] = decided('confirmed', AGENT_A, '2026-10-20T10:00:00.000Z');
    const jira = fakeJira(properties);
    // Every PUT "takes" longer than the budget.
    let t = 0;
    const requestJira = async (path, init = {}) => {
      if (init.method === 'PUT') t += 1000;
      return jira.requestJira(path, init);
    };
    const built = build({ kvs, report: fakeReport({ [AGENT_A]: 'closed' }), jira: { requestJira }, clock: () => t, timeBudgetMs: 500 });
    await built.reporter.startCycle();
    const bodies = [];
    let last = null;
    while (built.enqueued.length > 0) {
      const { body } = built.enqueued.shift();
      bodies.push(body);
      last = await built.reporter.continueCycle(body);
    }
    assert.equal(last.done, true);
    // One ticket per invocation, always the same page (no cursor), each
    // event naming the ticket to carry on after.
    assert.deepEqual(bodies.map((b) => [b.cursor, b.ticketAfter]), [1, 2, 3, 4, 5, 6].map((n) => [null, String(n)]));
    assert.ok(bodies.every((b) => b.ticketPages === 0), 'a part-done page is not counted towards the cap');
    assert.equal(jira.calls.filter((c) => c[0] === 'PUT').length, 7, 'each ticket written exactly once');
    assert.ok([...jira.state.values()].every((p) => p.decidedBy === CLOSED_ACCOUNT));
    assert.equal(kvs.data.has(CLOSED_STAFF_KEY), false);
  });

  test('item 4: if the ticket to carry on after is no longer on the page, the whole page is done again', async () => {
    const kvs = fakeKvs({ [CLOSED_STAFF_KEY]: { version: 1, accountIds: [AGENT_A] }, [CYCLE_KEY]: { version: 1, startedAt: NOW.toISOString() } });
    const jira = fakeJira({ 1: decided('confirmed', AGENT_A, 'x'), 2: decided('confirmed', AGENT_A, 'x') });
    const built = build({ kvs, report: fakeReport(), jira });
    const result = await built.reporter.continueCycle({ cursor: null, attempt: 0, cycle: NOW.toISOString(), reported: 1, previousMarker: null, phase: 'tickets', ticketPages: 0, ticketErrors: 0, ticketAfter: '999' });
    assert.equal(result.done, true);
    assert.equal(result.counts.ticketsErased, 2);
  });

  test('item 5: the support-mark accountIds #52 adds to history are found and replaced too', () => {
    assert.deepEqual(STAFF_FIELDS.map((f) => f.by), ['decidedBy', 'markedSupportBy', 'undoneBy']);
    // The shapes #52 writes (markedAsSupport, withoutSupportMark).
    const property = decided('confirmed', AGENT_B, '2026-10-25T10:00:00.000Z', {
      history: [
        { status: 'pending', decidedBy: null, decidedAt: null, markedSupportAt: '2026-10-21T10:00:00.000Z', markedSupportBy: AGENT_A },
        { status: 'support', decidedBy: AGENT_B, decidedAt: '2026-10-21T10:00:00.000Z', undoneAt: '2026-10-22T10:00:00.000Z', undoneBy: AGENT_A },
      ],
    });
    assert.deepEqual(staffInProperty(property), [
      { accountId: AGENT_B, at: '2026-10-25T10:00:00.000Z' },
      { accountId: AGENT_A, at: '2026-10-22T10:00:00.000Z' },
    ]);
    const out = eraseFromProperty(property, new Set([AGENT_A]));
    assert.deepEqual(out, {
      ...property,
      history: [
        { ...property.history[0], markedSupportBy: CLOSED_ACCOUNT },
        { ...property.history[1], undoneBy: CLOSED_ACCOUNT },
      ],
    });
    assert.doesNotMatch(JSON.stringify(out), /aaaaaaaa/);
  });

  test('item 6: if the link cannot be written the event is not written; the next try writes both', async () => {
    let failLink = true;
    const kvs = fakeKvs({}, { fail: (op, key) => failLink && op === 'set' && String(key).startsWith(PSEUDONYM_PREFIX) });
    const audit = createAuditWriter({ kvs, logger: fakeLogger() });
    const event = decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'pending', by: AGENT_A, at: '2026-11-01T10:00:00.000Z' });
    assert.deepEqual(await audit(event), { written: 0, duplicate: 0, failed: 1 });
    assert.equal(kvs.table(AUDIT_ENTITY).size, 0);
    failLink = false;
    // Same event, same time: the register record is already as new, but the
    // missing link is still written before the event.
    assert.deepEqual(await audit(event), { written: 1, duplicate: 0, failed: 0 });
    const [stored] = [...kvs.table(AUDIT_ENTITY).values()];
    assert.equal(await createStaffRegistry({ kvs }).resolve(stored.details.by), AGENT_A);
  });

  test('item 9: a report draft holds the pseudonym, never the accountId, and closing the account orphans it', async () => {
    const kvs = fakeKvs();
    const store = createSnapshotStore({ kvs, now: () => NOW });
    const result = { ok: true, ranAt: 'x', scope: { projectKey: 'ES', period: { from: '2026-10-01', to: '2026-10-31' } }, rows: [] };
    const draftId = await store.saveDraft(AGENT_A, result);
    const drafts = [...kvs.data].filter(([k]) => k.startsWith('caresignal-report-draft:'));
    assert.equal(drafts.length, 1);
    assert.ok(isPseudonym(drafts[0][1].owner));
    assert.doesNotMatch(JSON.stringify(drafts), ACCOUNT_SHAPE);
    assert.deepEqual(await store.loadDraft(draftId, AGENT_A), result);
    assert.equal(await store.loadDraft(draftId, AGENT_B), null);
    await createStaffRegistry({ kvs }).erase(AGENT_A);
    assert.equal(await store.loadDraft(draftId, AGENT_A), null);
    assert.deepEqual(await store.save(draftId, AGENT_A), { ok: false, code: 'no-draft' });
  });
});
