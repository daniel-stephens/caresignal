// "Check recent tickets" (issue #56): check tickets that were created before
// CareSignal was installed (or while it was off), so the panel, the gadget
// and the report do not start empty.
//
// One run checks the unchecked tickets created in the last BACKFILL_DAYS
// days in ONE service project, oldest first, at most BACKFILL_CAP of them.
// Each ticket goes through checkUncheckedTicket (../processing/checkTicket.js),
// the same code as the panel's "Check this ticket", so:
//   - a ticket that already has a CareSignal result is skipped (never
//     checked twice, never a confirmed or dismissed one);
//   - the admin's settings apply (preset, priority, note, AI check).
//
// Why a Forge queue (async events, `@forge/events`):
// A resolver stops after 25 seconds. Checking one ticket takes a few Jira
// calls and, with the AI check on, up to 8 seconds of model time, so 100
// tickets cannot fit in one call. The admin page's resolver only writes the
// run's state and pushes ONE event to the `caresignal-backfill` queue. The
// consumer function (manifest: `backfill-worker`, timeoutSeconds 300) works
// through tickets for at most STEP_BUDGET_MS, saves its place, and pushes
// the next event. Limits (Forge docs, "Async events API" and "Async events
// limits", checked 1 Nov 2026): 50 events and 200 KB per push, 500 events per
// minute per installation, a chain of at most 1,000 pushes from one first
// invocation, events kept for 24 hours, retryAfter at most 900 seconds,
// consumer timeout up to 900 seconds (55 by default). One run here pushes
// one small event per step and needs a handful of steps.
//
// Resumable and safe to repeat:
//   - The run's state lives in Forge storage (KVS key BACKFILL_KEY): the
//     JQL, the search cursor (`nextPageToken`), the ids already handled on
//     the current page, and the counts. After every ticket it is saved, so a
//     crash, a timeout or a Forge retry continues where it stopped.
//   - Every event carries the run id and a step number. A worker acts only
//     when both match the stored state and the run is still running, so a
//     stopped run, a replaced run, or a late duplicate event does nothing.
//     Resume (on the admin page) moves to a new step, so an old event that
//     arrives later is ignored.
//   - A ticket that already has a result is skipped, so even a repeated
//     ticket is never processed twice.
//
// Privacy: the state and the logs hold counts, times, the project key and
// Jira issue ids only. No ticket text, signal or category is stored or
// logged here, and the page shows only counts and times.
//
// This module does not import @forge/api, @forge/kvs or @forge/events;
// ./index.js passes them in, so tests use fakes.

import { checkUncheckedTicket } from '../processing/checkTicket.js';
import { isTransientStatus, isTrue, PROPERTY_KEY, errorSummary } from '../processing/processIssue.js';
import { effectiveLlm, DEFAULT_SETTINGS, FALLBACK_SETTINGS } from '../shared/settings.js';
import { jqlString, SEARCH_PATH } from '../resolvers/history.js';
import { PROJECT_KEY } from '../shared/dashboard.js';
import {
  BACKFILL_DAYS,
  BACKFILL_CAP,
  BACKFILL_SCAN_CAP,
  BACKFILL_STALE_MS,
  BACKFILL_STATUS,
  BACKFILL_REASON,
} from '../shared/getStarted.js';

export const BACKFILL_KEY = 'caresignal-backfill';
export const QUEUE_KEY = 'caresignal-backfill';
export const STATE_VERSION = 1;

// A worker starts no new ticket after this long, then queues the next step.
// The consumer's timeout is 300 seconds (manifest.yml); one ticket takes at
// most about 25 seconds (processIssue's own budget is 20), so this leaves a
// wide margin.
export const STEP_BUDGET_MS = 120 * 1000;

// Tickets per search page. Small, so a page re-read after a stop costs
// little; the page's done ids are kept in the state (`pageDone`).
export const PAGE_SIZE = 25;

// Only one run's events are handled at a time (Forge async events
// `concurrency`), so two steps never work on the same state at once.
export const CONCURRENCY = Object.freeze({ key: 'caresignal-backfill', limit: 1 });

