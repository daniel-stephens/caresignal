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

import { kvs as forgeKvs } from '@forge/kvs';
import { cleanEvent } from './events.js';

export const AUDIT_ENTITY = 'audit-event';
export const SNAPSHOT_ENTITY = 'report-snapshot';

// Retention (see README.md, "Audit log"): 5 years. FCA SYSC 9.1.2R asks
// common platform firms to keep records of MiFID business for at least five
// years, and DISP Sch 1 sets three years for most complaint records (five
// for collective portfolio management). Five years is the longest of those
// minimums, so the default does not cut a record short for any of them. A
// firm with a longer duty (or a shorter one under its data protection
// policy) should tell us; the period is one constant.
export const RETENTION_YEARS = 5;

// The purge stops starting new pages after this long, well inside the 25 s
// a Forge function may run, and carries on at the next weekly run.
export const PURGE_BUDGET_MS = 15000;
const PAGE = 100;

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
 * Build the `audit(events)` function that the triggers, the panel and the
 * settings page call. It takes one event, a list, or null, and resolves to
 * { written, duplicate, failed }. It never throws.
 */
export const createAuditWriter =
  ({ kvs = forgeKvs, logger = console } = {}) =>
  async (input) => {
    const events = (Array.isArray(input) ? input : [input]).filter(Boolean);
    const counts = { written: 0, duplicate: 0, failed: 0 };
    const errors = new Set();
    for (const event of events) {
      const clean = cleanEvent(event);
      if (!clean) {
        counts.failed += 1;
        errors.add('invalid-event');
        continue;
      }
      try {
        const store = kvs.entity(AUDIT_ENTITY);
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

/** The retention cutoff: `now` minus RETENTION_YEARS, as an ISO time. */
export const retentionCutoff = (now, years = RETENTION_YEARS) => {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - years);
  return cutoff.toISOString();
};

/**
 * Delete audit events and report snapshots older than the retention period.
 * Pages through each entity's time index (`at` for events, `savedAt` for
 * snapshots) with LESS_THAN the cutoff, 100 at a time, until nothing is
 * left or the budget is used up. Never throws; logs counts only.
 */
export const purgeExpired = async ({ kvs = forgeKvs, logger = console, now = () => new Date(), clock = Date.now, budgetMs = PURGE_BUDGET_MS } = {}) => {
  const cutoff = retentionCutoff(now());
  const started = clock();
  const result = { deleted: 0, failed: 0, complete: true };
  const targets = [
    [AUDIT_ENTITY, 'by-at'],
    [SNAPSHOT_ENTITY, 'by-saved-at'],
  ];
  try {
    for (const [entity, index] of targets) {
      for (;;) {
        if (clock() - started > budgetMs) {
          result.complete = false;
          break;
        }
        const page = await kvs
          .entity(entity)
          .query()
          .index(index)
          .where({ condition: 'LESS_THAN', values: [cutoff] })
          .limit(PAGE)
          .getMany();
        const keys = ((page && page.results) || []).map((r) => r.key);
        if (keys.length === 0) break;
        let deletedThisPage = 0;
        for (const key of keys) {
          try {
            await kvs.entity(entity).delete(key);
            result.deleted += 1;
            deletedThisPage += 1;
          } catch {
            result.failed += 1;
          }
        }
        // Nothing could be deleted: stop instead of reading the same page
        // again; the next run tries again.
        if (deletedThisPage === 0) {
          result.complete = false;
          break;
        }
      }
    }
  } catch (error) {
    result.complete = false;
    logger.error(`CareSignal audit: retention purge stopped (${errorName(error)})`);
  }
  logger.log(`CareSignal audit: retention purge deleted=${result.deleted} failed=${result.failed} complete=${result.complete}`);
  return result;
};
