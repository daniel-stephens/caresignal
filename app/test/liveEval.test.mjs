// Tests for the dev-only live evaluation (issue #15):
//   src/eval/webtrigger.js         the web trigger handler, with detect() mocked
//   scripts/live-eval-lib.mjs      batching, retries, percentiles
//   scripts/live-eval-manifest.mjs adding/removing the trigger in manifest.yml
//   scripts/eval.mjs --results     scoring saved live results
// Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as trigger from '../src/eval/webtrigger.js';
import { createEvalHandler, keysMatch, presentedKey, parseTickets, MAX_TICKETS, MAX_TEXT_CHARS, MAX_BODY_CHARS, EVAL_KEY_ENV } from '../src/eval/webtrigger.js';
import * as lib from '../scripts/live-eval-lib.mjs';
import { chunk, percentile, summariseResults, formatSummary, postBatch, runLiveEval, ticketsFrom, validateTickets, makeBatches, retryAfterMs, LiveEvalStopped } from '../scripts/live-eval-lib.mjs';
import { addLiveEval, removeLiveEval, hasLiveEval, parseDeployArgs, deploySteps, deployWithLiveEval, START, END } from '../scripts/live-eval-manifest.mjs';

const KEY = 'test-key-0123456789';
const quietLog = () => {
  const lines = [];
  const push = (...args) => lines.push(args);
  return { lines, log: push, info: push, warn: push, error: push };
};

// A detect() stub that records its calls and returns a fixed signal.
const stubDetect = (impl) => {
  const calls = [];
  const detect = async (text, options) => {
    calls.push({ text, options });
    return impl ? impl(text, options) : { signals: [{ category: 'medical', confidence: 'high', source: 'both' }], llmStatus: 'ok', llmError: null };
  };
  return { detect, calls };
};

