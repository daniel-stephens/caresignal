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
//                      tickets in the same project, created on the dates the
//                      escalated sample covers (`response.span` from
//                      getReport, sent back as baselineFrom/baselineTo), so
//                      the two samples are comparable; the whole period when
//                      the escalated sample is empty. The page asks for it
//                      after getReport has rendered, so each resolver has
//                      its own 25 s Forge time limit (see
//                      ../report/source.js).
//
// Time limit: each call sets one deadline, REPORT_DEADLINE_MS from its own
// start, and passes it to the data source, which checks it before every
// search page, ticket and comment page, and skips a 429 retry that would
// cross it. What it cuts short is counted as timed out and the page says so.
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
// Payload (from the page, never trusted): { projectKey, from, to, timeZone },
// plus, for getReportBaseline, { baselineFrom, baselineTo }: dates inside
// the period (subPeriod; anything else means the whole period).
// `from` and `to` are "YYYY-MM-DD" (see ../shared/report.js). `timeZone` is
// only echoed back for the page and the CSV, after cleanTimeZone: Jira uses
// the viewer's own profile time zone for the dates, whatever we send.

import { createReportSource, reportScope, FLAGGED_CAP, REPORT_DEADLINE_MS } from '../report/source.js';
import { ticketRow, reviewFigures, actionFigures, escalatedResponseFigures, sharePercent } from '../report/figures.js';
// The flagged and baseline reads are shared with the Rovo action and MCP
// tool for response times (issue #54), so both give the same figures.
import { readFlaggedFacts, readBaselineFigures } from '../report/responses.js';
import { CATEGORY_KEYS } from './dashboard.js';
import { CATEGORIES } from '../detection/rules.js';
import { psrNeedsFor } from '../detection/psr.js';
import { cleanProjectKey, dismissPercent } from '../shared/dashboard.js';
import { checkPeriod, periodJql, cleanTimeZone, dateSpan, subPeriod, addDays, dateMs } from '../shared/report.js';
import { DEFAULT_SETTINGS, presetInfo } from '../shared/settings.js';
import { errorName } from '../audit/log.js';
import { sameScope } from '../report/snapshot.js';
import { isJiraAdmin } from './settings.js';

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
 * The dates the escalated tickets read were created on, as { from, to } in
 * the report's time zone, or null when there are none. Without a known time
 * zone the dates are worked out in UTC, so they are widened by a day on
 * each side (inside the period): Jira reads the dates in the viewer's own
 * time zone, which could be a day either way.
 */
export const escalatedSpan = (facts, period, timeZone) => {
  const span = dateSpan(
    facts.filter((f) => f.escalated).map((f) => f.created),
    timeZone
  );
  if (!span || timeZone) return span;
  const from = addDays(span.from, -1);
  const to = addDays(span.to, 1);
  return {
    from: dateMs(from) < dateMs(period.from) ? period.from : from,
    to: dateMs(to) > dateMs(period.to) ? period.to : to,
  };
};

const DEADLINE_SECONDS = REPORT_DEADLINE_MS / 1000;

/**
 * Build both resolvers.
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the USER.
 * @param {Function} [deps.loadSettings]  () => Promise<settings>, as the app.
 * @param {object} [deps.logger]
 * @param {Function} [deps.sleep]  For the 429 retry (tests).
 * @param {Function} [deps.clock]  () => ms, for the deadline (tests).
 * @param {Function} [deps.now]  () => Date, for "report ran at" (tests).
 * @param {object} [deps.snapshots]  The snapshot store (issue #55,
 *   ../report/snapshot.js). Without it the report has no "Save this
 *   report" (no draft is kept), and the snapshot resolvers answer
 *   'unavailable'.
 */
