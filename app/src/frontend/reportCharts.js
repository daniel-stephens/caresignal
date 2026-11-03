// The compliance report's Overview tab (issue #67): the KPI tiles and the
// data for the UI Kit charts. Plain functions, kept out of report.jsx so
// they can be unit tested without UI Kit.
//
// Rules:
//   - Every tile value is a string the tabs and the summary CSV already
//     show (reportView.js reportDisplay / baselineDisplay). Tiles are read
//     by label, never by position, so an extra tile (PR #52 adds one) does
//     not shift anything.
//   - Chart values are the same numbers the tables show as text: counts,
//     and whole minutes as the resolver returns them. No new rounding. A
//     time the table shows in days and hours (48 h or more, see
//     minutesWords) is left out of the chart and named in a note instead,
//     because its minutes would not match the table's words.
//   - When there is nothing to draw, the function returns null and the page
//     shows a sentence instead of an empty chart.
//   - Only counts, durations, dates and fixed words: no ticket text, names
//     or account ids.

import { MISSING, FAILED_REASON, countText, minutesText } from './reportView.js';
import { todayIn } from '../shared/report.js';

const isCount = (value) => Number.isInteger(value) && value >= 0;

// The tile labels reportDisplay uses (reportView.js). Read by label.
export const TILE_LABELS = {
  created: 'Tickets created',
  flagged: 'Flagged (share of created)',
  escalated: 'Escalated',
  crisis: 'Crisis',
  // Added by PR #52 (outcomes rework); absent before it merges, and "—"
  // after it when the count could not be worked out.
  support: 'Marked as support need by an agent',
};

const findBy = (list, field, value) => (Array.isArray(list) ? list.find((x) => x && x[field] === value) : undefined) || null;

// Said when a median is MISSING because no ticket in its group has a reply
// yet (the words of the time-to-first-reply chart's empty sentence).
export const NO_REPLY_TIMES_TEXT = 'No reply times to compare';

/**
 * Why a response row's median is MISSING (issue #75), so an empty tile
 * reads clearly: no reply times when no ticket had a reply ("0" in the
 * "With a reply" column), otherwise the figure could not be loaded. null
 * when the median is a real figure.
 */
export const medianNote = (row) => {
  if (row && row.median !== MISSING) return null;
  if (row && row.responded === '0') return NO_REPLY_TIMES_TEXT;
  return FAILED_REASON;
};

/** The median tile's comparison line for each baseline state. */
const baselineCompare = (baseline) => {
  if (baseline && baseline.state === 'loading') return 'baseline loading…';
  if (baseline && baseline.state === 'ready' && baseline.row) {
    // An empty baseline median says why, instead of "unflagged baseline —".
    return baseline.row.median === MISSING && baseline.row.responded === '0'
      ? 'unflagged baseline: no reply times to compare'
      : `unflagged baseline ${baseline.row.median}`;
  }
  return "baseline couldn't load";
};

/**
 * The Overview's headline tiles, as
 *   { key, label, value, compare, crisis, note }
 * `value` and every figure in `compare` are strings already shown in the
 * tabs and the summary CSV. `note` says why a MISSING median is empty
 * (medianNote), and is null on every other tile. `crisis` is true only when the crisis count is
 * above 0 (the only tile drawn in red).
 */
