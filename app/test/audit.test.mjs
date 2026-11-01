// Tests for the append-only audit log and the frozen report snapshots
// (issue #55). Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import yaml from 'js-yaml';

import {
  cleanEvent,
  eventId,
  sha256Hex,
  ticketDetectionEvent,
  commentEvents,
  actionEvents,
  decisionEvent,
  settingsEvent,
} from '../src/audit/events.js';
import { createAuditWriter, purgeExpired, retentionCutoff, AUDIT_ENTITY, SNAPSHOT_ENTITY, RETENTION_YEARS } from '../src/audit/log.js';
import { processIssue, PROPERTY_KEY } from '../src/processing/processIssue.js';
import { processComment } from '../src/processing/processComment.js';
import { createPanelResolvers, revisionOf } from '../src/resolvers/panel.js';
import { createSettingsResolvers } from '../src/resolvers/settings.js';
import { createReportResolvers } from '../src/resolvers/report.js';
import { createSnapshotStore, buildSnapshotFiles, sealCsv, verifyCsv, DRAFT_PREFIX } from '../src/report/snapshot.js';
import { saveResultText, savedReportText, hashText } from '../src/frontend/reportView.js';
import { createHandler } from '../src/trigger.js';
import { createCommentHandler } from '../src/commentTrigger.js';

// --- Helpers ------------------------------------------------------------------

const quiet = () => {
  const lines = [];
  const add = (...args) => lines.push(args.join(' '));
  return { lines, log: add, info: add, warn: add, error: add };
};

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => (body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
});

const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

// Customer text that must never reach an event or a snapshot.
const SECRET_SUMMARY = 'Margaret Thistlewood bill';
const SECRET_TEXT = 'My husband passed away last week and I cannot pay the bill, Margaret Thistlewood';
const SECRET_COMMENT = 'I am going to end my life, I have taken all my tablets, Margaret Thistlewood';
const SECRET_ACCOUNT = 'customer-account-77';
const SECRETS = ['Thistlewood', 'husband', 'tablets', 'passed away', SECRET_ACCOUNT];
const assertNoSecrets = (value) => {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, `found "${secret}"`);
};

/**
 * An in-memory Forge KVS with the parts the audit log and the snapshots use:
 * plain get/set (with ttl), entity get/set (FAIL_IF_EXISTS)/delete and an
 * entity index query (LESS_THAN on the range attribute, or a partition).
 * `failSet` makes every entity set throw that error.
 */
const fakeKvs = ({ failSet = null } = {}) => {
  const plain = new Map();
  const entities = new Map();
  const calls = [];
  const table = (name) => {
    if (!entities.has(name)) entities.set(name, new Map());
    return entities.get(name);
  };
  const INDEX = {
    [AUDIT_ENTITY]: { 'by-at': { range: 'at' }, 'by-subject': { partition: 'subject', range: 'at' } },
    [SNAPSHOT_ENTITY]: { 'by-project': { partition: 'projectKey', range: 'savedAt' }, 'by-saved-at': { range: 'savedAt' } },
  };
  return {
    plain,
    entities,
    calls,
    table,
    get: async (key) => plain.get(key)?.value,
    set: async (key, value, options) => {
      calls.push(['set', key, options]);
      plain.set(key, { value: structuredClone(value), options });
    },
    entity: (name) => ({
      get: async (key) => structuredClone(table(name).get(key)),
      set: async (key, value, options) => {
        calls.push(['entity.set', name, key, options]);
        if (failSet) throw failSet;
        if (options && options.keyPolicy === 'FAIL_IF_EXISTS' && table(name).has(key)) {
          throw Object.assign(new Error('exists'), { code: 'KEY_EXISTS' });
        }
        table(name).set(key, structuredClone(value));
      },
      delete: async (key) => {
        calls.push(['entity.delete', name, key]);
        table(name).delete(key);
      },
      query: () => {
        const q = { index: null, partition: null, where: null, sort: 'ASC', limit: 10 };
        const builder = {
          index: (indexName, opts) => {
            q.index = indexName;
            q.partition = opts && opts.partition ? opts.partition[0] : null;
            return builder;
          },
          where: (w) => {
            q.where = w;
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
            const def = INDEX[name][q.index];
            let rows = [...table(name).entries()].map(([key, value]) => ({ key, value }));
            if (def.partition) rows = rows.filter((r) => r.value[def.partition] === q.partition);
            if (q.where && q.where.condition === 'LESS_THAN') rows = rows.filter((r) => r.value[def.range] < q.where.values[0]);
            rows.sort((a, b) => (a.value[def.range] < b.value[def.range] ? -1 : 1));
            if (q.sort === 'DESC') rows.reverse();
            return { results: structuredClone(rows.slice(0, q.limit)) };
          },
        };
        return builder;
      },
    }),
  };
};

