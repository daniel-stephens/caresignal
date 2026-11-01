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
import { PERIODS, DEFAULT_PERIOD, WAITING_DAYS, cleanProjectKey, cleanPeriod } from '../shared/dashboard.js';

export { PERIODS, DEFAULT_PERIOD, WAITING_DAYS };

export const GADGET_TITLE = 'CareSignal overview';
export const MISSING = '—';

export const APPROXIMATE_TEXT =
  'Counts are approximate and include only tickets you can see. Ticket keys only, never ticket text.';
export const BAD_PROJECT_TEXT = 'The project key in this gadget is not valid. Edit the gadget to fix it.';
/**
 * Shown when a project key is set and Jira refused every count (HTTP 400):
 * the project does not exist, or the viewer cannot browse it (PR #34 review,
 * item 2). The key has passed PROJECT_KEY, so it is safe to show.
 */
export const unknownProjectText = (projectKey) =>
  `Project ${projectKey || 'in this gadget'} not found, or you can't see it. Edit the gadget to change it, or ask a Jira admin for access.`;
export const LOAD_FAILED_TEXT = 'CareSignal could not load the overview. Reload the dashboard to try again.';
export const NO_WAITING_TEXT = 'Nothing escalated is waiting for review.';
// Under "Waiting for review": these figures use a wider bound than the
// period, so the oldest backlog is never hidden (PR #34 review, item 1).
// The resolver sends the bound it used (`waiting.days`); WAITING_DAYS is
// the shared default.
export const waitingScopeText = (days = WAITING_DAYS) => {
  const n = Number.isInteger(days) && days > 0 ? days : WAITING_DAYS;
  return n === 365 ? 'All pending (last 12 months)' : `All pending (last ${n} days)`;
};
// The median is right-censored: tickets still waiting are not in it, so the
// label says so (PR #34 review, item 7).
export const MEDIAN_LABEL = 'Median time to decision (decided tickets only)';
export const MEDIAN_LOADING_TEXT = 'Working out the median time to decision…';
export const NO_CATEGORIES_TEXT = 'No flagged tickets in this period.';
export const DISMISS_RATE_HELP =
  'Share of decided tickets that agents dismissed. A high rate means CareSignal flags too much.';

// Edit view text.
export const PROJECT_LABEL = 'Project key';
export const PROJECT_HELP = 'For example SUP. Leave empty for all service desk projects you can see.';
export const PROJECT_INVALID_TEXT = 'Enter a project key such as SUP: letters, digits or _, starting with a letter.';
export const PERIOD_LABEL = 'Period';
export const SAVE_TEXT = 'Save';
export const CANCEL_TEXT = 'Cancel';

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

/**
 * The value of one form field as UI Kit's useForm hands it to the submit
 * handler. useForm stores the text of a Textfield (or the value of a radio)
 * as a string; if an onChange event ever reaches it in a shape useForm does
 * not recognise, it stores the event-like object itself ({ target: { value
 * } }), so that is unwrapped here too. Anything else becomes ''.
 */
export const fieldValue = (value) => {
  if (value && typeof value === 'object' && value.target && 'value' in value.target) return fieldValue(value.target.value);
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};

/**
 * The edit form's starting values for useForm({ defaultValues }): the saved
 * key, and the period as a string, because the radio options' values are
 * strings (see periodOptions).
 */
export const editDefaults = (initial = {}) => ({
  projectKey: typeof initial.projectKey === 'string' ? initial.projectKey : '',
  days: String(cleanPeriod(initial.days)),
});

/**
 * What Save submits, from the values useForm's handleSubmit passes in
 * ({ projectKey, days }): the same as configToSave, after fieldValue. The
 * key comes from the uncontrolled Textfield as typed (issue #35, item 1).
 */
export const configFromForm = (data) => {
  const values = data && typeof data === 'object' ? data : {};
  return configToSave({ projectKey: fieldValue(values.projectKey), days: fieldValue(values.days) });
};

/** The saved gadget configuration, cleaned, for the edit form and the view. */
export const savedConfig = (gadgetConfiguration) => {
  const raw = gadgetConfiguration && typeof gadgetConfiguration === 'object' ? gadgetConfiguration : {};
  return {
    projectKey: typeof raw.projectKey === 'string' ? raw.projectKey : '',
    days: raw.days == null ? DEFAULT_PERIOD : cleanPeriod(raw.days),
  };
};