export const overviewTiles = (display, baseline, result) => {
  const tiles = display && display.identified ? display.identified.tiles : [];
  const tile = (label) => findBy(tiles, 'label', label);
  const flaggedCount = countText(result && result.identified ? result.identified.flagged : null);
  const created = tile(TILE_LABELS.created);
  const flagged = tile(TILE_LABELS.flagged);
  const escalated = tile(TILE_LABELS.escalated);
  const crisis = tile(TILE_LABELS.crisis);
  // "Of which": the support count is a subset of escalated, so it is never
  // added to it. Only shown when it is a real figure.
  const support = tile(TILE_LABELS.support);
  const supportLine = support && support.value && support.value !== MISSING ? ` · of which ${support.value} marked as support need` : '';

  const all = findBy(display && display.response ? display.response.rows : [], 'key', 'all');

  const reviewItem = (label) => findBy(display && display.review ? display.review.items : [], 'label', label);
  const actionItem = (label) => findBy(display && display.actions ? display.actions.items : [], 'label', label);
  const valueOf = (item) => (item ? item.value : MISSING);

  const out = [
    { key: 'flagged', label: 'Flagged', value: valueOf(flagged), compare: `of ${valueOf(created)} tickets created` },
    { key: 'escalated', label: 'Escalated', value: valueOf(escalated), compare: `of ${flaggedCount} flagged${supportLine}` },
    {
      key: 'crisis',
      label: 'Crisis',
      value: valueOf(crisis),
      compare: `of ${flaggedCount} flagged`,
      crisis: Boolean(crisis && crisis.crisis),
    },
    {
      key: 'median',
      label: 'Median first reply (escalated)',
      value: all ? all.median : MISSING,
      compare: baselineCompare(baseline),
      note: medianNote(all),
    },
    {
      key: 'review',
      label: 'Pending review',
      value: valueOf(reviewItem('Pending review')),
      compare: `confirmed ${valueOf(reviewItem('Confirmed'))} · dismissed ${valueOf(reviewItem('Dismissed'))}`,
    },
    {
      key: 'actions',
      label: 'Priority raised (tickets read)',
      value: valueOf(actionItem('Priority raised')),
      compare: `internal notes ${valueOf(actionItem('Internal notes added'))}`,
    },
  ];
  return out.map((t) => ({ crisis: false, note: null, ...t }));
};

// --- Chart data ------------------------------------------------------------------

export const SERIES = { flagged: 'Flagged', escalated: 'Escalated', crisis: 'Crisis' };

// Calm colours: two neutral greys, and red only for crisis. The chart
// colorPalette prop takes colour strings or { key, value } pairs that map a
// colorAccessor value to a colour (UI Kit chart docs).
export const CATEGORY_PALETTE = [
  { key: SERIES.flagged, value: '#8590A2' },
  { key: SERIES.escalated, value: '#44546F' },
  { key: SERIES.crisis, value: '#C9372C' },
];

/**
 * Flagged, escalated and crisis per category, as rows
 * { category, series, count } for a grouped bar chart. Only categories with
 * a count above 0; null when there is nothing to draw. Escalated and crisis
 * tickets are also flagged, so the bars sit side by side, never stacked.
 */
export const categoryChartData = (result) => {
  const categories = result && result.identified && Array.isArray(result.identified.categories) ? result.identified.categories : [];
  const rows = [];
  for (const c of categories) {
    const counts = Object.keys(SERIES).map((k) => [k, c[k]]);
    if (!counts.some(([, n]) => isCount(n) && n > 0)) continue;
    for (const [k, n] of counts) if (isCount(n)) rows.push({ category: c.label, series: SERIES[k], count: n });
  }
  return rows.length ? rows : null;
};

export const RESPONSE_GROUPS = { escalated: 'Escalated (flagged)', baseline: 'Unflagged baseline' };

// minutesWords (../shared/report.js) shows exact minutes below 48 hours,
// and whole days and hours from 48 hours.
export const CHART_MINUTES_LIMIT = 48 * 60;

/**
 * Time to first reply in whole minutes, escalated tickets against the
 * unflagged baseline, as
 *   { rows: [{ measure, group, minutes }], left: ["Escalated (flagged), 90th percentile: 3 days 2 h"] }
 * `rows` are for a grouped bar chart, in the same minutes the Response table
 * shows as "3 h 5 min". A time of 48 hours or more (which the table shows as
 * days and hours) goes in `left`, with the table's words, instead of the
 * chart. A figure that could not be worked out is left out. Null when there
 * is no figure at all. `baseline` is the baselineDisplay result.
 */