const storedEvents = (kvs) => [...kvs.table(AUDIT_ENTITY).values()].map((r) => r.details);

// --- A fake Jira with one service desk ticket (10001) -----------------------

const PRIORITIES = [
  { id: '1', name: 'Highest' },
  { id: '2', name: 'High' },
  { id: '3', name: 'Medium' },
  { id: '4', name: 'Low' },
];

const fakeJira = ({ property = undefined, description = adf(SECRET_TEXT), comments = {} } = {}) => {
  const state = { property, priority: { id: '3', name: 'Medium' }, notes: [] };
  const requestJira = async (path, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (method === 'GET' && /^\/rest\/api\/3\/issue\/10001\?fields=/.test(path)) {
      return response(200, {
        id: '10001',
        fields: {
          summary: SECRET_SUMMARY,
          description,
          priority: state.priority,
          project: { key: 'ES', projectTypeKey: 'service_desk' },
          reporter: { accountId: SECRET_ACCOUNT, accountType: 'customer' },
        },
      });
    }
    if (path === `/rest/api/3/issue/10001/properties/${PROPERTY_KEY}`) {
      if (method === 'GET') return state.property === undefined ? response(404, null) : response(200, { value: structuredClone(state.property) });
      state.property = body;
      return response(200, {});
    }
    if (method === 'GET' && path === '/rest/api/3/issue/10001/editmeta') return response(200, { fields: { priority: { allowedValues: PRIORITIES } } });
    if (method === 'PUT' && path === '/rest/api/3/issue/10001') {
      state.priority = PRIORITIES.find((p) => p.id === body.fields.priority.id);
      return response(204, null);
    }
    if (method === 'GET' && path.startsWith('/rest/api/3/issue/10001/comment?')) {
      return response(200, { comments: state.notes.map((n) => ({ id: n.id, jsdPublic: false, body: adf(n.text) })) });
    }
    const one = method === 'GET' && path.match(/^\/rest\/api\/3\/issue\/10001\/comment\/(\d+)$/);
    if (one) return comments[one[1]] ? response(200, { id: one[1], ...comments[one[1]] }) : response(404, null);
    if (method === 'POST' && path === '/rest/servicedeskapi/request/10001/comment') {
      const id = String(30000 + state.notes.length);
      state.notes.push({ id, text: body.body });
      return response(201, { id, public: false });
    }
    return response(404, null);
  };
  return { state, requestJira };
};

const NOW = () => new Date('2026-11-01T10:00:00.000Z');

// --- The events ----------------------------------------------------------------

