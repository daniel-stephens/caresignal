// Forge wiring for personal data reporting (issue #44); see manifest.yml.
//
//   privacyReportHandler    the daily scheduled trigger
//                           (`caresignal-privacy-report`, function
//                           `privacy-reporter`). Starts a reporting cycle if
//                           the last one started 7 or more days ago.
//   privacyContinueHandler  the consumer of the `caresignal-privacy` queue
//                           (function `privacy-continue`). Carries
//                           on a cycle that ran out of time, or retries a
//                           page after a 429 or 5xx.
//
// Both run without a signed-in user. They read and delete CareSignal's own
// KVS records, call Atlassian's personal data reporting API, and (issue
// #62) search the tickets with a decision and replace a closed account's
// accountId in CareSignal's own issue property, as the app (read:jira-work
// and write:jira-work, which the app already has). So the app stays on
// Atlassian-hosted compute and storage with no egress (Runs on Atlassian).
// The logic, and why it works this way, is in ./privacy/reporter.js,
// ./privacy/staff.js and ./privacy/tickets.js.

import api, { privacy, assumeTrustedRoute } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { Queue } from '@forge/events';
import { createPrivacyReporter } from './privacy/reporter.js';

// Must match the `queue` of the consumer in manifest.yml.
export const PRIVACY_QUEUE_KEY = 'caresignal-privacy';

// Built per invocation, like the other handlers' per-call state, so nothing
// outlives it in a warm container.
const reporter = () =>
  createPrivacyReporter({
    kvs,
    beginsWith: WhereConditions.beginsWith,
    reportPersonalData: (accounts) => privacy.reportPersonalData(accounts),
    // The tickets phase (issue #62): Jira REST as the app, like the
    // triggers (../trigger.js). The paths are built in ./privacy/tickets.js
    // from fixed text and encoded issue ids.
    requestJira: (path, init) => api.asApp().requestJira(assumeTrustedRoute(path), init),
    // delayInSeconds (at most 900) holds back a retry after a 429 or 5xx.
    enqueue: (body, { delayInSeconds = 0 } = {}) =>
      new Queue({ key: PRIVACY_QUEUE_KEY }).push(delayInSeconds > 0 ? { body, delayInSeconds } : { body }),
  });

/** Scheduled trigger. Its return value is ignored by Forge. */
export const privacyReportHandler = async () => {
  await reporter().startCycle();
};

/**
 * Queue consumer: the event's `body` is { cursor, cycle, attempt,
 * reported, previousMarker }. Delivery
 * is at least once and an invocation that times out or throws is retried, so
 * continueCycle drops events from an earlier cycle; see ./privacy/reporter.js.
 */
export const privacyContinueHandler = async (event) => {
  await reporter().continueCycle(event && event.body);
};
