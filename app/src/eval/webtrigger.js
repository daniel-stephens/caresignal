// DEV ONLY: a web trigger that runs detection (phrase rules + Forge LLM) on a
// small batch of test tickets and returns the results, so the combined score
// can be measured. `@forge/llm` only runs inside the Forge runtime, which is
// why this has to be a Forge function and not a plain Node script.
//
// The web trigger is NOT in the committed manifest.yml. It is added only for
// a development deploy by `node scripts/live-eval-manifest.mjs deploy`,
// which puts manifest.yml back afterwards. See README.md, "Live evaluation":
//   1. forge variables set -e development --encrypt CARESIGNAL_EVAL_KEY <long random value>
//   2. node scripts/live-eval-manifest.mjs deploy --site <site>.atlassian.net
//   3. node scripts/run-live-eval.mjs <tickets.json> <web trigger url>
//
// Guards in case it is ever deployed
// ----------------------------------
// Forge web trigger URLs are public and Forge does not check who calls them,
// so this handler does its own checks:
//   - If the CARESIGNAL_EVAL_KEY environment variable is not set, it answers
//     404 to everything. Forge variables are set per environment.
//   - It answers 404 unless Forge says it is running in the DEVELOPMENT
//     environment. Production, staging and an unknown environment (for
//     example if the app context cannot be read) are all refused.
//   - Every request must send the key in the `x-caresignal-eval-key` header
//     (or `Authorization: Bearer <key>`). The key is compared in constant time.
//
// Privacy: tickets can hold health and abuse details. This handler never logs
// ticket text, evidence or the request body; it logs only counts.
//
// Time limit: Forge stops a web trigger after 55 s. This handler aims for a
// lot less (BUDGET_MS, 20 s), to leave room for a slow start. Each LLM call
// is capped at DEFAULT_TIMEOUT_MS (8 s) by detect(), the handler runs a few
// tickets at once, and it does not START a ticket once too little time is
// left. Tickets it did not start come back with llmStatus 'skipped' and the
// runner script sends them again.

import { createHash, timingSafeEqual } from 'node:crypto';
import { getAppContext } from '@forge/api';

import { detect as realDetect } from '../detection/index.js';
import { DEFAULT_TIMEOUT_MS } from '../detection/llm.js';

/** Forge environment variable that holds the shared secret. */
export const EVAL_KEY_ENV = 'CARESIGNAL_EVAL_KEY';

/** Most tickets accepted in one call. */
export const MAX_TICKETS = 10;

/** Longest ticket text accepted, in characters. */
export const MAX_TEXT_CHARS = 20000;

/** Largest request body accepted, in characters. */
export const MAX_BODY_CHARS = 512 * 1024;

/** How many tickets are sent to the LLM at the same time. */
export const CONCURRENCY = 3;

/**
 * Total time one call may take, in ms. Forge allows a web trigger 55 s; 20 s
 * is well inside that. A ticket is only started if it can finish (one LLM
 * timeout plus a little slack) before this budget runs out.
 */
export const BUDGET_MS = 20000;
const SLACK_MS = 1000;

// Build a web trigger response. Forge expects each header to be an array of
// strings and the body to be a string.
const respond = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': ['application/json'] },
  body: JSON.stringify(body),
});

const notFound = () => respond(404, { error: 'not found' });

// Forge passes headers as { name: [values] }. Header names may arrive in any
// case, so look them up case-insensitively.
const header = (headers, name) => {
  if (!headers || typeof headers !== 'object') return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
};

/** The key the caller sent, or undefined. */
export const presentedKey = (headers) => {
  const direct = header(headers, 'x-caresignal-eval-key');
  if (typeof direct === 'string' && direct) return direct;
  const auth = header(headers, 'authorization');
  const match = typeof auth === 'string' ? /^Bearer\s+(.+)$/i.exec(auth.trim()) : null;
  return match ? match[1] : undefined;
};

/**
 * Compare two secrets in constant time. Both are hashed first, so the
 * comparison takes the same time whatever their lengths, and timingSafeEqual
 * (which needs equal-length buffers) can always be used.
 */
