// Backend for the "Get started" section of the CareSignal settings page
// (jira:adminPage, issue #56; see ../frontend/admin.jsx).
//
// Six resolvers, all for Jira admins only (the same ADMINISTER check as
// the settings resolvers, ./settings.js, made as the signed-in user):
//   getGetStarted   health checks, the service projects for the project
//                   picker, and the state of "Check recent tickets";
//   getBackfill     only that state, for polling while a run is going;
//   previewBackfill read only: what a run would do, for the confirmation
//                   the page shows before it starts (PR #63 review, item 2);
//   startBackfill   start "Check recent tickets" for one project;
//   stopBackfill    stop a run (the worker stops after its current ticket);
//   resumeBackfill  carry on with a stopped, failed or stalled run.
//
// Health checks show pass/fail, counts and times only, never ticket keys,
// text or names:
//   - Forge LLM: `list()` from @forge/llm (the active models; no prompt is
//     sent, so no ticket text and no token cost). "Off" when an admin turned
//     the AI check off, or the CARESIGNAL_LLM variable did.
//   - Search fields: a JQL count with the `caresignalFlagged` alias. Jira
//     answers 400 for an alias it does not know, so 200 means Jira knows
//     the CareSignal search fields. It does not prove that every older
//     property is indexed, so the page claims no more than that. Gives the
//     number of checked tickets Jira finds.
//   - Last checked: the newest ticket CareSignal has checked, and when
//     (its `detectedAt`). Only the time is returned.
// The Jira calls run as the signed-in admin (`asUser()`, read:jira-work), so
// the counts cover the projects they can browse.
//
// "Check recent tickets" itself runs on a Forge queue; see ../backfill/run.js.
// Starting a run reads the project as the admin (it must exist, be visible
// to them and be a service project), writes the run's state to Forge storage
// and pushes the first event. Nothing here checks a ticket.
//
// This module does not import @forge/api, @forge/kvs, @forge/events or
// @forge/llm; ./index.js passes them in, so tests use fakes.

import { randomUUID } from 'node:crypto';
import { isJiraAdmin } from './settings.js';
import { isConsentError } from './panel.js';
import { SEARCH_PATH, jqlString } from './history.js';
import { COUNT_PATH, countFrom } from './dashboard.js';
import { cleanProjectKey } from '../shared/dashboard.js';
import { errorSummary, PROPERTY_KEY } from '../processing/processIssue.js';
import { settingsOf, effectiveLlm, DEFAULT_SETTINGS, FALLBACK_SETTINGS } from '../shared/settings.js';
import { llmEnabled } from '../trigger.js';
import { CHECKED_JQL, PRIORITY_CARE_JQL, HEALTH, BACKFILL_STATUS, BACKFILL_REASON, BACKFILL_CAP, BACKFILL_DAYS } from '../shared/getStarted.js';
import {
  BACKFILL_KEY,
  newRunState,
  storedRunState,
  publicRunState,
  isStale,
  stepEvent,
  windowStart,
  backfillScope,
  readTimeZone,
  stopKey,
} from '../backfill/run.js';