const post = (body, headers = { 'x-caresignal-eval-key': [KEY] }) => ({
  method: 'POST',
  headers: { 'Content-Type': ['application/json'], ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

const makeHandler = (overrides = {}) => {
  const { detect, calls } = stubDetect(overrides.impl);
  const logger = quietLog();
  const handler = createEvalHandler({
    detect,
    env: { [EVAL_KEY_ENV]: KEY },
    appContext: () => ({ environmentType: 'DEVELOPMENT' }),
    log: logger,
    ...overrides,
  });
  return { handler, calls, logger };
};

describe('live-eval web trigger: protection', () => {
  test('404 when CARESIGNAL_EVAL_KEY is not set, without calling detect', async () => {
    for (const env of [{}, { [EVAL_KEY_ENV]: '' }, { [EVAL_KEY_ENV]: '   ' }]) {
      const { handler, calls } = makeHandler({ env });
      const response = await handler(post([{ id: 'a', text: 'hi' }]));
      assert.equal(response.statusCode, 404);
      assert.equal(calls.length, 0);
    }
  });

  test('404 in the production environment even with the key set', async () => {
    const { handler, calls } = makeHandler({ appContext: () => ({ environmentType: 'PRODUCTION' }) });
    const response = await handler(post([{ id: 'a', text: 'hi' }]));
    assert.equal(response.statusCode, 404);
    assert.equal(calls.length, 0);
  });

  test('404 for any environment but DEVELOPMENT, including an unknown one', async () => {
    const contexts = [
      () => { throw new Error('no runtime'); },
      () => undefined,
      () => ({}),
      () => ({ environmentType: 'STAGING' }),
      () => ({ environmentType: 'something-new' }),
    ];
    for (const appContext of contexts) {
      const { handler, calls } = makeHandler({ appContext });
      assert.equal((await handler(post([{ id: 'a', text: 'hi' }]))).statusCode, 404);
      assert.equal(calls.length, 0);
    }
    const { handler } = makeHandler({ appContext: () => ({ environmentType: 'development' }) });
    assert.equal((await handler(post([{ id: 'a', text: 'hi' }]))).statusCode, 200);
  });

  test('401 for a Bearer header with no value', async () => {
    const { handler, calls } = makeHandler();
    for (const value of ['Bearer', 'Bearer ', 'Bearer    ', '']) {
      assert.equal((await handler(post([{ id: 'a', text: 'hi' }], { Authorization: [value] }))).statusCode, 401);
    }
    assert.equal(calls.length, 0);
  });

  test('401 for a missing or wrong key', async () => {
    const { handler, calls } = makeHandler();
    assert.equal((await handler(post([{ id: 'a', text: 'hi' }], {}))).statusCode, 401);
    assert.equal((await handler(post([{ id: 'a', text: 'hi' }], { 'x-caresignal-eval-key': ['wrong'] }))).statusCode, 401);
    assert.equal((await handler(post([{ id: 'a', text: 'hi' }], { 'x-caresignal-eval-key': [`${KEY}x`] }))).statusCode, 401);
    assert.equal(calls.length, 0);
  });

  test('accepts the key as a Bearer token and in any header case', async () => {
    const { handler } = makeHandler();
    assert.equal((await handler(post([{ id: 'a', text: 'hi' }], { Authorization: [`Bearer ${KEY}`] }))).statusCode, 200);
    assert.equal((await handler(post([{ id: 'a', text: 'hi' }], { 'X-CareSignal-Eval-Key': [KEY] }))).statusCode, 200);
  });

  test('keysMatch and presentedKey', () => {
    assert.equal(keysMatch(KEY, KEY), true);
    assert.equal(keysMatch('short', KEY), false);
    assert.equal(keysMatch(undefined, KEY), false);
    assert.equal(keysMatch(KEY, ''), false);
    assert.equal(presentedKey({ authorization: ['bearer abc'] }), 'abc');
    assert.equal(presentedKey({}), undefined);
    assert.equal(presentedKey(undefined), undefined);
  });

  test('405 for a GET with the right key', async () => {
    const { handler } = makeHandler();
    assert.equal((await handler({ ...post([]), method: 'GET', body: undefined })).statusCode, 405);
  });
});

describe('live-eval web trigger: input', () => {
  test('rejects bad bodies with 400 and too many tickets with 413', async () => {
    const { handler, calls } = makeHandler();
    assert.equal((await handler(post('not json'))).statusCode, 400);
    assert.equal((await handler(post([]))).statusCode, 400);
    assert.equal((await handler(post([{ id: 'a' }]))).statusCode, 400);
    assert.equal((await handler(post([{ text: 'x' }]))).statusCode, 400);
    assert.equal((await handler(post([{ id: 'a', text: 'x' }, { id: 'a', text: 'y' }]))).statusCode, 400);
    const many = Array.from({ length: MAX_TICKETS + 1 }, (_, i) => ({ id: `t${i}`, text: 'x' }));
    assert.equal((await handler(post(many))).statusCode, 413);
    assert.equal(calls.length, 0);
  });

  test('413 for a body or a ticket text over the limits; text at the limit is fine', async () => {
    const { handler, calls } = makeHandler();
    const longText = 'x'.repeat(MAX_TEXT_CHARS + 1);
    const tooLong = await handler(post([{ id: 'a', text: longText }]));
    assert.equal(tooLong.statusCode, 413);
    assert.match(JSON.parse(tooLong.body).error, /longer than 20000/);
    const bigBody = await handler(post('['.padEnd(MAX_BODY_CHARS + 1, ' ')));
    assert.equal(bigBody.statusCode, 413);
    assert.match(JSON.parse(bigBody.body).error, /larger than/);
    assert.equal(calls.length, 0);
    assert.equal((await handler(post([{ id: 'a', text: 'x'.repeat(MAX_TEXT_CHARS) }]))).statusCode, 200);
    assert.equal(calls.length, 1);
  });

  test('400 for ids 1 and "1" in one call (ids are compared as strings)', async () => {
    const { handler } = makeHandler();
    const response = await handler(post([{ id: 1, text: 'x' }, { id: '1', text: 'y' }]));
    assert.equal(response.statusCode, 400);
    assert.match(JSON.parse(response.body).error, /duplicate id/);
  });

  test('parseTickets accepts { tickets } and keeps only id and text', () => {
    const { tickets } = parseTickets(JSON.stringify({ tickets: [{ id: 1, text: 'x', expect: { medical: 'high' }, crisis: true }] }));
    assert.deepEqual(tickets, [{ id: 1, text: 'x' }]);
  });

  test('parseTickets accepts text as { summary, description }, like production', () => {
    const { tickets } = parseTickets(
      JSON.stringify([
        { id: 'a', text: { summary: 'Arrears letter', description: 'I lost my job.', extra: 1 } },
        { id: 'b', text: { description: 'Only a body' } },
      ])
    );
    assert.deepEqual(tickets, [
      { id: 'a', text: { summary: 'Arrears letter', description: 'I lost my job.' } },
      { id: 'b', text: { summary: '', description: 'Only a body' } },
    ]);
  });

  test('parseTickets refuses other text shapes, and a split ticket over the limit', () => {
    for (const text of [7, null, ['x'], { summary: 1 }, { description: { x: 1 } }]) {
      assert.match(parseTickets(JSON.stringify([{ id: 'a', text }])).error, /ticket 0: (text must be|summary and description must be)/);
    }
    const half = 'x'.repeat(MAX_TEXT_CHARS / 2 + 1);
    const tooLong = parseTickets(JSON.stringify([{ id: 'a', text: { summary: half, description: half } }]));
    assert.equal(tooLong.status, 413);
  });

  test('a { summary, description } ticket is passed to detect() as it is', async () => {
    const { handler, calls } = makeHandler();
    const response = await handler(post([{ id: 'a', text: { summary: 'Help', description: 'My mum died.' } }]));
    assert.equal(response.statusCode, 200);
    assert.deepEqual(calls[0].text, { summary: 'Help', description: 'My mum died.' });
  });
});

describe('live-eval web trigger: running detection', () => {
  test('runs detect(text, { llm: true }) per ticket and returns results in order', async () => {
    let clock = 0;
    const { handler, calls } = makeHandler({
      now: () => clock,
      impl: async (text) => {
        clock += 100;
        return text === 'fail'
          ? { signals: [], llmStatus: 'failed', llmError: 'timeout' }
          : { signals: [{ category: 'bereavement', confidence: 'high', source: 'rules' }], llmStatus: 'ok', llmError: null };
      },
    });
    const response = await handler(post([{ id: 'a', text: 'my mum died' }, { id: 'b', text: 'fail' }, { id: 'c', text: 'hello' }]));
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.headers, { 'Content-Type': ['application/json'] });
    assert.equal(typeof response.body, 'string');
    const results = JSON.parse(response.body);
    assert.deepEqual(results.map((r) => r.id), ['a', 'b', 'c']);
    assert.deepEqual(Object.keys(results[0]).sort(), ['id', 'llmError', 'llmStatus', 'ms', 'signals']);
    assert.equal(results[1].llmStatus, 'failed');
    assert.equal(results[1].llmError, 'timeout');
    assert.ok(results.every((r) => Number.isFinite(r.ms)));
    assert.equal(calls.length, 3);
    for (const call of calls) assert.equal(call.options.llm, true);
  });

  test('never logs ticket text or evidence', async () => {
    const secret = 'my husband hits me and I am scared';
    const { handler, logger } = makeHandler({
      impl: async (text, { log }) => {
        log.warn('CareSignal: LLM detection failed, using phrase rules only', { reason: 'timeout' });
        return { signals: [{ category: 'abuse', confidence: 'high', evidence: [text] }], llmStatus: 'failed', llmError: 'timeout' };
      },
    });
    await handler(post([{ id: 'a', text: secret }]));
    assert.ok(logger.lines.length > 0);
    assert.ok(!JSON.stringify(logger.lines).includes('husband'));
  });

  test('a throwing detect only affects that ticket and its message is not returned', async () => {
    const { handler } = makeHandler({
      impl: async (text) => {
        if (text === 'boom') throw new Error('reply quoted: boom secret');
        return { signals: [], llmStatus: 'ok', llmError: null };
      },
    });
    const response = await handler(post([{ id: 'a', text: 'boom' }, { id: 'b', text: 'fine' }]));
    const results = JSON.parse(response.body);
    assert.equal(results[0].llmStatus, 'error');
    assert.equal(results[1].llmStatus, 'ok');
    assert.ok(!response.body.includes('secret'));
  });

  test('runs a few tickets at once, never more than the concurrency', async () => {
    let running = 0;
    let peak = 0;
    const { handler } = makeHandler({
      concurrency: 3,
      impl: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        running -= 1;
        return { signals: [], llmStatus: 'ok', llmError: null };
      },
    });
    const tickets = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, text: 'x' }));
    const results = JSON.parse((await handler(post(tickets))).body);
    assert.equal(results.length, 10);
    assert.equal(peak, 3);
  });

  test('skips tickets it has no time for, so the call stays within the budget', async () => {
    let clock = 0;
    const { handler, calls } = makeHandler({
      now: () => clock,
      concurrency: 1,
      budgetMs: 20000,
      ticketTimeoutMs: 8000,
      impl: async () => {
        clock += 8000; // every LLM call uses its full timeout
        return { signals: [], llmStatus: 'failed', llmError: 'timeout' };
      },
    });
    const tickets = Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, text: 'x' }));
    const results = JSON.parse((await handler(post(tickets))).body);
    // t0 starts at 0 s, t1 at 8 s; t2 would start at 16 s and could end at
    // 24 s plus slack, past the 20 s budget, so it and the rest are skipped.
    assert.equal(calls.length, 2);
    assert.deepEqual(results.map((r) => r.llmStatus), ['failed', 'failed', 'skipped', 'skipped', 'skipped']);
    assert.ok(clock <= 20000);
  });
});

