// CSV export for the compliance evidence report (issue #46). Plain
// functions, kept out of report.jsx so they can be unit tested.
//
// Two files, because a spreadsheet opens one table per CSV file:
//   - the summary: one row per figure (section, figure, value, covers),
//     including the report's scope, the sample caps and when it ran;
//   - the tickets: one row per flagged ticket read, with exactly the
//     columns issue #46 lists.
// Neither contains quotes, summaries, names, account ids or comment text:
// they are built only from the getReport result, which never has them (see
// ../report/figures.js), and a test checks it.
//
// Format (RFC 4180): fields separated by commas, rows by CRLF. A field with
// a comma, a double quote, a CR or a LF is wrapped in double quotes, and a
// double quote inside it is doubled. A text field that starts with =, +, -,
// @, a tab or a carriage return (OWASP's CSV injection list) gets a leading
// apostrophe, so a spreadsheet never runs it as a
// formula ("CSV injection"); our values never start that way, but the rule
// costs nothing. The file starts with a UTF-8 byte order mark so Excel reads
// "—" and accented need names correctly.

export const BOM = '﻿';
const EOL = '\r\n';

/** One CSV field. Numbers and booleans as they are; null and undefined empty. */
export const csvField = (value) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** Rows (arrays of values) as CSV text, with the BOM. */
export const toCsv = (rows) => BOM + rows.map((row) => row.map(csvField).join(',')).join(EOL) + EOL;

export const TICKET_COLUMNS = [
  'Key',
  'Created (UTC)',
  'Categories',
  'Highest confidence',
  'Crisis',
  'Review status',
  'Decided at (UTC)',
  'Minutes to first response',
  'Priority raised',
  'Note added',
  'PSR needs',
];

/**
 * The tickets CSV: TICKET_COLUMNS, then one row per row of the getReport
 * result. Several values in one cell (categories, PSR needs) are joined
 * with "; ". "Created" and "Decided at" are ISO times in UTC (the column
 * names say so), while the period is in the viewer's time zone. "Minutes to first response" is a whole number, or "no
 * response yet", or "not checked" (see responseFigures).
 */
export const ticketsCsv = (rows) =>
  toCsv([
    TICKET_COLUMNS,
    ...(Array.isArray(rows) ? rows : []).map((r) => [
      r.key,
      r.created,
      (r.categories || []).join('; '),
      r.highestConfidence,
      r.crisis,
      r.status,
      r.decidedAt,
      r.firstResponse === 'responded' ? r.firstResponseMinutes : r.firstResponse === 'none' ? 'no response yet' : 'not checked',
      r.priorityRaised,
      r.noteAdded,
      (r.psrNeeds || []).join('; '),
    ]),
  ]);

export const SUMMARY_COLUMNS = ['Section', 'Figure', 'Value', 'Covers'];

/**
 * The summary CSV from the page's view model (reportView.js
 * summaryRows): [section, figure, value, covers] rows. A figure that could
 * not be worked out has an empty value and says why in "Covers".
 */
export const summaryCsv = (rows) => toCsv([SUMMARY_COLUMNS, ...rows]);

/** A safe file name part: letters, digits, dashes and underscores only. */
const namePart = (value) => String(value || '').replace(/[^A-Za-z0-9_-]/g, '');

/** "caresignal-ES-2026-10-01-to-2026-10-31-tickets.csv". */
export const csvFileName = (scope, kind) =>
  `caresignal-${namePart(scope && scope.projectKey)}-${namePart(scope && scope.period && scope.period.from)}-to-${namePart(
    scope && scope.period && scope.period.to
  )}-${namePart(kind)}.csv`;
