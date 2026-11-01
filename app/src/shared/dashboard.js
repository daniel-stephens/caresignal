// Gadget configuration rules shared by the dashboard gadget's frontend
// (../frontend/dashboardView.js) and its resolver (../resolvers/dashboard.js),
// so the edit form and the JQL builder always accept the same values.
//
// Like ./status.js, this file must stay plain JavaScript with no imports from
// @forge/react, @forge/bridge or @forge/api, so both bundles can import it.

// The periods a lead can choose, in days, and the default.
export const PERIODS = [7, 30, 90];
export const DEFAULT_PERIOD = 30;

// "Waiting for review" looks back this many days, whatever the period, so
// the oldest backlog is never hidden by a short period. The approximate-count
// API needs a bounded query; 12 months is wide enough for any real backlog.
export const WAITING_DAYS = 365;

// A Jira project key: an uppercase letter, then uppercase letters, digits or
// underscores. Jira's default rule is 2 to 10 characters; admins can allow
// longer ones, so up to 255 is accepted. Anything else is refused rather
// than escaped, so a bad key can never widen or break the query.
export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,254}$/;

/**
 * Clean up a project key typed in the gadget's edit view: trimmed and in
 * upper case. Returns '' for "no project" (all service desk projects), the
 * key when it is valid, or null when it is not a valid project key.
 */
export const cleanProjectKey = (value) => {
  if (value == null) return '';
  if (typeof value !== 'string') return null;
  const key = value.trim().toUpperCase();
  if (key === '') return '';
  return PROJECT_KEY.test(key) ? key : null;
};

/** One of PERIODS (as a number), or DEFAULT_PERIOD for anything else. */
export const cleanPeriod = (value) => {
  const days = Number(value);
  return PERIODS.includes(days) ? days : DEFAULT_PERIOD;
};

/**
 * The dismiss rate as a whole percentage: dismissed / (confirmed +
 * dismissed), rounded. null when either count is unknown or nothing was
 * decided yet. Shared by the gadget and the Rovo actions (issue #42), so
 * both give the same figure.
 */
export const dismissPercent = (confirmed, dismissed) => {
  if (!Number.isInteger(confirmed) || !Number.isInteger(dismissed)) return null;
  const decided = confirmed + dismissed;
  if (decided <= 0) return null;
  return Math.round((dismissed / decided) * 100);
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * A duration as short text: "under 1 hour", "5 hours", "1 day", "12 days".
 * null for a value that is not a number or is negative. Shared by the gadget
 * and the Rovo actions (issue #42).
 */
export const durationWords = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms < HOUR) return 'under 1 hour';
  if (ms < DAY) {
    const hours = Math.floor(ms / HOUR);
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  const days = Math.floor(ms / DAY);
  return `${days} ${days === 1 ? 'day' : 'days'}`;
};
