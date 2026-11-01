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
  supportEvent,
  settingsEvent,
} from '../src/audit/events.js';
import { createAuditWriter, purgeExpired, runPurgeStep, retentionCutoff, AUDIT_ENTITY, SNAPSHOT_ENTITY, MAX_PURGE_HOPS } from '../src/audit/log.js';
import { DEFAULT_SETTINGS } from '../src/shared/settings.js';
import { retentionOptions, settingsFromForm, formDefaults as settingsFormDefaults, changeText } from '../src/frontend/settingsView.js';
import { processIssue, PROPERTY_KEY } from '../src/processing/processIssue.js';
import { processComment } from '../src/processing/processComment.js';
import { createPanelResolvers, revisionOf, supportRevisionOf } from '../src/resolvers/panel.js';
import { createSettingsResolvers } from '../src/resolvers/settings.js';
import { createReportResolvers } from '../src/resolvers/report.js';
import { readSettings as readStoredSettings, SETTINGS_KEY } from '../src/settings/store.js';
import { createSnapshotStore, buildSnapshotFiles, sealCsv, verifyCsv, DRAFT_PREFIX } from '../src/report/snapshot.js';
import { saveResultText, savedReportText, hashText, savedWhoText } from '../src/frontend/reportView.js';
import { createHandler } from '../src/trigger.js';
import { createStaffRegistry } from '../src/privacy/staff.js';
import { createCommentHandler } from '../src/commentTrigger.js';

// --- Helpers ------------------------------------------------------------------