describe('audit events', () => {
  test('cleanEvent copies only allow-listed fields, and drops free text', () => {
    const event = cleanEvent({
      id: 'a'.repeat(64),
      type: 'detection',
      at: '2026-11-01T10:00:00.000Z',
      issueId: '10001',
      origin: 'ticket',
      categories: [{ category: 'bereavement', confidence: 'high', crisis: false, source: 'rules', evidence: [SECRET_TEXT], label: SECRET_TEXT }],
      summary: SECRET_SUMMARY,
      by: SECRET_TEXT,
      commentId: SECRET_TEXT,
      changes: [{ field: 'preset', from: 'energy', to: SECRET_TEXT }],
      llmStatus: SECRET_TEXT,
    });
    assert.deepEqual(event, {
      version: 1,
      id: 'a'.repeat(64),
      type: 'detection',
      at: '2026-11-01T10:00:00.000Z',
      issueId: '10001',
      origin: 'ticket',
      categories: [{ category: 'bereavement', confidence: 'high', crisis: false, source: 'rules' }],
      changes: [{ field: 'preset' }],
    });
  });

  test('cleanEvent refuses an event without a valid id, type or time', () => {
    assert.equal(cleanEvent({ id: 'x', type: 'detection', at: '2026-11-01T10:00:00.000Z' }), null);
    assert.equal(cleanEvent({ id: 'a'.repeat(64), type: 'note', at: '2026-11-01T10:00:00.000Z' }), null);
    assert.equal(cleanEvent({ id: 'a'.repeat(64), type: 'detection', at: 'yesterday' }), null);
    assert.equal(cleanEvent(null), null);
  });

  test('an issue key is kept when the panel only knows the key', () => {
    assert.equal(cleanEvent({ ...decisionEvent({ issueId: 'ES-12', decision: 'confirmed', previous: 'pending', by: 'agent-1', at: '2026-11-01T10:00:00.000Z' }) }).issueId, 'ES-12');
  });

  test('a ticket detection is logged once per change, not once per run', () => {
    const at = '2026-11-01T10:00:00.000Z';
    const a = { status: 'pending', crisis: 'false', escalated: 'true', signals: [{ category: 'bereavement', confidence: 'high', source: 'rules', evidence: [SECRET_TEXT] }] };
    const b = { status: 'pending', crisis: 'false', escalated: 'true', signals: [{ category: 'financial', confidence: 'medium', source: 'llm' }] };
    const first = ticketDetectionEvent('10001', {}, a, at);
    // The same result again (a retry) on top of a fresh read that already has it: no event.
    assert.equal(ticketDetectionEvent('10001', a, a, '2026-11-01T10:05:00.000Z'), null);
    // The same run again from the same starting point gives the same id.
    assert.equal(ticketDetectionEvent('10001', {}, a, '2026-11-01T10:05:00.000Z').id, first.id);
    // A to B to A: each real change is its own event.
    const ab = ticketDetectionEvent('10001', a, b, at);
    const ba = ticketDetectionEvent('10001', b, a, at);
    assert.equal(new Set([first.id, ab.id, ba.id]).size, 3);
    assertNoSecrets(first);
    // A clear ticket is logged as checked, with no categories.
    const clear = cleanEvent(ticketDetectionEvent('10001', {}, { status: 'clear', signals: [] }, at));
    assert.deepEqual(clear.categories, []);
  });

  test('a decision event records switches between Confirm and Dismiss', () => {
    const at1 = '2026-11-01T10:00:00.000Z';
    const at2 = '2026-11-01T10:01:00.000Z';
    const confirm = decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'pending', by: 'agent-1', at: at1 });
    const dismiss = decisionEvent({ issueId: '10001', decision: 'dismissed', previous: 'confirmed', by: 'agent-1', at: at2 });
    assert.notEqual(confirm.id, dismiss.id);
    assert.equal(cleanEvent(dismiss).previous, 'confirmed');
    assert.equal(decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'pending', by: 'agent-1', at: at1 }).id, confirm.id);
  });

  test('ids are SHA-256 hex', () => {
    assert.equal(sha256Hex('abc'), createHash('sha256').update('abc').digest('hex'));
    assert.match(eventId(['x', 1]), /^[0-9a-f]{64}$/);
  });
});

// --- The writer --------------------------------------------------------------

describe('audit writer', () => {
  const event = (n = 1) => decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'pending', by: 'agent-1', at: `2026-11-01T10:00:0${n}.000Z` });

  test('writes each event once with FAIL_IF_EXISTS; a second write is a duplicate', async () => {
    const kvs = fakeKvs();
    const audit = createAuditWriter({ kvs, logger: quiet() });
    assert.deepEqual(await audit([event(1), event(2)]), { written: 2, duplicate: 0, failed: 0 });
    assert.deepEqual(await audit(event(1)), { written: 0, duplicate: 1, failed: 0 });
    assert.equal(kvs.table(AUDIT_ENTITY).size, 2);
    const set = kvs.calls.find((c) => c[0] === 'entity.set');
    assert.deepEqual(set[3], { keyPolicy: 'FAIL_IF_EXISTS' });
    const record = kvs.table(AUDIT_ENTITY).get(event(1).id);
    assert.equal(record.kind, 'decision');
    assert.equal(record.subject, 'issue:10001');
    assert.equal(record.at, '2026-11-01T10:00:01.000Z');
  });

  test('a failed write never throws, and logs counts and error names only', async () => {
    const kvs = fakeKvs({ failSet: Object.assign(new Error(`boom ${SECRET_TEXT}`), { code: 'RATE_LIMIT_EXCEEDED' }) });
    const logger = quiet();
    const result = await createAuditWriter({ kvs, logger })([event(1), null, { id: 'bad' }]);
    assert.deepEqual(result, { written: 0, duplicate: 0, failed: 2 });
    assert.deepEqual(logger.lines, ['CareSignal audit: 2 of 2 events not written (RATE_LIMIT_EXCEEDED, invalid-event)']);
  });

  test('a KVS client that throws on entity() still does not throw', async () => {
    const logger = quiet();
    const result = await createAuditWriter({ kvs: { entity: () => { throw new TypeError('x'); } }, logger })(event(1));
    assert.equal(result.failed, 1);
    assert.match(logger.lines[0], /\(TypeError\)$/);
  });
});

// --- From the real code paths ------------------------------------------------

