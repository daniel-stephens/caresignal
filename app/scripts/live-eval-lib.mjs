// Shared helpers for the live evaluation (issue #15):
//   scripts/run-live-eval.mjs  sends tickets to the dev-only web trigger
//   scripts/eval.mjs --results scores what came back
// Plain Node, no Forge imports, so the tests can use these directly.

/** Most tickets the web trigger accepts in one call (src/eval/webtrigger.js MAX_TICKETS). */
export const MAX_BATCH = 10;

/** Longest ticket text the web trigger accepts (src/eval/webtrigger.js MAX_TEXT_CHARS). */
export const MAX_TEXT_CHARS = 20000;

/** Largest request body the web trigger accepts (src/eval/webtrigger.js MAX_BODY_CHARS). */
export const MAX_BODY_CHARS = 512 * 1024;

/**
 * Most POSTs that may include one ticket, over the whole run. A 5xx from Forge
 * can come after the function already ran (for example when it hit its time
 * limit), so every resend may cost real LLM calls. This cap keeps that small.
 */
export const MAX_ATTEMPTS = 4;

/**
 * How long to wait for one POST before giving up on it, in ms. Forge stops a
 * web trigger after 55 s, so 65 s is a little over that.
 */
export const REQUEST_TIMEOUT_MS = 65000;

/** Longest Retry-After we honour, in ms. Anything longer is cut to this. */
export const MAX_RETRY_AFTER_MS = 60000;

/** llmStatus values that are final: the ticket ran, do not send it again. */
export const RAN = new Set(['ok', 'failed']);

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

/** The JSON body sent for a batch: only `id` and `text`, never the labels. */
export const batchBody = (batch) => JSON.stringify(batch.map(({ id, text }) => ({ id, text })));

/**
 * Check the tickets locally, before anything is sent, with the same limits
 * the web trigger uses. Returns:
 *   valid     tickets that can be sent
 *   problems  [{ id, reason }] for the rest. Only ids and reasons, never text.
 * Reasons: 'bad-id', 'duplicate-id' (ids are compared as strings, so 1 and
 * "1" clash, as they do in the web trigger and in the scoring), 'bad-text',
 * 'text-too-long' and 'body-too-large' (one ticket alone is over the body
 * limit once encoded as JSON). Every copy of a duplicate id is left out,
 * because the results could not tell them apart.
 */
export const validateTickets = (tickets, { maxText = MAX_TEXT_CHARS, maxBody = MAX_BODY_CHARS } = {}) => {
  const counts = new Map();
  for (const t of tickets) {
    const id = t?.id;
    if ((typeof id === 'string' && id) || Number.isInteger(id)) counts.set(String(id), (counts.get(String(id)) || 0) + 1);
  }
  const valid = [];
  const problems = [];
  const reported = new Set();
  for (const ticket of tickets) {
    const id = ticket?.id;
    let reason = null;
    if (!((typeof id === 'string' && id) || Number.isInteger(id))) reason = 'bad-id';
    else if (counts.get(String(id)) > 1) reason = 'duplicate-id';
    else if (typeof ticket.text !== 'string') reason = 'bad-text';
    else if (ticket.text.length > maxText) reason = 'text-too-long';
    else if (batchBody([ticket]).length > maxBody) reason = 'body-too-large';
    if (!reason) {
      valid.push(ticket);
    } else if (!(reason === 'duplicate-id' && reported.has(String(id)))) {
      // Report a duplicate id once, not once per copy.
      if (reason === 'duplicate-id') reported.add(String(id));
      problems.push({ id: id ?? null, reason });
    }
  }
  return { valid, problems };
};

/**
 * Group tickets into batches of at most `size` tickets whose JSON body stays
 * within `maxBody` characters. Text with many quotes or control characters
 * grows when encoded, so 10 long tickets can be over the limit together.
 */