// A fake fetch Response.
const jsonResponse = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => body,
});
const okFor = (batch, status = 'ok') => batch.map(({ id }) => ({ id, signals: [], llmStatus: status, llmError: null, ms: 5 }));
const noWait = { wait: async () => {}, random: () => 0 };

describe('live-eval helpers', () => {
  test('the local limits match the web trigger', () => {
    assert.equal(lib.MAX_BATCH, trigger.MAX_TICKETS);
    assert.equal(lib.MAX_TEXT_CHARS, trigger.MAX_TEXT_CHARS);
    assert.equal(lib.MAX_BODY_CHARS, trigger.MAX_BODY_CHARS);
  });

  test('chunk and percentile', () => {
    assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
    assert.equal(percentile([], 50), null);
    assert.equal(percentile([5], 95), 5);
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(values, 50), 50);
    assert.equal(percentile(values, 95), 95);
    assert.equal(percentile([30, 10, 20], 50), 20);
  });

  test('ticketsFrom accepts an array or { tickets } and rejects anything else', () => {
    assert.deepEqual(ticketsFrom([{ id: 'a' }]), [{ id: 'a' }]);
    assert.deepEqual(ticketsFrom({ tickets: [{ id: 'a' }] }), [{ id: 'a' }]);
    for (const bad of [null, {}, { tickets: 'x' }, 'text', 3]) assert.throws(() => ticketsFrom(bad), /array/);
  });

  test('summariseResults and formatSummary', () => {
    const s = summariseResults([
      { id: 'a', llmStatus: 'ok', ms: 100 },
      { id: 'b', llmStatus: 'ok', ms: 300 },
      { id: 'c', llmStatus: 'failed', llmError: 'rate-limited', ms: 200 },
      { id: 'd', llmStatus: 'missing', ms: null },
      { id: 'e', llmStatus: 'rejected', llmError: 'text-too-long', ms: null },
    ]);
    assert.deepEqual(s, { total: 5, ok: 2, failed: 1, notRun: 2, failures: { 'rate-limited': 1, missing: 1, 'rejected text-too-long': 1 }, p50: 200, p95: 300 });
    assert.equal(
      formatSummary(s),
      [
        '  results: 5 (LLM ok 2, LLM failed 1, not run 2)',
        '  LLM failures: 3 (rate-limited: 1, missing: 1, rejected text-too-long: 1)',
        '  latency per ticket: p50 200 ms, p95 300 ms',
      ].join('\n'),
    );
    assert.equal(formatSummary(summariseResults([])), '  results: 0 (LLM ok 0, LLM failed 0, not run 0)\n  LLM failures: 0\n  latency per ticket: p50 n/a, p95 n/a');
  });

  test('validateTickets: duplicate ids as strings, text length, bad ids, body size; only ids reported', () => {
    const tickets = [
      { id: 1, text: 'one' },
      { id: '1', text: 'secret one' },
      { id: 'ok', text: 'fine' },
      { id: 'long', text: 'x'.repeat(MAX_TEXT_CHARS + 1) },
      { id: 'edge', text: 'x'.repeat(MAX_TEXT_CHARS) },
      { id: 2.5, text: 'x' },
      { text: 'no id' },
      { id: 'notext' },
      // 20 000 control characters become 120 000 characters of JSON.
      { id: 'escapes', text: '\u0001'.repeat(MAX_TEXT_CHARS) },
    ];
    const { valid, problems } = validateTickets(tickets, { maxBody: 100000 });
    assert.deepEqual(valid.map((t) => t.id), ['ok', 'edge']);
    assert.deepEqual(problems, [
      { id: 1, reason: 'duplicate-id' },
      { id: 'long', reason: 'text-too-long' },
      { id: 2.5, reason: 'bad-id' },
      { id: null, reason: 'bad-id' },
      { id: 'notext', reason: 'bad-text' },
      { id: 'escapes', reason: 'body-too-large' },
    ]);
    assert.ok(!JSON.stringify(problems).includes('secret'));
  });

  test('makeBatches keeps each body under the limit as well as 10 tickets', () => {
    const small = Array.from({ length: 23 }, (_, i) => ({ id: `t${i}`, text: 'x' }));
    assert.deepEqual(makeBatches(small).map((b) => b.length), [10, 10, 3]);
    assert.deepEqual(makeBatches(small, 4).map((b) => b.length), [4, 4, 4, 4, 4, 3]);
    // Each of these is 120 000 characters once encoded as JSON (\u0001), so
    // only 4 fit in one 512 KB body.
    const big = Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, text: '\u0001'.repeat(MAX_TEXT_CHARS) }));
    const batches = makeBatches(big);
    assert.deepEqual(batches.map((b) => b.length), [4, 4, 2]);
    for (const b of batches) assert.ok(lib.batchBody(b).length <= MAX_BODY_CHARS);
  });

  test('retryAfterMs reads seconds and dates, and caps them', () => {
    assert.equal(retryAfterMs('3'), 3000);
    assert.equal(retryAfterMs(null), null);
    assert.equal(retryAfterMs('soon'), null);
    assert.equal(retryAfterMs('9999'), lib.MAX_RETRY_AFTER_MS);
    assert.equal(retryAfterMs(new Date(10000).toUTCString(), 5000), 5000);
  });

  test('postBatch sends only id and text with the key header and a timeout signal', async () => {
    const sent = [];
    const fetchImpl = async (url, init) => {
      sent.push(init);
      return jsonResponse(200, [{ id: 'a', llmStatus: 'ok' }]);
    };
    const outcome = await postBatch('https://x.test/t', KEY, [{ id: 'a', text: 'hi', expect: { medical: 'high' }, crisis: true }], { fetchImpl });
    assert.deepEqual(outcome, { kind: 'ok', results: [{ id: 'a', llmStatus: 'ok' }] });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].headers['x-caresignal-eval-key'], KEY);
    assert.deepEqual(JSON.parse(sent[0].body), [{ id: 'a', text: 'hi' }]);
    assert.ok(sent[0].signal instanceof AbortSignal);
  });

  test('postBatch sorts every reply into ok, retry, reject or stop', async () => {
    const outcome = (reply) => postBatch('u', KEY, [{ id: 'a', text: 'x' }], { fetchImpl: async () => { if (reply instanceof Error) throw reply; return reply; } });
    assert.deepEqual(await outcome(jsonResponse(429, null, { 'retry-after': '7' })), { kind: 'retry', reason: 'HTTP 429', waitMs: 7000 });
    assert.deepEqual(await outcome(jsonResponse(502)), { kind: 'retry', reason: 'HTTP 502', waitMs: null });
    assert.deepEqual(await outcome(jsonResponse(200, { not: 'an array' })), { kind: 'retry', reason: 'web trigger did not return an array', waitMs: null });
    assert.deepEqual(await outcome(Object.assign(new Error('t'), { name: 'TimeoutError' })), { kind: 'retry', reason: 'timeout', waitMs: null });
    assert.deepEqual(await outcome(new Error('ECONNRESET')), { kind: 'retry', reason: 'network error: ECONNRESET', waitMs: null });
    assert.deepEqual(await outcome(jsonResponse(400)), { kind: 'reject', status: 400 });
    assert.deepEqual(await outcome(jsonResponse(413)), { kind: 'reject', status: 413 });
    for (const status of [401, 403, 404]) assert.equal((await outcome(jsonResponse(status))).kind, 'stop');
  });

  test('a real timeout aborts a hung request', async () => {
    const fetchImpl = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    assert.deepEqual(await postBatch('u', KEY, [{ id: 'a', text: 'x' }], { fetchImpl, timeoutMs: 20 }), { kind: 'retry', reason: 'timeout', waitMs: null });
  });

  test('runLiveEval batches by 10, resends skipped tickets within the cap, and keeps input order', async () => {
    const batches = [];
    const seen = new Map();
    const fetchImpl = async (url, init) => {
      const batch = JSON.parse(init.body);
      batches.push(batch.map((t) => t.id));
      return jsonResponse(
        200,
        batch.map(({ id }) => {
          const n = (seen.get(id) || 0) + 1;
          seen.set(id, n);
          if ((id === 't3' && n === 1) || id === 't7') return { id, signals: null, llmStatus: 'skipped', llmError: 'time-budget', ms: 0 };
          return { id, signals: [], llmStatus: 'ok', llmError: null, ms: 5 };
        }),
      );
    };
    const tickets = Array.from({ length: 23 }, (_, i) => ({ id: `t${i}`, text: 'x' }));
    const results = await runLiveEval(tickets, 'u', KEY, { fetchImpl, ...noWait });
    // 3 full batches, then t3 and t7, then t7 twice more (4 POSTs in all for t7).
    assert.deepEqual(batches.map((b) => b.length), [10, 10, 3, 2, 1, 1]);
    assert.equal(seen.get('t3'), 2);
    assert.equal(seen.get('t7'), lib.MAX_ATTEMPTS);
    assert.deepEqual(results.map((r) => r.id), tickets.map((t) => t.id));
    assert.equal(results.filter((r) => r.llmStatus === 'ok').length, 22);
    assert.equal(results[7].llmStatus, 'skipped');
  });

  test('a batch that always gets 502 is sent exactly 4 times, with growing backoff', async () => {
    let posts = 0;
    const waits = [];
    const results = await runLiveEval([{ id: 'a', text: 'x' }], 'u', KEY, {
      fetchImpl: async () => {
        posts += 1;
        return jsonResponse(502);
      },
      wait: async (ms) => waits.push(ms),
      random: () => 0.5,
      baseDelayMs: 100,
    });
    assert.equal(posts, 4);
    assert.deepEqual(waits, [150, 250, 450]);
    assert.equal(results[0].llmStatus, 'missing');
  });

  test('429 waits for Retry-After instead of the backoff', async () => {
    const waits = [];
    const replies = [jsonResponse(429, null, { 'retry-after': '2' })];
    const results = await runLiveEval([{ id: 'a', text: 'x' }], 'u', KEY, {
      fetchImpl: async (url, init) => replies.shift() || jsonResponse(200, okFor(JSON.parse(init.body))),
      wait: async (ms) => waits.push(ms),
    });
    assert.deepEqual(waits, [2000]);
    assert.equal(results[0].llmStatus, 'ok');
  });

  test("tickets where detect threw ('error') are not sent again", async () => {
    let posts = 0;
    const results = await runLiveEval([{ id: 'a', text: 'x' }, { id: 'b', text: 'y' }], 'u', KEY, {
      fetchImpl: async () => {
        posts += 1;
        return jsonResponse(200, [
          { id: 'a', signals: null, llmStatus: 'error', llmError: 'error', ms: 1 },
          { id: 'b', signals: [], llmStatus: 'ok', llmError: null, ms: 1 },
        ]);
      },
      ...noWait,
    });
    assert.equal(posts, 1);
    assert.deepEqual(results.map((r) => r.llmStatus), ['error', 'ok']);
  });

  test('a 400 or 413 batch is split to find the refused ticket; the others still run', async () => {
    for (const status of [400, 413]) {
      const posts = [];
      const fetchImpl = async (url, init) => {
        const batch = JSON.parse(init.body);
        posts.push(batch.map((t) => t.id));
        if (batch.some((t) => t.id === 't5')) return jsonResponse(status);
        return jsonResponse(200, okFor(batch));
      };
      const tickets = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, text: 'x' }));
      const results = await runLiveEval(tickets, 'u', KEY, { fetchImpl, ...noWait });
      assert.deepEqual(posts, [
        ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7'],
        ['t0', 't1', 't2', 't3'],
        ['t4', 't5', 't6', 't7'],
        ['t4', 't5'],
        ['t4'],
        ['t5'],
        ['t6', 't7'],
      ]);
      assert.deepEqual(results[5], { id: 't5', signals: null, llmStatus: 'rejected', llmError: `http-${status}`, ms: null });
      assert.equal(results.filter((r) => r.llmStatus === 'ok').length, 7);
    }
  });

  test('tickets that fail the local checks are never sent', async () => {
    const sentIds = [];
    const fetchImpl = async (url, init) => {
      const batch = JSON.parse(init.body);
      sentIds.push(...batch.map((t) => t.id));
      return jsonResponse(200, okFor(batch));
    };
    const tickets = [{ id: 1, text: 'a' }, { id: '1', text: 'b' }, { id: 'long', text: 'x'.repeat(MAX_TEXT_CHARS + 1) }, { id: 'fine', text: 'c' }];
    const progress = [];
    const results = await runLiveEval(tickets, 'u', KEY, { fetchImpl, onProgress: (l) => progress.push(l), ...noWait });
    assert.deepEqual(sentIds, ['fine']);
    assert.deepEqual(results.map((r) => [r.id, r.llmStatus, r.llmError]), [
      [1, 'rejected', 'duplicate-id'],
      [1, 'rejected', 'duplicate-id'],
      ['long', 'rejected', 'text-too-long'],
      ['fine', 'ok', null],
    ]);
    assert.match(progress[0], /2 ticket\(s\) not sent: 1 \(duplicate-id\), long \(text-too-long\)/);
  });

  test('a 401 part-way stops the run but keeps the results so far, and they were saved', async () => {
    let posts = 0;
    const saves = [];
    const fetchImpl = async (url, init) => {
      posts += 1;
      return posts === 3 ? jsonResponse(401) : jsonResponse(200, okFor(JSON.parse(init.body)));
    };
    const tickets = Array.from({ length: 35 }, (_, i) => ({ id: `t${i}`, text: 'x' }));
    const error = await runLiveEval(tickets, 'u', KEY, { fetchImpl, onBatch: (r) => saves.push(r), ...noWait }).catch((e) => e);
    assert.ok(error instanceof LiveEvalStopped);
    assert.equal(error.status, 401);
    assert.equal(posts, 3);
    assert.equal(error.results.length, 35);
    assert.equal(error.results.filter((r) => r.llmStatus === 'ok').length, 20);
    assert.equal(error.results[20].llmStatus, 'missing');
    // Saved after each of the 2 good batches and once more on the stop.
    assert.equal(saves.length, 3);
    assert.equal(saves[0].filter((r) => r.llmStatus === 'ok').length, 10);
    assert.equal(saves[2].filter((r) => r.llmStatus === 'ok').length, 20);
  });

  test('previous results (--resume) that ran are kept and not sent again', async () => {
    const sentIds = [];
    const fetchImpl = async (url, init) => {
      const batch = JSON.parse(init.body);
      sentIds.push(...batch.map((t) => t.id));
      return jsonResponse(200, okFor(batch));
    };
    const tickets = ['a', 'b', 'c', 'd'].map((id) => ({ id, text: 'x' }));
    const previous = [
      { id: 'a', signals: [], llmStatus: 'ok', llmError: null, ms: 9 },
      { id: 'b', signals: [], llmStatus: 'failed', llmError: 'timeout', ms: 8000 },
      { id: 'c', signals: null, llmStatus: 'skipped', llmError: 'time-budget', ms: 0 },
    ];
    const results = await runLiveEval(tickets, 'u', KEY, { fetchImpl, previous, ...noWait });
    assert.deepEqual(sentIds, ['c', 'd']);
    assert.deepEqual(results.map((r) => r.llmStatus), ['ok', 'failed', 'ok', 'ok']);
    assert.equal(results[0].ms, 9);
  });
});