describe('audit events from processIssue', () => {
  test('one detection and one action per real change, idempotent on trigger retries, no customer text', async () => {
    const kvs = fakeKvs();
    const audit = createAuditWriter({ kvs, logger: quiet() });
    const jira = fakeJira();
    const first = await processIssue('10001', { requestJira: jira.requestJira, logger: quiet(), now: NOW, audit });
    assert.equal(first.outcome, 'stored');
    // Forge delivers the same event again (a retry).
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet(), now: NOW, audit });
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet(), now: NOW, audit });
    const events = storedEvents(kvs);
    assert.deepEqual(events.map((e) => [e.type, e.action || e.origin]).sort(), [
      ['action', 'note-added'],
      ['action', 'priority-raised'],
      ['detection', 'ticket'],
    ]);
    const detection = events.find((e) => e.type === 'detection');
    assert.ok(detection.categories.some((c) => c.category === 'bereavement'));
    assert.equal(detection.issueId, '10001');
    assertNoSecrets(events);
  });

  test('a failed audit write does not stop the ticket being processed', async () => {
    const kvs = fakeKvs({ failSet: Object.assign(new Error('down'), { code: 'INTERNAL_ERROR' }) });
    const logger = quiet();
    const jira = fakeJira();
    const result = await processIssue('10001', { requestJira: jira.requestJira, logger, now: NOW, audit: createAuditWriter({ kvs, logger }) });
    assert.equal(result.outcome, 'stored');
    assert.equal(result.property.priorityRaised, true);
    assert.ok(result.property.noteCommentId);
    assert.ok(logger.lines.some((l) => l.startsWith('CareSignal audit: ') && l.includes('(INTERNAL_ERROR)')));
    assertNoSecrets(logger.lines);
  });

  test('without an audit writer, processIssue behaves as before', async () => {
    const jira = fakeJira();
    const result = await processIssue('10001', { requestJira: jira.requestJira, logger: quiet(), now: NOW });
    assert.equal(result.outcome, 'stored');
  });
});

describe('audit events from processComment', () => {
  const CRISIS_COMMENT = { '501': { jsdPublic: true, author: { accountId: SECRET_ACCOUNT, accountType: 'customer' }, body: adf(SECRET_COMMENT) } };
  const dismissed = () => ({
    version: 3,
    flagged: 'true',
    escalated: 'false',
    crisis: 'false',
    categories: ['financial'],
    signals: [{ category: 'financial', label: 'Financial hardship', confidence: 'low', crisis: false, evidence: ['short of money'], source: 'rules' }],
    status: 'dismissed',
    decidedBy: 'agent-1',
    decidedAt: '2026-11-01T09:00:00.000Z',
    detectedAt: '2026-11-01T08:00:00.000Z',
    priorityChecked: false,
    priorityRaised: false,
    noteCommentId: null,
    noteError: null,
  });

  test('a comment that re-opens a dismissed ticket logs detection, reopen and actions once, even when delivered twice', async () => {
    const kvs = fakeKvs();
    const audit = createAuditWriter({ kvs, logger: quiet() });
    const jira = fakeJira({ property: dismissed(), comments: CRISIS_COMMENT });
    const options = { requestJira: jira.requestJira, logger: quiet(), now: NOW, sleep: async () => {}, settleMs: 0, audit };
    const result = await processComment('10001', '501', options);
    assert.equal(result.outcome, 'stored');
    assert.equal(result.reopened, true);
    await processComment('10001', '501', options);
    const events = storedEvents(kvs);
    assert.deepEqual(events.map((e) => [e.type, e.action || e.origin]).sort(), [
      ['action', 'note-added'],
      ['action', 'priority-raised'],
      ['detection', 'comment'],
      ['reopen', 'comment'],
    ]);
    const detection = events.find((e) => e.type === 'detection');
    assert.equal(detection.commentId, '501');
    assert.ok(detection.categories.every((c) => c.source === 'comment'));
    assertNoSecrets(events);
  });
});