export const keysMatch = (given, expected) => {
  if (typeof given !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
};

/**
 * Whether Forge reports the DEVELOPMENT environment. Anything else, including
 * an app context that is missing or cannot be read, counts as no, so the
 * handler stays off when in doubt.
 */
export const isDevelopment = (appContext) => {
  try {
    return String(appContext()?.environmentType || '').toUpperCase() === 'DEVELOPMENT';
  } catch {
    return false;
  }
};

// One ticket's `text`, checked. It is either a string (the whole ticket as
// one text), or { summary, description } (both strings, either may be
// missing), which is what production passes to detect() (see processIssue).
// Returns { input } with the value to pass to detect(), or { error, status }.
const ticketInput = (text, index) => {
  const tooLong = { error: `ticket ${index}: text is longer than ${MAX_TEXT_CHARS} characters`, status: 413 };
  if (typeof text === 'string') return text.length > MAX_TEXT_CHARS ? tooLong : { input: text };
  if (text && typeof text === 'object' && !Array.isArray(text)) {
    const { summary = '', description = '' } = text;
    if (typeof summary !== 'string' || typeof description !== 'string') {
      return { error: `ticket ${index}: summary and description must be strings` };
    }
    return summary.length + description.length > MAX_TEXT_CHARS ? tooLong : { input: { summary, description } };
  }
  return { error: `ticket ${index}: text must be a string or {summary, description}` };
};

/**
 * Check the request body. Accepts a JSON array of { id, text }, or an object
 * { tickets: [...] }. `text` is a string, or { summary, description } to test
 * a ticket the way production reads it. Returns { tickets } (each
 * { id, text }, with `text` ready to pass to detect()) or { error }.
 */
export const parseTickets = (body) => {
  if (typeof body !== 'string' || !body) return { error: 'body must be a JSON array of {id, text}' };
  if (body.length > MAX_BODY_CHARS) return { error: `body is larger than ${MAX_BODY_CHARS} characters`, status: 413 };
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { error: 'body is not valid JSON' };
  }
  const tickets = Array.isArray(parsed) ? parsed : parsed?.tickets;
  if (!Array.isArray(tickets) || tickets.length === 0) return { error: 'body must be a non-empty JSON array of {id, text}' };
  if (tickets.length > MAX_TICKETS) return { error: `at most ${MAX_TICKETS} tickets per call`, status: 413 };
  const seen = new Set();
  const checked = [];
  for (const [index, ticket] of tickets.entries()) {
    const id = ticket?.id;
    if (!(typeof id === 'string' && id) && !Number.isInteger(id)) return { error: `ticket ${index}: id must be a string or integer` };
    if (seen.has(String(id))) return { error: `ticket ${index}: duplicate id` };
    seen.add(String(id));
    const { input, error, status } = ticketInput(ticket.text, index);
    if (error) return status ? { error, status } : { error };
    checked.push({ id, text: input });
  }
  return { tickets: checked };
};

/**
 * Build the web trigger handler. Everything it depends on can be replaced,
 * so the tests can run it without Forge.
 *
 *   detect      detection entry point (src/detection/index.js)
 *   env         where CARESIGNAL_EVAL_KEY is read from
 *   appContext  returns Forge's app context (for environmentType)
 *   now         clock in ms
 *   log         logger; only counts are ever logged
 *   budgetMs, concurrency   timing knobs
 *   ticketTimeoutMs  the most one ticket can take (detect's LLM timeout);
 *                    used only to decide whether to start a ticket
 */
export const createEvalHandler = ({
  detect = realDetect,
  env = process.env,
  appContext = getAppContext,
  now = Date.now,
  log = console,
  budgetMs = BUDGET_MS,
  ticketTimeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = CONCURRENCY,
} = {}) => async (request) => {
  const started = now();
  const expected = String(env?.[EVAL_KEY_ENV] ?? '').trim();

  // Off unless the key is set, and only on in the development environment.
  if (!expected || !isDevelopment(appContext)) return notFound();
  if (!keysMatch(presentedKey(request?.headers), expected)) return respond(401, { error: 'missing or wrong key' });
  if (String(request?.method || '').toUpperCase() !== 'POST') return respond(405, { error: 'use POST' });

  const { tickets, error, status } = parseTickets(request?.body);
  if (error) return respond(status || 400, { error });

  // Run the tickets a few at a time. A worker only starts a ticket if there is
  // still time for its LLM call to finish within the budget.
  const results = new Array(tickets.length);
  let next = 0;
  const worker = async () => {
    while (next < tickets.length) {
      const index = next;
      next += 1;
      const { id, text } = tickets[index];
      if (now() - started + ticketTimeoutMs + SLACK_MS > budgetMs) {
        results[index] = { id, signals: null, llmStatus: 'skipped', llmError: 'time-budget', ms: 0 };
        continue;
      }
      const t0 = now();
      try {
        // Rules + the Forge LLM, with the default model and timeout, as in
        // production. Production passes { summary, description }; a ticket
        // sent that way runs the same way. A ticket sent as one string runs
        // as one text, so the summary/description handling (see
        // ../detection/subject.js) is not tested for it. `log` is passed
        // through; detect() only logs safe error fields, never ticket text.
        const result = await detect(text, { llm: true, log });
        results[index] = { id, signals: result.signals, llmStatus: result.llmStatus, llmError: result.llmError, ms: now() - t0 };
      } catch {
        // detect() should never throw (it falls back to the rules), but if it
        // does, report it for this ticket only. The message is not logged or
        // returned, because it could quote the ticket.
        results[index] = { id, signals: null, llmStatus: 'error', llmError: 'error', ms: now() - t0 };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, tickets.length)) }, worker));

  const count = (statusName) => results.filter((r) => r.llmStatus === statusName).length;
  log.info('CareSignal live eval batch', {
    tickets: tickets.length,
    ok: count('ok'),
    failed: count('failed'),
    skipped: count('skipped'),
    errors: count('error'),
    ms: now() - started,
  });
  return respond(200, results);
};

/** The handler referenced from manifest.yml (via src/index.js). */
export const handler = createEvalHandler();
