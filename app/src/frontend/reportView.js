// Plain helpers for the compliance evidence report page (issue #46): the
// words, the form rules and the view model built from the getReport and
// getReportBaseline results (../resolvers/report.js). Kept out of
// report.jsx so they can be unit tested without UI Kit.
//
// Only counts, durations, dates, ticket keys and our own fixed words reach
// this file. A figure that could not be worked out is null and is shown as
// MISSING ("—") with a reason, never as 0.

import { cleanProjectKey, dismissPercent } from '../shared/dashboard.js';
import {
  MAX_RANGE_MONTHS,
  addMonths,
  checkPeriod,
  dateWords,
  lastFullMonth,
  minutesWords,
  monthPeriod,
  periodWords,
} from '../shared/report.js';

export const PAGE_TITLE = 'CareSignal compliance evidence report';
export const MISSING = '—';
// Issue #39 (PR #52 review round 4, S2): tickets an agent marked as a
// support need. They stay in "Escalated" and in the escalated response
// times, so a mark never makes those look better.
export const SUPPORT_MARKED_LABEL = 'Marked as support need by an agent';
export const FAILED_REASON = "couldn't load this figure";

export const LOAD_FAILED_TEXT = 'CareSignal could not load the report. Try again in a moment.';
export const BAD_PROJECT_TEXT = 'Enter a project key such as ES: letters, digits or _, starting with a letter.';
export const unknownProjectText = (projectKey) =>
  `Project ${projectKey} not found, or you can't see it. Check the key, or ask a Jira admin for access.`;
export const PERIOD_ERROR_TEXT = {
  'bad-date': 'Choose a start date and an end date.',
  'end-before-start': 'The end date is before the start date.',
  'too-long': `Choose a range of up to ${MAX_RANGE_MONTHS} months.`,
};
export const RUNS_AS_TEXT =
  'This report runs as you, so it only covers tickets you can see in Jira. Counts, durations and ticket keys only: no ticket text, names or quotes.';
export const NOT_COMPLIANCE_TEXT =
  'These figures are evidence to support your own assessment. On their own they do not show that your firm meets any rule.';

// Form field names (useForm), and the period types.
export const FIELDS = { projectKey: 'projectKey', periodType: 'periodType', month: 'month', from: 'from', to: 'to' };
export const PERIOD_TYPES = [
  { label: 'Calendar month', value: 'month' },
  { label: `Custom range (up to ${MAX_RANGE_MONTHS} months)`, value: 'range' },
];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "October 2026", from "2026-10". */
export const monthWords = (month) => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

/**
 * The month choices: the current month and the 23 before it, newest first,
 * as Select options { label, value: "YYYY-MM" }.
 */
export const monthOptions = (today, count = 24) => {
  const first = `${today.slice(0, 7)}-01`;
  return Array.from({ length: count }, (_, i) => {
    const month = addMonths(first, -i).slice(0, 7);
    return { label: monthWords(month), value: month };
  });
};

/**
 * The form's starting values: the current project, and the last full
 * calendar month (also as the custom range's dates).
 */
export const formDefaults = (projectKey, today) => {
  const last = lastFullMonth(today);
  const month = last.from.slice(0, 7);
  return {
    [FIELDS.projectKey]: typeof projectKey === 'string' ? projectKey : '',
    [FIELDS.periodType]: 'month',
    [FIELDS.month]: { label: monthWords(month), value: month },
    [FIELDS.from]: last.from,
    [FIELDS.to]: last.to,
  };
};

/**
 * A form value as useForm hands it over: a string, a Select option
 * ({ value }), or an event-like object ({ target: { value } }).
 */
export const fieldValue = (value) => {
  if (value && typeof value === 'object') {
    if (value.target && 'value' in value.target) return fieldValue(value.target.value);
    if ('value' in value) return fieldValue(value.value);
  }
  return typeof value === 'string' ? value.trim() : '';
};

/**
 * The chosen period type, 'month' or 'range', from a form value or the
 * RadioGroup's change event. The form shows only the fields for that type
 * (issue #75); requestFromForm reads the same field the same way.
 */
