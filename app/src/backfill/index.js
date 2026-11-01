// Forge wiring for "Check recent tickets" (issue #56). The logic is in
// ./run.js; this file only passes the real Forge clients in.
//
// The queue consumer (manifest.yml: `consumer` caresignal-backfill-consumer
// -> function backfill-worker -> index.backfillHandler) runs without a
// signed-in user, so Jira calls are made as the app, exactly like the
// issue-created trigger. Only Jira admins can start, stop or resume a run
// (../resolvers/getStarted.js), and the consumer function can only be
// invoked by Forge with an event from this app's own queue.

import { Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import { appRequester, llmEnabled, retryLater } from '../trigger.js';
import { loadSettings } from '../settings/store.js';
import { createBackfillWorker, QUEUE_KEY } from './run.js';
import { createAuditWriter } from '../audit/log.js';

/** The backfill queue (`queue` in the consumer module). */
export const backfillQueue = () => new Queue({ key: QUEUE_KEY });

// A new worker per event, so the env flag and settings are read fresh.
export const handler = (event) =>
  createBackfillWorker({
    kvs,
    requestJira: appRequester,
    queue: backfillQueue(),
    loadSettings: () => loadSettings({ kvs, logger: console }),
    retryLater,
    llm: llmEnabled(),
    // The audit log (issue #55): tickets checked here are logged too.
    audit: createAuditWriter({ kvs, logger: console }),
  })(event);