describe('decision events from the panel', () => {
  const property = {
    version: 3,
    flagged: 'true',
    escalated: 'true',
    crisis: 'false',
    categories: ['bereavement'],
    signals: [{ category: 'bereavement', label: 'Bereavement', confidence: 'high', crisis: false, evidence: [SECRET_TEXT], source: 'rules' }],
    status: 'pending',
    detectedAt: '2026-11-01T08:00:00.000Z',
  };
  const panelJira = () => {
    const state = { property: structuredClone(property) };
    const requestJira = async (path, init = {}) => {
      if (path.endsWith(`/properties/${PROPERTY_KEY}`)) {
        if ((init.method || 'GET') === 'GET') return response(200, { value: structuredClone(state.property) });
        state.property = JSON.parse(init.body);
        return response(200, {});
      }
      return response(404, null);
    };
    return { state, requestJira };
  };
  const req = (decision, revision, accountId = 'agent-1') => ({ payload: { decision, revision }, context: { accountId, extension: { issue: { id: '10001' } } } });

  test('every Confirm and Dismiss is logged, including a switch from one to the other', async () => {
    const kvs = fakeKvs();
    const jira = panelJira();
    let tick = 0;
    const panel = createPanelResolvers({
      requestJira: jira.requestJira,
      appRequestJira: jira.requestJira,
      logger: quiet(),
      now: () => new Date(Date.UTC(2026, 10, 1, 10, 0, tick++)),
      audit: createAuditWriter({ kvs, logger: quiet() }),
    });
    const r1 = await panel.decide(req('confirm', revisionOf(jira.state.property)));
    assert.equal(r1.ok, true);
    const r2 = await panel.decide(req('dismiss', revisionOf(jira.state.property), 'agent-2'));
    assert.equal(r2.ok, true);
    const r3 = await panel.decide(req('confirm', revisionOf(jira.state.property)));
    assert.equal(r3.ok, true);
    // A conflict (stale revision) writes nothing and logs nothing.
    await panel.decide(req('dismiss', 'stale'));
    const events = storedEvents(kvs).sort((a, b) => (a.at < b.at ? -1 : 1));
    assert.deepEqual(
      events.map((e) => [e.decision, e.previous, e.by]),
      [
        ['confirmed', 'pending', 'agent-1'],
        ['dismissed', 'confirmed', 'agent-2'],
        ['confirmed', 'dismissed', 'agent-1'],
      ]
    );
    assertNoSecrets(events);
  });

  test('a failed audit write does not fail the decision', async () => {
    const jira = panelJira();
    const panel = createPanelResolvers({
      requestJira: jira.requestJira,
      appRequestJira: jira.requestJira,
      logger: quiet(),
      now: NOW,
      audit: createAuditWriter({ kvs: fakeKvs({ failSet: new Error('down') }), logger: quiet() }),
    });
    const result = await panel.decide(req('confirm', revisionOf(jira.state.property)));
    assert.equal(result.ok, true);
    assert.equal(jira.state.property.status, 'confirmed');
  });
});

describe('settings events', () => {
  const adminJira = async (path) =>
    path.startsWith('/rest/api/3/mypermissions')
      ? response(200, { permissions: { ADMINISTER: { havePermission: true } } })
      : path === '/rest/api/3/priority'
        ? response(200, [{ id: '2', name: 'High' }])
        : response(404, null);

  test('a save that changes something is logged once; a save with no change is not', async () => {
    const kvs = fakeKvs();
    kvs.transact = () => {
      const ops = [];
      const builder = {
        set: (k, v) => {
          ops.push([k, v]);
          return builder;
        },
        execute: async () => ops.forEach(([k, v]) => kvs.plain.set(k, { value: v })),
      };
      return builder;
    };
    const settings = createSettingsResolvers({ requestJira: adminJira, kvs, logger: quiet(), now: NOW, audit: createAuditWriter({ kvs, logger: quiet() }) });
    const input = { preset: 'water', raisePriority: true, targetPriority: { id: '2', name: 'High' }, addNote: true, aiCheck: false, monitorComments: true, showHistory: true };
    const saved = await settings.saveSettings({ payload: { settings: input, revision: 0 }, context: { accountId: 'admin-1' } });
    assert.equal(saved.ok, true);
    const again = await settings.saveSettings({ payload: { settings: input, revision: saved.revision }, context: { accountId: 'admin-1' } });
    assert.equal(again.unchanged, true);
    const events = storedEvents(kvs);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'settings');
    assert.equal(events[0].by, 'admin-1');
    assert.equal(events[0].revision, 1);
    assert.deepEqual(events[0].fields, ['preset', 'aiCheck']);
    assert.deepEqual(events[0].changes, [
      { field: 'preset', from: 'energy', to: 'water' },
      { field: 'aiCheck', from: true, to: false },
    ]);
    assert.equal(kvs.table(AUDIT_ENTITY).get(events[0].id).subject, 'settings');
  });

  test('settingsEvent builds nothing without an entry', () => {
    assert.equal(settingsEvent({ entry: null, revision: 1 }), null);
  });
});