// Run a script as a child process without blocking this process (the fake
// web trigger below runs in this process).
const runScript = (script, args, env = {}) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', script, ...args], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });

describe('run-live-eval.mjs end to end (fake web trigger)', () => {
  const script = fileURLToPath(new URL('../scripts/run-live-eval.mjs', import.meta.url));

  test('a run that fails part-way saves what it did, and --resume finishes it without resending', async () => {
    let goodBatchesLeft = 2;
    const received = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        if (req.headers['x-caresignal-eval-key'] !== KEY || goodBatchesLeft === 0) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end('{"error":"missing or wrong key"}');
          return;
        }
        goodBatchesLeft -= 1;
        const batch = JSON.parse(body);
        received.push(...batch.map((t) => t.id));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(okFor(batch)));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}/`;
      const dir = mkdtempSync(join(tmpdir(), 'caresignal-run-'));
      const ticketsFile = join(dir, 'tickets.json');
      const out = join(dir, 'live-results.json');
      writeFileSync(ticketsFile, JSON.stringify(Array.from({ length: 25 }, (_, i) => ({ id: `t${i}`, text: 'x', crisis: true }))));

      const first = await runScript(script, [ticketsFile, url, '--out', out], { CARESIGNAL_EVAL_KEY: KEY });
      assert.equal(first.code, 1);
      assert.match(first.stderr, /Stopped: HTTP 401/);
      assert.match(first.stderr, /--resume/);
      const saved = JSON.parse(readFileSync(out, 'utf8'));
      assert.equal(saved.complete, false);
      assert.equal(saved.results.filter((r) => r.llmStatus === 'ok').length, 20);
      assert.ok(!existsSync(`${out}.tmp`));
      assert.ok(!readFileSync(out, 'utf8').includes(KEY));

      // Without --resume it refuses to overwrite the saved results.
      const again = await runScript(script, [ticketsFile, url, '--out', out], { CARESIGNAL_EVAL_KEY: KEY });
      assert.equal(again.code, 2);
      assert.match(again.stderr, /already exists/);

      goodBatchesLeft = 99;
      const resumed = await runScript(script, [ticketsFile, url, '--out', out, '--resume'], { CARESIGNAL_EVAL_KEY: KEY });
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.equal(received.length, 25);
      assert.equal(new Set(received).size, 25);
      const done = JSON.parse(readFileSync(out, 'utf8'));
      assert.equal(done.complete, true);
      assert.equal(done.results.filter((r) => r.llmStatus === 'ok').length, 25);
      assert.ok(!JSON.stringify(done).includes('crisis'));
    } finally {
      server.close();
    }
  });

  test('refuses an --out name that git would not ignore', async () => {
    const result = await runScript(script, ['t.json', 'http://127.0.0.1:1/', '--out', 'myrun.json'], { CARESIGNAL_EVAL_KEY: KEY });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /live-results\*\.json/);
  });
});

describe('live-eval manifest helper', () => {
  const manifestPath = fileURLToPath(new URL('../manifest.yml', import.meta.url));
  const manifest = readFileSync(manifestPath, 'utf8');

  test('the committed manifest does not have the web trigger (keeps Runs on Atlassian, blocks a production deploy)', () => {
    assert.equal(hasLiveEval(manifest), false);
    assert.ok(!/^ {2}webtrigger:/m.test(manifest));
    assert.ok(!manifest.includes('caresignal-live-eval'));
    assert.ok(!manifest.includes('liveEvalHandler'));
  });

  test('`npm run lint` runs the manifest check', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.match(pkg.scripts.lint, /live-eval-manifest\.mjs check/);
  });

  test('add then remove gives back the same manifest', () => {
    const added = addLiveEval(manifest);
    assert.ok(hasLiveEval(added));
    assert.match(added, /^ {2}webtrigger:\n {4}- key: caresignal-live-eval\n {6}function: live-eval\n {6}urlFormat: v2\n {6}response:\n {8}type: dynamic$/m);
    assert.match(added, /^ {4}- key: live-eval\n {6}handler: index\.liveEvalHandler$/m);
    assert.throws(() => addLiveEval(added), /already/);
    assert.equal(removeLiveEval(added), manifest);
  });

  test('CRLF line endings work and are kept', () => {
    const crlf = manifest.replace(/\n/g, '\r\n');
    const added = addLiveEval(crlf);
    assert.ok(hasLiveEval(added));
    assert.ok(!/[^\r]\n/.test(added));
    assert.equal(removeLiveEval(added), crlf);
  });

  test('the trigger is still found when the comment markers are gone, and remove fails loudly', () => {
    const stripped = addLiveEval(manifest).split('\n').filter((line) => !line.includes(START) && !line.includes(END)).join('\n');
    assert.equal(hasLiveEval(stripped), true);
    assert.throws(() => removeLiveEval(stripped), /still has the live-eval trigger/);
    assert.throws(() => addLiveEval(stripped), /already/);
  });

  test('deploy refuses every environment but development, and unknown arguments', () => {
    assert.deepEqual(parseDeployArgs([]), { site: undefined });
    assert.deepEqual(parseDeployArgs(['-e', 'development', '--site', 'x.atlassian.net']), { site: 'x.atlassian.net' });
    assert.deepEqual(parseDeployArgs(['--environment=development', '--site=y.atlassian.net']), { site: 'y.atlassian.net' });
    for (const args of [['-e', 'production'], ['--environment', 'staging'], ['--environment=production'], ['-e', 'Development'], ['-e'], ['--non-interactive'], ['production']]) {
      assert.throws(() => parseDeployArgs(args), /refusing|unknown|needs a value/, args.join(' '));
    }
  });

  test('deploy steps only ever name the development environment', () => {
    const steps = deploySteps({ site: 'x.atlassian.net' });
    assert.deepEqual(steps.map((s) => s.args.slice(0, 2)), [['deploy', '--environment'], ['install', '--upgrade'], ['webtrigger', 'create']]);
    for (const step of steps) {
      const i = step.args.indexOf('--environment');
      assert.equal(step.args[i + 1], 'development');
    }
  });

  const tempManifest = () => {
    const dir = mkdtempSync(join(tmpdir(), 'caresignal-manifest-'));
    const path = join(dir, 'manifest.yml');
    writeFileSync(path, manifest);
    return path;
  };
  const silent = { log() {}, error() {} };

  test('deploy adds the trigger only while the Forge steps run, then puts the manifest back byte for byte', async () => {
    const path = tempManifest();
    const ran = [];
    const run = async (command, args) => {
      ran.push([command, ...args].join(' '));
      assert.equal(hasLiveEval(readFileSync(path, 'utf8')), true);
      return args[0] === 'install' ? 1 : 0; // install --upgrade is allowed to fail
    };
    const code = await deployWithLiveEval({ manifestPath: path, args: ['--site', 'x.atlassian.net'], run, signals: new EventEmitter(), log: silent });
    assert.equal(code, 0);
    assert.equal(ran.length, 3);
    assert.equal(readFileSync(path, 'utf8'), manifest);
  });

  test('deploy puts the manifest back when a step fails or throws', async () => {
    const path = tempManifest();
    assert.equal(await deployWithLiveEval({ manifestPath: path, run: async () => 3, signals: new EventEmitter(), log: silent }), 3);
    assert.equal(readFileSync(path, 'utf8'), manifest);
    await assert.rejects(deployWithLiveEval({ manifestPath: path, run: async () => { throw new Error('boom'); }, signals: new EventEmitter(), log: silent }), /boom/);
    assert.equal(readFileSync(path, 'utf8'), manifest);
  });

  test('deploy puts the manifest back on Ctrl-C (SIGINT)', async () => {
    const path = tempManifest();
    const signals = new EventEmitter();
    let exitCode;
    let afterSignal;
    const run = async () => {
      signals.emit('SIGINT', 'SIGINT');
      afterSignal = readFileSync(path, 'utf8');
      return 130;
    };
    await deployWithLiveEval({ manifestPath: path, run, signals, exit: (c) => { exitCode = c; }, log: silent });
    assert.equal(exitCode, 130);
    assert.equal(afterSignal, manifest);
    assert.equal(signals.listenerCount('SIGINT'), 0);
  });

  test('deploy to production is refused before the manifest is touched', async () => {
    const path = tempManifest();
    let ran = false;
    await assert.rejects(deployWithLiveEval({ manifestPath: path, args: ['-e', 'production'], run: async () => { ran = true; return 0; }, signals: new EventEmitter(), log: silent }), /refusing/);
    assert.equal(ran, false);
    assert.equal(readFileSync(path, 'utf8'), manifest);
  });

  test('src/index.js exports the handler the manifest entry names', () => {
    const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    assert.match(index, /handler as liveEvalHandler/);
  });
});

describe('eval.mjs --results', () => {
  const script = fileURLToPath(new URL('../scripts/eval.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'caresignal-eval-'));
  const ticketsFile = join(dir, 'tickets.json');
  const resultsFile = join(dir, 'results.json');
  writeFileSync(
    ticketsFile,
    JSON.stringify([
      { id: 'c1', text: "I've written letters to my kids", crisis: true, expect: {} },
      { id: 'c2', text: 'nothing matters now', crisis: true },
      { id: 'o1', text: 'Please update my meter reading', escalate: false },
      { id: 'g1', text: 'My dad passed away last week', expect: { bereavement: 'medium' }, escalate: true },
    ]),
  );
  writeFileSync(
    resultsFile,
    JSON.stringify({
      results: [
        { id: 'c1', signals: [{ category: 'medical', confidence: 'high', crisis: true, source: 'llm' }], llmStatus: 'ok', llmError: null, ms: 1200 },
        { id: 'c2', signals: null, llmStatus: 'skipped', llmError: 'time-budget', ms: 0 },
        { id: 'o1', signals: [], llmStatus: 'failed', llmError: 'rate-limited', ms: 300 },
        { id: 'g1', signals: [{ category: 'bereavement', confidence: 'high', source: 'both' }], llmStatus: 'ok', llmError: null, ms: 900 },
      ],
    }),
  );
  const run = (...extra) => execFileSync(process.execPath, ['--no-warnings', script, '--results', resultsFile, '--heldout', ticketsFile, ...extra], { encoding: 'utf8' });
  const block = (output, title) => output.slice(output.indexOf(title)).split('\n\n')[0];

  test('scores live results, including a crisis ticket with an empty expect, and shows coverage', () => {
    const output = run();
    assert.match(output, /Tickets: 4 \(3 genuine, 1 ordinary, 2 crisis\)/);
    assert.match(output, /LLM failures: 2 \(skipped: 1, rate-limited: 1\)/);
    assert.match(output, /p50 900 ms, p95 1200 ms/);
    assert.match(output, /WARNING: 1 of 4 tickets have no live result/);
    assert.match(output, /Rules \+ LLM \(live, 2\/4 with an LLM answer; 1 LLM failed and 1 not run, scored rules only\)/);
    const rules = block(output, 'Rules only');
    const live = block(output, 'Rules + LLM (live');
    // Rules alone catch neither crisis ticket; the live LLM catches c1, and c2
    // (skipped) falls back to the rules, so it is still missed.
    assert.match(rules, /crisis recall:\s+0\/2/);
    assert.match(rules, /ticket recall:\s+1\/3/);
    assert.match(live, /crisis recall:\s+1\/2 .* missed: c2/);
    // c1 counts as genuine (crisis, empty expect) and escalates on the LLM
    // signal; g1 escalates on bereavement; c2 does not.
    assert.match(live, /ticket recall:\s+2\/3/);
    assert.match(live, /false alarms \(ordinary\):\s+0\/1/);
  });

  test('--ran-only scores only the tickets that ran, for both detectors', () => {
    const output = run('--ran-only');
    assert.match(output, /Tickets: 3 \(2 genuine, 1 ordinary, 1 crisis\)/);
    assert.match(output, /Rules only \(ran only: 3 of 4 tickets\)/);
    assert.match(output, /Rules \+ LLM \(live, ran only: 3 of 4 tickets; 2 with an LLM answer, 1 LLM failed \(rules only\)\)/);
    const rules = block(output, 'Rules only');
    assert.match(rules, /crisis recall:\s+0\/1/);
    assert.match(rules, /ticket recall:\s+1\/2/);
    const live = block(output, 'Rules + LLM (live');
    assert.match(live, /crisis recall:\s+1\/1/);
    assert.match(live, /ticket recall:\s+2\/2/);
  });

  test('no warning when every ticket ran', () => {
    const all = join(dir, 'all.json');
    const results = JSON.parse(readFileSync(resultsFile, 'utf8')).results.map((r) => (r.id === 'c2' ? { ...r, signals: [], llmStatus: 'ok', llmError: null, ms: 50 } : r));
    writeFileSync(all, JSON.stringify(results));
    const output = execFileSync(process.execPath, ['--no-warnings', script, '--results', all, '--heldout', ticketsFile], { encoding: 'utf8' });
    assert.ok(!output.includes('WARNING'));
    assert.match(output, /Rules \+ LLM \(live, 3\/4 with an LLM answer; 1 LLM failed and 0 not run/);
  });
});
