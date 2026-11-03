// The append-only audit log (issue #55): writing events, and deleting them
// once they are older than the retention period.
//
// Storage: the Forge Custom Entity Store (part of KVS, `@forge/kvs`, scope
// `storage:app`, which the app already has). The entity `audit-event` is
// declared in manifest.yml (app.storage.entities) with two indexes:
//   by-at       every event by time, for the retention purge;
//   by-subject  one ticket's events (subject "issue:<id>") or the settings
//               events (subject "settings"), by time, for a later viewer.
// Why not Forge SQL: see README.md, "Audit log". In short, SQL needs a
// schema migration that runs after install, so events written in the first
// minutes could be lost, and the `sql` module is a major version upgrade;
// the entity store needs neither and gives the same guarantees we use.
//
// Append-only: an event is written with `keyPolicy: 'FAIL_IF_EXISTS'` under
// its id (./events.js), so it is never overwritten, and a retry that writes
// the same event again changes nothing. No code path updates an event; the
// only delete is the retention purge below. KVS has no client-side API, so
// nothing in the browser can reach it.
//
// Never blocks the ticket flow: `audit()` never throws. A failed write is
// logged as counts and error names only (for example
// "CareSignal audit: 1 of 2 events not written (RATE_LIMIT_EXCEEDED)"),
// never an event, an id or an accountId.
//
// No accountIds (issue #62): an event's `by` (the agent who decided, the
// admin who saved) is swapped for that person's pseudonym before it is
// written (../privacy/staff.js). If the pseudonym cannot be made (a KVS
// failure, including the write of the link back from the pseudonym), the
// event is not written and counts as failed ("pseudonym"), rather than
// storing the accountId or a pseudonym nobody can read back; the panel
// writes a missing decision event again the next time the ticket is opened.
// For an account on the reporter's closed list there is no pseudonym: the
// event is written without `by`, so a closed account is never registered
// again.

import { kvs as forgeKvs } from '@forge/kvs';
import { cleanEvent } from './events.js';
import { createStaffRegistry } from '../privacy/staff.js';
import { isPseudonym, isStorableAccountId } from '../shared/accountId.js';

export const AUDIT_ENTITY = 'audit-event';
export const SNAPSHOT_ENTITY = 'report-snapshot';

// Retention: how many whole years audit events and saved reports are kept
// is an admin setting (`auditRetentionYears`, issue #55; default 6, at least
// 1, see ../shared/settings.js). The firm sets it to meet its own
// record-keeping obligations and UK GDPR storage limitation.
//
// The purge runs from a daily scheduled trigger (../auditTrigger.js). Each
// invocation works for at most PURGE_BUDGET_MS and then, if there is more to
// delete, pushes one event onto the `caresignal-audit-purge` queue, whose
// consumer carries on (at most MAX_PURGE_HOPS times per day, so a key that
// can never be deleted cannot loop forever). Scheduled-trigger and consumer
// functions have a 55 s default timeout; manifest.yml sets
// `timeoutSeconds: 120` for both, which leaves room after the budget.
export const PURGE_BUDGET_MS = 60000;
export const MAX_PURGE_HOPS = 50;
export const PURGE_QUEUE_KEY = 'caresignal-audit-purge';
const PAGE = 100;
// kvs.batchDelete takes at most 25 keys ("Batch operations for custom
// entities", Forge docs, checked 1 Nov 2026).
const BATCH = 25;

// A short, safe name for an error: its code or name, never its message.
export const errorName = (error) => {
  const name = error && (error.code || error.name);
  return typeof name === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(name) ? name : 'error';
};

/** The entity record for an event: indexed attributes plus the details. */
export const toRecord = (event) => ({
  kind: event.type,
  at: event.at,
  subject: event.issueId ? `issue:${event.issueId}` : event.type === 'settings' ? 'settings' : 'other',
  details: event,
});

/**
 * Build the `audit(events, options)` function that the triggers, the panel
 * and the settings page call. It takes one event, a list, or null, and
 * resolves to { written, duplicate, failed }. It never throws.
 *
 * `options.checkFirst`: read the key before writing, and write only when it
 * is missing. For events that are usually already there (the panel making
 * sure a stored decision has its event), so the common case is one read.
 */
