// The Rovo actions behind the "CareSignal Insights" agent (issue #42).
//
// A team lead or vulnerability champion asks Rovo questions such as "How many
// bereavement cases did we receive this month, and how fast did we respond?".
// The agent answers only from these three actions (see the `rovo:agent`
// prompt in manifest.yml):
//
//   get-overview        flagged, escalated, support-needs (issue #39) and
//                       crisis counts, flagged tickets
//                       per category, the review status and the dismiss rate,
//                       for a period and, optionally, one project;
//   get-category-stats  one category: flagged tickets and the median time
//                       from ticket created to the agent's decision;
//   get-review-backlog  escalated tickets still pending review, and the
//                       oldest one's key and age (tickets created in the last
//                       12 months, the same window as the gadget).
//
// Same figures as the gadget. Nothing here builds JQL or talks to Jira on
// its own: get-overview calls the gadget's own getDashboard resolver, and the
// other two use the gadget's query builders (countQueries, oldestWaitingJql,
// decidedJql) and its query functions (createDashboardQueries), with the
// same 429 retry. See ../resolvers/dashboard.js. The dismiss rate and the
// duration wording come from ../shared/dashboard.js, like the gadget's.
//
// Who it runs as: the person asking Rovo (`asUser()`), never the app, like
// the gadget. Jira only counts tickets that person may browse, and a project
// they cannot see is "not found, or you can't see it". ./index.js passes the
// requester in, so tests can use a fake Jira.
//
// What it never returns: quotes, summaries, customer names, comment text or
// any other ticket text. Only counts, ticket keys, durations and wording
// written here. The `caresignal` property (which holds evidence quotes) is
// read for the median only, inside ../resolvers/dashboard.js, and only
// `decidedAt` is used from it.
//
// A figure whose query failed is never shown as a number: it becomes
// UNAVAILABLE ("couldn't get this figure"), so the agent cannot mistake it
// for 0. Every other figure is still returned.

import { createDashboardResolver, createDashboardQueries, countQueries, CATEGORY_KEYS } from '../resolvers/dashboard.js';
import { CATEGORIES } from '../detection/rules.js';
import {
  PERIODS,
  DEFAULT_PERIOD,
  WAITING_DAYS,
  cleanProjectKey,
  cleanPeriod,
  dismissPercent,
  durationWords,
} from '../shared/dashboard.js';

// What a failed figure says instead of a number.
export const UNAVAILABLE = "couldn't get this figure (the query failed; try again later)";

// Said once in every answer, so the agent can pass it on.
export const COUNTS_NOTE =
  'Counts are approximate and include only tickets the person asking can see. A ticket counts in a period when it was created in that period.';
export const MEDIAN_NOTE =
  "The median time to decision runs from the ticket being created to an agent's Confirm or Dismiss in CareSignal, for decided tickets only (at most the 200 most recent). Tickets still pending are not in it. CareSignal does not track time to first response.";
export const BACKLOG_NOTE =
  'Escalated tickets still pending review, created in the last 12 months, whatever the period. The age is the time since the ticket was created; CareSignal does not record when a ticket was escalated.';

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/**
 * Free-form periods and the day count each one maps to. CareSignal counts
 * tickets created in the last 7, 30 or 90 days (PERIODS, the gadget's
 * choices), counted back from now. So "this month" and "last month" both
 * mean the last 30 days, never a calendar month, and the answer says so
 * (see periodNote). Anything else is refused, never guessed.
 *
 * Phrases are matched after lowercasing, trimming, collapsing spaces and
 * dropping a leading "in the", "over the", "for the", "during the" or "the".
 */
export const PERIOD_PHRASES = {
  7: [
    '7',
    '7d',
    '7 days',
    'last 7 days',
    'past 7 days',
    'seven days',
    'last seven days',
    'week',
    'a week',
    '1 week',
    'one week',
    'this week',
    'last week',
    'past week',
    'previous week',
  ],
  30: [
    '30',
    '30d',
    '30 days',
    'last 30 days',
    'past 30 days',
    'thirty days',
    'last thirty days',
    'month',
    'a month',
    '1 month',
    'one month',
    'this month',
    'last month',
    'past month',
    'previous month',
    '4 weeks',
    'last 4 weeks',
    'past 4 weeks',
    'four weeks',
    'last four weeks',
  ],
  90: [
    '90',
    '90d',
    '90 days',
    'last 90 days',
    'past 90 days',
    'ninety days',
    'last ninety days',
    'quarter',
    'a quarter',
    'this quarter',
    'last quarter',
    'past quarter',
    'previous quarter',
    '3 months',
    'last 3 months',
    'past 3 months',
    'three months',
    'last three months',
    'past three months',
  ],
};

const PHRASE_DAYS = new Map(
  Object.entries(PERIOD_PHRASES).flatMap(([days, phrases]) => phrases.map((phrase) => [phrase, Number(days)]))
);

const normalisePhrase = (value) =>
  String(value)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:(?:in|over|for|during) )?the /, '');

