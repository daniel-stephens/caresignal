// Shared helpers for the live evaluation (issue #15):
//   scripts/run-live-eval.mjs  sends tickets to the dev-only web trigger
//   scripts/eval.mjs --results scores what came back
// Plain Node, no Forge imports, so the tests can use these directly.

/** Most tickets the web trigger accepts in one call (src/eval/webtrigger.js). */
export const MAX_BATCH = 10;

/** Read a ticket file: a bare array, or { tickets: [...] }. */
export const ticketsFrom = (parsed) => {
  const tickets = Array.isArray(parsed) ? parsed : parsed?.tickets;
  if (!Array.isArray(tickets)) throw new Error('ticket file must be an array or { "tickets": [...] }');
  return tickets;
};

/** Split a list into chunks of at most `size`. */
export const chunk = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

/** Percentile by the nearest-rank method. `p` is 0-100. Null for an empty list. */
export const percentile = (values, p) => {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
};

/**
 * Summary of a results list [{ id, signals, llmStatus, llmError, ms }]:
 *   total, ok, failed (LLM failed, rules used), notRun (skipped, error or
 *   missing: no result from Forge), failures by code, and p50/p95 latency in
 *   ms over the tickets that actually ran.
 */
export const summariseResults = (results) => {
  const ran = results.filter((r) => r.llmStatus === 'ok' || r.llmStatus === 'failed');
  const failures = {};
  for (const r of results) {
    if (r.llmStatus === 'ok') continue;
    const code = r.llmStatus === 'failed' ? r.llmError || 'error' : r.llmStatus || 'missing';
    failures[code] = (failures[code] || 0) + 1;
  }
  const latencies = ran.map((r) => r.ms);
  return {
    total: results.length,
    ok: results.filter((r) => r.llmStatus === 'ok').length,
    failed: results.filter((r) => r.llmStatus === 'failed').length,
    notRun: results.length - ran.length,
    failures,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
  };
};

/** One-line text for a summary, used by both scripts. */
export const formatSummary = (s) => {
  const detail = Object.entries(s.failures).map(([code, n]) => `${code}: ${n}`).join(', ');
  const ms = (v) => (v == null ? 'n/a' : `${v} ms`);
  return [
    `  results: ${s.total} (LLM ok ${s.ok}, LLM failed ${s.failed}, not run ${s.notRun})`,
    `  LLM failures: ${s.failed + s.notRun}${detail ? ` (${detail})` : ''}`,
    `  latency per ticket: p50 ${ms(s.p50)}, p95 ${ms(s.p95)}`,
  ].join('\n');
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Errors worth retrying: network failures, 429 and 5xx. */
const retryable = (status) => status === 429 || status >= 500;

/**
 * POST one batch to the web trigger, with retries and exponential backoff.
 * Returns the parsed results array. Throws on a non-retryable error (for
 * example 401 wrong key, or 404 key not set) or when retries run out.
 *
 *   fetchImpl  fetch, replaceable in tests
 *   wait       sleep, replaceable in tests
 */
export const postBatch = async (url, key, batch, { fetchImpl = fetch, retries = 3, baseDelayMs = 1000, wait = sleep } = {}) => {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) await wait(baseDelayMs * 2 ** (attempt - 1));
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-caresignal-eval-key': key },
        body: JSON.stringify(batch.map(({ id, text }) => ({ id, text }))),
      });
    } catch (error) {
      lastError = new Error(`network error: ${error.message}`);
      continue;
    }
    if (response.ok) {
      const body = await response.json();
      if (!Array.isArray(body)) throw new Error('web trigger did not return an array');
      return body;
    }
    lastError = new Error(`HTTP ${response.status}${response.status === 404 ? ' (is CARESIGNAL_EVAL_KEY set and the app redeployed?)' : ''}`);
    lastError.status = response.status;
    if (!retryable(response.status)) throw lastError;
  }
  throw lastError;
};

/**
 * Run every ticket through the web trigger, in batches. Tickets that the
 * trigger skipped (out of time) or whose batch failed are sent again, up to
 * `rounds` times. Returns one result per ticket, in input order; tickets that
 * never got a result have llmStatus 'missing'.
 */
export const runLiveEval = async (tickets, url, key, { batchSize = MAX_BATCH, rounds = 3, onProgress = () => {}, ...postOptions } = {}) => {
  const byId = new Map();
  let pending = tickets;
  for (let round = 0; round < rounds && pending.length; round += 1) {
    const retryNext = [];
    for (const batch of chunk(pending, Math.min(batchSize, MAX_BATCH))) {
      let results;
      try {
        results = await postBatch(url, key, batch, postOptions);
      } catch (error) {
        if (error.status && error.status < 500 && error.status !== 429) throw error;
        onProgress(`batch failed (${error.message}), will retry`);
        retryNext.push(...batch);
        continue;
      }
      const got = new Map(results.map((r) => [String(r.id), r]));
      for (const ticket of batch) {
        const result = got.get(String(ticket.id));
        if (!result || result.llmStatus === 'skipped' || result.llmStatus === 'error') retryNext.push(ticket);
        if (result) byId.set(String(ticket.id), result);
      }
      onProgress(`${byId.size}/${tickets.length} tickets have a result`);
    }
    pending = retryNext;
  }
  return tickets.map((t) => byId.get(String(t.id)) || { id: t.id, signals: null, llmStatus: 'missing', llmError: null, ms: null });
};
