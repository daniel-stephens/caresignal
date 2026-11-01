// Tests for the dev-only live evaluation (issue #15):
//   src/eval/webtrigger.js         the web trigger handler, with detect() mocked
//   scripts/live-eval-lib.mjs      batching, retries, percentiles
//   scripts/live-eval-manifest.mjs adding/removing the trigger in manifest.yml
//   scripts/eval.mjs --results     scoring saved live results
// Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createEvalHandler, keysMatch, presentedKey, parseTickets, MAX_TICKETS, EVAL_KEY_ENV } from '../src/eval/webtrigger.js';
import { chunk, percentile, summariseResults, postBatch, runLiveEval } from '../scripts/live-eval-lib.mjs';
import { addLiveEval, removeLiveEval, hasLiveEval } from '../scripts/live-eval-manifest.mjs';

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

  test('works when the app context is not available (treated as not production)', async () => {
    const { handler } = makeHandler({ appContext: () => { throw new Error('no runtime'); } });
    assert.equal((await handler(post([{ id: 'a', text: 'hi' }]))).statusCode, 200);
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

  test('parseTickets accepts { tickets } and keeps only id and text', () => {
    const { tickets } = parseTickets(JSON.stringify({ tickets: [{ id: 1, text: 'x', expect: { medical: 'high' }, crisis: true }] }));
    assert.deepEqual(tickets, [{ id: 1, text: 'x' }]);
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

describe('live-eval helpers', () => {
  test('chunk and percentile', () => {
    assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
    assert.equal(percentile([], 50), null);
    assert.equal(percentile([5], 95), 5);
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(values, 50), 50);
    assert.equal(percentile(values, 95), 95);
    assert.equal(percentile([30, 10, 20], 50), 20);
  });

  test('summariseResults counts LLM failures and latency over tickets that ran', () => {
    const s = summariseResults([
      { id: 'a', llmStatus: 'ok', ms: 100 },
      { id: 'b', llmStatus: 'ok', ms: 300 },
      { id: 'c', llmStatus: 'failed', llmError: 'rate-limited', ms: 200 },
      { id: 'd', llmStatus: 'missing', ms: null },
    ]);
    assert.equal(s.ok, 2);
    assert.equal(s.failed, 1);
    assert.equal(s.notRun, 1);
    assert.deepEqual(s.failures, { 'rate-limited': 1, missing: 1 });
    assert.equal(s.p50, 200);
    assert.equal(s.p95, 300);
  });

  const jsonResponse = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

  test('postBatch sends only id and text with the key header, and retries 429 and 5xx', async () => {
    const sent = [];
    const replies = [jsonResponse(429), jsonResponse(503), jsonResponse(200, [{ id: 'a', llmStatus: 'ok' }])];
    const fetchImpl = async (url, init) => {
      sent.push(init);
      return replies.shift();
    };
    const result = await postBatch('https://x.test/t', KEY, [{ id: 'a', text: 'hi', expect: { medical: 'high' }, crisis: true }], { fetchImpl, wait: async () => {} });
    assert.deepEqual(result, [{ id: 'a', llmStatus: 'ok' }]);
    assert.equal(sent.length, 3);
    assert.equal(sent[0].headers['x-caresignal-eval-key'], KEY);
    assert.deepEqual(JSON.parse(sent[0].body), [{ id: 'a', text: 'hi' }]);
  });

  test('postBatch stops at once on 401 or 404', async () => {
    for (const status of [401, 404]) {
      let calls = 0;
      const fetchImpl = async () => {
        calls += 1;
        return jsonResponse(status);
      };
      await assert.rejects(postBatch('u', KEY, [{ id: 'a', text: 'x' }], { fetchImpl, wait: async () => {} }), new RegExp(`HTTP ${status}`));
      assert.equal(calls, 1);
    }
  });

  test('runLiveEval batches by 10, resends skipped tickets, and marks the rest missing', async () => {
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
          if (id === 't3' && n === 1) return { id, signals: null, llmStatus: 'skipped', llmError: 'time-budget', ms: 0 };
          if (id === 't7') return { id, signals: null, llmStatus: 'skipped', llmError: 'time-budget', ms: 0 };
          return { id, signals: [], llmStatus: 'ok', llmError: null, ms: 5 };
        }),
      );
    };
    const tickets = Array.from({ length: 23 }, (_, i) => ({ id: `t${i}`, text: 'x' }));
    const results = await runLiveEval(tickets, 'u', KEY, { fetchImpl, wait: async () => {}, rounds: 3 });
    assert.deepEqual(batches.slice(0, 3).map((b) => b.length), [10, 10, 3]);
    assert.equal(results.length, 23);
    assert.equal(results[3].llmStatus, 'ok');
    assert.equal(results[7].llmStatus, 'skipped');
    assert.deepEqual(results.map((r) => r.id), tickets.map((t) => t.id));
  });

  test('runLiveEval retries a whole batch after a network error', async () => {
    let calls = 0;
    const fetchImpl = async (url, init) => {
      calls += 1;
      if (calls <= 4) throw new Error('ECONNRESET');
      return jsonResponse(200, JSON.parse(init.body).map(({ id }) => ({ id, signals: [], llmStatus: 'ok', llmError: null, ms: 1 })));
    };
    const results = await runLiveEval([{ id: 'a', text: 'x' }], 'u', KEY, { fetchImpl, wait: async () => {} });
    assert.equal(results[0].llmStatus, 'ok');
    assert.equal(calls, 5);
  });
});

