// Plain helpers for the CareSignal overview dashboard gadget (issue #33): the
// words, and the view model built from the getDashboard result
// (../resolvers/dashboard.js). Kept out of dashboard.jsx so they can be unit
// tested without UI Kit.
//
// Only aggregates and ticket keys reach this file. A figure that could not be
// worked out is null and is shown as MISSING ("—"), so one failed query never
// hides the others.

// The period choices and the project key rule are shared with the resolver
// (../shared/dashboard.js), so the two can never disagree.
import { PERIODS, DEFAULT_PERIOD, cleanProjectKey, cleanPeriod } from '../shared/dashboard.js';

export { PERIODS, DEFAULT_PERIOD };

export const GADGET_TITLE = 'CareSignal overview';
export const MISSING = '—';

export const APPROXIMATE_TEXT =
  'Counts are approximate and include only tickets you can see. Ticket keys only, never ticket text.';
export const BAD_PROJECT_TEXT = 'The project key in this gadget is not valid. Edit the gadget to fix it.';
export const LOAD_FAILED_TEXT = 'CareSignal could not load the overview. Reload the dashboard to try again.';
export const NO_WAITING_TEXT = 'Nothing escalated is waiting for review.';
export const NO_CATEGORIES_TEXT = 'No flagged tickets in this period.';
export const DISMISS_RATE_HELP =
  'Share of decided tickets that agents dismissed. A high rate means CareSignal flags too much.';

// Edit view text.
export const PROJECT_LABEL = 'Project key';
export const PROJECT_HELP = 'For example SUP. Leave empty for all service desk projects you can see.';
export const PROJECT_INVALID_TEXT = 'Enter a project key such as SUP: letters, digits or _, starting with a letter.';
export const PERIOD_LABEL = 'Period';
export const SAVE_TEXT = 'Save';

/** The radio options for the period, such as { label: 'Last 30 days', value: '30' }. */
export const periodOptions = () => PERIODS.map((days) => ({ label: `Last ${days} days`, value: String(days) }));

/**
 * What the edit view saves with view.submit, or { error } when the project
 * key is not valid. The period is always one of PERIODS.
 */
export const configToSave = ({ projectKey, days } = {}) => {
  const key = cleanProjectKey(projectKey == null ? '' : String(projectKey));
  if (key === null) return { error: PROJECT_INVALID_TEXT };
  return { config: { projectKey: key, days: cleanPeriod(days) } };
};

/** The saved gadget configuration, cleaned, for the edit form and the view. */
export const savedConfig = (gadgetConfiguration) => {
  const raw = gadgetConfiguration && typeof gadgetConfiguration === 'object' ? gadgetConfiguration : {};
  return {
    projectKey: typeof raw.projectKey === 'string' ? raw.projectKey : '',
    days: raw.days == null ? DEFAULT_PERIOD : cleanPeriod(raw.days),
  };
};

/** "SUP · last 30 days" or "All service desk projects · last 7 days". */
export const scopeText = ({ projectKey, days } = {}) =>
  `${projectKey ? projectKey : 'All service desk projects'} · last ${cleanPeriod(days)} days`;

/** A count as text: "12", or MISSING when it is not known. */
export const countText = (value) => (Number.isInteger(value) && value >= 0 ? String(value) : MISSING);

/**
 * The dismiss rate: dismissed / (confirmed + dismissed), as "25%". MISSING
 * when either count is unknown or nothing was decided yet.
 */
