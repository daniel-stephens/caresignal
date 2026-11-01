// Audit log retention (issue #55; see manifest.yml,
// `caresignal-audit-retention` and `caresignal-audit-purge-consumer`).
//
// Once a day the scheduled trigger deletes audit events and saved report
// snapshots older than the retention an admin set on the settings page
// (`auditRetentionYears`, default 6 years). A run that has more to delete
// than fits in its budget hands the rest to the `caresignal-audit-purge`
// queue, and the consumer below carries on. Everything runs as the app,
// touches only CareSignal's own KVS entities, and logs counts only.
//
// Scheduled triggers are not retried by Forge and may run twice; a second
// run finds less (or nothing) to delete. Queue events are delivered at least
// once; a repeated event also just finds less to delete.

import { kvs } from '@forge/kvs';
import { Queue } from '@forge/events';
import { runPurgeStep, PURGE_QUEUE_KEY } from './audit/log.js';
import { readSettings } from './settings/store.js';

const step = (hop) =>
  runPurgeStep({
    kvs,
    logger: console,
    hop,
    readSettings: () => readSettings({ kvs, logger: console }),
    enqueue: (body) => new Queue({ key: PURGE_QUEUE_KEY }).push({ body }),
  });

/** Scheduled trigger (daily). Its return value is ignored by Forge. */
export const handler = async () => {
  await step(0);
  return undefined;
};

/** Queue consumer: the event's `body` is { hop }. */
export const continueHandler = async (event) => {
  const hop = Number(event && event.body && event.body.hop);
  await step(Number.isInteger(hop) && hop > 0 ? hop : 1);
  return undefined;
};