export const createAuditWriter = ({ kvs = forgeKvs, logger = console, staff = createStaffRegistry({ kvs }) } = {}) => {
  // The event with `by` as a pseudonym. An accountId we do not store
  // ("unknown", the closed-account marker, null) is dropped; a pseudonym is
  // kept. Throws when the pseudonym cannot be made.
  const withPseudonym = async (event) => {
    if (event.by === undefined || event.by === null || isPseudonym(event.by)) return event;
    const { by, ...rest } = event;
    if (!isStorableAccountId(by)) return rest;
    let pseudonym;
    try {
      pseudonym = await staff.pseudonymFor(by, event.at);
    } catch {
      throw Object.assign(new Error('pseudonym'), { code: 'pseudonym' });
    }
    // null: a closed account (../privacy/staff.js). The event is written
    // without `by`, so the account is not registered again.
    return pseudonym ? { ...rest, by: pseudonym } : rest;
  };

  return async (input, { checkFirst = false } = {}) => {
    const events = (Array.isArray(input) ? input : [input]).filter(Boolean);
    const counts = { written: 0, duplicate: 0, failed: 0 };
    const errors = new Set();
    // `checkFirst` (round 5, nit N-a): every known id of every event is read
    // once, all at the same time, and the result is kept for this call, so a
    // repair of a long history costs one round of reads, not one per id.
    // `alsoKnownAs`: ids the same event had under an older formula (a
    // #55-era decision, see legacyDecisionEventId in ./events.js). If one of
    // those is stored, the event is already in the log. A failed read counts
    // as "not there": the write below then decides.
    const knownIds = (event) => [event.id, ...(Array.isArray(event.alsoKnownAs) ? event.alsoKnownAs.filter((id) => /^[0-9a-f]{64}$/.test(id)) : [])];
    const stored = new Set();
    if (checkFirst) {
      const ids = [...new Set(events.filter((e) => cleanEvent(e)).flatMap(knownIds))];
      let store = null;
      try {
        store = kvs.entity(AUDIT_ENTITY);
      } catch {
        store = null;
      }
      if (store) {
        const found = await Promise.all(ids.map((id) => Promise.resolve().then(() => store.get(id)).catch(() => null)));
        ids.forEach((id, i) => found[i] && stored.add(id));
      }
    }
    for (const event of events) {
      // A first check of the id, type and time. No event id depends on
      // `by` (./events.js), so the duplicate check below needs no pseudonym.
      if (!cleanEvent(event)) {
        counts.failed += 1;
        errors.add('invalid-event');
        continue;
      }
      try {
        const store = kvs.entity(AUDIT_ENTITY);
        if (checkFirst && knownIds(event).some((id) => stored.has(id))) {
          counts.duplicate += 1;
          continue;
        }
        const clean = cleanEvent(await withPseudonym(event));
        try {
          await store.set(clean.id, toRecord(clean), { keyPolicy: 'FAIL_IF_EXISTS' });
          counts.written += 1;
        } catch (error) {
          // The KVS docs do not name the error for an existing key, so a
          // failed write is checked by reading the key: if it is there, the
          // event was already written (a retry), which is what we want.
          if (await store.get(clean.id)) counts.duplicate += 1;
          else throw error;
        }
      } catch (error) {
        counts.failed += 1;
        errors.add(errorName(error));
      }
    }
    if (counts.failed) {
      logger.error(`CareSignal audit: ${counts.failed} of ${events.length} events not written (${[...errors].join(', ')})`);
    }
    return counts;
  };
};

/** The retention cutoff: `now` minus `years`, as an ISO time. */
export const retentionCutoff = (now, years) => {
  const cutoff = new Date(now.getTime());
  const month = cutoff.getUTCMonth();
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - years);
  // 29 February in a year without one would roll forward to 1 March and
  // delete entries up to a day younger than the retention. Clamp back to
  // 28 February instead (setUTCDate(0) is the last day of the month before).
  if (cutoff.getUTCMonth() !== month) cutoff.setUTCDate(0);
  return cutoff.toISOString();
};

/**
 * Delete audit events and saved reports older than `years`. Pages through
 * each entity's time index (`at` for events, `savedAt` for snapshots) with
 * LESS_THAN the cutoff, 100 keys a page, deleted with kvs.batchDelete 25 at
 * a time, until nothing is left or the budget is used up.
 *
 * Never throws. Returns { deleted, failed, complete }; `complete` is false
 * when there may be more to delete (the budget ran out, a page could not be
 * deleted, or a read failed). Logs counts only.
 */