export const periodTypeOf = (value) => (fieldValue(value) === 'range' ? 'range' : 'month');

/**
 * What the page sends to the resolvers, from the submitted form, or
 * { error } with the text to show. The resolver checks everything again.
 */
export const requestFromForm = (data) => {
  const values = data && typeof data === 'object' ? data : {};
  const projectKey = cleanProjectKey(fieldValue(values[FIELDS.projectKey]));
  if (!projectKey) return { error: BAD_PROJECT_TEXT };
  const period =
    fieldValue(values[FIELDS.periodType]) === 'range'
      ? { from: fieldValue(values[FIELDS.from]), to: fieldValue(values[FIELDS.to]) }
      : monthPeriod(fieldValue(values[FIELDS.month])) || { from: '', to: '' };
  const checked = checkPeriod(period);
  if (!checked.ok) return { error: PERIOD_ERROR_TEXT[checked.code] };
  return { request: { projectKey, from: period.from, to: period.to } };
};

// --- Figures as text ---------------------------------------------------------

const isCount = (value) => Number.isInteger(value) && value >= 0;

/** A count as text, or MISSING. */
export const countText = (value) => (isCount(value) ? String(value) : MISSING);

/** "12 (8%)" for a count and its share, or the count alone. */
export const countShareText = (count, share) => (isCount(count) && isCount(share) ? `${count} (${share}%)` : countText(count));

/** Whole minutes as "45 min", "3 h 5 min" or "2 days 4 h"; MISSING for null. */
export const minutesText = (minutes) => minutesWords(minutes) ?? MISSING;

/** "25%", or MISSING. */
export const percentText = (value) => (isCount(value) ? `${value}%` : MISSING);

/** The run time in the viewer's time zone, such as "1 Nov 2026, 09:30". */
export const ranAtText = (iso, timeZone) => {
  const ms = typeof iso === 'string' ? new Date(iso).getTime() : NaN;
  if (Number.isNaN(ms)) return MISSING;
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: timeZone || 'UTC', dateStyle: 'medium', timeStyle: 'short' }).format(ms);
  } catch {
    return new Date(ms).toISOString();
  }
};

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// --- What each section covers --------------------------------------------------

/** "Project ES · 1 Oct 2026 to 31 Oct 2026 · tickets created, days in Europe/London". */
export const scopeText = (scope) =>
  `Project ${scope.projectKey} · ${periodWords(scope.period)} · tickets created in this period, whole days in ${
    scope.timeZone || 'your Jira time zone'
  }`;

/** Which flagged tickets the sample-based figures cover. */
export const sampleText = (sample) => {
  if (!sample) return `${MISSING} (${FAILED_REASON}: the flagged tickets could not be read)`;
  const read = plural(sample.read, 'flagged ticket', 'flagged tickets');
  if (sample.timedOut) {
    return `the first ${read} of the period (oldest first). The report reached its time limit before it read them all; the rest are not in these figures.`;
  }
  return sample.capped
    ? `the first ${read} of the period (oldest first). The report reads at most ${sample.cap}; there were more, and they are not in these figures.`
    : `all ${read} of the period.`;
};

/** "1 Oct 2026 to 3 Oct 2026" for a { from, to } of dates, or null. */
export const spanWords = (span) => (span && span.from && span.to ? periodWords(span) : null);

/** The dates the escalated tickets read were created on, as a sentence. */
export const escalatedSpanText = (response, timeZone) => {
  const words = spanWords(response && response.span);
  const zone = timeZone || 'UTC';
  return words
    ? `The escalated tickets read were created from ${words} (dates in ${zone}).`
    : 'No escalated tickets were read, so no dates are covered.';
};

/** The time-out line for a group of tickets, or null when none timed out. */
export const timedOutText = (count, seconds, what) =>
  isCount(count) && count > 0
    ? `${plural(count, `${what} ticket was`, `${what} tickets were`)} not checked for a reply because the report reached its time limit (${seconds} seconds); they are counted as "not checked".`
    : null;

