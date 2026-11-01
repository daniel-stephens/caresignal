// Constants for the "Get started" section of the admin page (issue #56),
// shared by the resolvers (../resolvers/getStarted.js), the backfill worker
// (../backfill/run.js) and the page (../frontend/getStartedView.js).
// Plain values only, so the frontend bundle can import this file.

// The Priority Care queue filter. The README gives the same JQL; a test
// checks the two match, so the page and the docs never disagree.
export const PRIORITY_CARE_JQL =
  'resolution = Unresolved AND caresignalEscalated = "true" AND caresignalStatus != "dismissed" ORDER BY priority DESC, created ASC';

// Tickets CareSignal has checked, flagged or not. The compliance report
// (../report/source.js) uses the same clause for "checked by CareSignal".
// Only the indexed `caresignalFlagged` alias, so it also tests the index.
export const CHECKED_JQL = '(caresignalFlagged = "true" OR caresignalFlagged = "false")';

// "Check recent tickets" (issue #56): tickets created in the last
// BACKFILL_DAYS days in one project, and at most BACKFILL_CAP of them are
// checked in one run (tickets that already have a result do not count).
export const BACKFILL_DAYS = 30;
export const BACKFILL_CAP = 100;

// A run whose worker has not reported for this long is shown as stalled and
// can be resumed. Forge can wait up to 15 minutes before it retries an
// event (retryAfter is capped at 900 seconds), so this is longer than that.
export const BACKFILL_STALE_MS = 20 * 60 * 1000;

// Run states, as the page shows them.
export const BACKFILL_STATUS = Object.freeze({
  RUNNING: 'running',
  STOPPED: 'stopped',
  DONE: 'done',
  FAILED: 'failed',
  // Only on the page, never stored: Stop was pressed and the worker has
  // not yet saved the run as stopped (see ../backfill/run.js).
  STOPPING: 'stopping',
});

// Why a run ended (`reason`), when it did.
export const BACKFILL_REASON = Object.freeze({
  FINISHED: 'finished', // every ticket in the window was looked at
  CAP: 'cap', // BACKFILL_CAP tickets checked; more are left
  SCAN_CAP: 'scan-cap', // looked at BACKFILL_SCAN_CAP tickets; more are left
  STOPPED: 'stopped', // an admin pressed Stop
  SEARCH: 'search', // Jira refused the search
  QUEUE: 'queue', // the next step could not be queued
});

// The most tickets one run looks at (checked or already checked), so a busy
// project cannot keep a run going for ever.
export const BACKFILL_SCAN_CAP = 3000;

// Health check results.
export const HEALTH = Object.freeze({
  PASS: 'pass',
  FAIL: 'fail',
  OFF: 'off', // turned off on purpose (the AI check)
  NONE: 'none', // nothing to show yet (no ticket checked)
  UNKNOWN: 'unknown', // the check itself could not run
});
