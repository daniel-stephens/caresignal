// Personal data reporting and closed-account erasure (issue #44).
//
// "My support preferences" (issue #38) stores one Forge KVS record per
// person, key `caresignal-preferences:<accountId>`. The settings (issue #37)
// hold the accountId of the last admin to save (`updatedBy`) and the
// settings log holds who made each of the last 20 changes (`by`). Atlassian's
// user privacy guidelines for Forge apps (checked 1 Nov 2026) ask an app that
// stores personal data to:
//   - report the accountIds it holds personal data for, once per cycle
//     period (7 days by default), with the time it last stored or refreshed
//     that data (`updatedAt`);
//   - erase the data for every account Atlassian answers "closed";
//   - treat "updated" as "your copy of the person's profile is out of date".
//     We hold no copy of profile data (only what the customer told us), so
//     there is nothing to refresh; we only count it.
// The API is `privacy.reportPersonalData(accounts)` from @forge/api, which
// needs the `report:personal-data` scope (manifest.yml). It POSTs to
// /app/report-accounts in batches of 90 itself, and answers only for the
// accounts that changed: [{ accountId, status: 'updated' | 'closed' }].
//
// How a cycle runs:
//   1. A daily scheduled trigger (manifest.yml, `caresignal-privacy-report`)
//      calls startCycle. It reads a small marker, CYCLE_KEY, and does nothing
//      if the last cycle started less than CYCLE_DAYS ago. If a cycle is due,
//      it claims it atomically: one KVS write that stores the new marker and
//      returns the value it replaced (`keyPolicy: 'OVERRIDE'`,
//      `returnValue: 'PREVIOUS'`, @forge/kvs 2.1). Only the invocation whose
//      replaced value was still due goes on; any other puts that value back
//      and stops. So reports go out at most once every 7 days per account,
//      even if Forge runs the trigger twice at the same moment (its docs warn
//      of duplicates) or a deploy resets its start time. A daily trigger with
//      this guard starts a new cycle 7 to 8 days after the last one; a weekly
//      trigger would wait 14 days whenever one run fell a little short of 7.
//   2. It reports the accountIds in the settings and the settings log (at
//      most 21) in one call, and sets each one Atlassian answers "closed" to
//      null. The admin page already shows a null as "Unknown user".
//   3. It pages through every preferences record with a KVS query
//      (`beginsWith('caresignal-preferences:')`, PAGE_SIZE per page) and
//      reports each page: { accountId, updatedAt } from the record.
//   4. For each "closed" answer it deletes that person's record with
//      kvs.delete, which removes the whole record. Nothing else holds a copy
//      (see ../resolvers/preferences.js), so no residue is left.
//   5. Time limit: a Forge function has 55 seconds by default. When the
//      invocation has used TIME_BUDGET_MS, it pushes the KVS cursor onto a
//      Forge queue (async events, `caresignal-privacy` in manifest.yml) and
//      stops; the queue consumer calls continueCycle, which carries on from
//      that cursor. KVS cursors "shouldn't be persisted", so the cursor only
//      ever travels inside one cycle's chain of events, never into storage.
//
// Failures:
//   - A report that fails with HTTP 429 or 5xx is retried: the page's cursor
//     goes onto the queue with `delayInSeconds` (Retry-After when the
//     response has one, otherwise a backoff; at most 900 s, the Forge limit),
//     up to MAX_RETRIES times. After that the page is skipped.
//   - Any other failed report (a 400, say) skips that page at once.
//   - A skipped page deletes nothing and is counted in the logs ("pages
//     skipped"), and the cycle carries on with the next page. So one bad page
//     never stops the records after it from being reported and erased.
//   - If a cycle ends without reporting anything at all because reports
//     failed (in the first invocation, or in the queue after its retries ran
//     out), the marker from before the cycle is put back, so the next daily
//     run tries again instead of waiting a week. Each queue event carries the
//     count reported so far (`reported`) and that earlier marker
//     (`previousMarker`, a time only) for this.
//   - A failed KVS query ends the cycle (there is no cursor for the page
//     after it); the next cycle starts again from the first page.
//   - A failed delete is counted and the record stays; the account is still
//     closed next cycle, so it is erased then.
//   - If the settings report fails, the settings are left as they are and
//     reported again next cycle.
//   - Clearing a closed admin from the settings is skipped for this cycle
//     ("settings clears skipped") if an admin saved in the meantime; see
//     reportSettings. The account stays closed, so the next cycle clears it.
//
// Queue delivery: Forge async events are delivered "at least once", and an
// event whose invocation times out or hits a runtime error is retried within
// the retention window (with backoff of up to about 15 minutes). So a
// redelivered event can report a page twice in one cycle; that cannot be
// ruled out, only made rare. Every event carries the cycle's `startedAt`,
// and continueCycle drops an event as stale only if the marker is gone or
// started more than STALE_MS (an hour) away from it: a later cycle starts at
// least 7 days later, and a rollback restores a marker at least 7 days
// older, while a duplicate run that briefly writes its own marker (before
// putting the winner's back) is only seconds away, and must not make the
// winner's events look stale. A stale cursor fails safe: the KVS query
// errors and nothing is deleted.
//
// Logs: counts and error names only. Never an accountId, a key or anything a
// customer wrote (the same rule as ../resolvers/preferences.js).
//
// Everything Forge-specific (kvs, the privacy API, the queue) is passed in,
// so the tests use fakes. The Forge wiring is in ../privacyTrigger.js.