// --- The view model ------------------------------------------------------------

/**
 * The response table's rows: one per group, with the figures as text. A
 * group that could not be worked out shows MISSING in every column.
 */
const responseRow = (key, label, figures) =>
  figures
    ? {
        key,
        label,
        tickets: countText(figures.tickets),
        responded: countText(figures.responded),
        median: minutesText(figures.medianMinutes),
        p90: minutesText(figures.p90Minutes),
        noResponse: countText(figures.noResponse),
        notChecked: countText(figures.notChecked),
      }
    : { key, label, tickets: MISSING, responded: MISSING, median: MISSING, p90: MISSING, noResponse: MISSING, notChecked: MISSING };

/**
 * The baseline's state for the page: loading, failed or the figures.
 * `covers` says which dates were searched (the escalated sample's, or the
 * whole period), the dates the tickets read were created on, the cap and
 * any time-out; it goes on the page and into the CSV. `timedOutText` is the
 * time-out line shown under the table (null when none).
 */
export const baselineDisplay = (result) => {
  if (result === undefined) return { state: 'loading' };
  if (!result || !result.ok || !result.baseline) return { state: 'failed', row: responseRow('baseline', 'Unflagged tickets (baseline)', null) };
  const b = result.baseline;
  const zone = (result.scope && result.scope.timeZone) || 'UTC';
  const tickets = plural(b.tickets, 'unflagged ticket', 'unflagged tickets');
  const searchedWords = spanWords(b.searched);
  const where = searchedWords
    ? b.matchesSample
      ? `created from ${searchedWords}, the dates the escalated tickets read cover`
      : `created from ${searchedWords}, the whole period (there were no escalated tickets to match)`
    : 'created in the period';
  const which = b.searchTimedOut
    ? `The first ${tickets} ${where} (oldest first) that CareSignal checked. The report reached its time limit before it read them all; the rest are not in this row.`
    : b.capped
      ? `The first ${tickets} ${where} (oldest first) that CareSignal checked, at most ${b.cap}. There were more; they are not in this row.`
      : `All ${tickets} ${where} that CareSignal checked.`;
  const spanText = spanWords(b.span)
    ? `The baseline tickets read were created from ${spanWords(b.span)} (dates in ${zone}).`
    : 'No baseline tickets were read.';
  const timeOut = timedOutText(b.timedOut, b.budgetSeconds, 'baseline');
  return {
    state: 'ready',
    row: responseRow('baseline', 'Unflagged tickets (baseline)', b),
    covers: [which, spanText, ...(timeOut ? [timeOut] : [])].join(' '),
    timedOut: b.timedOut,
    timedOutText: timeOut,
    figures: b,
  };
};

/**
 * What the page sends to getReportBaseline: the request, plus the dates the
 * escalated sample covers (response.span), so the baseline searches the same
 * dates. Without escalated tickets read, the request alone (the whole
 * period).
 */
export const baselineRequest = (request, result) => {
  const span = result && result.response && result.response.span;
  return span && span.from && span.to ? { ...request, baselineFrom: span.from, baselineTo: span.to } : request;
};

/**
 * The page's view model from the getReport result. Returns
 *   { state: 'error' | 'bad-project' | 'unknown-project' | 'bad-period', text }
 * or { state: 'ready', ... } with one entry per section.
 */
