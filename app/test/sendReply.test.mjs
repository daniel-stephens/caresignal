// Tests for "Send reply" (issue #40): the sendReply resolver
// (src/resolvers/reply.js), its audit event, the shared length rule and the
// panel helpers in src/frontend/view.js. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createReplyResolver,
  replyGuardKey,
  replyCommentKey,
  REPLY_GUARD_PREFIX,
  REPLY_GUARD_MINUTES,
  REPLY_UNCLEAR_MINUTES,
  SENDING_STALE_MS,
  REPLY_ERROR,
} from '../src/resolvers/reply.js';
import { defineResolvers, userRequester, appRequester } from '../src/resolvers/index.js';
import { checkReply, MAX_REPLY_CHARS, REPLY_EMPTY, REPLY_TOO_LONG } from '../src/shared/reply.js';
import { replySentEvent, cleanEvent, EVENT_TYPES } from '../src/audit/events.js';
import { createAuditWriter, AUDIT_ENTITY } from '../src/audit/log.js';
import {
  sendReplyButton,
  replyDraftCheck,
  replyErrorText,
  replyNotice,
  replyTooLongText,
  SEND_REPLY_LABEL,
  SEND_REPLY_CRISIS_LABEL,
  REPLY_SENT_TEXT,
  REPLY_ALREADY_SENT_TEXT,
  REPLY_HELP,
  SEND_UNKNOWN,
  formatTime,
} from '../src/frontend/view.js';
import { NEEDS_AUTHENTICATION_ERR } from '../src/resolvers/panel.js';

const ISSUE_ID = '10001';
const ACCOUNT = '712020:agent-1';
const REPLY = 'I am so sorry to hear about your husband. We will hold your account while you sort things out.';
const REPLY_PATH = `/rest/servicedeskapi/request/${ISSUE_ID}/comment`;
const AT = '2026-11-03T10:00:00.000Z';

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => '',
});

const quiet = () => {
  const lines = [];
  const add = (...args) => lines.push(args.join(' '));
  return { lines, log: add, info: add, warn: add, error: add };
};

/**
 * A fake Jira, as the user: the issue read (project type) and the JSM
 * comment endpoint. `post` picks the answer to the POST (a status, or a
 * function that throws).
 */
const fakeJira = ({ projectTypeKey = 'service_desk', issueStatus = 200, post = 201 } = {}) => {
  const state = { calls: [], posted: [] };
  const requestJira = async (path, init = {}) => {
    const method = init.method || 'GET';
    state.calls.push({ method, path, init });
    if (method === 'GET' && path === `/rest/api/3/issue/${ISSUE_ID}?fields=project,created`) {
      if (issueStatus !== 200) return response(issueStatus, null);
      return response(200, { id: ISSUE_ID, fields: { project: { key: 'ES', projectTypeKey }, created: '2026-11-01T09:00:00.000Z' } });
    }
    if (method === 'POST' && path === REPLY_PATH) {
      if (typeof post === 'function') return post();
      if (post >= 200 && post < 300) {
        const id = String(30000 + state.posted.length);
        state.posted.push(JSON.parse(init.body));
        return response(post, { id, public: true });
      }
      return response(post, null);
    }
    return response(404, null);
  };
  return { state, requestJira };
};

/**
 * A plain Forge KVS: get/set (FAIL_IF_EXISTS, OVERRIDE, ttl)/delete. With
 * `clock` (returns ms) a key with a ttl expires; `honourTtl: false` keeps an
 * expired key, like a ttl that is not applied exactly.
 */
const UNIT_MS = { SECONDS: 1000, MINUTES: 60000, HOURS: 3600000, DAYS: 86400000 };
const fakeKvs = ({ failSet = false, failGet = false, clock = null, honourTtl = true, failSetFor = null } = {}) => {
  const store = new Map();
  const calls = [];
  const live = (key) => {
    const item = store.get(key);
    if (!item) return false;
    if (clock && honourTtl && item.expires != null && clock() >= item.expires) {
      store.delete(key);
      return false;
    }
    return true;
  };
  return {
    store,
    calls,
    get: async (key) => {
      calls.push(['get', key]);
      if (failGet) throw new Error('kvs down');
      return live(key) ? structuredClone(store.get(key).value) : undefined;
    },
    set: async (key, value, options) => {
      calls.push(['set', key, value, options]);
      if (failSet || (failSetFor && failSetFor(key, value, options))) throw new Error('kvs down');
      if (options && options.keyPolicy === 'FAIL_IF_EXISTS' && live(key)) throw Object.assign(new Error('exists'), { code: 'KEY_EXISTS' });
      const ttl = options && options.ttl;
      const expires = clock && ttl ? clock() + ttl.value * UNIT_MS[ttl.unit] : null;
      store.set(key, { value: structuredClone(value), options, expires });
    },
    delete: async (key) => {
      calls.push(['delete', key]);
      store.delete(key);
    },
  };
};

