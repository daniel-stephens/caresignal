// Resolvers for the compliance evidence report (issue #46), a project page
// (jira:projectPage) where a team lead or compliance lead sees, for one
// project and one period, what CareSignal can show a regulator: tickets
// identified, time to first response (against a baseline of unflagged
// tickets), the agents' review and the actions taken. The page can export
// the figures and one row per flagged ticket as CSV.
//
//   getReport          the period's counts, the flagged tickets read, and
//                      their first responses;
//   getReportBaseline  the baseline: time to first response for unflagged
//                      tickets in the same project and period. The page asks
//                      for it after getReport has rendered, so each resolver
//                      has its own 25 s Forge time limit (see
//                      ../report/source.js).
//
// Who it runs as: the viewer (`asUser()`), like the overview gadget. Jira's
// search and comment APIs only return what the viewer may browse, so the
// report only covers those tickets, and the page says so.
//
// What it never returns: quotes, summaries, customer names, account ids or
// comment text. ../report/figures.js copies allow-listed fields only, and a
// test checks that none of that text can reach the result.
//
// Settings (issue #37): read once per call, as the app, like the panel. The
// industry preset decides whether PSR needs are shown (only presets with a
// register: energy and water), and the page says when raising the priority
// or adding the note is turned off, because those counts then only cover
// crisis tickets (a crisis always gets both actions).
//
// Payload (from the page, never trusted): { projectKey, from, to, timeZone }.
// `from` and `to` are "YYYY-MM-DD" (see ../shared/report.js). `timeZone` is
// only echoed back for the page and the CSV, after cleanTimeZone: Jira uses
// the viewer's own profile time zone for the dates, whatever we send.

import { createReportSource, reportScope, FLAGGED_CAP, BASELINE_CAP, RESPONSE_BUDGET_MS } from '../report/source.js';
import {
  ticketFacts,
  ticketRow,
  reviewFigures,
  actionFigures,
  escalatedResponseFigures,
  responseFigures,
  sharePercent,
} from '../report/figures.js';
import { CATEGORY_KEYS } from './dashboard.js';
import { CATEGORIES } from '../detection/rules.js';
import { psrNeedsFor } from '../detection/psr.js';
import { cleanProjectKey, dismissPercent } from '../shared/dashboard.js';
import { checkPeriod, periodJql, cleanTimeZone } from '../shared/report.js';
import { DEFAULT_SETTINGS, presetInfo } from '../shared/settings.js';

/**
 * Check the payload. Resolves to { ok: true, input } with
 * input = { projectKey, period, timeZone, scope }, or { ok: false, error }
 * with code 'bad-project' (missing or not a project key) or the period's
 * code ('bad-date', 'end-before-start', 'too-long').
 */
export const reportInput = (payload) => {
  const raw = payload && typeof payload === 'object' ? payload : {};
  const projectKey = cleanProjectKey(raw.projectKey);
  if (!projectKey) return { ok: false, error: { code: 'bad-project' } };
  const checked = checkPeriod({ from: raw.from, to: raw.to });
  if (!checked.ok) return { ok: false, error: { code: checked.code } };
  const scope = reportScope(projectKey, periodJql(checked.period));
  if (!scope) return { ok: false, error: { code: 'bad-project' } };
  return { ok: true, input: { projectKey, period: checked.period, timeZone: cleanTimeZone(raw.timeZone), scope } };
};

// What the page echoes back with every result.
const scopeOf = (input) => ({ projectKey: input.projectKey, period: input.period, timeZone: input.timeZone });

/**
 * Build both resolvers.
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the USER.
 * @param {Function} [deps.loadSettings]  () => Promise<settings>, as the app.
 * @param {object} [deps.logger]
 * @param {Function} [deps.sleep]  For the 429 retry (tests).
 * @param {Function} [deps.clock]  () => ms, for the time budget (tests).
 * @param {Function} [deps.now]  () => Date, for "report ran at" (tests).
 */