export const reportDisplay = (result) => {
  if (!result || typeof result !== 'object') return { state: 'error', text: LOAD_FAILED_TEXT };
  if (!result.ok) {
    const code = result.error && result.error.code;
    if (code === 'bad-project') return { state: 'bad-project', text: BAD_PROJECT_TEXT };
    if (code === 'unknown-project') return { state: 'unknown-project', text: unknownProjectText((result.scope && result.scope.projectKey) || '') };
    if (PERIOD_ERROR_TEXT[code]) return { state: 'bad-period', text: PERIOD_ERROR_TEXT[code] };
    return { state: 'error', text: LOAD_FAILED_TEXT };
  }
  const { scope, identified: id = {}, sample, response, review: rv = {}, actions, settings = {} } = result;
  const sampleCovers = sampleText(sample);

  const identified = {
    covers: `All tickets created in project ${scope.projectKey} in the period that you can see. Counts are Jira's approximate counts, the same as the overview gadget. A ticket with signals in two categories counts in both. Escalated includes tickets an agent later marked as a support need.`,
    tiles: [
      { label: 'Tickets created', value: countText(id.total) },
      { label: 'Checked by CareSignal', value: countText(id.checked) },
      { label: 'Flagged (share of created)', value: countShareText(id.flagged, id.flaggedShare) },
      { label: 'Escalated', value: countText(id.escalated) },
      // Issue #39 (PR #52 review round 4, S2): a subset of Escalated.
      { label: SUPPORT_MARKED_LABEL, value: countText(id.support) },
      { label: 'Crisis', value: countText(id.crisis), crisis: isCount(id.crisis) && id.crisis > 0 },
    ],
    categories: (Array.isArray(id.categories) ? id.categories : []).map((c) => ({
      key: c.key,
      label: c.label,
      flagged: countText(c.flagged),
      escalated: countText(c.escalated),
      crisis: countText(c.crisis),
    })),
  };

  const responseSection = {
    covers: `Escalated tickets among ${sampleCovers} ${escalatedSpanText(response, scope.timeZone)} Time from the ticket being created to the first public reply by someone other than the customer (not an internal note, and not CareSignal or another app). The median and the 90th percentile cover tickets with a reply; tickets with no reply yet, and tickets whose comments could not be read, are counted in their own columns.`,
    rows: response
      ? [
          responseRow('all', 'All escalated tickets', response.all),
          ...response.categories.map((c) => responseRow(c.key, (id.categories || []).find((x) => x.key === c.key)?.label || c.key, c)),
        ]
      : [responseRow('all', 'All escalated tickets', null)],
    timedOut: response ? response.timedOut : null,
  };

  const reviewSection = {
    covers: `Review counts: flagged tickets created in the period (approximate counts). Time to decision and re-opened decisions: ${sampleCovers}`,
    items: [
      { label: 'Pending review', value: countText(rv.pending) },
      { label: 'Confirmed', value: countText(rv.confirmed) },
      { label: 'Dismissed', value: countText(rv.dismissed) },
      { label: 'Dismiss rate', value: percentText(dismissPercent(rv.confirmed, rv.dismissed)) },
      {
        label: 'Median time from detection to decision',
        value: minutesText(rv.medianMinutes),
        note: isCount(rv.decidedRead) ? `${plural(rv.decidedRead, 'decided ticket', 'decided tickets')} read` : FAILED_REASON,
      },
      {
        label: 'Decisions re-opened by a later customer comment',
        value: countText(rv.reopenedTickets),
        note: isCount(rv.reopenings) ? plural(rv.reopenings, 're-opening', 're-openings') : FAILED_REASON,
      },
    ],
    fallback: isCount(rv.fallback) && rv.fallback > 0 ? rv.fallback : 0,
  };

  const actionsSection = {
    covers: `${sampleCovers[0].toUpperCase()}${sampleCovers.slice(1)}`,
    items: actions
      ? [
          { label: 'Priority raised', value: `${actions.priorityRaised} of ${actions.tickets}` },
          { label: 'Internal notes added', value: `${actions.notes} (on ${plural(actions.noteTickets, 'ticket', 'tickets')})` },
        ]
      : [
          { label: 'Priority raised', value: MISSING },
          { label: 'Internal notes added', value: MISSING },
        ],
    psrShown: settings.psrShown === true,
    psr: actions && settings.psrShown ? { tickets: actions.psrTickets, needs: actions.psrNeeds } : null,
    psrMissing: !actions && settings.psrShown === true,
    settingsNotes: [
      ...(settings.raisePriority === false
        ? ['Raising the priority is turned off in CareSignal settings, so only crisis tickets had their priority raised.']
        : []),
      ...(settings.addNote === false
        ? ['Adding an internal note is turned off in CareSignal settings, so only crisis tickets got a note.']
        : []),
      ...(settings.psrShown === true
        ? []
        : [`The ${settings.presetLabel || 'current'} industry preset has no Priority Services Register, so PSR needs are not counted.`]),
    ],
  };

  return {
    state: 'ready',
    scope: scopeText(scope),
    identified,
    response: responseSection,
    review: reviewSection,
    actions: actionsSection,
    duty: dutyText({ energy: settings.preset === 'energy' }),
    about: aboutText(result),
  };
};