const recordingAudit = () => {
  const events = [];
  const audit = async (input) => {
    events.push(...(Array.isArray(input) ? input : [input]).filter(Boolean));
    return { written: 1, duplicate: 0, failed: 0 };
  };
  return { events, audit };
};

const request = (payload = { text: REPLY }, context = {}) => ({
  payload,
  context: { accountId: ACCOUNT, extension: { issue: { id: ISSUE_ID } }, ...context },
});

const setup = (options = {}) => {
  const jira = fakeJira(options.jira);
  const kvs = options.kvs || fakeKvs();
  const { events, audit } = recordingAudit();
  const logger = quiet();
  const now = options.now || (() => new Date(AT));
  const sendReply = createReplyResolver({ requestJira: jira.requestJira, kvs, audit, logger, now });
  return { jira, kvs, events, logger, sendReply };
};

const posts = (jira) => jira.state.calls.filter((c) => c.method === 'POST');

describe('checkReply (shared length rule)', () => {
  test('trims, refuses empty and whitespace-only text and non-strings', () => {
    assert.deepEqual(checkReply('  Hello  '), { ok: true, text: 'Hello' });
    for (const bad of ['', '   ', '\n\t ', null, undefined, 42, { text: 'x' }, ['x']]) {
      assert.deepEqual(checkReply(bad), { ok: false, code: REPLY_EMPTY }, `refuses ${JSON.stringify(bad)}`);
    }
  });

  test('caps the length at MAX_REPLY_CHARS, after trimming', () => {
    assert.ok(MAX_REPLY_CHARS <= 32767, 'under the Jira comment limit');
    assert.equal(checkReply('a'.repeat(MAX_REPLY_CHARS)).ok, true);
    assert.equal(checkReply(`  ${'a'.repeat(MAX_REPLY_CHARS)}  `).ok, true, 'spaces around do not count');
    assert.deepEqual(checkReply('a'.repeat(MAX_REPLY_CHARS + 1)), { ok: false, code: REPLY_TOO_LONG });
  });
});