export const createReportResolvers = ({
  requestJira,
  loadSettings = async () => DEFAULT_SETTINGS,
  logger = console,
  sleep,
  clock,
  now = () => new Date(),
} = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createReportResolvers needs requestJira');
  const source = createReportSource({ requestJira, logger, sleep, ...(clock ? { clock } : {}) });

  // Shared start: check the payload, then the project (one GET, as the
  // viewer). The approximate count answers 0 for a project that does not
  // exist (issue #35), so without this an unknown key would show zeros.
  const begin = async (req) => {
    const checked = reportInput(req && req.payload);
    if (!checked.ok) return checked;
    if ((await source.projectFound(checked.input.projectKey)) === false) {
      return { ok: false, error: { code: 'unknown-project' }, scope: scopeOf(checked.input) };
    }
    return checked;
  };

  const getReport = async (req) => {
    const started = await begin(req);
    if (!started.ok) return started;
    const { input } = started;

    let settings;
    try {
      settings = await loadSettings();
    } catch {
      settings = DEFAULT_SETTINGS;
    }
    const psrNeeds = psrNeedsFor(settings.preset);

    const [counts, flagged] = await Promise.all([source.counts(input.scope), source.flaggedTickets(input.scope)]);
    const facts = flagged ? flagged.issues.map((issue) => ticketFacts(issue, { psrNeeds })).filter(Boolean) : [];
    const read = flagged ? facts.map((f) => flagged.issues.find((i) => i && i.key === f.key)) : [];
    const { responses, timedOut } = flagged ? await source.firstResponses(read) : { responses: new Map(), timedOut: 0 };

    const category = (key) => ({
      key,
      label: CATEGORIES[key],
      flagged: counts[`category:${key}`],
      escalated: counts[`escalated:${key}`],
      crisis: counts[`crisis:${key}`],
    });

    return {
      ok: true,
      scope: scopeOf(input),
      ranAt: now().toISOString(),
      settings: {
        preset: settings.preset,
        presetLabel: presetInfo(settings.preset).label,
        psrShown: Boolean(psrNeeds),
        raisePriority: settings.raisePriority !== false,
        addNote: settings.addNote !== false,
      },
      identified: {
        total: counts.total,
        checked: counts.checked,
        flagged: counts.flagged,
        escalated: counts.escalated,
        crisis: counts.crisis,
        flaggedShare: sharePercent(counts.flagged, counts.total),
        categories: CATEGORY_KEYS.map(category),
      },
      // Null when the flagged tickets could not be read: the page then shows
      // "—" for every figure that depends on them.
      sample: flagged ? { read: facts.length, capped: flagged.capped, cap: FLAGGED_CAP } : null,
      response: flagged
        ? { ...escalatedResponseFigures(facts, responses), timedOut, budgetSeconds: RESPONSE_BUDGET_MS / 1000 }
        : null,
      review: {
        pending: counts.pending,
        confirmed: counts.confirmed,
        dismissed: counts.dismissed,
        dismissRate: dismissPercent(counts.confirmed, counts.dismissed),
        ...(flagged ? reviewFigures(facts) : { decidedRead: null, medianMinutes: null, fallback: null, reopenedTickets: null, reopenings: null }),
      },
      actions: flagged ? actionFigures(facts) : null,
      rows: flagged ? facts.map((f) => ticketRow(f, responses.get(f.key))) : null,
    };
  };

  const getReportBaseline = async (req) => {
    const started = await begin(req);
    if (!started.ok) return started;
    const { input } = started;
    const baseline = await source.baselineTickets(input.scope);
    if (!baseline) return { ok: true, scope: scopeOf(input), baseline: null };
    const { responses, timedOut } = await source.firstResponses(baseline.issues);
    return {
      ok: true,
      scope: scopeOf(input),
      baseline: {
        ...responseFigures([...responses.values()]),
        capped: baseline.capped,
        cap: BASELINE_CAP,
        timedOut,
      },
    };
  };

  return { getReport, getReportBaseline };
};