describe('triggers pass the audit writer through', () => {
  test('issue-created and comment-created hand `audit` to processing', async () => {
    const seen = [];
    const audit = async () => ({});
    await createHandler({ processIssue: async (id, options) => (seen.push(options.audit), { outcome: 'skipped' }), logger: quiet(), audit })({ issue: { id: '1' } });
    await createCommentHandler({ processComment: async (i, c, options) => (seen.push(options.audit), { outcome: 'skipped' }), logger: quiet(), audit })({
      issue: { id: '1' },
      comment: { id: '2', jsdPublic: true },
    });
    assert.deepEqual(seen, [audit, audit]);
  });
});

describe('commentEvents and actionEvents', () => {
  test('nothing without a record or an action', () => {
    assert.deepEqual(commentEvents('1', '2', null, {}, '2026-11-01T10:00:00.000Z'), []);
    assert.deepEqual(actionEvents('1', {}, '2026-11-01T10:00:00.000Z'), []);
  });
});

// --- Retention -----------------------------------------------------------------

describe('retention purge', () => {
  test('deletes audit events and snapshots older than 5 years, keeps the rest', async () => {
    const kvs = fakeKvs();
    const now = () => new Date('2031-11-02T00:00:00.000Z');
    assert.equal(RETENTION_YEARS, 5);
    assert.equal(retentionCutoff(now()), '2026-11-02T00:00:00.000Z');
    for (let i = 0; i < 250; i += 1) kvs.table(AUDIT_ENTITY).set(`old${i}`, { at: '2026-10-01T00:00:00.000Z' });
    kvs.table(AUDIT_ENTITY).set('new', { at: '2026-11-03T00:00:00.000Z' });
    kvs.table(SNAPSHOT_ENTITY).set('oldsnap', { savedAt: '2026-01-01T00:00:00.000Z', projectKey: 'ES' });
    kvs.table(SNAPSHOT_ENTITY).set('newsnap', { savedAt: '2031-01-01T00:00:00.000Z', projectKey: 'ES' });
    const result = await purgeExpired({ kvs, now, logger: quiet() });
    assert.deepEqual(result, { deleted: 251, failed: 0, complete: true });
    assert.deepEqual([...kvs.table(AUDIT_ENTITY).keys()], ['new']);
    assert.deepEqual([...kvs.table(SNAPSHOT_ENTITY).keys()], ['newsnap']);
  });

  test('stops at its time budget and never throws', async () => {
    const kvs = fakeKvs();
    kvs.table(AUDIT_ENTITY).set('old', { at: '2000-01-01T00:00:00.000Z' });
    let t = 0;
    const result = await purgeExpired({ kvs, logger: quiet(), clock: () => (t += 20000) });
    assert.equal(result.complete, false);
    const broken = await purgeExpired({ kvs: { entity: () => { throw new Error('x'); } }, logger: quiet() });
    assert.equal(broken.complete, false);
  });
});

// --- Snapshots -----------------------------------------------------------------

const reportResult = () => ({
  ok: true,
  scope: { projectKey: 'ES', period: { from: '2026-10-01', to: '2026-10-31' }, timeZone: 'Europe/London' },
  ranAt: '2026-11-01T09:30:00.000Z',
  settings: { preset: 'energy', presetLabel: 'Energy (UK)', psrShown: true, raisePriority: true, addNote: true },
  identified: {
    total: 100,
    checked: 90,
    flagged: 10,
    escalated: 5,
    crisis: 1,
    flaggedShare: 10,
    categories: [{ key: 'bereavement', label: 'Bereavement', flagged: 3, escalated: 2, crisis: 0 }],
  },
  sample: { read: 1, capped: false, cap: 200, timedOut: false },
  response: null,
  review: { pending: 1, confirmed: 5, dismissed: 4, dismissRate: 44, decidedRead: 1, medianMinutes: 30, fallback: 0, reopenedTickets: 0, reopenings: 0 },
  actions: null,
  rows: [
    {
      key: 'ES-1',
      created: '2026-10-02T10:00:00.000Z',
      categories: ['Bereavement'],
      highestConfidence: 'high',
      crisis: false,
      status: 'confirmed',
      decidedAt: '2026-10-02T11:00:00.000Z',
      firstResponse: 'responded',
      firstResponseMinutes: 12,
      priorityRaised: true,
      noteAdded: true,
      psrNeeds: [],
    },
  ],
  deadlineReached: false,
  deadlineSeconds: 18,
});

const shellCheck = (text) => {
  // What `sed '$d' FILE | shasum -a 256` hashes: every byte before the last line.
  const bytes = Buffer.from(text, 'utf8');
  const lines = bytes.toString('utf8').split('\n');
  const withoutLast = lines.slice(0, -2).join('\n') + '\n';
  return createHash('sha256').update(Buffer.from(withoutLast, 'utf8')).digest('hex');
};