import { KEY_PREFIX, preferencesKey } from '../shared/preferences.js';
import { isStorableAccountId } from '../shared/accountId.js';
import { SETTINGS_KEY, AUDIT_KEY } from '../settings/store.js';

// The marker for the reporting cycle: { version, startedAt }. No personal
// data. It does not start with KEY_PREFIX, so the scan never reads it.
export const CYCLE_KEY = 'caresignal-privacy-cycle';
export const CYCLE_VERSION = 1;

// The default cycle period in the user privacy guidelines. The API helper
// does not pass on a `Cycle-Period` header, so we cannot follow a different
// one; see the README ("Storage and privacy").
export const CYCLE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

// A queue event belongs to the current cycle if the marker's start time is
// within this of the event's `cycle` (see "Queue delivery" above).
export const STALE_MS = 60 * 60 * 1000;

// Records per KVS query page. privacy.reportPersonalData POSTs in batches of
// 90 (LIMIT in @forge/api/out/privacy) and rejects if any batch fails, even
// when the others were reported and answered. With 90 per page, a page is
// exactly one POST, so a page either was reported or was not. (A KVS query
// page can hold up to 100.)
export const PAGE_SIZE = 90;

// How many times a page whose report failed with 429 or 5xx is retried
// through the queue before it is skipped.
export const MAX_RETRIES = 3;

// The queue delay for a retry: Retry-After when the response gives one,
// otherwise RETRY_BASE_SECONDS doubled for each attempt. Never above
// MAX_DELAY_SECONDS, the Forge async events limit (15 minutes).
export const RETRY_BASE_SECONDS = 60;
export const MAX_DELAY_SECONDS = 900;

// How long one invocation keeps paging before it hands over to the queue.
// Well inside the default 55-second function timeout, leaving room for the
// page in progress (one KVS read, one report call, the deletes).
export const TIME_BUDGET_MS = 30 * 1000;

// Sent for a record without a usable `updatedAt` (our own code always sets
// one). The API returns changes *after* this time, so a closed account is
// still caught.
export const UNKNOWN_UPDATED_AT = '1970-01-01T00:00:00.000Z';

// A short, content-free description of an error for the log: never the
// message (it could echo a value), only an HTTP status or the error name.
// reportPersonalData rejects with the HTTP Response itself on a non-2xx.
export const errorName = (error) => {
  if (!error) return 'unknown';
  if (error.status) return `HTTP ${Number(error.status)}`;
  return typeof error.name === 'string' ? error.name.slice(0, 60) : 'Error';
};

/** Whether a failed report is worth retrying later: HTTP 429 or 5xx. */
export const isRetryable = (error) => {
  const status = Number(error && error.status);
  return status === 429 || (status >= 500 && status <= 599);
};

/** Seconds to wait before retry number `attempt` (1, 2, ...). */
export const retryDelaySeconds = (error, attempt) => {
  let header = null;
  try {
    const headers = error && error.headers;
    header = headers && typeof headers.get === 'function' ? headers.get('Retry-After') : null;
  } catch {
    header = null;
  }
  const given = header === null || header === undefined || header === '' ? NaN : Number(header);
  const seconds = Number.isFinite(given) && given > 0 ? Math.ceil(given) : RETRY_BASE_SECONDS * 2 ** Math.max(0, attempt - 1);
  return Math.min(MAX_DELAY_SECONDS, Math.max(1, seconds));
};

