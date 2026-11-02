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
//     and whole minutes as the resolver returns them. No new rounding.
//   - When there is nothing to draw, the function returns null and the page
//     shows a sentence instead of an empty chart.
//   - Only counts, durations, dates and fixed words: no ticket text, names
//     or account ids.

import { MISSING, countText } from './reportView.js';

const isCount = (value) => Number.isInteger(value) && value >= 0;
const isMinutes = (value) => Number.isFinite(value) && value >= 0;

// The tile labels reportDisplay uses (reportView.js). Read by label.
export const TILE_LABELS = {
  created: 'Tickets created',
  flagged: 'Flagged (share of created)',
  escalated: 'Escalated',
  crisis: 'Crisis',
  // Added by PR #52 (outcomes rework); absent before it merges.
  support: 'Marked as support need by an agent',
};

const findBy = (list, field, value) => (Array.isArray(list) ? list.find((x) => x && x[field] === value) : undefined) || null;

/**
 * The Overview's headline tiles, as
 *   { key, label, value, compare, crisis }
 * `value` and every figure in `compare` are strings already shown in the
 * tabs and the summary CSV. `crisis` is true only when the crisis count is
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
  const support = tile(TILE_LABELS.support);

  const all = findBy(display && display.response ? display.response.rows : [], 'key', 'all');
  const baselineMedian =
    !baseline || baseline.state === 'loading'
      ? 'baseline loading…'
      : `unflagged baseline ${baseline.row ? baseline.row.median : MISSING}`;

  const reviewItem = (label) => findBy(display && display.review ? display.review.items : [], 'label', label);
  const actionItem = (label) => findBy(display && display.actions ? display.actions.items : [], 'label', label);
  const confirmed = reviewItem('Confirmed');
  const dismissed = reviewItem('Dismissed');
  const pending = reviewItem('Pending review');
  const priority = actionItem('Priority raised');
  const notes = actionItem('Internal notes added');

  const out = [
    { key: 'flagged', label: 'Flagged', value: flagged ? flagged.value : MISSING, compare: `of ${created ? created.value : MISSING} tickets created` },
    {
      key: 'escalated',
      label: 'Escalated',
      value: escalated ? escalated.value : MISSING,
      compare: `of ${flaggedCount} flagged${support ? ` · of which ${support.value} marked as support need` : ''}`,
    },
    {
      key: 'crisis',
      label: 'Crisis',
      value: crisis ? crisis.value : MISSING,
      compare: `of ${flaggedCount} flagged`,
      crisis: Boolean(crisis && crisis.crisis),
    },
    { key: 'median', label: 'Median first reply (escalated)', value: all ? all.median : MISSING, compare: baselineMedian },
    {
      key: 'review',
      label: 'Pending review',
      value: pending ? pending.value : MISSING,
      compare: `confirmed ${confirmed ? confirmed.value : MISSING} · dismissed ${dismissed ? dismissed.value : MISSING}`,
    },
    {
      key: 'actions',
      label: 'Priority raised (tickets read)',
      value: priority ? priority.value : MISSING,
      compare: `internal notes ${notes ? notes.value : MISSING}`,
    },
  ];
  return out.map((t) => ({ crisis: false, ...t }));
};

// --- Chart data ------------------------------------------------------------------

export const SERIES = { flagged: 'Flagged', escalated: 'Escalated', crisis: 'Crisis' };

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

/**
 * Time to first reply in whole minutes, escalated tickets against the
 * unflagged baseline: rows { measure, group, minutes } for a grouped bar
 * chart. The same minutes the Response table shows as text. A group or a
 * measure that could not be worked out is left out; null when nothing is
 * left. `baseline` is the baselineDisplay result.
 */
export const responseChartData = (result, baseline) => {
  const groups = [
    [RESPONSE_GROUPS.escalated, result && result.response ? result.response.all : null],
    [RESPONSE_GROUPS.baseline, baseline && baseline.state === 'ready' ? baseline.figures : null],
  ];
  const rows = [];
  for (const [measure, field] of [
    ['Median', 'medianMinutes'],
    ['90th percentile', 'p90Minutes'],
  ]) {
    for (const [group, figures] of groups) {
      if (figures && isMinutes(figures[field])) rows.push({ measure, group, minutes: figures[field] });
    }
  }
  return rows.length ? rows : null;
};

/**
 * Review decisions (pending, confirmed, dismissed) as rows { label, count }
 * for a donut. Null when a count is missing or all are 0, so the donut never
 * shows a partial or empty ring.
 */
export const reviewChartData = (result) => {
  const rv = (result && result.review) || {};
  const rows = [
    { label: 'Pending', count: rv.pending },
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

const dayMs = (date) => {
  const m = typeof date === 'string' ? DATE.exec(date) : null;
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
};

/** The calendar date ("YYYY-MM-DD") of an ISO time in a time zone, or null. */
export const localDate = (iso, timeZone) => {
  const ms = typeof iso === 'string' ? new Date(iso).getTime() : NaN;
  if (Number.isNaN(ms)) return null;
  const format = (zone) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
  try {
    return format(timeZone || 'UTC');
  } catch {
    return format('UTC');
  }
};

/** The Monday on or before a "YYYY-MM-DD" date, as ms (UTC midnight). */
const mondayMs = (ms) => ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS;

/** "5 Oct" for a UTC-midnight ms. */
const shortDate = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

/**
 * Flagged tickets read per week of the period (weeks start on Monday, dates
 * in the report's time zone), as rows { week: "w/c 5 Oct", count }, from
 * the per-ticket rows getReport already returns (`created`). Every week of
 * the period has a row, 0 included. Null when the rows are missing, carry
 * no creation dates, or the period covers fewer than two weeks (one point
 * is not a line).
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
  for (let w = first; w <= last; w += 7 * DAY_MS) counts.set(w, 0);
  let dated = 0;
  for (const r of rows) {
    const ms = dayMs(localDate(r && r.created, result.scope.timeZone));
    if (Number.isNaN(ms) || ms < from || ms > to) continue;
    const w = mondayMs(ms);
    counts.set(w, counts.get(w) + 1);
    dated += 1;
  }
  if (!dated) return null;
  return [...counts.entries()].map(([w, count]) => ({ week: `w/c ${shortDate(w)}`, count }));
};