export const purgeExpired = async ({ kvs = forgeKvs, logger = console, now = () => new Date(), clock = Date.now, budgetMs = PURGE_BUDGET_MS, years }) => {
  const result = { deleted: 0, failed: 0, complete: true };
  const cutoff = retentionCutoff(now(), years);
  const started = clock();
  const targets = [
    [AUDIT_ENTITY, 'by-at'],
    [SNAPSHOT_ENTITY, 'by-saved-at'],
  ];
  try {
    for (const [entityName, index] of targets) {
      for (;;) {
        if (clock() - started > budgetMs) {
          result.complete = false;
          break;
        }
        const page = await kvs
          .entity(entityName)
          .query()
          .index(index)
          .where({ condition: 'LESS_THAN', values: [cutoff] })
          .limit(PAGE)
          .getMany();
        const keys = ((page && page.results) || []).map((r) => r.key);
        if (keys.length === 0) break;
        let deletedThisPage = 0;
        for (let i = 0; i < keys.length; i += BATCH) {
          const batch = await kvs.batchDelete(keys.slice(i, i + BATCH).map((key) => ({ key, entityName })));
          const ok = ((batch && batch.successfulKeys) || []).length;
          deletedThisPage += ok;
          result.deleted += ok;
          result.failed += ((batch && batch.failedKeys) || []).length;
        }
        // Nothing on this page could be deleted: stop instead of reading the
        // same page again; the next run tries again.
        if (deletedThisPage === 0) {
          result.complete = false;
          result.stuck = true;
          break;
        }
      }
      if (!result.complete) break;
    }
  } catch (error) {
    result.complete = false;
    logger.error(`CareSignal audit: retention purge stopped (${errorName(error)})`);
  }
  logger.log(`CareSignal audit: retention purge deleted=${result.deleted} failed=${result.failed} complete=${result.complete}`);
  return result;
};

/**
 * One purge step, for the scheduled trigger (hop 0) and the queue consumer
 * (hop 1, 2, ...). Reads the retention setting first: if the settings cannot
 * be read, nothing is deleted (the stored period might be longer than the
 * default). When the step did not finish, it pushes the next hop onto the
 * queue, up to MAX_PURGE_HOPS; past that it logs that a backlog is left for
 * the next day. Never throws.
 */
export const runPurgeStep = async ({ kvs = forgeKvs, logger = console, readSettings, enqueue, hop = 0, now, clock, budgetMs } = {}) => {
  let current;
  try {
    current = await readSettings();
  } catch {
    current = { source: 'fallback' };
  }
  if (!current || current.source === 'fallback' || !current.settings) {
    logger.error('CareSignal audit: settings could not be read; retention purge skipped');
    return { skipped: true };
  }
  // Delete only on a retention we actually read: nothing stored (the
  // default), stored before #55 (the default), or a valid stored value.
  // Settings from a newer CareSignal (a rollback) or a value this version
  // does not accept would otherwise be read as the default 6 years, which
  // could be shorter than what the admin chose. Deleting is not undoable,
  // so skip and log it as a count.
  const reason = current.newer ? 'newer-settings' : current.retention === 'invalid' ? 'invalid-retention' : null;
  if (reason) {
    logger.warn(`CareSignal audit: retention purge skipped=1 (${reason})`);
    return { skipped: true, reason };
  }
  const result = await purgeExpired({ kvs, logger, now, clock, budgetMs, years: current.settings.auditRetentionYears });
  // Done, or stuck on keys that cannot be deleted right now (a queue
  // continuation would only read the same page again): the next daily run
  // carries on.
  if (result.complete || result.stuck) return result;
  if (hop >= MAX_PURGE_HOPS) {
    logger.warn(`CareSignal audit: retention purge left a backlog after ${hop} continuations; the next daily run carries on`);
    return result;
  }
  try {
    await enqueue({ hop: hop + 1 });
    return { ...result, continued: true };
  } catch (error) {
    logger.error(`CareSignal audit: could not queue the rest of the retention purge (${errorName(error)})`);
    return result;
  }
};