const GET_JSON = { method: 'GET', headers: { Accept: 'application/json' } };
const POST_JSON = (body) => ({
  method: 'POST',
  headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

// Service projects for the picker, by name. 50 is the most Jira returns per
// page; an admin with more can type the key (the page offers a text field
// when the list is full or could not be read).
export const PROJECTS_PATH = '/rest/api/3/project/search?typeKey=service_desk&orderBy=name&maxResults=50';
export const projectPath = (key) => `/rest/api/3/project/${encodeURIComponent(key)}`;

// How long the LLM check waits for list().
export const LLM_CHECK_TIMEOUT_MS = 5000;

// Error codes for the page. It shows its own text for each.
export const GET_STARTED_ERROR = {
  NOT_ADMIN: 'not-admin',
  BAD_PROJECT: 'bad-project',
  PROJECT_NOT_FOUND: 'project-not-found',
  NOT_SERVICE_DESK: 'not-service-desk',
  ALREADY_RUNNING: 'already-running',
  NOTHING_TO_STOP: 'nothing-to-stop',
  NOTHING_TO_RESUME: 'nothing-to-resume',
  QUEUE: 'queue',
  UNAVAILABLE: 'unavailable',
  UNEXPECTED: 'unexpected',
};

// Reject when `promise` takes longer than `ms`. The timer never keeps the
// function alive.
const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'timeout' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/**
 * Is the Forge LLM there? Never throws.
 *
 * @returns {Promise<{ status, code?, models? }>} OFF with code 'variable' or
 *   'setting'; PASS with the number of active models; FAIL with a code.
 */
export const checkLlm = async ({ env = process.env, settings, loadClient, timeoutMs = LLM_CHECK_TIMEOUT_MS } = {}) => {
  if (!llmEnabled(env)) return { status: HEALTH.OFF, code: 'variable' };
  if (!settingsOf(settings).aiCheck) return { status: HEALTH.OFF, code: 'setting' };
  try {
    const client = await loadClient();
    const list = await withTimeout(Promise.resolve().then(() => client.list()), timeoutMs);
    const active = (Array.isArray(list && list.models) ? list.models : []).filter((m) => m && m.status === 'active').length;
    return active > 0 ? { status: HEALTH.PASS, models: active } : { status: HEALTH.FAIL, code: 'no-models' };
  } catch (error) {
    return { status: HEALTH.FAIL, code: error && error.code === 'timeout' ? 'timeout' : 'unavailable' };
  }
};

/**
 * Is the `caresignal` property indexed? A count with the alias: 200 is a
 * pass (with the count of checked tickets), 400 means Jira does not know
 * the alias. Anything else: the check could not run.
 */
export const checkIndex = async (requestJira) => {
  try {
    const response = await requestJira(COUNT_PATH, POST_JSON({ jql: CHECKED_JQL }));
    if (response && response.ok) {
      const count = countFrom(await response.json().catch(() => null));
      return { status: HEALTH.PASS, ...(count === null ? {} : { count }) };
    }
    if (response && response.status === 400) return { status: HEALTH.FAIL, code: 'not-indexed' };
    return { status: HEALTH.UNKNOWN, ...(response && response.status ? { httpStatus: response.status } : {}) };
  } catch (error) {
    if (isConsentError(error)) throw error;
    return { status: HEALTH.UNKNOWN };
  }
};

const isoOrNull = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null);

/**
 * When did CareSignal last check a ticket? The newest checked ticket (by
 * created date) and its `detectedAt`. Only the time is returned, never the
 * ticket's key. NONE when no ticket has been checked yet.
 */
export const checkLastChecked = async (requestJira) => {
  try {
    const response = await requestJira(
      SEARCH_PATH,
      POST_JSON({ jql: `${CHECKED_JQL} ORDER BY created DESC`, fields: ['created'], properties: [PROPERTY_KEY], maxResults: 1 })
    );
    if (!response || !response.ok) return { status: HEALTH.UNKNOWN };
    const body = (await response.json().catch(() => null)) || {};
    const issue = Array.isArray(body.issues) ? body.issues[0] : null;
    if (!issue) return { status: HEALTH.NONE };
    const property = issue.properties && issue.properties[PROPERTY_KEY];
    const at = isoOrNull(property && property.detectedAt) || isoOrNull(issue.fields && issue.fields.created);
    return at ? { status: HEALTH.PASS, at } : { status: HEALTH.UNKNOWN };
  } catch (error) {
    if (isConsentError(error)) throw error;
    return { status: HEALTH.UNKNOWN };
  }
};

/** Service projects for the picker: [{ key, name }], or null if unreadable. */
export const readServiceProjects = async (requestJira) => {
  try {
    const response = await requestJira(PROJECTS_PATH, GET_JSON);
    if (!response || !response.ok) return null;
    const body = (await response.json().catch(() => null)) || {};
    const values = Array.isArray(body.values) ? body.values : null;
    if (!values) return null;
    return values
      .map((p) => ({ key: cleanProjectKey(p && p.key), name: p && typeof p.name === 'string' ? p.name : null }))
      .filter((p) => p.key)
      .map((p) => ({ key: p.key, name: p.name || p.key }));
  } catch (error) {
    if (isConsentError(error)) throw error;
    return null;
  }
};

// A coded error that the resolver wrapper turns into { ok: false, error }.
const coded = (code) => Object.assign(new Error(code), { getStartedCode: code });

/**
 * Build the five resolvers.
 *
 * @param {object} deps
 * @param {Function} deps.requestJira   (path, init) => Response, as the USER.
 * @param {Function} [deps.appRequestJira]  The same, AS THE APP: only to read
 *        the app user's time zone (/rest/api/3/myself), which the worker's
 *        JQL dates are read in.
 * @param {object} deps.kvs            get/set like @forge/kvs.
 * @param {Function} deps.queue         () => { push(events) }, the backfill queue.
 * @param {Function} deps.loadSettings  The CareSignal settings.
 * @param {Function} [deps.loadLlmClient]  () => @forge/llm (lazy).
 * @param {object} [deps.env]
 * @param {Function} [deps.now]
 * @param {Function} [deps.newRunId]
 * @param {object} [deps.logger]
 */
export const createGetStartedResolvers = ({
  requestJira,
  appRequestJira = null,
  kvs,
  queue,
  loadSettings = async () => DEFAULT_SETTINGS,
  loadLlmClient = () => import('@forge/llm'),
  env = process.env,
  now = () => new Date(),
  newRunId = randomUUID,
  logger = console,
} = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createGetStartedResolvers needs requestJira');
  if (!kvs || typeof queue !== 'function') throw new TypeError('createGetStartedResolvers needs kvs and queue');

  // Admins only, and every failure becomes a code. Logs carry only our code
  // or an HTTP status.
  const adminOnly = (name, fn) => async (req) => {
    try {
      if (!(req && req.context && req.context.accountId) || !(await isJiraAdmin(requestJira))) {
        return { ok: false, error: { code: GET_STARTED_ERROR.NOT_ADMIN } };
      }
      return await fn(req);
    } catch (error) {
      if (isConsentError(error)) throw error;
      if (error && error.getStartedCode) return { ok: false, error: { code: error.getStartedCode } };
      logger.error(`CareSignal get started: ${name} failed: ${errorSummary(error)}`);
      return { ok: false, error: { code: GET_STARTED_ERROR.UNEXPECTED } };
    }
  };

  const readState = async () => {
    try {
      return (await kvs.get(BACKFILL_KEY)) || null;
    } catch {
      logger.error('CareSignal get started: reading the backfill state failed');
      throw coded(GET_STARTED_ERROR.UNAVAILABLE);
    }
  };

  // Was Stop pressed for this run? Only stopBackfill writes the stop key.
  const readStop = async (state) => {
    if (!state || typeof state.runId !== 'string') return false;
    try {
      return Boolean(await kvs.get(stopKey(state.runId)));
    } catch {
      logger.error('CareSignal get started: reading the stop request failed');
      throw coded(GET_STARTED_ERROR.UNAVAILABLE);
    }
  };

  // What the page sees of a run: a running run whose stop key is there
  // shows as stopping until the worker saves it as stopped.
  const view = async (state, at) => publicRunState(state, at, { stopRequested: await readStop(state) });

  const push = async (runId, step) => {
    try {
      await queue().push(stepEvent(runId, step));
      return true;
    } catch (error) {
      logger.error(`CareSignal get started: queueing the backfill failed: ${errorSummary(error)}`);
      return false;
    }
  };

  // After a failed push: mark the run failed, so the page offers Resume.
  const markQueueFailed = async (state) => {
    const failed = { ...state, status: BACKFILL_STATUS.FAILED, reason: BACKFILL_REASON.QUEUE, updatedAt: now().toISOString() };
    await kvs.set(BACKFILL_KEY, storedRunState(failed));
    return { ok: false, error: { code: GET_STARTED_ERROR.QUEUE }, backfill: publicRunState(failed, now()) };
  };

  const settingsOrFallback = async () => {
    try {
      return await loadSettings();
    } catch {
      return FALLBACK_SETTINGS;
    }
  };

  // The app user's time zone (the worker searches as the app), or null:
  // then the window is 29 days in UTC (see windowStart).
  //
  // Neither time zone read passes on a NEEDS_AUTHENTICATION_ERR. GET
  // /rest/api/3/myself needs read:jira-user, which the manifest does not ask
  // for, so "Allow access" can never fix it: passing it on showed "Allow
  // access" again after every Accept (seen live on caresignal-dev, 2 Nov
  // 2026). Each read falls back to null (UTC) instead. A real missing consent
  // is still passed on, by isJiraAdmin before either read runs.
  const appTimeZone = () => (appRequestJira ? readTimeZone(appRequestJira) : Promise.resolve(null));

  // As the admin: the project must exist, be visible and be a service
  // project. Resolves to { projectKey, projectName }.
  const readProject = async (req) => {
    const projectKey = cleanProjectKey(req && req.payload && req.payload.projectKey);
    if (!projectKey) throw coded(GET_STARTED_ERROR.BAD_PROJECT);
    const response = await requestJira(projectPath(projectKey), GET_JSON);
    if (!response || !response.ok) {
      if (response && (response.status === 404 || response.status === 403)) throw coded(GET_STARTED_ERROR.PROJECT_NOT_FOUND);
      throw Object.assign(new Error(`Reading project failed with HTTP ${response && response.status}`), { status: response && response.status });
    }
    const project = (await response.json().catch(() => null)) || {};
    if (project.projectTypeKey !== 'service_desk') throw coded(GET_STARTED_ERROR.NOT_SERVICE_DESK);
    return { projectKey, projectName: typeof project.name === 'string' && project.name ? project.name : projectKey };
  };

  // A run that is going (or stopping) and has reported recently.
  const isBusy = (state, at) => Boolean(state) && state.status === BACKFILL_STATUS.RUNNING && !isStale(state, at);

  // The window and the estimate for a run that starts at `at`. The estimate
  // runs as the admin, so its JQL date is in the admin's own time zone.
  const plan = async (projectKey, at) => {
    const [appZone, userZone] = await Promise.all([appTimeZone(), readTimeZone(requestJira)]);
    const since = windowStart(at, appZone);
    const estimate = await estimateUnchecked(requestJira, projectKey, since, userZone);
    return { appZone, since, estimate };
  };

  const getGetStarted = adminOnly('getGetStarted', async () => {
    const settings = await settingsOrFallback();
    const at = now();
    const [llm, index, lastChecked, projects, backfill] = await Promise.all([
      checkLlm({ env, settings, loadClient: loadLlmClient }),
      checkIndex(requestJira),
      checkLastChecked(requestJira),
      readServiceProjects(requestJira),
      readState()
        .then((state) => view(state, at))
        .catch(() => undefined),
    ]);
    return {
      ok: true,
      health: { llm, index, lastChecked },
      projects,
      // undefined: the state could not be read (the page says so).
      backfill,
      backfillUnavailable: backfill === undefined,
      queueJql: PRIORITY_CARE_JQL,
    };
  });

  // Just the run's progress, for the page to poll while a run is going
  // (no health checks, so polling costs a few KVS reads and one admin check).
  const getBackfill = adminOnly('getBackfill', async () => {
    const state = await readState();
    return { ok: true, backfill: await view(state, now()) };
  });

  /**
   * Payload: { projectKey }. Read only: what a run would do, for the page's
   * confirmation before it starts (PR #63 review, item 2). The estimate is
   * computed here, before anything is changed.
   */
  const previewBackfill = adminOnly('previewBackfill', async (req) => {
    const { projectKey, projectName } = await readProject(req);
    const current = await readState();
    const at = now();
    if (isBusy(current, at)) {
      return { ok: false, error: { code: GET_STARTED_ERROR.ALREADY_RUNNING }, backfill: await view(current, at) };
    }
    const [settings, { since, estimate }] = await Promise.all([settingsOrFallback(), plan(projectKey, at)]);
    const s = settingsOf(settings);
    const days = Math.round((at.getTime() - since.getTime()) / (24 * 60 * 60 * 1000));
    return {
      ok: true,
      preview: {
        projectKey,
        projectName,
        estimate,
        atMost: estimate === null ? BACKFILL_CAP : Math.min(estimate, BACKFILL_CAP),
        cap: BACKFILL_CAP,
        days: days || BACKFILL_DAYS,
        raisePriority: s.raisePriority === true,
        targetPriority: s.targetPriority && typeof s.targetPriority.name === 'string' ? s.targetPriority.name : null,
        addNote: s.addNote === true,
        aiCheck: effectiveLlm(llmEnabled(env), s),
      },
    };
  });

  /** Payload: { projectKey }. */
  const startBackfill = adminOnly('startBackfill', async (req) => {
    const { projectKey } = await readProject(req);

    const current = await readState();
    const at = now();
    if (isBusy(current, at)) {
      return { ok: false, error: { code: GET_STARTED_ERROR.ALREADY_RUNNING }, backfill: await view(current, at) };
    }

    // How many tickets in the window have no result yet (Jira's
    // approximate counts, as the admin). Only for the progress bar; a
    // failed count leaves it out.
    const { appZone, estimate } = await plan(projectKey, at);

    const state = newRunState({ runId: newRunId(), projectKey, accountId: req.context.accountId, now: at, estimate, timeZone: appZone });
    await kvs.set(BACKFILL_KEY, storedRunState(state));
    if (!(await push(state.runId, state.step))) return markQueueFailed(state);
    logger.log('CareSignal get started: backfill started');
    return { ok: true, backfill: publicRunState(state, at) };
  });

  // Stop writes ONLY the run's stop key, never the run's state: the worker
  // is the only writer of a running run's state, so Stop cannot be undone
  // by a worker save, and the worker's counts are never overwritten (PR #63
  // review, item 3). The worker reads the key before every ticket and saves
  // the run as stopped; until then the page shows "stopping".
  const stopBackfill = adminOnly('stopBackfill', async () => {
    const current = await readState();
    const at = now();
    if (!current || current.status !== BACKFILL_STATUS.RUNNING || typeof current.runId !== 'string') {
      return { ok: false, error: { code: GET_STARTED_ERROR.NOTHING_TO_STOP }, backfill: await view(current, at) };
    }
    if (!(await readStop(current))) {
      await kvs.set(stopKey(current.runId), { at: at.toISOString() });
    }
    return { ok: true, backfill: publicRunState(current, at, { stopRequested: true }) };
  });

  const resumeBackfill = adminOnly('resumeBackfill', async () => {
    const current = await readState();
    const at = now();
    // A run that is still stopping (the worker has not saved it as stopped)
    // is not resumable yet, unless it has stalled.
    const resumable =
      current &&
      typeof current.runId === 'string' &&
      (current.status === BACKFILL_STATUS.STOPPED || current.status === BACKFILL_STATUS.FAILED || isStale(current, at));
    if (!resumable) {
      return { ok: false, error: { code: GET_STARTED_ERROR.NOTHING_TO_RESUME }, backfill: await view(current, at) };
    }
    // A new run id and step: the old run's stop key no longer applies, and
    // any event still on its way for the old run is ignored by the worker,
    // so two steps never run side by side. The place (cursor, counts) is
    // kept.
    const step = (Number.isInteger(current.step) ? current.step : 0) + 1;
    const resumed = {
      ...current,
      runId: newRunId(),
      status: BACKFILL_STATUS.RUNNING,
      reason: null,
      step,
      finishedAt: null,
      updatedAt: at.toISOString(),
    };
    await kvs.set(BACKFILL_KEY, storedRunState(resumed));
    if (!(await push(resumed.runId, step))) return markQueueFailed(resumed);
    return { ok: true, backfill: publicRunState(resumed, at) };
  });

  return { getGetStarted, getBackfill, previewBackfill, startBackfill, stopBackfill, resumeBackfill };
};

/**
 * Unresolved tickets in the project created since `since` that have no
 * CareSignal result yet: two approximate counts (all, and checked), over
 * the same clause as the run's search (backfillScope). `timeZone` is the
 * searching user's zone, for the JQL date. Null when either count fails.
 * Never throws, except the consent error.
 */
export const estimateUnchecked = async (requestJira, projectKey, since, timeZone = null) => {
  const scope = backfillScope(projectKey, since, timeZone);
  if (!scope) return null;
  const countOf = async (jql) => {
    try {
      const response = await requestJira(COUNT_PATH, POST_JSON({ jql }));
      if (!response || !response.ok) return null;
      return countFrom(await response.json().catch(() => null));
    } catch (error) {
      if (isConsentError(error)) throw error;
      return null;
    }
  };
  const [all, checked] = await Promise.all([countOf(scope), countOf(`${scope} AND ${CHECKED_JQL}`)]);
  if (all === null || checked === null) return null;
  return Math.max(0, all - checked);
};