/** The accountId in a preferences key, or null if the key is not one of ours. */
export const accountIdFromKey = (key) => {
  if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX)) return null;
  const accountId = key.slice(KEY_PREFIX.length);
  // The same allow-list as the portal resolver, so the key we would delete is
  // exactly the key we read.
  return preferencesKey(accountId) === key ? accountId : null;
};

/** The record's `updatedAt` as an ISO 8601 time, or UNKNOWN_UPDATED_AT. */
export const updatedAtOf = (record) => {
  const value = record && typeof record === 'object' ? record.updatedAt : undefined;
  if (typeof value !== 'string') return UNKNOWN_UPDATED_AT;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : UNKNOWN_UPDATED_AT;
};

/** Whether a cycle marker says a cycle started less than CYCLE_DAYS ago. */
export const cycleIsDue = (marker, now) => {
  const started = marker && typeof marker === 'object' ? Date.parse(marker.startedAt) : NaN;
  if (!Number.isFinite(started)) return true;
  return now.getTime() - started >= CYCLE_DAYS * DAY_MS;
};

/** Whether a queue event's `cycle` still belongs to the marker's cycle. */
export const sameCycle = (marker, cycle) => {
  const started = marker && typeof marker === 'object' ? Date.parse(marker.startedAt) : NaN;
  const event = typeof cycle === 'string' ? Date.parse(cycle) : NaN;
  return Number.isFinite(started) && Number.isFinite(event) && Math.abs(started - event) <= STALE_MS;
};

/** A marker reduced to { version, startedAt } for a queue event, or null. */
export const markerForEvent = (marker) =>
  marker && typeof marker === 'object' && typeof marker.startedAt === 'string' && marker.startedAt.length <= 40
    ? { version: CYCLE_VERSION, startedAt: marker.startedAt }
    : null;

/**
 * The accountIds in the settings (`updatedBy`) and the settings log (`by`),
 * each with the latest time it was stored, ready to report. Never "unknown"
 * or "unidentified".
 */
export const settingsAccounts = (settings, audit) => {
  const latest = new Map();
  const note = (accountId, at) => {
    if (!isStorableAccountId(accountId)) return;
    const updatedAt = updatedAtOf({ updatedAt: at });
    if (!latest.has(accountId) || latest.get(accountId) < updatedAt) latest.set(accountId, updatedAt);
  };
  if (settings && typeof settings === 'object') note(settings.updatedBy, settings.updatedAt);
  for (const entry of Array.isArray(audit) ? audit : []) {
    if (entry && typeof entry === 'object') note(entry.by, entry.at);
  }
  return [...latest].map(([accountId, updatedAt]) => ({ accountId, updatedAt }));
};

const emptyCounts = () => ({
  pages: 0,
  reported: 0,
  closed: 0,
  erased: 0,
  cleared: 0,
  clearSkipped: 0,
  updated: 0,
  skipped: 0,
  pagesSkipped: 0,
  deleteFailed: 0,
});

const summary = (counts) =>
  `${counts.pages} pages, ${counts.reported} accounts reported, ${counts.closed} closed, ${counts.erased} erased, ` +
  `${counts.cleared} cleared from settings, ${counts.clearSkipped} settings clears skipped, ` +
  `${counts.updated} updated, ${counts.skipped} skipped, ` +
  `${counts.pagesSkipped} pages skipped, ${counts.deleteFailed} deletes failed`;

// What identifies a version of the settings and their log: the settings
// `revision` (every save bumps it), the log's length and its newest entry's
// time (the log is capped at 20, so its length alone stops changing).
const settingsVersion = (settings, audit) => {
  const log = Array.isArray(audit) ? audit : [];
  const newest = log.length > 0 && log[log.length - 1] && typeof log[log.length - 1] === 'object' ? log[log.length - 1].at : null;
  return JSON.stringify([settings && typeof settings === 'object' ? (settings.revision ?? null) : null, log.length, newest ?? null]);
};

// The closed accounts among the answers, counting the updated ones. Only
// answers for accounts we sent count.
const readAnswers = (answers, accounts, counts) => {
  const sent = new Set(accounts.map((a) => a.accountId));
  const closed = new Set();
  for (const answer of Array.isArray(answers) ? answers : []) {
    if (!answer || !sent.has(answer.accountId)) continue;
    if (answer.status === 'closed') closed.add(answer.accountId);
    else if (answer.status === 'updated') counts.updated += 1;
  }
  counts.closed += closed.size;
  return closed;
};

