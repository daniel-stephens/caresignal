// Tests for CareSignal's own sent reply (PR #73 review S1): an agent who is
// also the ticket's reporter sends the suggested reply with "Send reply",
// and the comment trigger must not check it like a customer comment. See
// src/processing/ownReply.js. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { processComment } from '../src/processing/processComment.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';
import { adfToText } from '../src/processing/adf.js';
import { isOwnReply, normaliseReplyText, replyGuardKey, replyCommentKey, REPLY_GUARD_MINUTES } from '../src/processing/ownReply.js';
import { createReplyResolver } from '../src/resolvers/reply.js';
import { createCommentHandler } from '../src/commentTrigger.js';
import { GUIDANCE } from '../src/detection/guidance.js';

const ISSUE_ID = '10001';
const AT = '2026-11-03T10:00:00.000Z';
// The agent raised the ticket for a phone call, so they are its reporter.
const AGENT_REPORTER = { accountId: '712020:agent-1', accountType: 'atlassian' };
const PORTAL_CUSTOMER = { accountId: 'qm:customer-1', accountType: 'customer' };
const PRIORITIES = [
  { id: '1', name: 'Highest' },
  { id: '2', name: 'High' },
  { id: '3', name: 'Medium' },
];

// CareSignal's own wording that detection reads as medical/high, with line
// breaks and blank lines as the agent may leave them in the panel.
const REPLY = `Hello,\n\n${GUIDANCE.medical.reply}\n\nKind regards,\nAlex`;

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => (body == null ? '' : JSON.stringify(body)),
});

const quiet = () => ({ log() {}, info() {}, warn() {}, error() {} });

/**
 * The ADF Jira returns for a JSM comment posted as a plain string: one
 * paragraph per block of lines (split on blank lines), and a hardBreak for
 * each single line break inside a block.
 */
const jsmAdf = (text) => ({
  type: 'doc',
  version: 1,
  content: text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((block) => ({
      type: 'paragraph',
      content: block.split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]),
    })),
});

/** A Forge KVS with get/set/delete/batchGet and a call log. */
const fakeKvs = ({ failBatch = false } = {}) => {
  const store = new Map();
  const calls = [];
  return {
    store,
    calls,
    get: async (key) => {
      calls.push(['get', key]);
      return store.has(key) ? structuredClone(store.get(key)) : undefined;
    },
    set: async (key, value, options) => {
      calls.push(['set', key]);
      if (options && options.keyPolicy === 'FAIL_IF_EXISTS' && store.has(key)) throw new Error('exists');
      store.set(key, structuredClone(value));
    },
    delete: async (key) => {
      calls.push(['delete', key]);
      store.delete(key);
    },
    batchGet: async (items) => {
      calls.push(['batchGet', items.map((i) => i.key)]);
      if (failBatch) throw new Error('kvs down');
      return {
        successfulKeys: items.filter((i) => store.has(i.key)).map((i) => ({ key: i.key, value: structuredClone(store.get(i.key)) })),
        failedKeys: [],
      };
    },
  };
};

const decided = (status, extra = {}) => ({
  version: 3,
  flagged: 'true',
  escalated: 'false',
  crisis: 'false',
  categories: ['financial'],
  signals: [{ category: 'financial', label: 'financial', confidence: 'low', crisis: false, evidence: ['bill'], source: 'rules' }],
  psr: [],
  llmStatus: 'off',
  llmError: null,
  status,
  decidedBy: 'agent-2',
  decidedAt: '2026-11-03T09:30:00.000Z',
  detectedAt: '2026-11-03T09:00:00.000Z',
  priorityChecked: false,
  priorityRaised: false,
  noteCommentId: null,
  noteError: null,
  ...extra,
});

// A ticket an agent marked as a support need (issue #39).
const markedSupport = () =>
  decided('confirmed', {
    outcome: 'support',
    supportMarked: true,
    categories: ['disability'],
    signals: [{ category: 'disability', label: 'disability', confidence: 'medium', crisis: false, evidence: ['wheelchair'], source: 'rules' }],
  });

const TICKETS = {
  dismissed: () => decided('dismissed'),
  confirmed: () => decided('confirmed'),
  'marked as a support need': markedSupport,
};