describe('sendReply resolver', () => {
  test('posts the trimmed text as a PUBLIC JSM comment and returns ok', async () => {
    const { jira, sendReply, events } = setup();
    const result = await sendReply(request({ text: `  ${REPLY}\n` }));
    assert.deepEqual(result, { ok: true, sentAt: AT });
    const [post] = posts(jira);
    assert.equal(post.path, REPLY_PATH);
    assert.deepEqual(JSON.parse(post.init.body), { body: REPLY, public: true });
    assert.equal(post.init.headers['Content-Type'], 'application/json');
    assert.equal(events.length, 1);
  });

  test('checks first, as the user, that the ticket is a service desk ticket they can see', async () => {
    const { jira, sendReply } = setup();
    await sendReply(request());
    assert.equal(jira.state.calls[0].method, 'GET');
    assert.equal(jira.state.calls[0].path, `/rest/api/3/issue/${ISSUE_ID}?fields=project,created`);
  });

  test('takes the ticket from the Forge context, never from the payload', async () => {
    const { jira, sendReply } = setup();
    await sendReply(request({ text: REPLY, issueId: '99999', issueKey: 'OTHER-1' }));
    assert.equal(posts(jira).length, 1);
    assert.equal(posts(jira)[0].path, REPLY_PATH);
  });

  test('runs through asUser only, never asApp (wired in defineResolvers)', async () => {
    const calls = { asUser: 0, asApp: 0, routes: [] };
    const requester = (who) => async (route, init = {}) => {
      calls.routes.push({ who, path: route.value, method: init.method || 'GET' });
      if ((init.method || 'GET') === 'GET') return response(200, { fields: { project: { projectTypeKey: 'service_desk' } } });
      return response(201, { id: '30000' });
    };
    const api = {
      asUser: () => {
        calls.asUser += 1;
        return { requestJira: requester('user') };
      },
      asApp: () => {
        calls.asApp += 1;
        return { requestJira: requester('app') };
      },
    };
    const defs = {};
    const resolver = { define: (name, fn) => (defs[name] = fn), getDefinitions: () => defs };
    const { audit, events } = recordingAudit();
    defineResolvers(resolver, {
      requestJira: userRequester(api),
      appRequestJira: appRequester(api),
      kvs: fakeKvs(),
      audit,
      logger: quiet(),
    });
    const result = await defs.sendReply(request());
    assert.equal(result.ok, true);
    assert.equal(calls.asApp, 0, 'never as the app');
    assert.ok(calls.asUser >= 2);
    assert.ok(calls.routes.every((r) => r.who === 'user'));
    assert.ok(calls.routes.some((r) => r.method === 'POST' && r.path === REPLY_PATH));
    assert.equal(events.length, 1);
  });

  describe('error paths post nothing', () => {
    const fails = async (options, req, code) => {
      const ctx = setup(options);
      const result = await ctx.sendReply(req);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, code);
      assert.equal(ctx.jira.state.posted.length, 0, 'nothing posted');
      assert.equal(ctx.events.length, 0, 'nothing audited');
      // Never the reply text in a log line.
      assert.ok(ctx.logger.lines.every((l) => !l.includes('husband')));
      return ctx;
    };

    test('not signed in', () => fails({}, request({ text: REPLY }, { accountId: undefined }), 'not-signed-in'));
    test('no ticket in the context', () => fails({}, { payload: { text: REPLY }, context: { accountId: ACCOUNT } }, 'no-issue'));
    test('empty text', () => fails({}, request({ text: '' }), REPLY_ERROR.EMPTY));
    test('whitespace-only text', () => fails({}, request({ text: '  \n  ' }), REPLY_ERROR.EMPTY));
    test('no text, or not a string', async () => {
      await fails({}, request({}), REPLY_ERROR.EMPTY);
      await fails({}, request({ text: { body: REPLY } }), REPLY_ERROR.EMPTY);
    });
    test('too long', () => fails({}, request({ text: 'a'.repeat(MAX_REPLY_CHARS + 1) }), REPLY_ERROR.TOO_LONG));
    test('a ticket the user cannot see (404)', () => fails({ jira: { issueStatus: 404 } }, request(), 'not-found'));
    test('no permission to read the ticket (403)', () => fails({ jira: { issueStatus: 403 } }, request(), 'no-permission'));
    test('not a service desk ticket', () => fails({ jira: { projectTypeKey: 'software' } }, request(), REPLY_ERROR.NOT_SERVICE_DESK));

    test('no permission to comment (403 from the POST): the guard is released', async () => {
      const ctx = setup({ jira: { post: 403 } });
      const result = await ctx.sendReply(request());
      assert.deepEqual(result.error, { code: 'no-permission', status: 403 });
      assert.equal(ctx.kvs.store.size, 0, 'a 4xx releases the claim, so the agent can try again');
      assert.equal(ctx.events.length, 0);
    });

    test('ticket gone at the POST (404)', async () => {
      const ctx = setup({ jira: { post: 404 } });
      assert.equal((await ctx.sendReply(request())).error.code, 'not-found');
      assert.equal(ctx.kvs.store.size, 0);
    });

    test('rate limited (429) is "try again", and released', async () => {
      const ctx = setup({ jira: { post: 429 } });
      assert.equal((await ctx.sendReply(request())).error.code, 'try-again');
      assert.equal(ctx.kvs.store.size, 0);
    });

    test('a permanent 4xx (400, 409, 413) is "rejected", with its status, and released (review N2)', async () => {
      for (const status of [400, 409, 413]) {
        const ctx = setup({ jira: { post: status } });
        const result = await ctx.sendReply(request());
        assert.deepEqual(result.error, { code: REPLY_ERROR.REJECTED, status });
        assert.equal(ctx.kvs.store.size, 0, 'nothing was stored, so the claim is released');
        assert.ok(ctx.logger.lines.some((l) => l.includes(`HTTP ${status}`)));
      }
    });

    test('a 5xx may have stored the comment: the claim stays, so a retry cannot post twice', async () => {
      const ctx = setup({ jira: { post: 503 } });
      assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.UNCLEAR);
      assert.equal(ctx.kvs.store.size, 1);
      // The retry finds the claim and does not post.
      assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.UNCLEAR);
      assert.equal(posts(ctx.jira).length, 1, 'one POST only');
    });

    test('a network error at the POST keeps the claim too', async () => {
      const ctx = setup({
        jira: {
          post: () => {
            throw new Error('socket hang up');
          },
        },
      });
      assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.UNCLEAR);
      assert.equal(ctx.kvs.store.size, 1);
    });

    test('storage down: nothing is posted, because the double-send guard cannot work (review N1)', async () => {
      const ctx = setup({ kvs: fakeKvs({ failSet: true }) });
      assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.NOT_PREPARED);
      assert.equal(posts(ctx.jira).length, 0);
    });
  });

  test("Forge's consent error is rethrown, so Forge shows Allow access", async () => {
    const consent = Object.assign(new Error('needs auth'), { name: NEEDS_AUTHENTICATION_ERR });
    const kvs = fakeKvs();
    const sendReply = createReplyResolver({
      requestJira: async () => {
        throw consent;
      },
      kvs,
      logger: quiet(),
    });
    await assert.rejects(sendReply(request()), (e) => e === consent);
    assert.equal(kvs.store.size, 0);
  });

  test('a consent error at the POST releases the claim', async () => {
    const consent = Object.assign(new Error('needs auth'), { name: NEEDS_AUTHENTICATION_ERR });
    const ctx = setup({
      jira: {
        post: () => {
          throw consent;
        },
      },
    });
    await assert.rejects(ctx.sendReply(request()), (e) => e === consent);
    assert.equal(ctx.kvs.store.size, 0);
  });

  describe('double sends', () => {
    test('a second send of the same text posts nothing and says it was already sent', async () => {
      const ctx = setup();
      assert.equal((await ctx.sendReply(request())).ok, true);
      const again = await ctx.sendReply(request({ text: `${REPLY}  ` }));
      assert.deepEqual(again, { ok: true, duplicate: true });
      assert.equal(posts(ctx.jira).length, 1, 'one comment only');
      assert.equal(ctx.events.length, 1, 'one audit event only');
    });

    test('two clicks at the same time post once', async () => {
      const ctx = setup();
      const [a, b] = await Promise.all([ctx.sendReply(request()), ctx.sendReply(request())]);
      assert.equal(posts(ctx.jira).length, 1);
      const results = [a, b];
      assert.equal(results.filter((r) => r.ok && !r.duplicate).length, 1, 'one real send');
      // The other one either saw the claim being sent, or saw it sent.
      const other = results.find((r) => !(r.ok && !r.duplicate));
      assert.ok(other.duplicate === true || other.error.code === REPLY_ERROR.IN_PROGRESS);
    });

    test('the guard is a short-lived key per ticket and text hash: FAIL_IF_EXISTS, a ttl, no text, no accountId', async () => {
      const ctx = setup();
      await ctx.sendReply(request());
      const key = replyGuardKey(ISSUE_ID, REPLY);
      assert.ok(key.startsWith(`${REPLY_GUARD_PREFIX}${ISSUE_ID}:`));
      assert.match(key, /^caresignal-reply-sent:10001:[0-9a-f]{32}$/);
      const claim = ctx.kvs.calls.find((c) => c[0] === 'set' && c[3].keyPolicy === 'FAIL_IF_EXISTS');
      assert.equal(claim[1], key);
      assert.deepEqual(claim[3].ttl, { value: REPLY_GUARD_MINUTES, unit: 'MINUTES' });
      const stored = ctx.kvs.store.get(key);
      assert.equal(stored.value.state, 'sent');
      assert.deepEqual(stored.options.ttl, { value: REPLY_GUARD_MINUTES, unit: 'MINUTES' });
      const all = JSON.stringify([...ctx.kvs.store.entries()]);
      assert.equal(all.includes('husband'), false, 'no reply text in storage');
      assert.equal(all.includes(ACCOUNT), false, 'no accountId in storage');
    });

    test('a different text, or the same text on another ticket, is a different key', () => {
      assert.notEqual(replyGuardKey(ISSUE_ID, REPLY), replyGuardKey(ISSUE_ID, `${REPLY} Thanks.`));
      assert.notEqual(replyGuardKey(ISSUE_ID, REPLY), replyGuardKey('10002', REPLY));
    });

    test('a whitespace-only difference is the same reply', async () => {
      const ctx = setup();
      await ctx.sendReply(request({ text: 'Line one.\nLine two.' }));
      const again = await ctx.sendReply(request({ text: 'Line one.\r\n\n  Line two.' }));
      assert.deepEqual(again, { ok: true, duplicate: true });
      assert.equal(posts(ctx.jira).length, 1);
    });

    test('after a successful post, the new comment id is marked: no text, no accountId', async () => {
      const ctx = setup();
      await ctx.sendReply(request());
      const marker = ctx.kvs.store.get(replyCommentKey(ISSUE_ID, '30000'));
      assert.ok(marker, 'the comment marker is stored');
      assert.deepEqual(marker.value, { at: AT });
      assert.deepEqual(marker.options.ttl, { value: REPLY_GUARD_MINUTES, unit: 'MINUTES' });
      assert.equal(replyCommentKey(ISSUE_ID, '30000'), 'caresignal-reply-comment:10001:30000');
    });

    test('the guard is written before the post, the marker after it', async () => {
      const order = [];
      const kvs = fakeKvs();
      const set = kvs.set;
      kvs.set = async (key, ...rest) => {
        order.push(`set ${key.startsWith(REPLY_GUARD_PREFIX) ? 'guard' : 'marker'}`);
        return set(key, ...rest);
      };
      const jira = fakeJira();
      const requestJira = async (path, init = {}) => {
        if (init.method === 'POST') order.push('post');
        return jira.requestJira(path, init);
      };
      const sendReply = createReplyResolver({ requestJira, kvs, logger: quiet(), now: () => new Date(AT) });
      assert.equal((await sendReply(request())).ok, true);
      assert.deepEqual(order, ['set guard', 'post', 'set guard', 'set marker']);
    });

    test('a failed comment marker still reports the reply as sent', async () => {
      const ctx = setup({ kvs: fakeKvs({ failSetFor: (key) => key.startsWith('caresignal-reply-comment:') }) });
      const result = await ctx.sendReply(request());
      assert.deepEqual(result, { ok: true, sentAt: AT });
      assert.equal(posts(ctx.jira).length, 1);
    });

    test('an edited reply can be sent after the first one', async () => {
      const ctx = setup();
      await ctx.sendReply(request());
      const second = await ctx.sendReply(request({ text: `${REPLY} One more thing.` }));
      assert.equal(second.ok, true);
      assert.equal(second.duplicate, undefined);
      assert.equal(posts(ctx.jira).length, 2);
    });
  });

  describe('audit', () => {
    test('records "reply sent" with the ticket, the comment id, who and when, and no text', async () => {
      const ctx = setup();
      await ctx.sendReply(request());
      const [event] = ctx.events;
      assert.equal(event.type, 'reply');
      assert.equal(event.action, 'reply-sent');
      assert.equal(event.issueId, ISSUE_ID);
      assert.equal(event.commentId, '30000');
      assert.equal(event.at, AT);
      assert.equal(event.by, ACCOUNT, 'the writer swaps it for a pseudonym');
      assert.equal(JSON.stringify(event).includes('husband'), false);
      assert.deepEqual(Object.keys(event).sort(), ['action', 'at', 'by', 'commentId', 'id', 'issueId', 'type']);
    });

    test('the event id never hashes `by`', () => {
      const a = replySentEvent({ issueId: ISSUE_ID, commentId: '30000', by: 'agent-a', at: AT });
      const b = replySentEvent({ issueId: ISSUE_ID, commentId: '30000', by: 'agent-b', at: AT });
      assert.equal(a.id, b.id);
      assert.notEqual(a.id, replySentEvent({ issueId: ISSUE_ID, commentId: '30001', by: 'agent-a', at: AT }).id);
    });

    test('cleanEvent keeps the reply event and drops any text put on it', () => {
      assert.ok(EVENT_TYPES.includes('reply'));
      const event = { ...replySentEvent({ issueId: ISSUE_ID, commentId: '30000', by: 'staff-0123456789abcdef0123456789abcdef', at: AT }), text: REPLY, body: REPLY };
      const clean = cleanEvent(event);
      assert.equal(clean.type, 'reply');
      assert.equal(clean.action, 'reply-sent');
      assert.equal(clean.by, 'staff-0123456789abcdef0123456789abcdef');
      assert.equal(JSON.stringify(clean).includes('husband'), false);
    });

    test('through the real audit writer, the stored event has a pseudonym and no text or accountId', async () => {
      const table = new Map();
      const kvs = {
        entity: () => ({
          get: async (key) => table.get(key),
          set: async (key, value, options) => {
            if (options.keyPolicy === 'FAIL_IF_EXISTS' && table.has(key)) throw new Error('exists');
            table.set(key, value);
          },
        }),
      };
      const staff = { pseudonymFor: async () => 'staff-0123456789abcdef0123456789abcdef' };
      const audit = createAuditWriter({ kvs, staff, logger: quiet() });
      const jira = fakeJira();
      const sendReply = createReplyResolver({ requestJira: jira.requestJira, kvs: fakeKvs(), audit, logger: quiet(), now: () => new Date(AT) });
      assert.equal((await sendReply(request())).ok, true);
      assert.equal(table.size, 1);
      const [record] = [...table.values()];
      assert.equal(record.kind, 'reply');
      assert.equal(record.subject, `issue:${ISSUE_ID}`);
      assert.equal(record.details.by, 'staff-0123456789abcdef0123456789abcdef');
      const text = JSON.stringify(record);
      assert.equal(text.includes('husband'), false);
      assert.equal(text.includes(ACCOUNT), false);
      assert.equal(AUDIT_ENTITY, 'audit-event');
    });

    test('a failed send writes no audit event', async () => {
      const ctx = setup({ jira: { post: 403 } });
      await ctx.sendReply(request());
      assert.equal(ctx.events.length, 0);
    });
  });

  test('never changes the ticket status or the CareSignal property', async () => {
    const { jira, sendReply } = setup();
    await sendReply(request());
    assert.ok(jira.state.calls.every((c) => !c.path.includes('/properties/') && !c.path.includes('/transitions')));
    assert.ok(jira.state.calls.every((c) => c.method === 'GET' || c.path === REPLY_PATH));
  });
});