/**
 * True when the gadget already has a saved configuration. The edit view
 * shows Cancel only then: Cancel saves the stored values again, unchanged,
 * which is how a jira:dashboardGadget leaves edit mode (view.submit is the
 * only documented way out). A gadget that was just added has nothing to
 * keep, so it shows Save only.
 */
export const hasSavedConfig = (gadgetConfiguration) =>
  Boolean(gadgetConfiguration) &&
  typeof gadgetConfiguration === 'object' &&
  ('projectKey' in gadgetConfiguration || 'days' in gadgetConfiguration);

/**
 * What Cancel submits: the stored configuration exactly as it is (only the
 * two known fields), so nothing changes. Null when nothing is saved.
 */
export const cancelConfig = (gadgetConfiguration) => {
  if (!hasSavedConfig(gadgetConfiguration)) return null;
  const { projectKey, days } = gadgetConfiguration;
  return {
    ...(projectKey !== undefined ? { projectKey } : {}),
    ...(days !== undefined ? { days } : {}),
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
 *   { state: 'unknown-project', text }            no such project, or no access;
 *   { state: 'ready', scope, tiles, review, categories, waiting }.
 *
 * tiles       [{ label, value, crisis }] for flagged, escalated and crisis;
 *             `crisis` is true when the crisis count is above 0 (shown red).
 * review      { items: [{ label, value, appearance }], dismissRate }.
 * categories  { rows: [{ label, count }], chart: [{ label, count }],
 *               missing: [label], empty }. `chart` holds only known counts
 *             above 0; `empty` is true when every count is known and 0.
 * waiting     { count, scope, oldest: { key, href, age } | null, empty }.
 *             `scope` says which tickets count ("All pending (last 12
 *             months)"). `age` is "created 12 days ago": the time since the
 *             ticket was created, not since it was flagged, because the
 *             property has no reliable escalation time (see below).
 *
 * The median time to decision is not here; see medianDisplay.
 *
 * `now` can be passed in tests.
 */
export const dashboardDisplay = (result, now = Date.now()) => {
  if (!result || typeof result !== 'object') return { state: 'error', text: LOAD_FAILED_TEXT };
  if (!result.ok) {
    if (result.error && result.error.code === 'bad-project') return { state: 'bad-project', text: BAD_PROJECT_TEXT };
    if (result.error && result.error.code === 'unknown-project') {
      const key = result.config && typeof result.config.projectKey === 'string' ? result.config.projectKey : '';
      return { state: 'unknown-project', text: unknownProjectText(key) };
    }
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
  // Why "created", not "waiting": the property has no reliable time for
  // when the ticket was escalated. `detectedAt` is rewritten every time
  // processIssue runs again (for example the panel's "Check again"), and a
  // comment that escalates (#27) only records its own time in `comments`.
  // Neither is in the search index, so the oldest ticket is found by
  // `created` anyway. Saying "created" keeps the figure honest for a ticket
  // that a comment escalated today (PR #34 review, item 6).
  const age = Number.isNaN(created) || now < created ? 'created date unknown' : `created ${durationText(now - created)} ago`;
  const waiting = {
    count: countText(w.count),
    scope: waitingScopeText(w.days),
    oldest: oldestKey ? { key: oldestKey, href: `/browse/${oldestKey}`, age } : null,
    empty: w.count === 0,
  };

  return { state: 'ready', scope: scopeText(result.config || {}), tiles, review, categories, waiting };
};

/**
 * The median line, from the getDashboardMedian result:
 *   { label, text, note } when there is a median, for example
 *     { label: MEDIAN_LABEL, text: '5 hours', note: 'latest 200 decided tickets' };
 *   null when the call failed or nothing was decided (the line is hidden).
 */
export const medianDisplay = (result) => {
  if (!result || typeof result !== 'object' || !result.ok) return null;
  const d = result.decision && typeof result.decision === 'object' ? result.decision : null;
  if (!d || !Number.isFinite(d.medianMs) || !Number.isInteger(d.sample) || d.sample <= 0) return null;
  const tickets = `${d.sample} decided ${d.sample === 1 ? 'ticket' : 'tickets'}`;
  return { label: MEDIAN_LABEL, text: durationText(d.medianMs), note: d.capped === true ? `latest ${tickets}` : tickets };
};