/**
 * One in-memory JSM ticket, readable as the app and as the user. A POST to
 * the JSM comment endpoint stores the plain-string body as JSM does (ADF
 * with paragraphs and hardBreaks). `beforeReturn(id)` runs after the
 * comment is stored but before the POST answers: the comment trigger
 * firing before sendReply knows the id (the race).
 */
const fakeJira = ({ property, reporter = AGENT_REPORTER, comments = {}, beforeReturn = null } = {}) => {
  const state = { property, comments: { ...comments }, calls: [], nextId: 20001 };
  const requestJira = async (path, init = {}) => {
    const method = init.method || 'GET';
    state.calls.push(`${method} ${path}`);
    if (method === 'GET' && path === `/rest/api/3/issue/${ISSUE_ID}?fields=project,created`) {
      return response(200, { id: ISSUE_ID, fields: { project: { key: 'ES', projectTypeKey: 'service_desk' }, created: AT } });
    }
    if (method === 'GET' && path.startsWith(`/rest/api/3/issue/${ISSUE_ID}?fields=`)) {
      return response(200, {
        id: ISSUE_ID,
        fields: { summary: 'Bill', description: jsmAdf('Please check my bill.'), priority: { id: '3', name: 'Medium' }, project: { key: 'ES', projectTypeKey: 'service_desk' }, reporter },
      });
    }
    const one = method === 'GET' && path.match(/^\/rest\/api\/3\/issue\/10001\/comment\/(\d+)$/);
    if (one) {
      const c = state.comments[one[1]];
      return c ? response(200, { id: one[1], ...c }) : response(404, null);
    }
    if (path === `/rest/api/3/issue/${ISSUE_ID}/properties/${PROPERTY_KEY}`) {
      if (method === 'GET') return state.property === undefined ? response(404, null) : response(200, { value: structuredClone(state.property) });
      state.property = JSON.parse(init.body);
      return response(200, {});
    }
    if (method === 'GET' && path.endsWith('/editmeta')) return response(200, { fields: { priority: { allowedValues: PRIORITIES } } });
    if (method === 'PUT') return response(204, null);
    if (method === 'GET' && path.includes('/comment?')) return response(200, { comments: [] });
    if (method === 'POST' && path === `/rest/servicedeskapi/request/${ISSUE_ID}/comment`) {
      const body = JSON.parse(init.body);
      const id = String(state.nextId++);
      // An internal note posted by processComment is stored too, but only
      // the public reply matters here.
      state.comments[id] = { body: jsmAdf(body.body), author: AGENT_REPORTER, jsdPublic: body.public === true };
      if (beforeReturn) await beforeReturn(id);
      return response(201, { id, public: body.public === true });
    }
    if (method === 'DELETE') return response(204, null);
    return response(404, null);
  };
  const writes = () => state.calls.filter((c) => !c.startsWith('GET'));
  return { state, requestJira, writes };
};

const check = (jira, kvs, commentId) =>
  processComment(ISSUE_ID, commentId, {
    requestJira: jira.requestJira,
    kvs,
    logger: quiet(),
    sleep: async () => {},
    now: () => new Date(AT),
  });

const sendAs = (jira, kvs, now = () => new Date(AT)) => {
  const sendReply = createReplyResolver({ requestJira: jira.requestJira, kvs, logger: quiet(), now });
  return (text) => sendReply({ payload: { text }, context: { accountId: AGENT_REPORTER.accountId, extension: { issue: { id: ISSUE_ID } } } });
};