export const makeBatches = (tickets, size = MAX_BATCH, maxBody = MAX_BODY_CHARS) => {
  const batches = [];
  let current = [];
  for (const ticket of tickets) {
    const next = [...current, ticket];
    if (current.length && (next.length > size || batchBody(next).length > maxBody)) {
      batches.push(current);
      current = [ticket];
    } else {
      current = next;
    }
  }
  if (current.length) batches.push(current);
  return batches;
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
 *   total, ok, failed (LLM failed, rules used), notRun (skipped, error,
 *   rejected or missing: no result from Forge), failures by code, and p50/p95
 *   latency in ms over the tickets that actually ran.
 */
export const summariseResults = (results) => {
  const ran = results.filter((r) => RAN.has(r.llmStatus));
  const failures = {};
  for (const r of results) {
    if (r.llmStatus === 'ok') continue;
    let code = r.llmStatus || 'missing';
    if (r.llmStatus === 'failed') code = r.llmError || 'error';
    else if (r.llmStatus === 'rejected') code = `rejected ${r.llmError || ''}`.trim();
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

/**
 * Retry-After header in ms, or null. It can be a number of seconds or an
 * HTTP date. Capped at MAX_RETRY_AFTER_MS.
 */
export const retryAfterMs = (value, now = Date.now()) => {
  if (value == null || value === '') return null;
  const seconds = Number(value);
  let ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  if (!Number.isFinite(ms)) return null;
  ms = Math.max(0, ms);
  return Math.min(ms, MAX_RETRY_AFTER_MS);
};

/**
 * POST one batch to the web trigger, once. Never throws; returns one of:
 *   { kind: 'ok', results }          200 with a results array
 *   { kind: 'retry', reason, waitMs } network error, timeout, 429, 5xx or a
 *                                     bad 200 body. waitMs is from
 *                                     Retry-After, or null.
 *   { kind: 'reject', status }       400 or 413: the trigger refused the
 *                                     input. No LLM call was made.
 *   { kind: 'stop', status, message } 401, 404 or any other 4xx: sending
 *                                     more will not help.
 *
 *   fetchImpl  fetch, replaceable in tests
 *   timeoutMs  per-request timeout (AbortSignal.timeout)
 */
export const postBatch = async (url, key, batch, { fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) => {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-caresignal-eval-key': key },
      body: batchBody(batch),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return { kind: 'retry', reason: timedOut ? 'timeout' : `network error: ${error?.message}`, waitMs: null };
  }
  const { status } = response;
  if (response.ok) {
    let body;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!Array.isArray(body)) return { kind: 'retry', reason: 'web trigger did not return an array', waitMs: null };
    return { kind: 'ok', results: body };
  }
  if (status === 429 || status >= 500) {
    const waitMs = status === 429 ? retryAfterMs(response.headers?.get?.('retry-after')) : null;
    return { kind: 'retry', reason: `HTTP ${status}`, waitMs };
  }
  if (status === 400 || status === 413) return { kind: 'reject', status };
  const hint = status === 404 ? ' (is CARESIGNAL_EVAL_KEY set and the app deployed to development?)' : status === 401 ? ' (does CARESIGNAL_EVAL_KEY in your shell match the Forge variable?)' : '';
  return { kind: 'stop', status, message: `HTTP ${status}${hint}` };
};

/** The placeholder for a ticket that has no result yet. */
const missing = (id) => ({ id, signals: null, llmStatus: 'missing', llmError: null, ms: null });

/** Error thrown when the run has to stop. `results` holds what was done. */
export class LiveEvalStopped extends Error {
  constructor(message, results, status) {
    super(message);
    this.name = 'LiveEvalStopped';
    this.results = results;
    this.status = status;
  }
}

/**
 * Run every ticket through the web trigger, in batches. Returns one result
 * per ticket, in input order.
 *
 * - Tickets that fail local checks (validateTickets) are never sent; they
 *   get llmStatus 'rejected' with the reason in llmError.
 * - `previous` (for --resume) is an earlier results list. Tickets in it with
 *   llmStatus 'ok' or 'failed' are kept and not sent again.
 * - Network errors, timeouts, 429 and 5xx: the batch is sent again after a
 *   backoff with jitter (or Retry-After on 429). Each ticket is in at most
 *   `maxAttempts` POSTs over the whole run.
 * - Tickets the trigger had no time for ('skipped') or left out of its reply
 *   are sent again, within the same cap.
 * - 'error' (detect threw inside Forge) is final: the same input would most
 *   likely throw again, so it is not resent.
 * - 400/413: no LLM call was made, so the batch is split in half and each
 *   half sent again, until the ticket the trigger refuses is alone. That
 *   ticket gets llmStatus 'rejected', llmError 'http-400' or 'http-413'.
 * - 401, 404 and other 4xx stop the run: it throws LiveEvalStopped, with the
 *   results so far in `error.results`.
 * - `onBatch(results)` is called after every POST with the current results
 *   for all tickets, so the caller can save them.
 */
export const runLiveEval = async (
  tickets,
  url,
  key,
  {
    batchSize = MAX_BATCH,
    maxAttempts = MAX_ATTEMPTS,
    baseDelayMs = 1000,
    previous = [],
    onProgress = () => {},
    onBatch = () => {},
    wait = sleep,
    random = Math.random,
    maxBody = MAX_BODY_CHARS,
    maxText = MAX_TEXT_CHARS,
    ...postOptions
  } = {},
) => {
  const size = Math.max(1, Math.min(batchSize, MAX_BATCH));
  const byId = new Map();
  const attempts = new Map();
  const snapshot = () => tickets.map((t) => byId.get(String(t?.id ?? null)) || missing(t?.id ?? null));

  // Keep what an earlier run already finished.
  for (const r of previous) {
    if (r && RAN.has(r.llmStatus)) byId.set(String(r.id), r);
  }

  const { valid, problems } = validateTickets(tickets, { maxText, maxBody });
  for (const { id, reason } of problems) {
    byId.set(String(id), { id, signals: null, llmStatus: 'rejected', llmError: reason, ms: null });
  }
  if (problems.length) onProgress(`${problems.length} ticket(s) not sent: ${problems.map((p) => `${p.id} (${p.reason})`).join(', ')}`);

  const todo = valid.filter((t) => !byId.has(String(t.id)));
  if (todo.length < valid.length) onProgress(`${valid.length - todo.length} ticket(s) already done in the earlier run, not sent again`);

  // A queue of batches. Batches that must be split or resent go back in.
  const queue = makeBatches(todo, size, maxBody);
  let failuresInARow = 0;
  while (queue.length) {
    const batch = queue.shift();
    for (const t of batch) attempts.set(String(t.id), (attempts.get(String(t.id)) || 0) + 1);
    const outcome = await postBatch(url, key, batch, postOptions);

    if (outcome.kind === 'stop') {
      onBatch(snapshot());
      throw new LiveEvalStopped(outcome.message, snapshot(), outcome.status);
    }

    if (outcome.kind === 'reject') {
      // Nothing ran. Give the attempt back and narrow down the bad ticket.
      for (const t of batch) attempts.set(String(t.id), attempts.get(String(t.id)) - 1);
      if (batch.length > 1) {
        const half = Math.ceil(batch.length / 2);
        queue.unshift(batch.slice(0, half), batch.slice(half));
        onProgress(`batch refused (HTTP ${outcome.status}), sending it again in two halves to find the ticket`);
      } else {
        const [t] = batch;
        byId.set(String(t.id), { id: t.id, signals: null, llmStatus: 'rejected', llmError: `http-${outcome.status}`, ms: null });
        onProgress(`ticket ${t.id} refused by the web trigger (HTTP ${outcome.status}), not sent again`);
      }
      onBatch(snapshot());
      continue;
    }

    if (outcome.kind === 'retry') {
      const again = batch.filter((t) => attempts.get(String(t.id)) < maxAttempts);
      const gaveUp = batch.length - again.length;
      onProgress(`batch failed (${outcome.reason})${again.length ? ', will retry' : ''}${gaveUp ? `; ${gaveUp} ticket(s) reached ${maxAttempts} attempts` : ''}`);
      onBatch(snapshot());
      if (again.length) {
        failuresInARow += 1;
        const backoff = baseDelayMs * 2 ** Math.min(failuresInARow - 1, 5);
        await wait(outcome.waitMs ?? backoff + Math.floor(random() * baseDelayMs));
        queue.unshift(again);
      }
      continue;
    }

    // 200: store each result. Skipped or left-out tickets go round again.
    failuresInARow = 0;
    const got = new Map(outcome.results.map((r) => [String(r?.id), r]));
    const resend = [];
    for (const t of batch) {
      const result = got.get(String(t.id));
      if (result) byId.set(String(t.id), { ...result, id: t.id });
      const retry = !result || result.llmStatus === 'skipped';
      if (retry && attempts.get(String(t.id)) < maxAttempts) resend.push(t);
    }
    if (resend.length) queue.push(...makeBatches(resend, size, maxBody));
    const done = tickets.filter((t) => RAN.has(byId.get(String(t?.id ?? null))?.llmStatus)).length;
    onProgress(`${done}/${tickets.length} tickets ran`);
    onBatch(snapshot());
  }
  return snapshot();
};