export const dismissRate = (confirmed, dismissed) => {
  if (!Number.isInteger(confirmed) || !Number.isInteger(dismissed)) return MISSING;
  const decided = confirmed + dismissed;
  if (decided <= 0) return MISSING;
  return `${Math.round((dismissed / decided) * 100)}%`;
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * A duration as short text: "under 1 hour", "5 hours", "1 day", "12 days".
 * MISSING for a value that is not a number.
 */
export const durationText = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return MISSING;
  if (ms < HOUR) return 'under 1 hour';
  if (ms < DAY) {
    const hours = Math.floor(ms / HOUR);
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  const days = Math.floor(ms / DAY);
  return `${days} ${days === 1 ? 'day' : 'days'}`;
};

// A Jira issue key, such as "SUP-123". Only these become links.
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/**
 * The view model for the gadget, from the getDashboard result. Returns
 *   { state: 'error', text }                      the call failed;
 *   { state: 'bad-project', text }                the saved key is not valid;
 *   { state: 'ready', scope, tiles, review, categories, waiting, decision }.
 *
 * tiles       [{ label, value, crisis }] for flagged, escalated and crisis;
 *             `crisis` is true when the crisis count is above 0 (shown red).
 * review      { items: [{ label, value, appearance }], dismissRate }.
 * categories  { rows: [{ label, count }], chart: [{ label, count }],
 *               missing: [label], empty }. `chart` holds only known counts
 *             above 0; `empty` is true when every count is known and 0.
 * waiting     { count, oldest: { key, href, age } | null, empty }.
 * decision    { text, sample, capped } or null when it is not known.
 *
 * `now` can be passed in tests.
 */
export const dashboardDisplay = (result, now = Date.now()) => {
  if (!result || typeof result !== 'object') return { state: 'error', text: LOAD_FAILED_TEXT };
  if (!result.ok) {
    if (result.error && result.error.code === 'bad-project') return { state: 'bad-project', text: BAD_PROJECT_TEXT };
    return { state: 'error', text: LOAD_FAILED_TEXT };
  }
  const o = result.overview && typeof result.overview === 'object' ? result.overview : {};

  const tiles = [
    { label: 'Flagged', value: countText(o.flagged), crisis: false },
    { label: 'Escalated', value: countText(o.escalated), crisis: false },
    { label: 'Crisis', value: countText(o.crisis), crisis: Number.isInteger(o.crisis) && o.crisis > 0 },
  ];

  const review = {
    items: [
      { label: 'Pending review', value: countText(o.pending), appearance: 'inprogress' },
      { label: 'Confirmed', value: countText(o.confirmed), appearance: 'success' },
      { label: 'Dismissed', value: countText(o.dismissed), appearance: 'default' },
    ],
    dismissRate: dismissRate(o.confirmed, o.dismissed),
  };

  const list = (Array.isArray(o.categories) ? o.categories : []).filter((c) => c && typeof c.label === 'string');
  const known = (c) => Number.isInteger(c.count) && c.count >= 0;
  const categories = {
    rows: list.map((c) => ({ label: c.label, count: countText(c.count) })),
    chart: list.filter((c) => known(c) && c.count > 0).map((c) => ({ label: c.label, count: c.count })),
    missing: list.filter((c) => !known(c)).map((c) => c.label),
    empty: list.length > 0 && list.every((c) => known(c) && c.count === 0),
  };

  const w = o.waiting && typeof o.waiting === 'object' ? o.waiting : {};
  const oldestKey = w.oldest && typeof w.oldest.key === 'string' && ISSUE_KEY.test(w.oldest.key) ? w.oldest.key : null;
  const created = oldestKey && typeof w.oldest.created === 'string' ? new Date(w.oldest.created).getTime() : NaN;
  const waiting = {
    count: countText(w.count),
    oldest: oldestKey
      ? { key: oldestKey, href: `/browse/${oldestKey}`, age: Number.isNaN(created) ? MISSING : durationText(now - created) }
      : null,
    empty: w.count === 0,
  };

  const d = o.decision && typeof o.decision === 'object' ? o.decision : null;
  const decision =
    d && Number.isFinite(d.medianMs) && Number.isInteger(d.sample) && d.sample > 0
      ? { text: durationText(d.medianMs), sample: d.sample, capped: d.capped === true }
      : null;

  return { state: 'ready', scope: scopeText(result.config || {}), tiles, review, categories, waiting, decision };
};