describe('sendReply after an unclear failure (review S3)', () => {
  const T0 = Date.parse(AT);
  const clocked = (options = {}) => {
    let ms = T0;
    const clock = () => ms;
    const kvs = fakeKvs({ clock, ...options.kvs });
    const ctx = setup({ ...options, kvs, now: () => new Date(ms) });
    return { ...ctx, advance: (byMs) => (ms += byMs), clock };
  };
  const MIN = 60 * 1000;

  test('the claim is written again with a ttl of about 2 minutes, holding only a state and a time', async () => {
    const ctx = clocked({ jira: { post: 502 } });
    assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.UNCLEAR);
    const stored = ctx.kvs.store.get(replyGuardKey(ISSUE_ID, REPLY));
    assert.deepEqual(stored.value, { state: 'unclear', at: AT });
    assert.deepEqual(stored.options.ttl, { value: REPLY_UNCLEAR_MINUTES, unit: 'MINUTES' });
    assert.equal(REPLY_UNCLEAR_MINUTES, 2);
  });

  test('within the 2 minutes a retry never posts; after them it can send again', async () => {
    let status = 504;
    const ctx = clocked({ jira: { post: () => response(status, status < 300 ? { id: '30009' } : null) } });
    assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.UNCLEAR);
    status = 201;
    ctx.advance(MIN);
    assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.UNCLEAR, 'one minute later: still blocked');
    ctx.advance(55 * 1000);
    assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.UNCLEAR, '1:55 later: still blocked');
    assert.equal(posts(ctx.jira).length, 1, 'never a second POST inside the window');
    ctx.advance(10 * 1000);
    const result = await ctx.sendReply(request());
    assert.equal(result.ok, true, 'after about 2 minutes the agent can send again');
    assert.equal(posts(ctx.jira).length, 2);
  });

  test('when storage keeps an expired unclear claim, only one of two retries posts', async () => {
    let status = 500;
    const ctx = clocked({ kvs: { honourTtl: false }, jira: { post: () => response(status, status < 300 ? { id: '30009' } : null) } });
    assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.UNCLEAR);
    status = 201;
    ctx.advance(2 * MIN + 1000);
    const [a, b] = await Promise.all([ctx.sendReply(request()), ctx.sendReply(request())]);
    assert.equal(posts(ctx.jira).length, 2, 'the first POST and exactly one retry');
    const real = [a, b].filter((r) => r.ok && !r.duplicate);
    assert.equal(real.length, 1);
  });

  test('a claim left "sending" by a call that died counts as unclear, then expires the same way', async () => {
    const ctx = clocked();
    const key = replyGuardKey(ISSUE_ID, REPLY);
    await ctx.kvs.set(key, { state: 'sending', at: AT }, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: REPLY_GUARD_MINUTES, unit: 'MINUTES' } });
    assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.IN_PROGRESS, 'a call may still be posting');
    ctx.advance(SENDING_STALE_MS);
    assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.UNCLEAR);
    ctx.advance(2 * MIN);
    assert.equal((await ctx.sendReply(request())).ok, true);
    assert.equal(posts(ctx.jira).length, 1);
  });

  test('if the shorter claim cannot be written, the sending claim still blocks', async () => {
    const ctx = clocked({ jira: { post: 503 }, kvs: { failSetFor: (key, value) => value && value.state === 'unclear' } });
    assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.UNCLEAR);
    assert.equal(ctx.kvs.store.get(replyGuardKey(ISSUE_ID, REPLY)).value.state, 'sending');
    assert.equal((await ctx.sendReply(request())).error.code, REPLY_ERROR.IN_PROGRESS);
    assert.equal(posts(ctx.jira).length, 1);
  });
});