describe('live-eval manifest helper', () => {
  const manifestPath = fileURLToPath(new URL('../manifest.yml', import.meta.url));
  const manifest = readFileSync(manifestPath, 'utf8');

  test('the committed manifest does not have the web trigger (keeps Runs on Atlassian)', () => {
    assert.equal(hasLiveEval(manifest), false);
    assert.ok(!/^ {2}webtrigger:/m.test(manifest));
  });

  test('add then remove gives back the same manifest', () => {
    const added = addLiveEval(manifest);
    assert.ok(hasLiveEval(added));
    assert.match(added, /^ {2}webtrigger:\n {4}- key: caresignal-live-eval\n {6}function: live-eval\n {6}urlFormat: v2\n {6}response:\n {8}type: dynamic$/m);
    assert.match(added, /^ {4}- key: live-eval\n {6}handler: index\.liveEvalHandler$/m);
    assert.throws(() => addLiveEval(added), /already/);
    assert.equal(removeLiveEval(added), manifest);
  });

  test('src/index.js exports the handler the manifest entry names', () => {
    const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    assert.match(index, /handler as liveEvalHandler/);
  });
});

describe('eval.mjs --results', () => {
  test('scores live results, including a crisis ticket with an empty expect', () => {
    const dir = mkdtempSync(join(tmpdir(), 'caresignal-eval-'));
    const ticketsFile = join(dir, 'tickets.json');
    const resultsFile = join(dir, 'results.json');
    writeFileSync(
      ticketsFile,
      JSON.stringify([
        { id: 'c1', text: 'I cannot go on any more', crisis: true, expect: {} },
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
    const script = fileURLToPath(new URL('../scripts/eval.mjs', import.meta.url));
    const output = execFileSync(process.execPath, ['--no-warnings', script, '--results', resultsFile, '--heldout', ticketsFile], { encoding: 'utf8' });
    assert.match(output, /Tickets: 4 \(3 genuine, 1 ordinary, 2 crisis\)/);
    assert.match(output, /Rules only/);
    assert.match(output, /Rules \+ LLM \(live\)/);
    assert.match(output, /LLM failures: 2 \(skipped: 1, rate-limited: 1\)/);
    assert.match(output, /p50 900 ms, p95 1200 ms/);
    // c1 is caught by the live result; c2 falls back to rules only.
    const live = output.slice(output.indexOf('Rules + LLM (live)'));
    assert.match(live, /crisis recall:\s+\d\/2/);
    assert.match(live, /false alarms \(ordinary\):\s+0\/1/);
  });
});