// --- How this supports the Consumer Duty -------------------------------------------
//
// Sources, checked 1 Nov 2026. Each paragraph below says "evidence to
// support", never "compliant".
//   - FCA Consumer Duty rules, PRIN 2A, as made by the Consumer Duty
//     Instrument 2022 (FCA 2022/31), published in PS22/9 (July 2022):
//     https://www.fca.org.uk/publication/policy/ps22-9.pdf
//       PRIN 2A.6.2R(1): support must meet "the needs of retail customers,
//         including those with characteristics of vulnerability";
//       PRIN 2A.6.2R(4): no "unreasonable barriers", for example when
//         customers "make general enquiries or requests to the firm";
//       PRIN 2A.7.4G(4) and (5): help frontline staff "actively identify
//         information that could indicate vulnerability", and systems that
//         let customers with characteristics of vulnerability disclose
//         their needs;
//       PRIN 2A.9.8R(3) and 2A.9.9R(4): monitor the outcomes of customer
//         support, including "whether retail customers receive the support
//         they need"; PRIN 2A.9.10R(2): identify whether any group of retail
//         customers gets different outcomes from another group.
//     The Handbook website (handbook.fca.org.uk) did not load for our
//     checks; the section title "PRIN 2A.6 Consumer Duty: retail customer
//     outcome on consumer support" was confirmed there through a search
//     result, and the rule wording above is from the instrument.
//     The FCA's "About the Duty" page names Outcome 4 "Consumer support":
//     https://www.fca.org.uk/firms/consumer-duty/about
//   - FCA FG21/1, "Guidance for firms on the fair treatment of vulnerable
//     customers" (February 2021):
//     https://www.fca.org.uk/publication/finalised-guidance/fg21-1.pdf
//       5.2 and 5.9: monitor the outcomes vulnerable customers experience
//         "in comparison to other customers" (the baseline);
//       5.4: the guidance "does not require firms to monitor or report on
//         specific metrics"; firms should produce and regularly review
//         management information on the outcomes they deliver for
//         vulnerable consumers.
//     The FCA's FG21/1 page (updated July 2026) notes that FG21/1 refers to
//     publications that pre-date the Duty and points to the Consumer Duty
//     pages for current expectations on MI.
//   - Ofgem, "Join your supplier's Priority Services Register": suppliers
//     and network operators keep a register of customers who need extra
//     help, such as "priority support in an emergency":
//     https://www.ofgem.gov.uk/your-energy-supply/how-manage-your-energy-supply/join-your-suppliers-priority-services-register
//   Left out because we could not check them against the published source:
//   the number of the Ofgem supply licence condition for the PSR, and
//   Ofgem's vulnerability strategy.

/** The "How this supports the Consumer Duty" paragraphs, as { title, text }. */
export const dutyText = ({ energy = false } = {}) => [
  {
    title: 'Identified',
    text: 'The FCA expects firms to help frontline staff identify information that could indicate vulnerability, and to let customers disclose their needs (PRIN 2A.7.4G). These counts show how many tickets CareSignal flagged for an agent to look at, out of all tickets created.',
  },
  {
    title: 'Response',
    text: 'Under the consumer support outcome, support must meet the needs of retail customers, including those with characteristics of vulnerability, without unreasonable barriers (PRIN 2A.6.2R). Firms must monitor whether customers receive the support they need and whether any group gets different outcomes from another (PRIN 2A.9.9R and 2A.9.10R). FG21/1 (paragraphs 5.2 and 5.9) asks firms to compare the outcomes of vulnerable customers with those of other customers: the unflagged baseline is that comparison for response times.',
  },
  {
    title: 'Review and actions taken',
    text: "FG21/1 (paragraph 5.4) asks firms to produce and regularly review management information on the outcomes they deliver for vulnerable customers; it does not prescribe metrics. The review figures show how agents acted on CareSignal's flags, and the actions show what was done for those customers.",
  },
  ...(energy
    ? [
        {
          title: 'Priority Services Register (energy)',
          text: "Energy suppliers and network operators keep a Priority Services Register of customers who need extra help, such as priority support in an emergency (Ofgem). The PSR counts show how often agents were prompted to offer it. A suggestion is not a registration: registering someone needs their consent.",
        },
      ]
    : []),
];