export const createReportResolvers = ({
  requestJira,
  loadSettings = async () => DEFAULT_SETTINGS,
  logger = console,
  sleep,
  clock = () => Date.now(),
  now = () => new Date(),
  snapshots = null,
} = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createReportResolvers needs requestJira');

  // Keep a result as a draft for "Save this report" (issue #55). Returns
  // { draftId } to add to the result, or {} when there is no store, no
  // signed-in viewer or the write failed (the page then explains why it
  // cannot save). Never throws: the report itself always comes back.
  const keepDraft = async (req, result) => {
    const accountId = req && req.context && req.context.accountId;
    if (!snapshots || !accountId) return {};
    try {
      return { draftId: await snapshots.saveDraft(accountId, result) };
    } catch (error) {
      logger.error(`CareSignal report: keeping the draft failed (${errorName(error)})`);
      return { draftId: null };
    }
  };

  // Shared start: set the call's deadline, check the payload, then the
  // project (one GET, as the viewer). The approximate count answers 0 for a
  // project that does not exist (issue #35), so without this an unknown key
  // would show zeros.
  const begin = async (req) => {
    const source = createReportSource({ requestJira, logger, sleep, clock, deadline: clock() + REPORT_DEADLINE_MS });
    const checked = reportInput(req && req.payload);
    if (!checked.ok) return checked;
    if ((await source.projectFound(checked.input.projectKey)) === false) {
      return { ok: false, error: { code: 'unknown-project' }, scope: scopeOf(checked.input) };
    }
    return { ...checked, source };
  };

  const getReport = async (req) => {
    const started = await begin(req);
    if (!started.ok) return started;
    const { input, source } = started;

    let settings;
    try {
      settings = await loadSettings();
    } catch {
      settings = DEFAULT_SETTINGS;
    }
    const psrNeeds = psrNeedsFor(settings.preset);

    const [counts, sample] = await Promise.all([source.counts(input.scope), readFlaggedFacts(source, input.scope, { psrNeeds })]);
    const { flagged = null, facts = [], read = [] } = sample || {};
    const { responses, timedOut } = flagged ? await source.firstResponses(read) : { responses: new Map(), timedOut: 0 };

    const category = (key) => ({
      key,
      label: CATEGORIES[key],
      flagged: counts[`category:${key}`],
      escalated: counts[`escalated:${key}`],
      crisis: counts[`crisis:${key}`],
    });

    const result = {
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
        // Marked as a support need by an agent (issue #39); also counted in
        // `escalated` (PR #52 review round 4, S2).
        support: counts.support,
        crisis: counts.crisis,
        flaggedShare: sharePercent(counts.flagged, counts.total),
        categories: CATEGORY_KEYS.map(category),
      },
      // Null when the flagged tickets could not be read: the page then shows
      // "—" for every figure that depends on them.
      sample: flagged ? { read: facts.length, capped: flagged.capped, cap: FLAGGED_CAP, timedOut: flagged.timedOut } : null,
      // `span`: the dates the escalated tickets read were created on (null
      // when there are none); the page sends it back for the baseline.
      response: flagged
        ? {
            ...escalatedResponseFigures(facts, responses),
            timedOut,
            budgetSeconds: DEADLINE_SECONDS,
            span: escalatedSpan(facts, input.period, input.timeZone),
          }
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
      // True when the deadline cut anything short (see ../report/source.js).
      deadlineReached: source.deadlineReached(),
      deadlineSeconds: DEADLINE_SECONDS,
    };
    return { ...result, ...(await keepDraft(req, result)) };
  };

  const getReportBaseline = async (req) => {
    const started = await begin(req);
    if (!started.ok) return started;
    const { input, source } = started;
    const payload = (req && req.payload) || {};
    // The page's draft (issue #55), when it sent one and it is this
    // viewer's and covers this project, period and time zone. Then the
    // dates to search come from the draft's own sample on the server, not
    // from the payload, so a saved report's baseline always matches it.
    const draft = await draftFor(req, input);
    const requested = draft
      ? (draft.response && draft.response.span) || {}
      : { from: payload.baselineFrom, to: payload.baselineTo };
    // The escalated sample's dates, inside the period; else the whole period.
    const searched = subPeriod(input.period, requested);
    const scope = reportScope(input.projectKey, periodJql(searched));
    // The figures, the cap, and what the deadline cut short (tickets whose
    // comments were not read, and whether the search itself stopped early).
    const baseline = await readBaselineFigures(source, scope);
    if (!baseline) return { ok: true, scope: scopeOf(input), baseline: null };
    const out = {
      ok: true,
      scope: scopeOf(input),
      baseline: {
        ...baseline.figures,
        budgetSeconds: DEADLINE_SECONDS,
        // The dates searched, and the dates the tickets read were created on.
        searched: { from: searched.from, to: searched.to },
        // True when the search used the escalated sample's dates (subPeriod
        // hands back the period itself when it did not).
        matchesSample: searched !== input.period,
        span: dateSpan(baseline.created, input.timeZone),
      },
    };
    if (draft) await keepBaseline(req, out);
    return out;
  };

  // This viewer's draft for the payload's draftId, when it covers the same
  // project, period and time zone as this call; otherwise null. Never throws.
  const draftFor = async (req, input) => {
    const accountId = req && req.context && req.context.accountId;
    const draftId = req && req.payload && req.payload.draftId;
    if (!snapshots || !accountId || !draftId) return null;
    try {
      const draft = await snapshots.loadDraft(draftId, accountId);
      return draft && sameScope(draft.scope, scopeOf(input)) ? draft : null;
    } catch (error) {
      logger.error(`CareSignal report: reading the draft failed (${errorName(error)})`);
      return null;
    }
  };

  // Attach the baseline to the page's draft (issue #55), so a saved report
  // has the same baseline row as the page. saveBaseline checks the scope
  // again and writes only once. Never throws.
  const keepBaseline = async (req, out) => {
    try {
      await snapshots.saveBaseline(req.payload.draftId, req.context.accountId, out);
    } catch (error) {
      logger.error(`CareSignal report: keeping the baseline draft failed (${errorName(error)})`);
    }
  };

  // ---------------------------------------------------------------------
  // Saved reports (issue #55). A saved report shows what the person who
  // saved it could see (including tickets with an issue security level),
  // so only that person and Jira admins can list or download it. Each call
  // checks, as the viewer, that they can browse the project (the same GET as
  // the report) and whether they are a Jira admin (the settings page's
  // ADMINISTER check), before anything is read from storage as the app.
  // ---------------------------------------------------------------------
  const snapshotCall = (name, fn) => async (req) => {
    if (!snapshots) return { ok: false, error: { code: 'unavailable' } };
    const accountId = req && req.context && req.context.accountId;
    if (!accountId) return { ok: false, error: { code: 'not-signed-in' } };
    try {
      return await fn(req, accountId);
    } catch (error) {
      if (error && error.name === 'NEEDS_AUTHENTICATION_ERR') throw error;
      logger.error(`CareSignal report: ${name} failed (${errorName(error)})`);
      return { ok: false, error: { code: 'unavailable' } };
    }
  };
  const canBrowse = async (projectKey) => {
    const source = createReportSource({ requestJira, logger, sleep, clock, deadline: clock() + REPORT_DEADLINE_MS });
    return (await source.projectFound(projectKey)) === true;
  };

  /** Payload { draftId }: freeze the report this viewer just ran. */
  const saveReport = snapshotCall('saveReport', async (req, accountId) => {
    const draftId = req && req.payload && req.payload.draftId;
    const saved = await snapshots.save(draftId, accountId);
    if (!saved.ok) return { ok: false, error: { code: saved.code } };
    logger.log(`CareSignal report: saved a report snapshot${saved.existing ? ' (already saved)' : ''}`);
    return { ok: true, snapshot: saved.snapshot };
  });

  /**
   * Payload { projectKey }: saved reports, newest first. A Jira admin gets
   * all of the project's; anyone else only the ones they saved. `visible`
   * says which ('all' or 'own'), so the page can say who sees what.
   */
  const listReports = snapshotCall('listReports', async (req, accountId) => {
    const projectKey = cleanProjectKey(req && req.payload && req.payload.projectKey);
    if (!projectKey) return { ok: false, error: { code: 'bad-project' } };
    if (!(await canBrowse(projectKey))) return { ok: false, error: { code: 'unknown-project' } };
    const admin = await isJiraAdmin(requestJira);
    const reports = await snapshots.list(projectKey, admin ? {} : { savedBy: accountId });
    return { ok: true, projectKey, visible: admin ? 'all' : 'own', reports };
  });

  /**
   * Payload { id }: one saved report's files, byte for byte, re-verified.
   * Only for the person who saved it or a Jira admin; anyone else gets
   * 'not-found', the same as for a report that does not exist.
   */
  const getSavedReport = snapshotCall('getSavedReport', async (req, accountId) => {
    const snapshot = await snapshots.get(req && req.payload && req.payload.id);
    if (!snapshot || !(await canBrowse(snapshot.projectKey))) return { ok: false, error: { code: 'not-found' } };
    if (snapshot.savedBy !== accountId && !(await isJiraAdmin(requestJira))) return { ok: false, error: { code: 'not-found' } };
    return { ok: true, snapshot };
  });

  return { getReport, getReportBaseline, saveReport, listReports, getSavedReport };
};
