// Personal data reporting and closed-account erasure (issue #44).
//
// "My support preferences" (issue #38) stores one Forge KVS record per
// person, key `caresignal-preferences:<accountId>`. Atlassian's user privacy
// guidelines for Forge apps (checked 1 Nov 2026) ask an app that stores
// personal data to:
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
//      if the last cycle started less than CYCLE_DAYS ago. So reports go out
//      at most once every 7 days per account, even if Forge runs the trigger
//      twice (its docs warn of duplicates) or a deploy resets its start time.
//      A daily trigger with this guard starts a new cycle 7 to 8 days after
//      the last one; a weekly trigger would wait 14 days whenever one run
//      fell a little short of 7 days.
//   2. It pages through every preferences record with a KVS query
//      (`beginsWith('caresignal-preferences:')`, PAGE_SIZE per page) and
//      reports each page: { accountId, updatedAt } from the record.
//   3. For each "closed" answer it deletes that person's record with
//      kvs.delete, which removes the whole record. Nothing else holds a copy
//      (see ../resolvers/preferences.js), so no residue is left.
//   4. Time limit: a Forge function has 55 seconds by default. When the
//      invocation has used TIME_BUDGET_MS, it pushes the KVS cursor onto a
//      Forge queue (async events, `caresignal-privacy` in manifest.yml) and
//      stops; the queue consumer calls continueCycle, which carries on from
//      that cursor. KVS cursors "shouldn't be persisted", so the cursor only
//      ever travels inside one cycle's chain of events, never into storage.
//
// Failures: a failed report deletes nothing and ends the cycle (the next
// cycle reports everything again). If the very first report of a cycle
// fails, the marker is put back, so the next daily run tries again instead
// of waiting a week. A failed delete is counted and the record stays; the
// account is still closed next cycle, so it is erased then.
//
// Logs: counts and error names only. Never an accountId, a key or anything a
// customer wrote (the same rule as ../resolvers/preferences.js).
//
// Everything Forge-specific (kvs, the privacy API, the queue) is passed in,
// so the tests use fakes. The Forge wiring is in ../privacyTrigger.js.

import { KEY_PREFIX, preferencesKey } from '../shared/preferences.js';

// The marker for the reporting cycle: { version, startedAt }. No personal
// data. It does not start with KEY_PREFIX, so the scan never reads it.
export const CYCLE_KEY = 'caresignal-privacy-cycle';
export const CYCLE_VERSION = 1;

// The default cycle period in the user privacy guidelines. The API helper
// does not pass on a `Cycle-Period` header, so we cannot follow a different
// one; see the README ("Storage and privacy").
export const CYCLE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

// KVS query pages: up to 100 results per page (Forge KVS query docs).
export const PAGE_SIZE = 100;

// How long one invocation keeps paging before it hands over to the queue.
// Well inside the default 55-second function timeout, leaving room for the
// page in progress (one KVS read, up to two report calls, the deletes).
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

const emptyCounts = () => ({ pages: 0, reported: 0, closed: 0, erased: 0, updated: 0, skipped: 0, deleteFailed: 0 });

const summary = (counts) =>
  `${counts.pages} pages, ${counts.reported} accounts reported, ${counts.closed} closed, ${counts.erased} erased, ` +
  `${counts.updated} updated, ${counts.skipped} skipped, ${counts.deleteFailed} deletes failed`;