/**
 * The period for an action: { days, note } where days is one of PERIODS, or
 * { days: null } when the value is not a period CareSignal can count (the
 * action then answers 'bad-period' and searches nothing). No period means
 * DEFAULT_PERIOD (30 days). `note` explains a phrase that names a calendar
 * week, month or quarter, which is counted back from now instead.
 */
export const actionPeriod = (value) => {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return { days: DEFAULT_PERIOD, note: `No period was given, so this is the last ${DEFAULT_PERIOD} days.` };
  }
  if (typeof value !== 'string' && typeof value !== 'number') return { days: null };
  const phrase = normalisePhrase(value);
  const days = PHRASE_DAYS.get(phrase);
  if (days === undefined) return { days: null };
  // The gadget's own check, so the two can never accept different periods.
  const clean = cleanPeriod(days);
  if (clean !== days) return { days: null };
  const calendar = /\b(week|month|quarter)\b/.exec(phrase);
  const note = calendar
    ? `"${phrase}" is counted as the last ${days} days up to now, not as a calendar ${calendar[1]}.`
    : null;
  return { days, note };
};

/**
 * One CareSignal category key, from a key ("bereavement") or the label
 * agents see ("Bereavement", "Financial hardship"), in any case. null for
 * anything else. Only a key from CATEGORY_KEYS ever reaches the JQL.
 */
export const actionCategory = (value) => {
  if (typeof value !== 'string') return null;
  const wanted = value.trim().toLowerCase();
  if (wanted === '') return null;
  return CATEGORY_KEYS.find((key) => key === wanted || CATEGORIES[key].toLowerCase() === wanted) || null;
};

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

const PERIOD_CHOICES = PERIODS.join(', ').replace(/, (\d+)$/, ' or $1');

export const ERROR_TEXT = {
  'bad-project': (key) =>
    `"${key}" is not a Jira project key. A key is letters, digits or _, starting with a letter, for example ES. Leave the project out for every service desk project the person can see.`,
  'unknown-project': (key) =>
    `Project ${key} was not found, or the person asking can't see it. CareSignal has no figures for it.`,
  'bad-period': () =>
    `CareSignal counts tickets created in the last ${PERIOD_CHOICES} days. Ask again with one of those periods, for example "this week" (7 days), "this month" (30 days) or "this quarter" (90 days).`,
  'bad-category': () =>
    `CareSignal has six categories: ${CATEGORY_KEYS.map((key) => `${key} (${CATEGORIES[key]})`).join(', ')}.`,
};

// The key is shown only if it is short and plain, so a long or odd input
// is never echoed back into the conversation.
const shownKey = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_ ]{1,30}$/.test(value.trim()) ? value.trim() : 'that';

const refuse = (code, value) => ({ ok: false, error: code, message: ERROR_TEXT[code](value) });

/** A count, or UNAVAILABLE when its query failed. */
export const figure = (value) => (Number.isInteger(value) && value >= 0 ? value : UNAVAILABLE);

const projectText = (projectKey) => (projectKey ? `project ${projectKey}` : 'all service desk projects the person asking can see');

const scopeOf = (projectKey, period) => ({
  project: projectText(projectKey),
  period: `tickets created in the last ${period.days} days`,
  ...(period.note ? { periodNote: period.note } : {}),
});

// The project and period inputs, checked. Resolves to { config, period } or
// { error } (an answer to return as it is).
const readScope = (payload, { withPeriod = true } = {}) => {
  const raw = payload && typeof payload === 'object' ? payload : {};
  const projectKey = cleanProjectKey(raw.projectKey);
  if (projectKey === null) return { error: refuse('bad-project', shownKey(raw.projectKey)) };
  const period = withPeriod ? actionPeriod(raw.period) : { days: DEFAULT_PERIOD, note: null };
  if (period.days === null) return { error: refuse('bad-period') };
  return { config: { projectKey, days: period.days }, period };
};

/**
 * Build the three action handlers. Each takes the action payload (the
 * inputs Rovo filled in) and resolves to a plain object for the agent:
 *   { ok: true, scope, figures, notes }  or  { ok: false, error, message }.
 * Only the consent error is thrown, so Forge can ask the person for access.
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the USER.
 * @param {object} [deps.logger]
 * @param {Function} [deps.sleep]  (ms) => Promise, for the 429 retry (tests).
 * @param {Function} [deps.now]  () => ms, for the backlog age (tests).
 * @param {string} [deps.source]  The caller's name in log lines: "Rovo", or
 *   "MCP" for the MCP tools (./mcp.js).
 */
