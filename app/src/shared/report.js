// Period rules for the compliance evidence report (issue #46), shared by the
// report page (../frontend/report.jsx, ../frontend/reportView.js) and its
// resolvers (../resolvers/report.js), so the page and the JQL always agree on
// what a period is.
//
// Like ./dashboard.js, this file must stay plain JavaScript with no imports
// from @forge/react, @forge/bridge or @forge/api, so both bundles can import
// it, and tests can run it in plain Node.
//
// Dates and time zones
// --------------------
// A period is a range of whole calendar days, written as "YYYY-MM-DD", from
// `from` to `to`, both included. In JQL it becomes
//   created >= "2026-10-01" AND created < "2026-11-01"
// (the day after `to`, so the whole last day is in). Jira reads a JQL date
// with no time as midnight in the time zone of the user running the search
// (their Jira profile time zone). The report runs as the viewer, so the
// period is in the viewer's time zone, and the page says which one (the
// `timezone` from the Forge product context: "the timezone of the user that
// interacted with the app", useProductContext docs, checked 1 Nov 2026).
// Date-only values are used on purpose: Jira has had bugs with "YYYY/MM/DD
// HH:mm" values in some time zones (JRACLOUD-81174).
//
// The maths below works on calendar dates only (Date.UTC), never on local
// times, so it gives the same answer on every machine.

// The longest custom range, in calendar months.
export const MAX_RANGE_MONTHS = 12;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH = /^(\d{4})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const pad = (n) => String(n).padStart(2, '0');
const fromUtc = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};

/**
 * A "YYYY-MM-DD" date as UTC midnight in ms, or null when it is not a real
 * calendar date (for example "2026-02-30") or not in that shape.
 */
export const dateMs = (value) => {
  const match = typeof value === 'string' ? DATE.exec(value) : null;
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (y < 2000 || y > 2999) return null;
  const ms = Date.UTC(y, m - 1, d);
  return fromUtc(ms) === value ? ms : null;
};

/** The date `days` days after a valid "YYYY-MM-DD" date. */
export const addDays = (date, days) => fromUtc(dateMs(date) + days * DAY_MS);

/**
 * The date `months` calendar months after a valid date. A day that does not
 * exist in the target month becomes that month's last day (31 Jan + 1 month
 * is 28 or 29 Feb).
 */
export const addMonths = (date, months) => {
  const d = new Date(dateMs(date));
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return fromUtc(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(d.getUTCDate(), lastDay)));
};

// An IANA time zone name such as "Europe/London" or "UTC". Only the shape
// is checked here; todayIn checks that Intl knows it.
const TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;

/** A time zone name Intl accepts, or null. */
export const cleanTimeZone = (value) => {
  if (typeof value !== 'string' || value.length > 64 || !TIME_ZONE.test(value)) return null;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value });
    return value;
  } catch {
    return null;
  }
};

/**
 * Today's date ("YYYY-MM-DD") in a time zone, or in UTC when the zone is
 * missing or unknown.
 */
export const todayIn = (timeZone, now = new Date()) => {
  const zone = cleanTimeZone(timeZone) || 'UTC';
  // en-CA formats a date as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
};

/**
 * The calendar dates ("YYYY-MM-DD", in `timeZone`, or UTC when it is
 * missing or unknown) of the earliest and latest of some ISO times, as
 * { from, to }, or null when there is no valid time. Used to say which
 * dates a sample of tickets covers (issue #46).
 */
export const dateSpan = (isos, timeZone) => {
  const times = (Array.isArray(isos) ? isos : [])
    .map((iso) => (typeof iso === 'string' ? new Date(iso).getTime() : NaN))
    .filter((ms) => Number.isFinite(ms));
  if (times.length === 0) return null;
  return { from: todayIn(timeZone, new Date(Math.min(...times))), to: todayIn(timeZone, new Date(Math.max(...times))) };
};

/**
 * The part of a checked `period` that a requested { from, to } covers,
 * as a checked period (see checkPeriod), or the whole period when the
 * request is missing, not a valid range, or not inside the period. The
 * baseline of the compliance report searches this range so it covers the
 * same dates as the escalated sample (issue #46).
 */
export const subPeriod = (period, requested) => {
  const r = requested && typeof requested === 'object' ? requested : {};
  const checked = checkPeriod({ from: r.from, to: r.to });
  if (!checked.ok || dateMs(r.from) < dateMs(period.from) || dateMs(r.to) > dateMs(period.to)) return period;
  return checked.period;
};

/** The calendar month "YYYY-MM" as { from, to }, or null. */
export const monthPeriod = (month) => {
  const match = typeof month === 'string' ? MONTH.exec(month) : null;
  if (!match) return null;
  const from = `${match[1]}-${match[2]}-01`;
  if (dateMs(from) === null) return null;
  return { from, to: addDays(addMonths(from, 1), -1) };
};

/** The last full calendar month before `today` ("YYYY-MM-DD"), as { from, to }. */
export const lastFullMonth = (today) => {
  const firstOfThisMonth = `${today.slice(0, 7)}-01`;
  return monthPeriod(addMonths(firstOfThisMonth, -1).slice(0, 7));
};

/**
 * Check a period. Resolves { from, to } to
 *   { ok: true, period: { from, to, endExclusive, days } }
 * or { ok: false, code } with code
 *   'bad-date'        either date is missing or not a real date;
 *   'end-before-start';
 *   'too-long'        more than MAX_RANGE_MONTHS calendar months: the day
 *                     after `to` is later than `from` + 12 months.
 * A period in the future is allowed (it simply has no tickets yet).
 */
export const checkPeriod = ({ from, to } = {}) => {
  const start = dateMs(from);
  const end = dateMs(to);
  if (start === null || end === null) return { ok: false, code: 'bad-date' };
  if (end < start) return { ok: false, code: 'end-before-start' };
  const endExclusive = addDays(to, 1);
  if (dateMs(endExclusive) > dateMs(addMonths(from, MAX_RANGE_MONTHS))) return { ok: false, code: 'too-long' };
  return { ok: true, period: { from, to, endExclusive, days: Math.round((end - start) / DAY_MS) + 1 } };
};

/**
 * The JQL date clause for a checked period. The dates have passed dateMs,
 * so they only contain digits and dashes.
 */
export const periodJql = ({ from, endExclusive }) => `created >= "${from}" AND created < "${endExclusive}"`;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "1 Oct 2026", from "2026-10-01" (language-neutral, no time zone maths). */
export const dateWords = (date) => {
  const match = typeof date === 'string' ? DATE.exec(date) : null;
  if (!match) return '';
  return `${Number(match[3])} ${MONTHS[Number(match[2]) - 1]} ${match[1]}`;
};

/**
 * Whole minutes as "45 min", "3 h 5 min" or "2 days 4 h", or null when it
 * is not a whole number of minutes (0 or more). The report page shows
 * response times this way (../frontend/reportView.js), and the Rovo action
 * and MCP tool for response times (issue #54) use the same words, so an
 * answer can be checked against the page.
 */
export const minutesWords = (minutes) => {
  if (!Number.isInteger(minutes) || minutes < 0) return null;
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  const days = Math.floor(minutes / (24 * 60));
  return `${days} days ${Math.floor((minutes % (24 * 60)) / 60)} h`;
};

/** "1 Oct 2026 to 31 Oct 2026". */
export const periodWords = ({ from, to }) => `${dateWords(from)} to ${dateWords(to)}`;