describe('report snapshots', () => {
  test('sealCsv and verifyCsv: the hash covers every byte above the last line', () => {
    const sealed = sealCsv('﻿a,b\r\n1,2\r\n', (hex) => ['SHA-256', hex]);
    assert.equal(sealed.sha256, createHash('sha256').update(Buffer.from('﻿a,b\r\n1,2\r\n', 'utf8')).digest('hex'));
    assert.deepEqual(verifyCsv(sealed.text), { ok: true, sha256: sealed.sha256 });
    assert.equal(shellCheck(sealed.text), sealed.sha256);
    assert.equal(verifyCsv(sealed.text.replace('1,2', '1,3')).ok, false);
    assert.equal(verifyCsv('no line end').ok, false);
  });

  test('the files carry the generation time, the save time and their hash, and are stable', () => {
    const args = { result: reportResult(), baseline: null, id: 'f'.repeat(64), savedAt: '2026-11-01T10:00:00.000Z' };
    const files = buildSnapshotFiles(args);
    assert.deepEqual(buildSnapshotFiles(args), files);
    for (const file of [files.summary, files.tickets]) {
      assert.ok(file.text.includes('2026-11-01T09:30:00.000Z'));
      assert.ok(file.text.includes('2026-11-01T10:00:00.000Z'));
      assert.ok(file.text.split('\r\n').at(-2).includes(file.sha256));
      assert.deepEqual(verifyCsv(file.text), { ok: true, sha256: file.sha256 });
      assert.equal(shellCheck(file.text), file.sha256);
    }
    assert.equal(files.summary.name, 'caresignal-ES-2026-10-01-to-2026-10-31-summary.csv');
    assert.ok(files.tickets.text.includes('ES-1,'));
  });

  test('save: from the server draft only, once per draft, only by the viewer who ran it; get re-verifies', async () => {
    const kvs = fakeKvs();
    let n = 0;
    const store = createSnapshotStore({ kvs, now: NOW, randomId: () => `00000000-0000-4000-8000-00000000000${n++}` });
    const draftId = await store.saveDraft('lead-1', reportResult());
    assert.deepEqual(kvs.calls[0][2], { ttl: { value: 1, unit: 'DAYS' } });
    assert.ok(kvs.calls[0][1].startsWith(DRAFT_PREFIX));
    assert.equal(await store.saveBaseline(draftId, 'lead-2', { ok: true }), false);

    assert.deepEqual(await store.save(draftId, 'lead-2'), { ok: false, code: 'no-draft' });
    assert.deepEqual(await store.save('not-a-draft', 'lead-1'), { ok: false, code: 'no-draft' });
    const saved = await store.save(draftId, 'lead-1');
    assert.equal(saved.ok, true);
    const again = await store.save(draftId, 'lead-1');
    assert.equal(again.existing, true);
    assert.equal(again.snapshot.id, saved.snapshot.id);
    assert.equal(kvs.table(SNAPSHOT_ENTITY).size, 1);
    assert.equal(kvs.calls.find((c) => c[0] === 'entity.set' && c[1] === SNAPSHOT_ENTITY)[3].keyPolicy, 'FAIL_IF_EXISTS');

    const list = await store.list('ES');
    assert.deepEqual(list.map((s) => s.id), [saved.snapshot.id]);
    assert.equal(list[0].savedBy, 'lead-1');
    assert.equal(list[0].files.length, 2);
    assert.equal(JSON.stringify(list).includes('ES-1,'), false);

    const got = await store.get(saved.snapshot.id);
    assert.equal(got.verified, true);
    assert.equal(got.files[0].text, kvs.table(SNAPSHOT_ENTITY).get(saved.snapshot.id).details.files.summary.text);

    // Someone edits the stored text: the read says it no longer matches.
    kvs.table(SNAPSHOT_ENTITY).get(saved.snapshot.id).details.files.summary.text =
      got.files[0].text.replace('Tickets created,100', 'Tickets created,101');
    assert.equal((await store.get(saved.snapshot.id)).verified, false);
    assert.equal(await store.get('../etc'), null);
  });

  test('the report resolvers keep a draft per run and save, list and fetch snapshots as the viewer', async () => {
    const kvs = fakeKvs();
    const store = createSnapshotStore({ kvs, now: NOW });
    const requestJira = async (path) => {
      if (path.startsWith('/rest/api/3/project/')) return response(path.endsWith('/ES') ? 200 : 404, { key: 'ES' });
      if (path.includes('approximate-count')) return response(200, { count: 0 });
      if (path.startsWith('/rest/api/3/search/jql')) return response(200, { issues: [], isLast: true });
      return response(200, { issues: [], isLast: true, count: 0 });
    };
    const resolvers = createReportResolvers({ requestJira, logger: quiet(), snapshots: store, now: NOW });
    const context = { accountId: 'lead-1' };
    const payload = { projectKey: 'ES', from: '2026-10-01', to: '2026-10-31', timeZone: 'Europe/London' };
    const report = await resolvers.getReport({ payload, context });
    assert.equal(report.ok, true);
    assert.match(report.draftId, /^[0-9a-f-]{36}$/);
    const baseline = await resolvers.getReportBaseline({ payload: { ...payload, draftId: report.draftId }, context });
    assert.equal(baseline.ok, true);
    assert.ok(kvs.plain.has(`${DRAFT_PREFIX}${report.draftId}:baseline`));

    const saved = await resolvers.saveReport({ payload: { draftId: report.draftId }, context });
    assert.equal(saved.ok, true);
    const listed = await resolvers.listReports({ payload: { projectKey: 'ES' }, context });
    assert.deepEqual(listed.reports.map((r) => r.id), [saved.snapshot.id]);
    const unknown = await resolvers.listReports({ payload: { projectKey: 'NOPE' }, context });
    assert.deepEqual(unknown.error, { code: 'unknown-project' });
    const got = await resolvers.getSavedReport({ payload: { id: saved.snapshot.id }, context });
    assert.equal(got.snapshot.verified, true);
    assert.deepEqual((await resolvers.saveReport({ payload: { draftId: report.draftId } })).error, { code: 'not-signed-in' });

    // Without a store (or a viewer) the report itself is unchanged.
    const plain = await createReportResolvers({ requestJira, logger: quiet(), now: NOW }).getReport({ payload, context });
    assert.equal('draftId' in plain, false);
    assert.deepEqual((await createReportResolvers({ requestJira, logger: quiet() }).saveReport({ payload: {}, context })).error, { code: 'unavailable' });
  });

  test('a failed draft write still returns the report, without a draft id', async () => {
    const store = { saveDraft: async () => { throw Object.assign(new Error('x'), { code: 'MAX_SIZE' }); } };
    const requestJira = async (path) => (path.startsWith('/rest/api/3/project/') ? response(200, {}) : response(200, { issues: [], isLast: true, count: 0 }));
    const logger = quiet();
    const report = await createReportResolvers({ requestJira, logger, snapshots: store }).getReport({
      payload: { projectKey: 'ES', from: '2026-10-01', to: '2026-10-31' },
      context: { accountId: 'lead-1' },
    });
    assert.equal(report.ok, true);
    assert.equal(report.draftId, null);
    assert.ok(logger.lines.includes('CareSignal report: keeping the draft failed (MAX_SIZE)'));
  });

  test('page wording', () => {
    assert.equal(saveResultText({ ok: false, error: { code: 'no-draft' } }).appearance, 'error');
    assert.match(saveResultText({ ok: true, snapshot: { ranAt: '2026-11-01T09:30:00.000Z', savedAt: '2026-11-01T10:00:00.000Z' } }).text, /^Saved\./);
    assert.match(savedReportText({ period: { from: '2026-10-01', to: '2026-10-31' }, ranAt: '2026-11-01T09:30:00.000Z', savedAt: '2026-11-01T10:00:00.000Z' }), /1 Oct 2026 to 31 Oct 2026/);
    assert.equal(hashText('ab'), 'SHA-256 ab');
  });
});

// --- Manifest ----------------------------------------------------------------

describe('manifest', () => {
  const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  test('declares the two entities with their indexes, the weekly purge, and no new scope', () => {
    const entities = Object.fromEntries(manifest.app.storage.entities.map((e) => [e.name, e]));
    assert.deepEqual(Object.keys(entities).sort(), [AUDIT_ENTITY, SNAPSHOT_ENTITY].sort());
    assert.deepEqual(entities[AUDIT_ENTITY].indexes.map((i) => i.name), ['by-at', 'by-subject']);
    assert.deepEqual(entities[SNAPSHOT_ENTITY].indexes.map((i) => i.name), ['by-project', 'by-saved-at']);
    const [purge] = manifest.modules.scheduledTrigger;
    assert.equal(purge.interval, 'week');
    const fn = manifest.modules.function.find((f) => f.key === purge.function);
    assert.equal(fn.handler, 'index.auditRetentionHandler');
    assert.deepEqual(manifest.permissions.scopes, ['read:jira-work', 'write:jira-work', 'write:servicedesk-request', 'storage:app']);
  });
});