describe('normalising the reply text (both sides)', () => {
  test('the JSM ADF of a plain-string reply reads back to the same normalised text', () => {
    for (const text of [REPLY, 'One line.', 'A\nB\n\n\nC', 'Windows\r\nline\r\n\r\nends', '  padded  \n\n  lines\t\there  ', `${GUIDANCE.medical.reply}\n`]) {
      const back = adfToText(jsmAdf(text.trim()));
      assert.equal(normaliseReplyText(back), normaliseReplyText(text), JSON.stringify(text));
      assert.equal(replyGuardKey(ISSUE_ID, back), replyGuardKey(ISSUE_ID, text.trim()));
    }
  });

  test('the ADF really has paragraphs and hardBreaks', () => {
    const doc = jsmAdf('A\nB\n\nC');
    assert.deepEqual(
      doc.content.map((p) => p.content.map((n) => n.type)),
      [['text', 'hardBreak', 'text'], ['text']]
    );
    assert.equal(adfToText(doc), 'A\nB\nC');
  });

  test('whitespace, line endings and NFC are normalised; words are not', () => {
    assert.equal(normaliseReplyText(' a \r\n\r\n b c\t'), 'a b c');
    assert.equal(normaliseReplyText('café'), normaliseReplyText('café'));
    assert.notEqual(replyGuardKey(ISSUE_ID, 'Hello there.'), replyGuardKey(ISSUE_ID, 'Hello there!'));
  });
});

describe('the agent is the reporter: our own sent reply is skipped as own-reply', () => {
  test('without the check, the reply would re-open or escalate the ticket (the bug S1 describes)', async () => {
    const jira = fakeJira({ property: decided('dismissed'), comments: { 20001: { body: jsmAdf(REPLY), author: AGENT_REPORTER, jsdPublic: true } } });
    const result = await check(jira, undefined, '20001');
    assert.equal(result.outcome, 'stored');
    assert.equal(result.reopened, true);
  });

  for (const [name, property] of Object.entries(TICKETS)) {
    test(`${name}: not re-opened, escalated or noted, and nothing is written`, async () => {
      const kvs = fakeKvs();
      const before = property();
      const jira = fakeJira({ property: before });
      const sent = await sendAs(jira, kvs)(REPLY);
      assert.equal(sent.ok, true);
      const commentId = '20001';
      assert.ok(jira.state.comments[commentId], 'the reply is on the ticket');
      const writesBefore = jira.writes().length;
      const result = await check(jira, kvs, commentId);
      assert.deepEqual(result, { outcome: 'skipped', reason: 'own-reply', errors: [] });
      assert.deepEqual(jira.state.property, before, 'the property is unchanged');
      assert.equal(jira.writes().length, writesBefore, 'no PUT, no note, no property write');
      assert.equal(kvs.calls.filter((c) => c[0] === 'batchGet').length, 1, 'one storage read');
    });
  }

  test('the race: the comment trigger runs before the POST has returned', async () => {
    const kvs = fakeKvs();
    const before = decided('dismissed');
    let raced = null;
    const jira = fakeJira({
      property: before,
      beforeReturn: async (id) => {
        // No comment marker yet: sendReply does not know the id.
        assert.equal(kvs.store.has(replyCommentKey(ISSUE_ID, id)), false);
        raced = await check(jira, kvs, id);
      },
    });
    const sent = await sendAs(jira, kvs)(REPLY);
    assert.equal(sent.ok, true);
    assert.deepEqual(raced, { outcome: 'skipped', reason: 'own-reply', errors: [] });
    assert.deepEqual(jira.state.property, before);
    assert.ok(!jira.state.calls.some((c) => c.startsWith('PUT')), 'no priority change');
  });

  test('the comment-id marker alone is enough (stored text that no longer matches ours)', async () => {
    const kvs = fakeKvs();
    const before = decided('dismissed');
    const jira = fakeJira({ property: before });
    await sendAs(jira, kvs)(REPLY);
    // JSM rendered the text differently, so the text hash no longer matches.
    jira.state.comments['20001'].body = jsmAdf(`${REPLY} (rendered)`);
    const result = await check(jira, kvs, '20001');
    assert.equal(result.reason, 'own-reply');
    assert.deepEqual(jira.state.property, before);
  });

  test('through the comment trigger handler, with its storage', async () => {
    const kvs = fakeKvs();
    const before = decided('confirmed');
    const jira = fakeJira({ property: before });
    // The handler runs on the real clock.
    await sendAs(jira, kvs, () => new Date())(REPLY);
    const lines = [];
    const logger = { ...quiet(), log: (l) => lines.push(l) };
    const handler = createCommentHandler({ requestJira: jira.requestJira, logger, llm: false, kvs });
    await handler({ issue: { id: ISSUE_ID }, comment: { id: '20001', jsdPublic: true, author: AGENT_REPORTER }, selfGenerated: false });
    assert.ok(lines.some((l) => l.includes('skipped (own-reply)')), lines.join('\n'));
    assert.deepEqual(jira.state.property, before);
  });

  test('older than REPLY_GUARD_MINUTES: no longer recognised', async () => {
    const kvs = fakeKvs();
    kvs.store.set(replyGuardKey(ISSUE_ID, REPLY), { state: 'sent', at: AT });
    const later = () => new Date(Date.parse(AT) + REPLY_GUARD_MINUTES * 60 * 1000 + 1000);
    assert.equal(await isOwnReply({ kvs, issueId: ISSUE_ID, commentId: '20001', text: REPLY, now: later, logger: quiet() }), false);
    assert.equal(await isOwnReply({ kvs, issueId: ISSUE_ID, commentId: '20001', text: REPLY, now: () => new Date(AT), logger: quiet() }), true);
  });
});