/** The "About this data" lines. */
export const aboutText = (result) => {
  const { scope, sample, response, review = {}, ranAt } = result;
  const lines = [
    RUNS_AS_TEXT,
    `Period: ${periodWords(scope.period)}, whole days in ${scope.timeZone || 'your Jira time zone'} (Jira reads the dates in your profile's time zone). Tickets are counted by the day they were created.`,
    'Counts come from Jira\'s approximate count, like the overview gadget; very recent changes may take a moment to appear.',
    `Response, review and actions figures come from ${sampleText(sample)}`,
    'Not covered: tickets created before CareSignal was installed (it never checked them; compare "Tickets created" with "Checked by CareSignal"), deleted tickets, and deleted comments (if the first reply was deleted, the next one counts). An edited reply counts from when it was first posted.',
    'A reply is a public comment by someone who is not the reporter, not a portal customer and not an app account. Internal notes, including CareSignal\'s own, never count. Up to 300 comments are read per ticket.',
  ];
  const responseTimeOut = response ? timedOutText(response.timedOut, response.budgetSeconds, 'flagged') : null;
  if (responseTimeOut) lines.push(responseTimeOut);
  if (result.deadlineReached && !responseTimeOut) {
    lines.push(
      `The report reached its time limit (${result.deadlineSeconds} seconds) before it finished; what it could not finish is counted as "not checked" or shows ${MISSING}.`
    );
  }
  if (review.fallback > 0) {
    lines.push(
      `${plural(review.fallback, 'decided ticket was', 'decided tickets were')} first checked before CareSignal recorded the first detection time. For these, time to decision is measured from the last check, so it may be shorter than it really was.`
    );
  }
  lines.push(`Report ran: ${ranAtText(ranAt, scope.timeZone)}${scope.timeZone ? ` (${scope.timeZone})` : ' (UTC)'}.`);
  return lines;
};

/**
 * The summary CSV's rows ([section, figure, value, covers]) from the view
 * model and the baseline display. A MISSING value becomes an empty cell,
 * with the reason in "Covers".
 */