/**
 * Build the reporter.
 *
 * @param {object} deps
 * @param {{ get, set, delete, query, transact }} deps.kvs  Forge KVS (@forge/kvs).
 * @param {Function} deps.beginsWith  WhereConditions.beginsWith from @forge/kvs.
 * @param {Function} deps.reportPersonalData  privacy.reportPersonalData.
 * @param {Function} deps.enqueue  (body, { delayInSeconds }) => Promise;
 *   pushes { cursor, cycle, attempt, reported, previousMarker } onto the
 *   continuation queue. None of it is personal data.
 * @param {Function} [deps.now]  () => Date, for tests.
 * @param {Function} [deps.clock]  () => milliseconds, for the time budget.
 * @param {number} [deps.timeBudgetMs]
 * @param {object} [deps.logger]
 */
export const createPrivacyReporter = ({
  kvs,
  beginsWith,
  reportPersonalData,
  enqueue,
  now = () => new Date(),
  clock = () => Date.now(),
  timeBudgetMs = TIME_BUDGET_MS,
  logger = console,
} = {}) => {
  if (!kvs || ['get', 'set', 'delete', 'query', 'transact'].some((name) => typeof kvs[name] !== 'function')) {
    throw new TypeError('createPrivacyReporter needs kvs with get, set, delete, query and transact');
  }
  if (typeof beginsWith !== 'function') throw new TypeError('createPrivacyReporter needs beginsWith');
  if (typeof reportPersonalData !== 'function') throw new TypeError('createPrivacyReporter needs reportPersonalData');
  if (typeof enqueue !== 'function') throw new TypeError('createPrivacyReporter needs enqueue');

  // One page of preferences records.
  const readPage = async (cursor) => {
    let query = kvs.query().where('key', beginsWith(KEY_PREFIX)).limit(PAGE_SIZE);
    if (cursor) query = query.cursor(cursor);
    const page = (await query.getMany()) || {};
    return {
      results: Array.isArray(page.results) ? page.results : [],
      nextCursor: typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null,
    };
  };

  // Report one page and erase the closed accounts. Resolves to { ok: true }
  // or { ok: false, error } when the report failed, before anything is
  // deleted.
  const reportPage = async (results, counts) => {
    const accounts = [];
    for (const result of results) {
      const accountId = accountIdFromKey(result && result.key);
      if (!accountId) {
        counts.skipped += 1;
        continue;
      }
      accounts.push({ accountId, updatedAt: updatedAtOf(result.value) });
    }
    if (accounts.length === 0) return { ok: true };

    let answers;
    try {
      answers = await reportPersonalData(accounts);
    } catch (error) {
      return { ok: false, error };
    }
    counts.reported += accounts.length;

    for (const accountId of readAnswers(answers, accounts, counts)) {
      try {
        await kvs.delete(preferencesKey(accountId));
        counts.erased += 1;
      } catch (error) {
        counts.deleteFailed += 1;
        logger.error(`CareSignal privacy: deleting a closed account's preferences failed: ${errorName(error)}`);
      }
    }
    return { ok: true };
  };

  // Report the settings' and the settings log's accountIds, and set the
  // closed ones to null. Never throws; a failure is logged and counted as a
  // skipped page, and the next cycle tries again.
  const reportSettings = async (counts) => {
    let accounts;
    try {
      accounts = settingsAccounts(await kvs.get(SETTINGS_KEY), await kvs.get(AUDIT_KEY));
    } catch (error) {
      counts.pagesSkipped += 1;
      logger.error(`CareSignal privacy: reading the settings to report failed: ${errorName(error)}`);
      return;
    }
    if (accounts.length === 0) return;

    let answers;
    try {
      answers = await reportPersonalData(accounts);
    } catch (error) {
      counts.pagesSkipped += 1;
      logger.error(`CareSignal privacy: reporting the settings' accounts failed: ${errorName(error)}; tried again next cycle`);
      return;
    }
    counts.reported += accounts.length;
    const closed = readAnswers(answers, accounts, counts);
    if (closed.size === 0) return;

    // Concurrency with an admin saving the settings (../settings/store.js):
    // we read both keys, build the cleared copies, then read `revision` and
    // the log once more just before execute(). If an admin saved in between,
    // the clear is skipped for this cycle and counted; the account stays
    // closed, so the next cycle clears it. A very small window remains: a
    // save that commits after that last read and before execute() is
    // overwritten, together with its log entry. It cannot be closed here,
    // because @forge/kvs 2.1.1 only supports transaction conditions
    // (check(), or conditions on set) for custom entities, not plain keys.
    try {
      const settings = await kvs.get(SETTINGS_KEY);
      const audit = await kvs.get(AUDIT_KEY);
      const readVersion = settingsVersion(settings, audit);
      const transaction = kvs.transact();
      let changed = false;
      if (settings && typeof settings === 'object' && closed.has(settings.updatedBy)) {
        transaction.set(SETTINGS_KEY, { ...settings, updatedBy: null });
        changed = true;
      }
      if (Array.isArray(audit) && audit.some((entry) => entry && closed.has(entry.by))) {
        transaction.set(
          AUDIT_KEY,
          audit.map((entry) => (entry && closed.has(entry.by) ? { ...entry, by: null } : entry))
        );
        changed = true;
      }
      if (changed) {
        const nowVersion = settingsVersion(await kvs.get(SETTINGS_KEY), await kvs.get(AUDIT_KEY));
        if (nowVersion !== readVersion) {
          counts.clearSkipped += closed.size;
          logger.warn('CareSignal privacy: the settings were saved during the clear; clearing again next cycle');
          return;
        }
        await transaction.execute();
      }
      counts.cleared += closed.size;
    } catch (error) {
      counts.deleteFailed += closed.size;
      logger.error(`CareSignal privacy: clearing closed accounts from the settings failed: ${errorName(error)}`);
    }
  };

  /**
   * Page through the records from `cursor` until done, out of time, or a
   * page needs a retry later. `attempt` is how many times the page at
   * `cursor` has been tried before. `reportedBefore` is how many accounts
   * earlier invocations of this cycle reported, and `previousMarker` the
   * marker from before the cycle; both travel in every queue event, so the
   * invocation that ends the cycle can roll it back (see endCycle).
   * Resolves to { counts, done, failed }.
   */
  const run = async ({ cursor = null, cycle, attempt = 0, counts = emptyCounts(), reportedBefore = 0, previousMarker = null }) => {
    const started = clock();
    let next = cursor;
    let tries = attempt;
    const body = (fields) => ({ ...fields, cycle, reported: reportedBefore + counts.reported, previousMarker });
    for (;;) {
      let page;
      try {
        page = await readPage(next);
      } catch (error) {
        logger.error(`CareSignal privacy: report cycle stopped: ${errorName(error)}; ${summary(counts)}`);
        return { counts, done: false, failed: true };
      }
      counts.pages += 1;
      const outcome = await reportPage(page.results, counts);
      if (!outcome.ok) {
        if (isRetryable(outcome.error) && tries < MAX_RETRIES) {
          const delayInSeconds = retryDelaySeconds(outcome.error, tries + 1);
          try {
            await enqueue(body({ cursor: next, attempt: tries + 1 }), { delayInSeconds });
            logger.warn(
              `CareSignal privacy: report failed: ${errorName(outcome.error)}; retry ${tries + 1} of ${MAX_RETRIES} in ${delayInSeconds} s; ${summary(counts)}`
            );
            return { counts, done: false, failed: false };
          } catch (error) {
            logger.error(`CareSignal privacy: could not queue a retry: ${errorName(error)}`);
          }
        }
        counts.pagesSkipped += 1;
        logger.error(`CareSignal privacy: report failed: ${errorName(outcome.error)}; page skipped, nothing on it deleted`);
      }
      tries = 0;
      if (!page.nextCursor) {
        logger.info(`CareSignal privacy: report cycle finished: ${summary(counts)}`);
        return { counts, done: true, failed: false };
      }
      next = page.nextCursor;
      if (clock() - started >= timeBudgetMs) {
        try {
          await enqueue(body({ cursor: next, attempt: 0 }), { delayInSeconds: 0 });
          logger.info(`CareSignal privacy: report cycle continues in the queue: ${summary(counts)}`);
          return { counts, done: false, failed: false };
        } catch (error) {
          logger.error(`CareSignal privacy: could not queue the rest of the cycle: ${errorName(error)}; ${summary(counts)}`);
          return { counts, done: false, failed: true };
        }
      }
    }
  };

  /**
   * After an invocation of a cycle: if it ended the cycle (did not hand over
   * to the queue), reports failed, and nothing in the whole cycle reached
   * Atlassian, put back the marker from before the cycle (or remove the
   * marker if there was none), so the next daily run tries again instead of
   * waiting a week. Only if the marker is still exactly this cycle's.
   */
  const endCycle = async ({ result, cycle, reportedBefore, previousMarker }) => {
    const ended = result.done || result.failed;
    const reported = reportedBefore + result.counts.reported;
    if (!ended || reported > 0 || !(result.failed || result.counts.pagesSkipped > 0)) return result;
    try {
      const marker = await kvs.get(CYCLE_KEY);
      if (!marker || typeof marker !== 'object' || marker.startedAt !== cycle) return result;
      if (previousMarker) await kvs.set(CYCLE_KEY, previousMarker);
      else await kvs.delete(CYCLE_KEY);
      logger.warn('CareSignal privacy: nothing was reported this cycle; the next daily run tries again');
      return { ...result, rolledBack: true };
    } catch (error) {
      logger.error(`CareSignal privacy: resetting the report cycle failed: ${errorName(error)}`);
      return result;
    }
  };

  /**
   * The scheduled trigger: start a cycle if one is due. Never throws (Forge
   * does not retry a scheduled trigger anyway).
   * Resolves to { skipped: true } or the result of `run`.
   */
  const startCycle = async () => {
    const at = now();
    try {
      // A cheap read first, so the six days out of seven when no cycle is due
      // write nothing.
      if (!cycleIsDue(await kvs.get(CYCLE_KEY), at)) return { skipped: true };
    } catch (error) {
      logger.error(`CareSignal privacy: reading the report cycle failed: ${errorName(error)}; trying again tomorrow`);
      return { skipped: true };
    }

    // Claim the cycle atomically: write our marker and get back the one it
    // replaced. Of two invocations racing here, only one sees a due marker.
    const cycle = at.toISOString();
    let previous;
    try {
      const replaced = await kvs.set(
        CYCLE_KEY,
        { version: CYCLE_VERSION, startedAt: cycle },
        { keyPolicy: 'OVERRIDE', returnValue: 'PREVIOUS' }
      );
      // No earlier value: @forge/kvs resolves to undefined.
      previous = replaced && typeof replaced === 'object' ? replaced.value : undefined;
    } catch (error) {
      logger.error(`CareSignal privacy: starting the report cycle failed: ${errorName(error)}; trying again tomorrow`);
      return { skipped: true };
    }
    if (!cycleIsDue(previous, at)) {
      // Another invocation claimed this cycle first: put its marker back.
      try {
        await kvs.set(CYCLE_KEY, previous);
      } catch (error) {
        logger.error(`CareSignal privacy: restoring the report cycle failed: ${errorName(error)}`);
      }
      logger.info('CareSignal privacy: another run has already started this report cycle');
      return { skipped: true };
    }

    const previousMarker = markerForEvent(previous);
    const counts = emptyCounts();
    await reportSettings(counts);
    const result = await run({ cursor: null, cycle, counts, previousMarker });
    return endCycle({ result, cycle, reportedBefore: 0, previousMarker });
  };

  /**
   * The queue consumer: carry on a cycle from the event body
   * { cursor, cycle, attempt, reported, previousMarker }. Delivery is at
   * least once, and an invocation that times out or throws is redelivered
   * (see the top of this file), so an event can arrive twice or late. One
   * from another cycle (sameCycle) is stale and dropped. Never throws itself.
   */
  const continueCycle = async (body) => {
    const done = { counts: emptyCounts(), done: true, failed: false };
    const cursor = body && typeof body.cursor === 'string' && body.cursor ? body.cursor : null;
    const cycle = body && typeof body.cycle === 'string' ? body.cycle : null;
    const attempt = body && Number.isInteger(body.attempt) && body.attempt >= 0 && body.attempt <= MAX_RETRIES ? body.attempt : 0;
    const reportedBefore = body && Number.isInteger(body.reported) && body.reported >= 0 ? body.reported : 0;
    const previousMarker = markerForEvent(body && body.previousMarker);
    // A null cursor is only valid for a retry of the first page.
    if (!cycle || (!cursor && attempt === 0)) {
      logger.warn('CareSignal privacy: queue event without a cursor or cycle; ignored');
      return done;
    }
    let marker;
    try {
      marker = await kvs.get(CYCLE_KEY);
    } catch (error) {
      logger.error(`CareSignal privacy: reading the report cycle failed: ${errorName(error)}; queue event dropped`);
      return { ...done, done: false, failed: true };
    }
    if (!sameCycle(marker, cycle)) {
      logger.warn('CareSignal privacy: queue event from an earlier report cycle; dropped');
      return { ...done, stale: true };
    }
    const result = await run({ cursor, cycle, attempt, reportedBefore, previousMarker });
    return endCycle({ result, cycle, reportedBefore, previousMarker });
  };

  return { startCycle, continueCycle };
};