// Events store a pseudonym, never an accountId (issue #62). This turns one
// back into the accountId through the staff register in the same fake KVS.
const whoIs = (kvs, by) => createStaffRegistry({ kvs }).resolve(by);
const PSEUDONYM_SHAPE = /^staff-[0-9a-f]{32}$/;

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
  const control = { failSet };
  const plain = new Map();
  const entities = new Map();
  const calls = [];
  const table = (name) => {
    if (!entities.has(name)) entities.set(name, new Map());
    return entities.get(name);
  };
  const INDEX = {
    [AUDIT_ENTITY]: { 'by-at': { range: 'at' }, 'by-subject': { partition: ['subject'], range: 'at' } },
    [SNAPSHOT_ENTITY]: {
      'by-project': { partition: ['projectKey'], range: 'savedAt' },
      'by-saver': { partition: ['projectKey', 'savedBy'], range: 'savedAt' },
      'by-saved-at': { range: 'savedAt' },
    },
  };
  return {
    control,
    plain,
    entities,
    calls,
    table,
    get: async (key) => plain.get(key)?.value,
    set: async (key, value, options) => {
      calls.push(['set', key, options]);
      if (options && options.keyPolicy === 'FAIL_IF_EXISTS' && plain.has(key)) throw Object.assign(new Error('exists'), { code: 'KEY_EXISTS' });
      plain.set(key, { value: structuredClone(value), options });
    },
    batchDelete: async (items) => {
      calls.push(['batchDelete', items.length]);
      assert.ok(items.length <= 25, 'batchDelete takes at most 25 keys');
      const successfulKeys = [];
      for (const item of items) {
        table(item.entityName).delete(item.key);
        successfulKeys.push({ key: item.key, entityName: item.entityName });
      }
      return { successfulKeys, failedKeys: [] };
    },
    entity: (name) => ({
      get: async (key) => structuredClone(table(name).get(key)),
      set: async (key, value, options) => {
        calls.push(['entity.set', name, key, options]);
        if (control.failSet) throw control.failSet;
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
            q.partition = opts && opts.partition ? opts.partition : null;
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
            if (def.partition) rows = rows.filter((r) => def.partition.every((attr, i) => r.value[attr] === q.partition[i]));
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

const fakeJira = ({ property = undefined, description = adf(SECRET_TEXT), comments = {}, failWrite = null } = {}) => {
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
      if (failWrite) return response(failWrite, 'no');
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
    const a = { status: 'pending', crisis: 'false', escalated: 'true', detectedAt: 't1', signals: [{ category: 'bereavement', confidence: 'high', source: 'rules', evidence: [SECRET_TEXT] }] };
    const b = { status: 'pending', crisis: 'false', escalated: 'true', detectedAt: 't2', signals: [{ category: 'financial', confidence: 'medium', source: 'llm' }] };
    const a2 = { ...a, detectedAt: 't3' };
    const first = ticketDetectionEvent('10001', {}, a, at);
    // The same result again (a retry) on top of a fresh read that already has it: no event.
    assert.equal(ticketDetectionEvent('10001', a, { ...a, detectedAt: 't9' }, '2026-11-01T10:05:00.000Z'), null);
    // The same transition again from the same stored property gives the same id.
    assert.equal(ticketDetectionEvent('10001', {}, a, '2026-11-01T10:05:00.000Z').id, first.id);
    // A to B, B to A, then A to B again: every change is its own event,
    // because each starts from a different stored check (review item 9).
    const ab = ticketDetectionEvent('10001', a, b, at);
    const ba = ticketDetectionEvent('10001', b, a2, at);
    const ab2 = ticketDetectionEvent('10001', a2, { ...b, detectedAt: 't4' }, at);
    assert.equal(new Set([first.id, ab.id, ba.id, ab2.id]).size, 4);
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

  test('checkFirst reads every known id once, all at the same time, and writes only the missing events (round 5, N-a)', async () => {
    const kvs = fakeKvs();
    const audit = createAuditWriter({ kvs, logger: quiet() });
    await audit(event(1));
    const table = new Map(kvs.table(AUDIT_ENTITY));
    let inFlight = 0;
    let most = 0;
    const gets = [];
    const sets = [];
    const store = {
      get: async (id) => {
        gets.push(id);
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return table.get(id);
      },
      set: async (id, value) => {
        sets.push(id);
        table.set(id, value);
      },
    };
    const writer = createAuditWriter({ kvs: { ...kvs, entity: (name) => (name === AUDIT_ENTITY ? store : kvs.entity(name)) }, logger: quiet() });
    const list = [event(1), event(2), event(3), { ...event(4), alsoKnownAs: [event(1).id] }];
    assert.deepEqual(await writer(list, { checkFirst: true }), { written: 2, duplicate: 2, failed: 0 });
    // Ids 1-4 (1 again as alsoKnownAs is read once), all in one round.
    assert.equal(gets.length, 4);
    assert.equal(new Set(gets).size, 4);
    assert.equal(most, 4);
    assert.deepEqual(sets, [event(2).id, event(3).id]);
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

  test('the detection event is written only after the property is stored', async () => {
    const kvs = fakeKvs();
    const jira = fakeJira({ failWrite: 403 });
    await assert.rejects(processIssue('10001', { requestJira: jira.requestJira, logger: quiet(), now: NOW, audit: createAuditWriter({ kvs, logger: quiet() }) }));
    assert.equal(storedEvents(kvs).length, 0);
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

describe('audit events from processComment, when the first audit write fails', () => {
  test('a redelivery of an already-checked comment writes its detection and re-open events', async () => {
    const kvs = fakeKvs({ failSet: Object.assign(new Error('slow down'), { code: 'RATE_LIMIT_EXCEEDED' }) });
    const audit = createAuditWriter({ kvs, logger: quiet() });
    const property = {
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
    };
    const comments = { '502': { jsdPublic: true, author: { accountId: SECRET_ACCOUNT, accountType: 'customer' }, body: adf(SECRET_TEXT) } };
    const jira = fakeJira({ property, comments });
    // No actions wanted (both off, no crisis), so the record needs nothing more.
    const settings = { ...DEFAULT_SETTINGS, addNote: false, raisePriority: false };
    const options = { requestJira: jira.requestJira, logger: quiet(), now: NOW, sleep: async () => {}, settleMs: 0, audit, settings };
    const first = await processComment('10001', '502', options);
    assert.equal(first.outcome, 'stored');
    assert.equal(first.reopened, true);
    assert.equal(first.record.reopened, true, 'the record keeps `reopened`, so the re-open event can be rebuilt');
    assert.equal(storedEvents(kvs).length, 0);
    // KVS is back; Forge delivers the comment event again (an edit, or a retry).
    kvs.control.failSet = null;
    const second = await processComment('10001', '502', options);
    assert.equal(second.reason, 'already-checked');
    assert.deepEqual(storedEvents(kvs).map((e) => e.type).sort(), ['detection', 'reopen']);
    // And once more: nothing new.
    await processComment('10001', '502', options);
    assert.equal(storedEvents(kvs).length, 2);
    assertNoSecrets(storedEvents(kvs));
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
      sleep: async () => {},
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
    // Each agent has one pseudonym, and no event holds an accountId.
    assert.ok(events.every((e) => PSEUDONYM_SHAPE.test(e.by)));
    assert.equal(events[0].by, events[2].by);
    assert.notEqual(events[0].by, events[1].by);
    assert.doesNotMatch(JSON.stringify(events), /agent-1|agent-2/);
    assert.deepEqual(
      await Promise.all(events.map(async (e) => [e.decision, e.previous, await whoIs(kvs, e.by)])),
      [
        ['confirmed', 'pending', 'agent-1'],
        ['dismissed', 'confirmed', 'agent-2'],
        ['confirmed', 'dismissed', 'agent-1'],
      ]
    );
    assertNoSecrets(events);
  });

  test('a decision whose read-back failed gets its event when the panel next loads, once', async () => {
    const kvs = fakeKvs();
    const jira = panelJira();
    let failNextGet = false;
    const requestJira = async (path, init = {}) => {
      if (failNextGet && (init.method || 'GET') === 'GET') {
        failNextGet = false;
        return response(503, null);
      }
      const r = await jira.requestJira(path, init);
      if ((init.method || 'GET') === 'PUT') failNextGet = true;
      return r;
    };
    const panel = createPanelResolvers({ sleep: async () => {}, requestJira, appRequestJira: requestJira, logger: quiet(), now: NOW, audit: createAuditWriter({ kvs, logger: quiet() }) });
    const failed = await panel.decide(req('dismiss', revisionOf(jira.state.property)));
    assert.equal(failed.ok, false);
    assert.equal(jira.state.property.status, 'dismissed', 'the decision reached the ticket');
    assert.equal(storedEvents(kvs).length, 0);
    const view = await panel.getPanel(req());
    assert.equal(view.ok, true);
    const events = storedEvents(kvs);
    assert.deepEqual(await Promise.all(events.map(async (e) => [e.type, e.decision, e.previous, await whoIs(kvs, e.by), e.at])), [
      ['decision', 'dismissed', 'unknown', 'agent-1', NOW().toISOString()],
    ]);
    // The id is the one decide would have written: rebuilding again only reads.
    assert.equal(events[0].id, decisionEvent({ issueId: '10001', decision: 'dismissed', previous: 'pending', by: 'agent-1', at: NOW().toISOString() }).id);
    const writes = kvs.calls.filter((c) => c[0] === 'entity.set').length;
    await panel.getPanel(req());
    assert.equal(kvs.calls.filter((c) => c[0] === 'entity.set').length, writes);
  });

  test('a dismissal re-opened by a comment is rebuilt from history, with the id decide used (review 2, item 3)', async () => {
    const kvs = fakeKvs();
    const jira = panelJira();
    jira.state.property = {
      ...jira.state.property,
      status: 'pending',
      history: [
        { status: 'dismissed', decidedBy: 'agent-1', decidedAt: '2026-11-01T09:00:00.000Z', reopenedAt: '2026-11-01T09:30:00.000Z', commentId: '501' },
        { status: 'dismissed', decidedBy: null, decidedAt: null, reopenedAt: 'x', commentId: '502' },
      ],
    };
    const panel = createPanelResolvers({ sleep: async () => {}, requestJira: jira.requestJira, appRequestJira: jira.requestJira, logger: quiet(), now: NOW, audit: createAuditWriter({ kvs, logger: quiet() }) });
    await panel.getPanel(req());
    const events = storedEvents(kvs);
    assert.deepEqual(await Promise.all(events.map(async (e) => [e.decision, e.previous, await whoIs(kvs, e.by), e.at])), [
      ['dismissed', 'unknown', 'agent-1', '2026-11-01T09:00:00.000Z'],
    ]);
    assert.equal(events[0].id, decisionEvent({ issueId: '10001', decision: 'dismissed', previous: 'pending', by: 'agent-1', at: '2026-11-01T09:00:00.000Z' }).id);
    await panel.getPanel(req());
    assert.equal(storedEvents(kvs).length, 1);
  });

  test('a decision written normally is not logged a second time by the panel', async () => {
    const kvs = fakeKvs();
    const jira = panelJira();
    const panel = createPanelResolvers({ sleep: async () => {}, requestJira: jira.requestJira, appRequestJira: jira.requestJira, logger: quiet(), now: NOW, audit: createAuditWriter({ kvs, logger: quiet() }) });
    await panel.decide(req('confirm', revisionOf(jira.state.property)));
    await panel.getPanel(req());
    assert.deepEqual(storedEvents(kvs).map((e) => e.previous), ['pending']);
  });

  test('a failed audit write does not fail the decision', async () => {
    const jira = panelJira();
    const panel = createPanelResolvers({
      sleep: async () => {},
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

// Issue #39: "Mark as support need" and "Move back to Priority Care" are
// decisions a person makes, so each one is logged like Confirm and Dismiss.
describe('support events from the panel (issue #39)', () => {
  const property = {
    version: 3,
    flagged: 'true',
    escalated: 'true',
    crisis: 'false',
    categories: ['disability'],
    signals: [{ category: 'disability', label: 'Disability', confidence: 'high', crisis: false, evidence: [SECRET_TEXT], source: 'rules' }],
    status: 'pending',
    detectedAt: '2026-11-01T08:00:00.000Z',
    outcome: 'priority',
    suggestedOutcome: 'support',
  };
  const panelJira = (start = property) => {
    const state = { property: structuredClone(start) };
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
  const req = (payload, accountId = 'agent-1') => ({ payload, context: { accountId, extension: { issue: { id: '10001' } } } });

  test('mark and undo are each logged once, with the status before and after, and no customer text', async () => {
    const kvs = fakeKvs();
    const jira = panelJira();
    let tick = 0;
    const panel = createPanelResolvers({
      sleep: async () => {},
      requestJira: jira.requestJira,
      appRequestJira: jira.requestJira,
      logger: quiet(),
      now: () => new Date(Date.UTC(2026, 10, 1, 10, 0, tick++)),
      audit: createAuditWriter({ kvs, logger: quiet() }),
    });
    assert.equal((await panel.markSupport(req({ revision: supportRevisionOf(jira.state.property) }))).ok, true);
    assert.equal((await panel.markSupport(req({ undo: true, revision: supportRevisionOf(jira.state.property) }, 'agent-2'))).ok, true);
    // A stale revision writes nothing and logs nothing.
    await panel.markSupport(req({ revision: 'stale' }));
    // Loading the panel afterwards does not log anything more.
    await panel.getPanel(req({}));
    const events = storedEvents(kvs).sort((a, b) => (a.at < b.at ? -1 : 1));
    // Who acted is a pseudonym (issue #62), never the accountId.
    assert.ok(events.every((e) => PSEUDONYM_SHAPE.test(e.by)));
    assert.doesNotMatch(JSON.stringify(events), /agent-1|agent-2/);
    assert.deepEqual(
      await Promise.all(events.map(async (e) => [e.type, e.decision, e.previous, e.status, await whoIs(kvs, e.by)])),
      [
        ['support', 'support-marked', 'pending', 'support', 'agent-1'],
        ['support', 'support-undone', 'support', 'pending', 'agent-2'],
      ]
    );
    assertNoSecrets(events);
  });

  test('the id comes from fixed fields, so a retry writes the same event once', async () => {
    const at = '2026-11-01T10:00:00.000Z';
    const a = supportEvent({ issueId: '10001', previous: 'pending', status: 'support', by: 'agent-1', at });
    assert.equal(supportEvent({ issueId: '10001', previous: 'unknown', status: 'support', by: 'agent-1', at }).id, a.id);
    assert.notEqual(supportEvent({ issueId: '10001', undo: true, previous: 'support', status: 'pending', by: 'agent-1', at }).id, a.id);
    assert.notEqual(decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'pending', by: 'agent-1', at }).id, a.id);
    const kvs = fakeKvs();
    const audit = createAuditWriter({ kvs, logger: quiet() });
    await audit(a);
    await audit(a);
    assert.equal(storedEvents(kvs).length, 1);
    assert.equal(storedEvents(kvs)[0].type, 'support');
  });

  test('a mark whose event was lost is repaired when the panel loads, once, never as a Confirm', async () => {
    const kvs = fakeKvs();
    const jira = panelJira();
    const panel = createPanelResolvers({ sleep: async () => {}, requestJira: jira.requestJira, appRequestJira: jira.requestJira, logger: quiet(), now: NOW });
    await panel.markSupport(req({ revision: supportRevisionOf(jira.state.property) }));
    assert.equal(jira.state.property.status, 'confirmed');
    const logged = createPanelResolvers({ sleep: async () => {}, requestJira: jira.requestJira, appRequestJira: jira.requestJira, logger: quiet(), now: NOW, audit: createAuditWriter({ kvs, logger: quiet() }) });
    await logged.getPanel(req({}));
    await logged.getPanel(req({}));
    // Rebuilt from the mark's history entry, which knows the status before.
    assert.deepEqual(storedEvents(kvs).map((e) => [e.type, e.decision, e.previous]), [['support', 'support-marked', 'pending']]);
  });

  test('a failed audit write does not fail the mark', async () => {
    const jira = panelJira();
    const panel = createPanelResolvers({
      sleep: async () => {},
      requestJira: jira.requestJira,
      appRequestJira: jira.requestJira,
      logger: quiet(),
      now: NOW,
      audit: createAuditWriter({ kvs: fakeKvs({ failSet: new Error('down') }), logger: quiet() }),
    });
    const result = await panel.markSupport(req({ revision: supportRevisionOf(jira.state.property) }));
    assert.equal(result.ok, true);
    assert.equal(jira.state.property.outcome, 'support');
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
    const input = { preset: 'water', raisePriority: true, targetPriority: { id: '2', name: 'High' }, addNote: true, aiCheck: false, monitorComments: true, showHistory: true, auditRetentionYears: 6 };
    const saved = await settings.saveSettings({ payload: { settings: input, revision: 0 }, context: { accountId: 'admin-1' } });
    assert.equal(saved.ok, true);
    const again = await settings.saveSettings({ payload: { settings: input, revision: saved.revision }, context: { accountId: 'admin-1' } });
    assert.equal(again.unchanged, true);
    const events = storedEvents(kvs);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'settings');
    assert.match(events[0].by, PSEUDONYM_SHAPE);
    assert.equal(await whoIs(kvs, events[0].by), 'admin-1');
    assert.equal(events[0].revision, 1);
    assert.deepEqual(events[0].fields, ['preset', 'aiCheck']);
    assert.deepEqual(events[0].changes, [
      { field: 'preset', from: 'energy', to: 'water' },
      { field: 'aiCheck', from: true, to: false },
    ]);
    assert.equal(kvs.table(AUDIT_ENTITY).get(events[0].id).subject, 'settings');
  });

  test('the audit log retention is an admin setting, logged in both logs', async () => {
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
    const input = { ...DEFAULT_SETTINGS, targetPriority: { id: '2', name: 'High' }, auditRetentionYears: 10 };
    const saved = await settings.saveSettings({ payload: { settings: input, revision: 0 }, context: { accountId: 'admin-1' } });
    assert.equal(saved.ok, true);
    assert.equal(saved.settings.auditRetentionYears, 10);
    assert.deepEqual(saved.audit.at(-1).changes, [{ field: 'auditRetentionYears', from: 6, to: 10 }]);
    assert.deepEqual(storedEvents(kvs)[0].changes, [{ field: 'auditRetentionYears', from: 6, to: 10 }]);
    const bad = await settings.saveSettings({ payload: { settings: { ...input, auditRetentionYears: 0 }, revision: saved.revision }, context: { accountId: 'admin-1' } });
    assert.deepEqual(bad.error, { code: 'invalid', fields: ['auditRetentionYears'] });
    // The admin page: a Select of whole years, 1 to 30, defaulting to the saved value.
    assert.deepEqual(retentionOptions()[0], { label: '1 year', value: 1 });
    assert.equal(retentionOptions().length, 30);
    assert.deepEqual(settingsFormDefaults(DEFAULT_SETTINGS, null).auditRetentionYears, { label: '6 years', value: 6 });
    assert.equal(settingsFromForm({ auditRetentionYears: { value: 8 } }, DEFAULT_SETTINGS, null).auditRetentionYears, 8);
    assert.equal(settingsFromForm({}, DEFAULT_SETTINGS, null).auditRetentionYears, 6);
    assert.equal(changeText({ field: 'auditRetentionYears', from: 6, to: 1 }), 'Audit log retention: 6 years → 1 year');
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
  const stored = (years) => async () => ({ source: 'stored', settings: { ...DEFAULT_SETTINGS, auditRetentionYears: years } });

  test('deletes audit events and snapshots older than the admin setting, in batches of 25, keeps the rest', async () => {
    const kvs = fakeKvs();
    const now = () => new Date('2032-11-02T00:00:00.000Z');
    assert.equal(retentionCutoff(now(), 6), '2026-11-02T00:00:00.000Z');
    for (let i = 0; i < 250; i += 1) kvs.table(AUDIT_ENTITY).set(`old${i}`, { at: '2026-10-01T00:00:00.000Z' });
    kvs.table(AUDIT_ENTITY).set('new', { at: '2026-11-03T00:00:00.000Z' });
    kvs.table(SNAPSHOT_ENTITY).set('oldsnap', { savedAt: '2026-01-01T00:00:00.000Z', projectKey: 'ES' });
    kvs.table(SNAPSHOT_ENTITY).set('newsnap', { savedAt: '2031-01-01T00:00:00.000Z', projectKey: 'ES' });
    const result = await runPurgeStep({ kvs, now, logger: quiet(), readSettings: stored(6), enqueue: async () => assert.fail('nothing left') });
    assert.deepEqual(result, { deleted: 251, failed: 0, complete: true });
    assert.deepEqual([...kvs.table(AUDIT_ENTITY).keys()], ['new']);
    assert.deepEqual([...kvs.table(SNAPSHOT_ENTITY).keys()], ['newsnap']);
    assert.ok(kvs.calls.filter((c) => c[0] === 'batchDelete').every((c) => c[1] <= 25));
    // A shorter setting deletes more on the next run.
    await runPurgeStep({ kvs, now, logger: quiet(), readSettings: stored(1), enqueue: async () => {} });
    assert.equal(kvs.table(AUDIT_ENTITY).size, 0);
    assert.equal(kvs.table(SNAPSHOT_ENTITY).size, 0);
  });

  test('the cutoff never rolls 29 February forward to 1 March (review 2, item 2)', () => {
    const leapDay = new Date('2028-02-29T10:00:00.000Z');
    assert.equal(retentionCutoff(leapDay, 1), '2027-02-28T10:00:00.000Z');
    assert.equal(retentionCutoff(leapDay, 30), '1998-02-28T10:00:00.000Z');
    assert.equal(retentionCutoff(leapDay, 4), '2024-02-29T10:00:00.000Z');
    assert.equal(retentionCutoff(new Date('2028-03-01T00:00:00.000Z'), 1), '2027-03-01T00:00:00.000Z');
    // An event written on 1 March 2027 is not a year old on 29 February 2028: kept.
    assert.ok('2027-03-01T09:00:00.000Z' >= retentionCutoff(leapDay, 1));
  });

  test('purges only on a retention it really read: skips newer settings and invalid values (review 2, item 1)', async () => {
    const now = () => new Date('2026-11-01T00:00:00.000Z');
    const run = async (stored) => {
      const kvs = fakeKvs();
      if (stored !== undefined) await kvs.set(SETTINGS_KEY, stored);
      kvs.table(AUDIT_ENTITY).set('eight-years', { at: '2018-11-01T00:00:00.000Z' });
      const logger = quiet();
      const result = await runPurgeStep({ kvs, now, logger, readSettings: () => readStoredSettings({ kvs, logger: quiet() }), enqueue: async () => {} });
      return { result, left: kvs.table(AUDIT_ENTITY).size, lines: logger.lines };
    };
    // A newer CareSignal stored 40 years, then the app was rolled back.
    const newer = await run({ version: 99, auditRetentionYears: 40 });
    assert.deepEqual(newer.result, { skipped: true, reason: 'newer-settings' });
    assert.equal(newer.left, 1);
    assert.ok(newer.lines.includes('CareSignal audit: retention purge skipped=1 (newer-settings)'));
    // A broken value (a string) is not read as 6 years.
    const broken = await run({ version: DEFAULT_SETTINGS.version, auditRetentionYears: '10' });
    assert.deepEqual(broken.result, { skipped: true, reason: 'invalid-retention' });
    assert.equal(broken.left, 1);
    assert.ok(broken.lines.includes('CareSignal audit: retention purge skipped=1 (invalid-retention)'));
    // Nothing stored, stored before #55 (no field), or a valid value: purges.
    assert.equal((await run(undefined)).left, 0);
    assert.equal((await run({ version: DEFAULT_SETTINGS.version, preset: 'water' })).left, 0);
    assert.equal((await run({ version: DEFAULT_SETTINGS.version, auditRetentionYears: 7 })).left, 0);
    assert.equal((await run({ version: DEFAULT_SETTINGS.version, auditRetentionYears: 10 })).left, 1);
  });

  test('nothing is deleted when the settings cannot be read', async () => {
    const kvs = fakeKvs();
    kvs.table(AUDIT_ENTITY).set('old', { at: '2000-01-01T00:00:00.000Z' });
    const logger = quiet();
    for (const readSettings of [async () => ({ source: 'fallback', settings: DEFAULT_SETTINGS }), async () => { throw new Error('x'); }]) {
      assert.deepEqual(await runPurgeStep({ kvs, logger, readSettings, enqueue: async () => {} }), { skipped: true });
    }
    assert.equal(kvs.table(AUDIT_ENTITY).size, 1);
    assert.ok(logger.lines.includes('CareSignal audit: settings could not be read; retention purge skipped'));
  });

  test('a run that hits its budget continues through the queue, up to the hop limit', async () => {
    const kvs = fakeKvs();
    for (let i = 0; i < 300; i += 1) kvs.table(AUDIT_ENTITY).set(`old${i}`, { at: '2000-01-01T00:00:00.000Z' });
    const pushed = [];
    let t = 0;
    const result = await runPurgeStep({ kvs, logger: quiet(), readSettings: stored(6), clock: () => (t += 1000), budgetMs: 1500, enqueue: async (body) => pushed.push(body) });
    assert.equal(result.complete, false);
    assert.equal(result.continued, true);
    assert.deepEqual(pushed, [{ hop: 1 }]);
    assert.ok(kvs.table(AUDIT_ENTITY).size < 300 && kvs.table(AUDIT_ENTITY).size > 0);
    // The consumer carries on until it is done.
    const done = await runPurgeStep({ kvs, logger: quiet(), readSettings: stored(6), hop: 1, enqueue: async () => assert.fail('done') });
    assert.equal(done.complete, true);
    assert.equal(kvs.table(AUDIT_ENTITY).size, 0);
    // At the hop limit it stops and says a backlog is left.
    kvs.table(AUDIT_ENTITY).set('old', { at: '2000-01-01T00:00:00.000Z' });
    const logger = quiet();
    t = 0;
    const last = await runPurgeStep({ kvs, logger, readSettings: stored(6), hop: MAX_PURGE_HOPS, clock: () => (t += 1000), budgetMs: 0, enqueue: async () => assert.fail('no more hops') });
    assert.equal(last.complete, false);
    assert.ok(logger.lines.some((l) => l.includes('left a backlog')));
  });

  test('keys that cannot be deleted stop the run without looping through the queue, and nothing throws', async () => {
    const kvs = fakeKvs();
    kvs.table(AUDIT_ENTITY).set('old', { at: '2000-01-01T00:00:00.000Z' });
    kvs.batchDelete = async (items) => ({ successfulKeys: [], failedKeys: items.map((i) => ({ ...i, error: { code: 'X', message: 'x' } })) });
    const result = await runPurgeStep({ kvs, logger: quiet(), readSettings: stored(6), enqueue: async () => assert.fail('stuck: no queue') });
    assert.deepEqual(result, { deleted: 0, failed: 1, complete: false, stuck: true });
    const broken = await purgeExpired({ kvs: { entity: () => { throw new Error('x'); } }, logger: quiet(), years: 6 });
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
    // The draft (after the viewer's pseudonym, issue #62) expires in a day
    // and holds the pseudonym, never the accountId.
    const draftSet = kvs.calls.find((c) => c[0] === 'set' && String(c[1]).startsWith(DRAFT_PREFIX));
    assert.deepEqual(draftSet[2], { ttl: { value: 1, unit: 'DAYS' } });
    assert.match(kvs.plain.get(`${DRAFT_PREFIX}${draftId}`).value.owner, /^staff-[0-9a-f]{32}$/);
    assert.doesNotMatch(JSON.stringify(kvs.plain.get(`${DRAFT_PREFIX}${draftId}`).value), /lead-1/);
    assert.equal(await store.saveBaseline(draftId, 'lead-2', { ok: true, scope: reportResult().scope }), false);
    // A baseline for another project, period or time zone is refused (review item 6).
    const other = (scope) => ({ ok: true, scope: { ...reportResult().scope, ...scope }, baseline: { tickets: 9 } });
    assert.equal(await store.saveBaseline(draftId, 'lead-1', other({ projectKey: 'OTHER' })), false);
    assert.equal(await store.saveBaseline(draftId, 'lead-1', other({ period: { from: '2026-09-01', to: '2026-09-30' } })), false);
    assert.equal(await store.saveBaseline(draftId, 'lead-1', other({ timeZone: 'UTC' })), false);
    // The matching one is stored once (FAIL_IF_EXISTS); a second one does not replace it.
    assert.equal(await store.saveBaseline(draftId, 'lead-1', other({})), true);
    assert.equal(await store.saveBaseline(draftId, 'lead-1', { ...other({}), baseline: { tickets: 1 } }), false);
    assert.equal(kvs.plain.get(`${DRAFT_PREFIX}${draftId}:baseline`).value.baseline.baseline.tickets, 9);
    assert.equal(kvs.plain.get(`${DRAFT_PREFIX}${draftId}:baseline`).options.keyPolicy, 'FAIL_IF_EXISTS');

    assert.deepEqual(await store.save(draftId, 'lead-2'), { ok: false, code: 'no-draft' });
    assert.deepEqual(await store.save('not-a-draft', 'lead-1'), { ok: false, code: 'no-draft' });
    const saved = await store.save(draftId, 'lead-1');
    assert.equal(saved.ok, true);
    const again = await store.save(draftId, 'lead-1');
    assert.equal(again.existing, true);
    assert.equal(again.snapshot.id, saved.snapshot.id);
    assert.equal(kvs.table(SNAPSHOT_ENTITY).size, 1);
    assert.equal(kvs.calls.find((c) => c[0] === 'entity.set' && c[1] === SNAPSHOT_ENTITY)[3].keyPolicy, 'FAIL_IF_EXISTS');

    assert.deepEqual(await store.list('ES', { savedBy: 'lead-2' }), []);
    const list = await store.list('ES', { savedBy: 'lead-1' });
    assert.deepEqual((await store.list('ES')).map((s) => s.id), [saved.snapshot.id]);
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

  const reportJira = ({ admins = [] } = {}) => {
    const seen = [];
    const requestJira = async (path, init, who) => {
      seen.push(path);
      if (path.startsWith('/rest/api/3/mypermissions')) return response(200, { permissions: { ADMINISTER: { havePermission: admins.includes(requestJira.viewer) } } });
      if (path.startsWith('/rest/api/3/project/')) return response(path.endsWith('/ES') ? 200 : 404, { key: 'ES' });
      return response(200, { issues: [], isLast: true, count: 0 });
    };
    requestJira.seen = seen;
    return requestJira;
  };
  const as = (jira, accountId) => {
    jira.viewer = accountId;
    return { accountId };
  };
  const PAYLOAD = { projectKey: 'ES', from: '2026-10-01', to: '2026-10-31', timeZone: 'Europe/London' };

  test('the report resolvers keep a draft per run, and save, list and fetch snapshots', async () => {
    const kvs = fakeKvs();
    const store = createSnapshotStore({ kvs, now: NOW });
    const jira = reportJira({ admins: ['admin-1'] });
    const resolvers = createReportResolvers({ requestJira: jira, logger: quiet(), snapshots: store, now: NOW });
    const report = await resolvers.getReport({ payload: PAYLOAD, context: as(jira, 'lead-1') });
    assert.equal(report.ok, true);
    assert.match(report.draftId, /^[0-9a-f-]{36}$/);
    const baseline = await resolvers.getReportBaseline({ payload: { ...PAYLOAD, draftId: report.draftId }, context: as(jira, 'lead-1') });
    assert.equal(baseline.ok, true);
    assert.ok(kvs.plain.has(`${DRAFT_PREFIX}${report.draftId}:baseline`));

    const saved = await resolvers.saveReport({ payload: { draftId: report.draftId }, context: as(jira, 'lead-1') });
    assert.equal(saved.ok, true);
    const listed = await resolvers.listReports({ payload: { projectKey: 'ES' }, context: as(jira, 'lead-1') });
    assert.equal(listed.visible, 'own');
    assert.deepEqual(listed.reports.map((r) => r.id), [saved.snapshot.id]);
    const unknown = await resolvers.listReports({ payload: { projectKey: 'NOPE' }, context: as(jira, 'lead-1') });
    assert.deepEqual(unknown.error, { code: 'unknown-project' });
    const got = await resolvers.getSavedReport({ payload: { id: saved.snapshot.id }, context: as(jira, 'lead-1') });
    assert.equal(got.snapshot.verified, true);
    assert.deepEqual((await resolvers.saveReport({ payload: { draftId: report.draftId } })).error, { code: 'not-signed-in' });

    // Without a store (or a viewer) the report itself is unchanged.
    const plain = await createReportResolvers({ requestJira: jira, logger: quiet(), now: NOW }).getReport({ payload: PAYLOAD, context: { accountId: 'lead-1' } });
    assert.equal('draftId' in plain, false);
    assert.deepEqual((await createReportResolvers({ requestJira: jira, logger: quiet() }).saveReport({ payload: {}, context: { accountId: 'x' } })).error, { code: 'unavailable' });
  });

  test('only the person who saved a report and Jira admins can list or download it (review item 1)', async () => {
    const kvs = fakeKvs();
    const store = createSnapshotStore({ kvs, now: NOW });
    const jira = reportJira({ admins: ['admin-1'] });
    const resolvers = createReportResolvers({ requestJira: jira, logger: quiet(), snapshots: store, now: NOW });
    const report = await resolvers.getReport({ payload: PAYLOAD, context: as(jira, 'lead-1') });
    const saved = await resolvers.saveReport({ payload: { draftId: report.draftId }, context: as(jira, 'lead-1') });

    // Another agent who can browse ES sees nothing, and cannot fetch it by id.
    const other = await resolvers.listReports({ payload: { projectKey: 'ES' }, context: as(jira, 'agent-2') });
    assert.deepEqual(other.reports, []);
    assert.equal(other.visible, 'own');
    assert.deepEqual((await resolvers.getSavedReport({ payload: { id: saved.snapshot.id }, context: as(jira, 'agent-2') })).error, { code: 'not-found' });

    // A Jira admin sees and fetches every saved report of the project.
    const admin = await resolvers.listReports({ payload: { projectKey: 'ES' }, context: as(jira, 'admin-1') });
    assert.equal(admin.visible, 'all');
    assert.deepEqual(admin.reports.map((r) => r.savedBy), ['lead-1']);
    assert.equal((await resolvers.getSavedReport({ payload: { id: saved.snapshot.id }, context: as(jira, 'admin-1') })).ok, true);
    assert.ok(jira.seen.includes('/rest/api/3/mypermissions?permissions=ADMINISTER'));

    assert.match(savedWhoText('own'), /only to the person who saved them and to Jira admins/);
    assert.match(savedWhoText('all'), /Jira admin/);
  });

  test('the baseline dates come from the server draft, and a baseline for another scope is not attached (review item 6)', async () => {
    const kvs = fakeKvs();
    const store = createSnapshotStore({ kvs, now: NOW });
    const jira = reportJira();
    const resolvers = createReportResolvers({ requestJira: jira, logger: quiet(), snapshots: store, now: NOW });
    const report = await resolvers.getReport({ payload: PAYLOAD, context: as(jira, 'lead-1') });
    // The draft's sample covers 10 to 12 October; the browser asks for 1 to 31.
    const key = `${DRAFT_PREFIX}${report.draftId}`;
    kvs.plain.get(key).value.result.response = { span: { from: '2026-10-10', to: '2026-10-12' } };
    const baseline = await resolvers.getReportBaseline({
      payload: { ...PAYLOAD, draftId: report.draftId, baselineFrom: '2026-10-01', baselineTo: '2026-10-31' },
      context: as(jira, 'lead-1'),
    });
    assert.deepEqual(baseline.baseline.searched, { from: '2026-10-10', to: '2026-10-12' });
    // Another project with the same draft id: computed, but never attached.
    await resolvers.getReportBaseline({ payload: { ...PAYLOAD, projectKey: 'ES', from: '2026-09-01', to: '2026-09-30', draftId: report.draftId }, context: as(jira, 'lead-1') });
    assert.deepEqual(kvs.plain.get(`${key}:baseline`).value.baseline.baseline.searched, { from: '2026-10-10', to: '2026-10-12' });
    // Without a draft, the page's dates are used as before.
    const old = await resolvers.getReportBaseline({ payload: { ...PAYLOAD, baselineFrom: '2026-10-05', baselineTo: '2026-10-06' }, context: as(jira, 'lead-1') });
    assert.deepEqual(old.baseline.searched, { from: '2026-10-05', to: '2026-10-06' });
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
  const text = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  const manifest = yaml.load(text);
  const byKey = (list, key) => (list || []).find((entry) => entry.key === key);

  test('one scheduledTrigger and one consumer list, holding the audit purge next to #44 and #56', () => {
    // js-yaml throws on duplicate keys, but check the text as well.
    assert.equal(text.match(/^  scheduledTrigger:$/gm).length, 1);
    assert.equal(text.match(/^  consumer:$/gm).length, 1);
    const purge = byKey(manifest.modules.scheduledTrigger, 'caresignal-audit-retention');
    assert.equal(purge.interval, 'day');
    assert.ok(byKey(manifest.modules.scheduledTrigger, 'caresignal-privacy-report'));
    const consumer = byKey(manifest.modules.consumer, 'caresignal-audit-purge-consumer');
    assert.equal(consumer.queue, 'caresignal-audit-purge');
    assert.ok(byKey(manifest.modules.consumer, 'caresignal-privacy-continue'));
    assert.ok(byKey(manifest.modules.consumer, 'caresignal-backfill-consumer'));
    for (const [key, handler] of [
      [purge.function, 'index.auditRetentionHandler'],
      [consumer.function, 'index.auditPurgeContinueHandler'],
    ]) {
      const fn = byKey(manifest.modules.function, key);
      assert.equal(fn.handler, handler);
      assert.equal(fn.timeoutSeconds, 120);
    }
  });

  test('declares the two entities with their indexes, and adds no scope', () => {
    const entities = Object.fromEntries(manifest.app.storage.entities.map((e) => [e.name, e]));
    assert.deepEqual(Object.keys(entities).sort(), [AUDIT_ENTITY, SNAPSHOT_ENTITY].sort());
    assert.deepEqual(entities[AUDIT_ENTITY].indexes.map((i) => i.name), ['by-at', 'by-subject']);
    assert.deepEqual(entities[SNAPSHOT_ENTITY].indexes.map((i) => i.name), ['by-project', 'by-saver', 'by-saved-at']);
    assert.deepEqual(entities[SNAPSHOT_ENTITY].indexes.find((i) => i.name === 'by-saver').partition, ['projectKey', 'savedBy']);
    assert.ok(!manifest.permissions.scopes.some((scope) => /sql|storage:(?!app$)/.test(scope)));
    assert.ok(manifest.permissions.scopes.includes('storage:app'));
  });
});