export const summaryRows = (display, baseline, result) => {
  const rows = [];
  const add = (section, figure, value, covers) =>
    rows.push([section, figure, value === MISSING ? '' : value, value === MISSING ? `${FAILED_REASON}. ${covers}` : covers]);
  const { scope } = result;
  add('Report', 'Project', scope.projectKey, '');
  add('Report', 'Period', `${scope.period.from} to ${scope.period.to}`, `Tickets created in this period, whole days in ${scope.timeZone || 'the viewer\'s Jira time zone'}`);
  add('Report', 'Ran at', result.ranAt, 'UTC');
  add('Report', 'Runs as', 'the viewer', RUNS_AS_TEXT);
  add('Report', 'Flagged tickets read', result.sample ? String(result.sample.read) : MISSING, result.sample ? `At most ${result.sample.cap}, oldest first${result.sample.timedOut ? '; the report reached its time limit before it read them all' : result.sample.capped ? '; there were more, not read' : ''}` : '');
  for (const tile of display.identified.tiles) add('Identified', tile.label, tile.value, display.identified.covers);
  for (const c of display.identified.categories) {
    add('Identified', `${c.label}: flagged`, c.flagged, display.identified.covers);
    add('Identified', `${c.label}: escalated`, c.escalated, display.identified.covers);
    add('Identified', `${c.label}: crisis`, c.crisis, display.identified.covers);
  }
  const responseRows = [...display.response.rows, ...(baseline && baseline.row ? [baseline.row] : [])];
  for (const r of responseRows) {
    const covers = r.key === 'baseline' ? (baseline.covers || '') : display.response.covers;
    add('Response', `${r.label}: tickets`, r.tickets, covers);
    add('Response', `${r.label}: with a reply`, r.responded, covers);
    add('Response', `${r.label}: median time to first response`, r.median, covers);
    add('Response', `${r.label}: 90th percentile time to first response`, r.p90, covers);
    add('Response', `${r.label}: no reply yet`, r.noResponse, covers);
    add('Response', `${r.label}: not checked`, r.notChecked, covers);
  }
  for (const item of display.review.items) add('Review', item.label, item.value, display.review.covers);
  for (const item of display.actions.items) add('Actions taken', item.label, item.value, display.actions.covers);
  if (display.actions.psr) {
    add('Actions taken', 'Tickets with a PSR need suggested', String(display.actions.psr.tickets), display.actions.covers);
    for (const n of display.actions.psr.needs) add('Actions taken', `PSR need: ${n.need}`, String(n.count), display.actions.covers);
  }
  for (const line of display.about) add('About this data', 'Note', '', line);
  return rows;
};

// --- Saved reports (issue #55) ------------------------------------------------

export const SAVE_HELP_TEXT =
  'Save this report to keep these exact figures. CareSignal stores both CSV files as they are now, with when they were generated and saved and a SHA-256 hash of each, so you can show later that they have not changed. Saved reports cannot be edited, and are kept for the audit log retention set on the CareSignal settings page. Only you and Jira admins can see the reports you save.';
export const SAVE_UNAVAILABLE_TEXT = 'This report cannot be saved right now. Run it again to save it.';
export const SAVED_EMPTY_TEXT = 'No saved reports for this project yet.';
// Who can see saved reports (issue #55 review): a saved report can show
// tickets other agents cannot browse, so only its saver and Jira admins see it.
export const SAVED_WHO_TEXT = {
  own: 'You see the reports you saved. Saved reports are visible only to the person who saved them and to Jira admins.',
  all: 'As a Jira admin you see every saved report for this project. Other people see only the reports they saved.',
};
export const savedWhoText = (visible) => SAVED_WHO_TEXT[visible] || SAVED_WHO_TEXT.own;
export const VERIFY_TEXT =
  "The last line of each saved file is its SHA-256 hash, of every byte above that line. To check a file yourself: sed '$d' FILE.csv | shasum -a 256";

const SAVE_ERROR_TEXT = {
  'no-draft': 'This report can no longer be saved (it was run more than a day ago, or by someone else). Run it again, then save it.',
  'not-signed-in': 'Sign in to Jira to save reports.',
};

/** The message after "Save this report": { appearance, text }. */
export const saveResultText = (result) => {
  if (result && result.ok && result.snapshot) {
    return {
      appearance: 'success',
      text: `Saved. Generated ${ranAtText(result.snapshot.ranAt)} UTC, saved ${ranAtText(result.snapshot.savedAt)} UTC. It is listed under "Saved reports".`,
    };
  }
  const code = result && result.error && result.error.code;
  return { appearance: 'error', text: SAVE_ERROR_TEXT[code] || 'CareSignal could not save this report. Try again in a moment.' };
};

/** One line for a saved report in the list: period, generated and saved times. */
export const savedReportText = (meta) =>
  `${periodWords(meta.period)} · generated ${ranAtText(meta.ranAt)} UTC · saved ${ranAtText(meta.savedAt)} UTC`;

/** The hash shown under a saved file: "SHA-256 1a2b…" (the full hash is in the file). */
export const hashText = (sha256) => (typeof sha256 === 'string' && sha256 ? `SHA-256 ${sha256}` : '');

export { dateWords, periodWords };