export const createInsightsActions = ({ requestJira, logger = console, sleep, now = Date.now, source = 'Rovo' } = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createInsightsActions needs requestJira');
  const deps = { requestJira, logger, sleep, source };
  const getDashboard = createDashboardResolver(deps);
  const { count, projectFound, oldest, decision } = createDashboardQueries(deps);

  // Is the project there for this person? Same rule as the gadget: a 404 or
  // 403 means no, and nothing is counted. Resolves to true (found), false
  // (unknown) or null (no project set, or the lookup itself failed).
  const lookUpProject = async (projectKey) => (projectKey === '' ? null : projectFound(projectKey));

  // A 400 on the one count reads as "unknown project" only when a project is
  // set and the lookup could not say either way. Once the lookup has found
  // the project, a 400 is just a failed figure (UNAVAILABLE), and the other
  // figures still come back.
  const countSaysUnknown = (projectKey, found, result) => projectKey !== '' && found === null && result.status === 400;

  const getOverview = async (payload) => {
    const { config, period, error } = readScope(payload);
    if (error) return error;
    const result = await getDashboard({ payload: config });
    if (!result.ok) return refuse(result.error.code, config.projectKey);
    const o = result.overview;
    const percent = dismissPercent(o.confirmed, o.dismissed);
    let dismissRate;
    if (percent !== null) dismissRate = `${percent}%`;
    else if (o.confirmed === 0 && o.dismissed === 0) dismissRate = 'no decided tickets in this period';
    else dismissRate = UNAVAILABLE;
    return {
      ok: true,
      scope: scopeOf(config.projectKey, period),
      figures: {
        flagged: figure(o.flagged),
        escalated: figure(o.escalated),
        supportNeeds: figure(o.support),
        crisis: figure(o.crisis),
        byCategory: o.categories.map((c) => ({ category: c.key, label: c.label, flagged: figure(c.count) })),
        reviewStatus: { pending: figure(o.pending), confirmed: figure(o.confirmed), dismissed: figure(o.dismissed) },
        dismissRate,
      },
      notes: [
        COUNTS_NOTE,
        'Escalated means the outcome was Priority or Crisis, so the ticket went to the escalated (Priority Care) queue. Support needs means a current need that calls for an adjustment, a record or a register offer, with no urgent action, so it is recorded but not escalated. Crisis means a possible risk to life. A ticket with signals in two categories counts in both. The dismiss rate is dismissed ÷ (confirmed + dismissed).',
      ],
    };
  };

  const getCategoryStats = async (payload) => {
    const category = actionCategory(payload && payload.category);
    if (!category) return refuse('bad-category');
    const { config, period, error } = readScope(payload);
    if (error) return error;
    const found = await lookUpProject(config.projectKey);
    if (found === false) return refuse('unknown-project', config.projectKey);
    const [flagged, decided] = await Promise.all([
      count(`category:${category}`, countQueries(config)[`category:${category}`]),
      decision(config, category),
    ]);
    // The lookup failed and the one count is a 400: the project is unknown
    // to this person, the gadget's "every count a 400" rule with one count.
    if (countSaysUnknown(config.projectKey, found, flagged)) return refuse('unknown-project', config.projectKey);
    let medianTimeToDecision;
    if (!decided) medianTimeToDecision = UNAVAILABLE;
    else if (decided.sample === 0) medianTimeToDecision = 'no decided tickets in this period';
    else medianTimeToDecision = durationWords(decided.medianMs) || UNAVAILABLE;
    return {
      ok: true,
      scope: scopeOf(config.projectKey, period),
      figures: {
        category,
        label: CATEGORIES[category],
        flagged: figure(flagged.count),
        medianTimeToDecision,
        ...(decided ? { decidedTicketsInMedian: decided.sample, medianFromLatest200Only: decided.capped } : {}),
      },
      notes: [COUNTS_NOTE, MEDIAN_NOTE],
    };
  };

  const getReviewBacklog = async (payload) => {
    // The window is fixed (WAITING_DAYS), so a period is not read.
    const { config, error } = readScope(payload, { withPeriod: false });
    if (error) return error;
    const found = await lookUpProject(config.projectKey);
    if (found === false) return refuse('unknown-project', config.projectKey);
    const [waiting, oldestTicket] = await Promise.all([
      count('waiting', countQueries(config).waiting),
      oldest(config),
    ]);
    if (countSaysUnknown(config.projectKey, found, waiting)) return refuse('unknown-project', config.projectKey);
    // As in the gadget, the oldest ticket counts only when the count says
    // something is waiting (a count of 0 wins). The age is worded like the
    // gadget's: "created 12 days ago".
    let oldestWaiting = null;
    if (waiting.count !== 0) {
      if (oldestTicket) {
        const created = typeof oldestTicket.created === 'string' ? new Date(oldestTicket.created).getTime() : NaN;
        const age = durationWords(now() - created);
        oldestWaiting = { key: oldestTicket.key, age: age ? `created ${age} ago` : 'created date unknown' };
      } else {
        // The search failed, or the index has not caught up with the count.
        oldestWaiting = UNAVAILABLE;
      }
    }
    return {
      ok: true,
      scope: {
        project: projectText(config.projectKey),
        period: `escalated tickets still pending review, created in the last ${WAITING_DAYS === 365 ? '12 months' : `${WAITING_DAYS} days`}`,
      },
      figures: { waitingForReview: figure(waiting.count), oldestWaiting },
      notes: [COUNTS_NOTE, BACKLOG_NOTE],
    };
  };

  return { getOverview, getCategoryStats, getReviewBacklog };
};