describe('everything else is checked exactly as before', () => {
  test('a comment by the same agent-reporter with different text is still processed', async () => {
    const kvs = fakeKvs();
    const jira = fakeJira({ property: decided('dismissed') });
    await sendAs(jira, kvs)(REPLY);
    jira.state.comments['20005'] = { body: jsmAdf('My husband died last month and I cannot pay the bill.'), author: AGENT_REPORTER, jsdPublic: true };
    const result = await check(jira, kvs, '20005');
    assert.equal(result.outcome, 'stored');
    assert.notEqual(result.reason, 'own-reply');
  });

  test('a portal customer comment costs no storage read and is processed, even with the same words', async () => {
    const kvs = fakeKvs();
    const jira = fakeJira({ property: decided('dismissed'), reporter: PORTAL_CUSTOMER });
    await sendAs(jira, kvs)(REPLY);
    jira.state.comments['20005'] = { body: jsmAdf(REPLY), author: PORTAL_CUSTOMER, jsdPublic: true };
    const result = await check(jira, kvs, '20005');
    assert.equal(result.outcome, 'stored');
    assert.equal(kvs.calls.filter((c) => c[0] === 'batchGet').length, 0);
  });

  test('a ticket with no CareSignal property: deferred as before, no storage read', async () => {
    const kvs = fakeKvs();
    const jira = fakeJira({ property: undefined, comments: { 20001: { body: jsmAdf(REPLY), author: AGENT_REPORTER, jsdPublic: true } } });
    const result = await check(jira, kvs, '20001');
    assert.equal(result.outcome, 'deferred');
    assert.equal(kvs.calls.length, 0);
  });

  test('an agent who is not the reporter: still not-customer, no storage read', async () => {
    const kvs = fakeKvs();
    const jira = fakeJira({ property: decided('dismissed'), reporter: PORTAL_CUSTOMER });
    await sendAs(jira, kvs)(REPLY);
    const result = await check(jira, kvs, '20001');
    assert.equal(result.reason, 'not-customer');
    assert.equal(kvs.calls.filter((c) => c[0] === 'batchGet').length, 0);
  });

  test('storage down: the comment is checked as usual', async () => {
    const kvs = fakeKvs({ failBatch: true });
    const jira = fakeJira({ property: decided('dismissed'), comments: { 20001: { body: jsmAdf(REPLY), author: AGENT_REPORTER, jsdPublic: true } } });
    const result = await check(jira, kvs, '20001');
    assert.equal(result.outcome, 'stored');
  });

  test('nothing stored by sendReply holds the reply text or the accountId', async () => {
    const kvs = fakeKvs();
    const jira = fakeJira({ property: decided('dismissed') });
    await sendAs(jira, kvs)(REPLY);
    const all = JSON.stringify([...kvs.store.entries()]);
    assert.equal(all.includes('regards'), false);
    assert.equal(all.includes(AGENT_REPORTER.accountId), false);
    assert.deepEqual([...kvs.store.keys()].sort(), [replyCommentKey(ISSUE_ID, '20001'), replyGuardKey(ISSUE_ID, REPLY)].sort());
  });
});