const POST_JSON = (body) => ({
  method: 'POST',
  headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const httpError = (what, status) => Object.assign(new Error(`${what} failed with HTTP ${status}`), { status });

const pad = (n) => String(n).padStart(2, '0');

/**
 * A JQL date literal ("yyyy/MM/dd HH:mm") for `date`, in UTC. Jira reads it
 * in the searching user's time zone (for the app, the site default), so the
 * window can be off by a few hours at its start. For "the last 30 days" that
 * is fine, and it never misses a ticket created after the run started:
 * the window has no end.
 */
export const jqlDate = (date) =>
  `${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;

/**
 * The run's search: one project, created since `since`, oldest first. The
 * window is fixed when the run starts (not `-30d`), so the result set does
 * not move under the search cursor while the run goes on. Null for a key
 * that is not a valid project key.
 */
export const backfillJql = (projectKey, since) => {
  if (typeof projectKey !== 'string' || !PROJECT_KEY.test(projectKey)) return null;
  return `project = ${jqlString(projectKey)} AND created >= "${jqlDate(since)}" ORDER BY created ASC, key ASC`;
};

/** The start of the window: BACKFILL_DAYS days before `now`. */
export const windowStart = (now) => new Date(now.getTime() - BACKFILL_DAYS * 24 * 60 * 60 * 1000);

/** A new run's state. */
export const newRunState = ({ runId, projectKey, accountId, now, estimate = null }) => {
  const since = windowStart(now);
  return {
    version: STATE_VERSION,
    runId,
    projectKey,
    status: BACKFILL_STATUS.RUNNING,
    reason: null,
    step: 1,
    jql: backfillJql(projectKey, since),
    since: since.toISOString(),
    cap: BACKFILL_CAP,
    // Jira's approximate count of tickets in the window without a result,
    // when the page could read it at the start; null otherwise.
    estimate: Number.isInteger(estimate) && estimate >= 0 ? estimate : null,
    cursor: null,
    pageDone: [],
    scanned: 0,
    checked: 0,
    flagged: 0,
    escalated: 0,
    skipped: 0,
    failed: 0,
    actionErrors: 0,
    startedAt: now.toISOString(),
    startedBy: accountId || null,
    updatedAt: now.toISOString(),
    finishedAt: null,
  };
};

const count = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);

/** True when a running run has not reported for BACKFILL_STALE_MS. */
export const isStale = (state, now) => {
  if (!state || state.status !== BACKFILL_STATUS.RUNNING) return false;
  const updated = Date.parse(state.updatedAt);
  return Number.isNaN(updated) || now.getTime() - updated > BACKFILL_STALE_MS;
};

/**
 * What the admin page may see of a run: status, counts and times only.
 * Never the search cursor, the issue ids or who started it.
 */
export const publicRunState = (state, now) => {
  if (!state || typeof state !== 'object' || typeof state.runId !== 'string') return null;
  const status = Object.values(BACKFILL_STATUS).includes(state.status) ? state.status : BACKFILL_STATUS.FAILED;
  return {
    projectKey: typeof state.projectKey === 'string' ? state.projectKey : null,
    status,
    reason: typeof state.reason === 'string' ? state.reason : null,
    stale: isStale(state, now),
    cap: count(state.cap) || BACKFILL_CAP,
    estimate: Number.isInteger(state.estimate) && state.estimate >= 0 ? state.estimate : null,
    days: BACKFILL_DAYS,
    scanned: count(state.scanned),
    checked: count(state.checked),
    flagged: count(state.flagged),
    escalated: count(state.escalated),
    skipped: count(state.skipped),
    failed: count(state.failed),
    actionErrors: count(state.actionErrors),
    startedAt: typeof state.startedAt === 'string' ? state.startedAt : null,
    updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : null,
    finishedAt: typeof state.finishedAt === 'string' ? state.finishedAt : null,
  };
};

/** The event body for one step of a run. */
export const stepEvent = (runId, step) => ({ body: { runId, step }, concurrency: { ...CONCURRENCY } });

// Does this stored state belong to the event, and is the run still going?
const isCurrent = (state, runId, step) =>
  Boolean(state) && state.runId === runId && state.step === step && state.status === BACKFILL_STATUS.RUNNING;

// Tickets this run has tried to check (the cap counts these).
const attempted = (state) => count(state.checked) + count(state.failed);

/**
 * Build the queue consumer. Resolves to undefined, or to the plain object
 * from `retryLater` (an InvocationError) to ask Forge to deliver the same
 * event again later (a Jira rate limit or outage).
 *
 * @param {object} deps
 * @param {object} deps.kvs            get/set like @forge/kvs.
 * @param {Function} deps.requestJira  (path, init) => Response, AS THE APP.
 * @param {object} deps.queue          { push(events) } like @forge/events Queue.
 * @param {Function} deps.loadSettings Returns the CareSignal settings; read once per step.
 * @param {Function} deps.retryLater   (retryAfter) => InvocationError (../trigger.js).
 * @param {boolean} [deps.llm]         The CARESIGNAL_LLM kill switch (on by default).
 * @param {Function} [deps.processIssue]  Passed to checkUncheckedTicket (tests).
 * @param {Function} [deps.now]        Returns a Date.
 * @param {Function} [deps.clock]      Returns ms.
 * @param {object} [deps.logger]
 */
export const createBackfillWorker = ({
  kvs,
  requestJira,
  queue,
  loadSettings,
  retryLater,
  llm = true,
  processIssue,
  now = () => new Date(),
  clock = Date.now,
  logger = console,
} = {}) => {
  if (!kvs || typeof requestJira !== 'function' || !queue || typeof loadSettings !== 'function' || typeof retryLater !== 'function') {
    throw new TypeError('createBackfillWorker needs kvs, requestJira, queue, loadSettings and retryLater');
  }

  return async (event) => {
    const body = (event && event.body) || {};
    const { runId, step } = body;
    const startedMs = clock();
    let state = await kvs.get(BACKFILL_KEY);
    if (!isCurrent(state, runId, step)) {
      logger.log('CareSignal backfill: event is for a stopped, finished or replaced run; ignoring');
      return undefined;
    }

    // Settings once per step, like the trigger. A failed read gives the
    // fallback settings (AI check off), never an error.
    let settings;
    try {
      settings = (await loadSettings()) || DEFAULT_SETTINGS;
    } catch {
      logger.error('CareSignal backfill: reading settings failed; using defaults, with the AI check off');
      settings = FALLBACK_SETTINGS;
    }
    const useLlm = effectiveLlm(llm, settings) ? llm : false;

    // Merge `changes` into the stored state, but only while the run is
    // still this step's. Resolves false when the run was stopped or
    // replaced in the meantime (then this step ends quietly).
    const save = async (changes) => {
      const latest = await kvs.get(BACKFILL_KEY);
      if (!isCurrent(latest, runId, step)) return false;
      state = { ...latest, ...changes, updatedAt: now().toISOString() };
      await kvs.set(BACKFILL_KEY, state);
      return true;
    };

    const finish = async (status, reason) => {
      // A finished run forgets its place. A failed one keeps it, so Resume
      // carries on from there.
      await save({
        status,
        reason,
        finishedAt: now().toISOString(),
        ...(status === BACKFILL_STATUS.DONE ? { cursor: null, pageDone: [] } : {}),
      });
      logger.log(
        `CareSignal backfill: run ${status} (${reason}) checked=${count(state.checked)} skipped=${count(state.skipped)} failed=${count(state.failed)}`
      );
      return undefined;
    };

    // Out of time for this step: save the next step, then queue it.
    const continueLater = async () => {
      const next = step + 1;
      if (!(await save({ step: next }))) return undefined;
      try {
        await queue.push(stepEvent(runId, next));
      } catch (error) {
        logger.error(`CareSignal backfill: queueing the next step failed: ${errorSummary(error)}`);
        const latest = await kvs.get(BACKFILL_KEY);
        if (isCurrent(latest, runId, next)) {
          await kvs.set(BACKFILL_KEY, {
            ...latest,
            status: BACKFILL_STATUS.FAILED,
            reason: BACKFILL_REASON.QUEUE,
            updatedAt: now().toISOString(),
          });
        }
      }
      return undefined;
    };

    // A rate limit or outage: keep the place, ask Forge for this event again.
    const retry = async (error) => {
      await save({});
      logger.warn(`CareSignal backfill: HTTP ${error.status}; asking Forge to retry this step`);
      return retryLater(error.retryAfter);
    };

    for (;;) {
      if (count(state.scanned) >= BACKFILL_SCAN_CAP) return finish(BACKFILL_STATUS.DONE, BACKFILL_REASON.SCAN_CAP);
      if (clock() - startedMs > STEP_BUDGET_MS) return continueLater();

      const response = await requestJira(
        SEARCH_PATH,
        POST_JSON({
          jql: state.jql,
          fields: ['created'],
          properties: [PROPERTY_KEY],
          maxResults: PAGE_SIZE,
          ...(state.cursor ? { nextPageToken: state.cursor } : {}),
        })
      );
      if (!response.ok) {
        const error = httpError('Searching', response.status);
        if (isTransientStatus(response.status)) return retry(error);
        // 400 (a bad or expired cursor, or the project is gone), 401/403:
        // the same request would fail again. The admin can start again;
        // tickets already checked are then skipped.
        return finish(BACKFILL_STATUS.FAILED, BACKFILL_REASON.SEARCH);
      }
      const page = (await response.json()) || {};
      const issues = Array.isArray(page.issues) ? page.issues : [];

      for (const issue of issues) {
        const id = issue && issue.id != null ? String(issue.id) : null;
        if (!id || (state.pageDone || []).includes(id)) continue;
        const hasResult = Boolean(issue.properties && issue.properties[PROPERTY_KEY]);
        // The cap counts only tickets this run checks, so it is reached at
        // the first ticket that would need checking; more are left.
        if (!hasResult && attempted(state) >= count(state.cap)) return finish(BACKFILL_STATUS.DONE, BACKFILL_REASON.CAP);
        if (clock() - startedMs > STEP_BUDGET_MS) return continueLater();

        const changes = { pageDone: [...(state.pageDone || []), id], scanned: count(state.scanned) + 1 };
        if (hasResult) {
          changes.skipped = count(state.skipped) + 1;
        } else {
          let result = null;
          try {
            result = await checkUncheckedTicket(id, {
              requestJira,
              logger,
              settings,
              ...(processIssue ? { processIssue } : {}),
              ...(useLlm ? { llm: useLlm } : {}),
            });
          } catch (error) {
            if (isTransientStatus(error && error.status)) return retry(error);
            // Only the HTTP status or error name; never a message that
            // could carry ticket content.
            logger.error(`CareSignal backfill: checking issue ${id} failed: HTTP ${(error && error.status) || 'n/a'}`);
            changes.failed = count(state.failed) + 1;
          }
          if (result) {
            const stored = result.outcome === 'stored' ? result.property : null;
            if (stored) {
              changes.checked = count(state.checked) + 1;
              if (isTrue(stored.flagged)) changes.flagged = count(state.flagged) + 1;
              if (isTrue(stored.escalated)) changes.escalated = count(state.escalated) + 1;
              if ((result.errors || []).length) changes.actionErrors = count(state.actionErrors) + 1;
            } else {
              // ALREADY_CHECKED (the trigger got there first), a decided
              // ticket, or not a service desk ticket: nothing was checked.
              changes.skipped = count(state.skipped) + 1;
            }
          }
        }
        if (!(await save(changes))) return undefined;
      }

      const next = typeof page.nextPageToken === 'string' && page.nextPageToken ? page.nextPageToken : null;
      if (!next || page.isLast === true || issues.length === 0) return finish(BACKFILL_STATUS.DONE, BACKFILL_REASON.FINISHED);
      if (!(await save({ cursor: next, pageDone: [] }))) return undefined;
    }
  };
};