describe('Send reply panel helpers', () => {
  const crisisView = { state: 'signals', crisis: true, signals: [{ category: 'self_harm', label: 'Self-harm', crisis: true, confidence: 'high' }] };
  const plainView = { state: 'signals', crisis: false, signals: [{ category: 'bereavement', label: 'Bereavement', confidence: 'high' }] };

  test('the label: "Send reply", or "Send reply (crisis procedure first)" when the crisis banner shows', () => {
    assert.equal(SEND_REPLY_LABEL, 'Send reply');
    assert.equal(SEND_REPLY_CRISIS_LABEL, 'Send reply (crisis procedure first)');
    assert.deepEqual(sendReplyButton(plainView), { label: 'Send reply', appearance: 'default', confirmAppearance: 'default', crisis: false });
    assert.deepEqual(sendReplyButton(crisisView), {
      label: 'Send reply (crisis procedure first)',
      appearance: 'subtle',
      confirmAppearance: 'default',
      crisis: true,
    });
    assert.equal(sendReplyButton(null).label, 'Send reply');
  });

  test('never the primary action, and "Yes, send to customer" is a default button on every ticket (review N3)', () => {
    assert.notEqual(sendReplyButton(plainView).appearance, 'primary');
    assert.notEqual(sendReplyButton(crisisView).appearance, 'primary');
    assert.equal(sendReplyButton(plainView).confirmAppearance, 'default');
    assert.equal(sendReplyButton(crisisView).confirmAppearance, 'default');
    const source = readFileSync(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8');
    assert.match(source, /appearance=\{button\.confirmAppearance\}/);
  });

  test('a failed invoke is "could not confirm", never "not sent" (review S2)', () => {
    const source = readFileSync(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8');
    assert.match(source, /call\('sendReply', \{ text \}, SEND_UNKNOWN\)/);
    assert.equal(
      replyErrorText({ code: SEND_UNKNOWN }),
      "CareSignal couldn't confirm whether the reply was sent. Check the ticket's comments before trying again."
    );
    assert.doesNotMatch(replyErrorText({ code: SEND_UNKNOWN }), /not sent/);
    assert.equal(replyNotice({ ok: false, error: { code: SEND_UNKNOWN } }).appearance, 'warning');
  });

  test('the draft check: trimmed text, or why it cannot be sent', () => {
    assert.deepEqual(replyDraftCheck(`  ${REPLY} `), { ok: true, text: REPLY });
    assert.equal(replyDraftCheck('   ').ok, false);
    assert.match(replyDraftCheck('').message, /no reply to send/i);
    const long = replyDraftCheck('a'.repeat(MAX_REPLY_CHARS + 5));
    assert.equal(long.ok, false);
    assert.equal(long.message, replyTooLongText(MAX_REPLY_CHARS + 5));
    assert.match(long.message, /32,005 characters; the limit is 32,000/);
  });

  test('friendly error text for every sendReply error', () => {
    const codes = [
      'not-signed-in',
      'no-permission',
      'not-found',
      REPLY_EMPTY,
      REPLY_TOO_LONG,
      'not-service-desk',
      'reply-in-progress',
      'reply-unclear',
      'reply-not-prepared',
      'reply-rejected',
      SEND_UNKNOWN,
      'try-again',
      'unexpected',
      'no-issue',
    ];
    const texts = new Set();
    for (const code of codes) {
      const text = replyErrorText({ code });
      assert.ok(typeof text === 'string' && text.length > 10, code);
      texts.add(text);
    }
    assert.equal(texts.size, codes.length, 'each code has its own text');
    assert.match(replyErrorText({ code: 'not-signed-in' }), /signed in to send a reply/);
    assert.match(replyErrorText({ code: 'no-permission' }), /permission to add a public comment/);
    assert.match(replyErrorText({ code: 'reply-in-progress' }), /Check the ticket's comments/);
    assert.match(replyErrorText({ code: 'reply-unclear' }), /If the reply isn't in the comments, you can try again in about 2 minutes\.$/);
    assert.doesNotMatch(replyErrorText({ code: 'reply-unclear' }), /not sent/);
    // Storage, not Jira (review N1); no "try again" for a permanent 4xx (N2).
    assert.equal(replyErrorText({ code: 'reply-not-prepared' }), "CareSignal couldn't prepare the reply. Try again in a moment.");
    assert.doesNotMatch(replyErrorText({ code: 'reply-not-prepared' }), /Jira/);
    assert.match(replyErrorText({ code: 'reply-rejected' }), /^Jira didn't accept this reply/);
    assert.doesNotMatch(replyErrorText({ code: 'reply-rejected' }), /try again/i);
    // An unknown code, or none, still says the reply was not sent.
    assert.equal(replyErrorText({ code: 'something-new' }), replyErrorText({ code: 'unexpected' }));
    assert.match(replyErrorText(undefined), /reply was not sent/);
  });

  test('the notice after sending', () => {
    // With the time, in the agent's locale (review N4).
    assert.deepEqual(replyNotice({ ok: true, sentAt: '2026-11-03T14:32:00.000Z' }, 'en-GB'), {
      appearance: 'success',
      text: `Reply sent to the customer at ${formatTime('2026-11-03T14:32:00.000Z', 'en-GB')}.`,
    });
    assert.match(replyNotice({ ok: true, sentAt: AT }, 'en-GB').text, /^Reply sent to the customer at \d{2}:\d{2}\.$/);
    assert.equal(formatTime('2026-11-03T14:32:00.000Z', 'en-GB').length, 5);
    assert.match(formatTime('2026-11-03T14:32:00.000Z', 'en-US'), /[AP]M/);
    // No time (or a bad one): the plain text.
    assert.deepEqual(replyNotice({ ok: true }), { appearance: 'success', text: 'Reply sent to the customer.' });
    assert.equal(replyNotice({ ok: true, sentAt: 'nonsense' }).text, REPLY_SENT_TEXT);
    assert.equal(REPLY_SENT_TEXT, 'Reply sent to the customer.');
    assert.deepEqual(replyNotice({ ok: true, duplicate: true }), { appearance: 'information', text: REPLY_ALREADY_SENT_TEXT });
    assert.equal(replyNotice({ ok: false, error: { code: 'no-permission' } }).appearance, 'error');
    assert.equal(replyNotice(null).appearance, 'error');
  });

  test('the reply help no longer says to copy it only', () => {
    assert.match(REPLY_HELP, /Send reply/);
    assert.match(REPLY_HELP, /Nothing is sent automatically/);
  });
});