/**
 * Build the reporter.
 *
 * @param {object} deps
 * @param {{ get, set, delete, query }} deps.kvs  Forge KVS (@forge/kvs).
 * @param {Function} deps.beginsWith  WhereConditions.beginsWith from @forge/kvs.
 * @param {Function} deps.reportPersonalData  privacy.reportPersonalData.
 * @param {Function} deps.enqueue  (body) => Promise; pushes { cursor, cycle }
 *   onto the continuation queue.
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
  if (!kvs || ['get', 'set', 'delete', 'query'].some((name) => typeof kvs[name] !== 'function')) {
    throw new TypeError('createPrivacyReporter needs kvs with get, set, delete and query');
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

  // Report one page and erase the closed accounts. Throws if the report
  // fails, before anything is deleted.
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
    counts.pages += 1;
    if (accounts.length === 0) return;

    const answers = await reportPersonalData(accounts);
    counts.reported += accounts.length;

    // Only act on answers for accounts we sent in this page.
    const sent = new Set(accounts.map((a) => a.accountId));
    const closed = new Set();
    for (const answer of Array.isArray(answers) ? answers : []) {
      if (!answer || !sent.has(answer.accountId)) continue;
      if (answer.status === 'closed') closed.add(answer.accountId);
      else if (answer.status === 'updated') counts.updated += 1;
    }
    counts.closed += closed.size;
    for (const accountId of closed) {
      try {
        await kvs.delete(preferencesKey(accountId));
        counts.erased += 1;
      } catch (error) {
        counts.deleteFailed += 1;
        logger.error(`CareSignal privacy: deleting a closed account's preferences failed: ${errorName(error)}`);
      }
    }
  };

  /**
   * Page through the records from `cursor` until done or out of time.
   * Resolves to { counts, done, failed }.
   */
  const run = async ({ cursor = null, cycle }) => {
    const started = clock();
    const counts = emptyCounts();
    let next = cursor;
    for (;;) {
      let page;
      try {
        page = await readPage(next);
        await reportPage(page.results, counts);
      } catch (error) {
        logger.error(`CareSignal privacy: report cycle stopped: ${errorName(error)}; ${summary(counts)}`);
        return { counts, done: false, failed: true };
      }
      if (!page.nextCursor) {
        logger.info(`CareSignal privacy: report cycle finished: ${summary(counts)}`);
        return { counts, done: true, failed: false };
      }
      next = page.nextCursor;
      if (clock() - started >= timeBudgetMs) {
        try {
          await enqueue({ cursor: next, cycle });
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
   * The scheduled trigger: start a cycle if one is due. Never throws (Forge
   * does not retry a scheduled trigger anyway).
   * Resolves to { skipped: true } or the result of `run`.
   */
  const startCycle = async () => {
    let previous;
    try {
      previous = await kvs.get(CYCLE_KEY);
    } catch (error) {
      logger.error(`CareSignal privacy: reading the report cycle failed: ${errorName(error)}; trying again tomorrow`);
      return { skipped: true };
    }
    const at = now();
    if (!cycleIsDue(previous, at)) return { skipped: true };

    // Claim the cycle before reporting anything, so a duplicate invocation
    // sees it and does nothing.
    const cycle = at.toISOString();
    try {
      await kvs.set(CYCLE_KEY, { version: CYCLE_VERSION, startedAt: cycle });
    } catch (error) {
      logger.error(`CareSignal privacy: starting the report cycle failed: ${errorName(error)}; trying again tomorrow`);
      return { skipped: true };
    }

    const result = await run({ cursor: null, cycle });
    // Nothing reached Atlassian: let the next daily run try again.
    if (result.failed && result.counts.reported === 0) {
      try {
        if (previous === undefined) await kvs.delete(CYCLE_KEY);
        else await kvs.set(CYCLE_KEY, previous);
      } catch (error) {
        logger.error(`CareSignal privacy: resetting the report cycle failed: ${errorName(error)}`);
      }
    }
    return result;
  };

  /**
   * The queue consumer: carry on a cycle from the cursor in the event body.
   * A body without a cursor is ignored. Never throws, so Forge does not
   * redeliver the event and report the same accounts twice in a cycle.
   */
  const continueCycle = async (body) => {
    const cursor = body && typeof body.cursor === 'string' && body.cursor ? body.cursor : null;
    const cycle = body && typeof body.cycle === 'string' ? body.cycle : null;
    if (!cursor) {
      logger.warn('CareSignal privacy: queue event without a cursor; ignored');
      return { counts: emptyCounts(), done: true, failed: false };
    }
    return run({ cursor, cycle });
  };

  return { startCycle, continueCycle };
};