export const responseChartData = (result, baseline) => {
  const groups = [
    [RESPONSE_GROUPS.escalated, result && result.response ? result.response.all : null],
    [RESPONSE_GROUPS.baseline, baseline && baseline.state === 'ready' ? baseline.figures : null],
  ];
  const rows = [];
  const left = [];
  for (const [measure, field] of [
    ['Median', 'medianMinutes'],
    ['90th percentile', 'p90Minutes'],
  ]) {
    for (const [group, figures] of groups) {
      const minutes = figures ? figures[field] : null;
      if (!isCount(minutes)) continue;
      if (minutes >= CHART_MINUTES_LIMIT) left.push(`${group}, ${measure.toLowerCase()}: ${minutesText(minutes)}`);
      else rows.push({ measure, group, minutes });
    }
  }
  if (!rows.length && !left.length) return null;
  return { rows: rows.length ? rows : null, left };
};

/**
 * Review decisions as rows { label, count } for a donut, with the labels the
 * Review tab uses. Null when a count is missing or all are 0, so the donut
 * never shows a partial or empty ring.
 */
export const reviewChartData = (result) => {
  const rv = (result && result.review) || {};
  const rows = [
    { label: 'Pending review', count: rv.pending },
    { label: 'Confirmed', count: rv.confirmed },
    { label: 'Dismissed', count: rv.dismissed },
  ];
  if (!rows.every((r) => isCount(r.count))) return null;
  if (rows.every((r) => r.count === 0)) return null;
  return rows;
};

// --- Flagged tickets per week ------------------------------------------------------

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

const dayMs = (date) => {
  const m = typeof date === 'string' ? DATE.exec(date) : null;
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
};

/** The Monday on or before a day (UTC-midnight ms). */
const mondayMs = (ms) => ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS;

/** "5 Oct" for a UTC-midnight ms. */
const shortDate = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

/**
 * Flagged tickets read per week of the period, from the per-ticket rows
 * getReport already returns (`created`), as
 *   { rows: [{ week: "w/c 5 Oct", count }], shown, total }
 * Weeks start on Monday; dates are in the report's time zone (todayIn,
 * UTC when it is missing). Every week of the period has a row, 0 included,
 * and a week the period only partly covers says "(part)". A ticket whose
 * local date falls just outside the period (the period is in the viewer's
 * Jira time zone, which can differ from the report's at the edges) counts
 * in the first or last week, so the weeks add up to every dated row.
 * `shown` is that sum, `total` the number of rows; they differ only for
 * rows with no valid creation time.
 * Null when there are no dated rows, or the whole period falls within one
 * Monday-to-Sunday week (one point is not a line).
 */
export const weeklyFlaggedData = (result) => {
  const rows = result && Array.isArray(result.rows) ? result.rows : null;
  const period = result && result.scope && result.scope.period;
  if (!rows || !rows.length || !period) return null;
  const from = dayMs(period.from);
  const to = dayMs(period.to);
  if (Number.isNaN(from) || Number.isNaN(to) || to < from) return null;
  const first = mondayMs(from);
  const last = mondayMs(to);
  if (last === first) return null;
  const counts = new Map();
  for (let w = first; w <= last; w += WEEK_MS) counts.set(w, 0);
  let shown = 0;
  for (const r of rows) {
    const created = r && typeof r.created === 'string' ? new Date(r.created) : null;
    if (!created || Number.isNaN(created.getTime())) continue;
    const ms = dayMs(todayIn(result.scope.timeZone, created));
    const w = Math.min(Math.max(mondayMs(ms), first), last);
    counts.set(w, counts.get(w) + 1);
    shown += 1;
  }
  if (!shown) return null;
  const part = (w) => (w < from || w + 6 * DAY_MS > to ? ' (part)' : '');
  return {
    rows: [...counts.entries()].map(([w, count]) => ({ week: `w/c ${shortDate(w)}${part(w)}`, count })),
    shown,
    total: rows.length,
  };
};
