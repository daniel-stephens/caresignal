// Backend for the "Get started" section of the CareSignal settings page
// (jira:adminPage, issue #56; see ../frontend/admin.jsx).
//
// Five resolvers, all for Jira admins only (the same ADMINISTER check as
// the settings resolvers, ./settings.js, made as the signed-in user):
//   getGetStarted   health checks, the service projects for the project
//                   picker, and the state of "Check recent tickets";
//   getBackfill     only that state, for polling while a run is going;
//   startBackfill   start "Check recent tickets" for one project;
//   stopBackfill    stop a run (the worker stops after its current ticket);
//   resumeBackfill  carry on with a stopped, failed or stalled run.
//
// Health checks show pass/fail, counts and times only, never ticket keys,
// text or names:
//   - Forge LLM: `list()` from @forge/llm (the active models; no prompt is
//     sent, so no ticket text and no token cost). "Off" when an admin turned
//     the AI check off, or the CARESIGNAL_LLM variable did.
//   - Search index: a JQL search with the `caresignalFlagged` alias. Jira
//     answers 400 for an alias it does not know, so 200 means the
//     `caresignal` property is indexed. Gives the number of checked tickets.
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
import { settingsOf, DEFAULT_SETTINGS, FALLBACK_SETTINGS } from '../shared/settings.js';
import { llmEnabled } from '../trigger.js';
import { CHECKED_JQL, PRIORITY_CARE_JQL, HEALTH, BACKFILL_STATUS, BACKFILL_REASON } from '../shared/getStarted.js';
import { BACKFILL_KEY, newRunState, publicRunState, isStale, stepEvent, windowStart, jqlDate } from '../backfill/run.js';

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
 * @param {object} deps.kvs             get/set like @forge/kvs.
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
    await kvs.set(BACKFILL_KEY, failed);
    return { ok: false, error: { code: GET_STARTED_ERROR.QUEUE }, backfill: publicRunState(failed, now()) };
  };

  const getGetStarted = adminOnly('getGetStarted', async () => {
    let settings;
    try {
      settings = await loadSettings();
    } catch {
      settings = FALLBACK_SETTINGS;
    }
    const [llm, index, lastChecked, projects, state] = await Promise.all([
      checkLlm({ env, settings, loadClient: loadLlmClient }),
      checkIndex(requestJira),
      checkLastChecked(requestJira),
      readServiceProjects(requestJira),
      readState().catch(() => undefined),
    ]);
    return {
      ok: true,
      health: { llm, index, lastChecked },
      projects,
      // undefined: the state could not be read (the page says so).
      backfill: state === undefined ? undefined : publicRunState(state, now()),
      backfillUnavailable: state === undefined,
      queueJql: PRIORITY_CARE_JQL,
    };
  });

  // Just the run's progress, for the page to poll while a run is going
  // (no health checks, so polling costs one KVS read and one admin check).
  const getBackfill = adminOnly('getBackfill', async () => {
    const state = await readState();
    return { ok: true, backfill: publicRunState(state, now()) };
  });

  /** Payload: { projectKey }. */
  const startBackfill = adminOnly('startBackfill', async (req) => {
    const projectKey = cleanProjectKey(req && req.payload && req.payload.projectKey);
    if (!projectKey) throw coded(GET_STARTED_ERROR.BAD_PROJECT);

    // As the admin: the project must exist, be visible and be a service project.
    const response = await requestJira(projectPath(projectKey), GET_JSON);
    if (!response || !response.ok) {
      if (response && (response.status === 404 || response.status === 403)) throw coded(GET_STARTED_ERROR.PROJECT_NOT_FOUND);
      throw Object.assign(new Error(`Reading project failed with HTTP ${response && response.status}`), { status: response && response.status });
    }
    const project = (await response.json().catch(() => null)) || {};
    if (project.projectTypeKey !== 'service_desk') throw coded(GET_STARTED_ERROR.NOT_SERVICE_DESK);

    const current = await readState();
    const at = now();
    if (current && current.status === BACKFILL_STATUS.RUNNING && !isStale(current, at)) {
      return { ok: false, error: { code: GET_STARTED_ERROR.ALREADY_RUNNING }, backfill: publicRunState(current, at) };
    }

    // How many tickets in the window have no result yet (Jira's
    // approximate counts, as the admin). Only for the progress bar; a
    // failed count leaves it out.
    const estimate = await estimateUnchecked(requestJira, projectKey, windowStart(at));

    const state = newRunState({ runId: newRunId(), projectKey, accountId: req.context.accountId, now: at, estimate });
    await kvs.set(BACKFILL_KEY, state);
    if (!(await push(state.runId, state.step))) return markQueueFailed(state);
    logger.log('CareSignal get started: backfill started');
    return { ok: true, backfill: publicRunState(state, at) };
  });

  const stopBackfill = adminOnly('stopBackfill', async () => {
    const current = await readState();
    const at = now();
    if (!current || current.status !== BACKFILL_STATUS.RUNNING) {
      return { ok: false, error: { code: GET_STARTED_ERROR.NOTHING_TO_STOP }, backfill: publicRunState(current, at) };
    }
    // The worker reads the state before every ticket and after every
    // ticket, so it stops after the ticket it is on.
    const stopped = { ...current, status: BACKFILL_STATUS.STOPPED, reason: BACKFILL_REASON.STOPPED, updatedAt: at.toISOString() };
    await kvs.set(BACKFILL_KEY, stopped);
    return { ok: true, backfill: publicRunState(stopped, at) };
  });

  const resumeBackfill = adminOnly('resumeBackfill', async () => {
    const current = await readState();
    const at = now();
    const resumable =
      current &&
      typeof current.runId === 'string' &&
      (current.status === BACKFILL_STATUS.STOPPED || current.status === BACKFILL_STATUS.FAILED || isStale(current, at));
    if (!resumable) {
      return { ok: false, error: { code: GET_STARTED_ERROR.NOTHING_TO_RESUME }, backfill: publicRunState(current, at) };
    }
    // A new step number: any event still on its way for the old step is
    // ignored by the worker, so two steps never run side by side.
    const step = (Number.isInteger(current.step) ? current.step : 0) + 1;
    const resumed = { ...current, status: BACKFILL_STATUS.RUNNING, reason: null, step, finishedAt: null, updatedAt: at.toISOString() };
    await kvs.set(BACKFILL_KEY, resumed);
    if (!(await push(resumed.runId, step))) return markQueueFailed(resumed);
    return { ok: true, backfill: publicRunState(resumed, at) };
  });

  return { getGetStarted, getBackfill, startBackfill, stopBackfill, resumeBackfill };
};

/**
 * Tickets in the project created since `since` that have no CareSignal
 * result yet: two approximate counts (all, and checked). Null when either
 * count fails. Never throws, except the consent error.
 */
export const estimateUnchecked = async (requestJira, projectKey, since) => {
  const scope = `project = ${jqlString(projectKey)} AND created >= "${jqlDate(since)}"`;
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
