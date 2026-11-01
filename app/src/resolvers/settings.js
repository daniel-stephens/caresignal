// Backend for the "CareSignal settings" admin page (jira:adminPage, issue
// #37; see ../frontend/admin.jsx).
//
// Two resolvers:
//   getSettings   the current settings, the change log, the presets and the
//                 site's priorities, for the form;
//   saveSettings  validate and store new settings, and log the change.
//
// Who may use them: Jira admins only. Jira shows admin pages only inside
// Jira settings, which only admins can open, but a resolver can be invoked by
// anyone who can load any of this app's modules, so each call checks again,
// as the signed-in user:
//   GET /rest/api/3/mypermissions?permissions=ADMINISTER
// ADMINISTER is the "Administer Jira" global permission. The endpoint needs
// only read:jira-work, which the app already has (Jira Cloud REST API v3
// OpenAPI spec, checked 1 Nov 2026). Anything other than a clear "yes"
// (no user, the user said no to access, an error) means "not an admin", and
// nothing is read or written.
//
// The site's priorities come from GET /rest/api/3/priority, as the user
// (read:jira-work). Jira marks it deprecated in favour of
// GET /rest/api/3/priority/search, but that one needs the
// manage:jira-configuration scope, and issue #37 allows only storage:app as a
// new scope. If the call fails (or is ever removed), the form still works:
// it keeps the saved priority and offers "High", and processIssue only ever
// uses a priority the ticket's own priority scheme allows (editmeta).
//
// Storage is read and written as the app through ../settings/store.js (KVS
// has no user context; the admin check above is the authorization).
//
// This module does not import @forge/api; ./index.js passes the requester in,
// so tests can use a fake Jira and a fake KVS.

import { readSettings, readAudit, saveSettings as storeSettings } from '../settings/store.js';
import { PRESETS, PRESET_KEYS, DEFAULT_TARGET_PRIORITY, cleanPriority } from '../shared/settings.js';
import { isConsentError } from './panel.js';
import { errorSummary } from '../processing/processIssue.js';
import { settingsEvent, noAudit } from '../audit/events.js';

const GET_JSON = { method: 'GET', headers: { Accept: 'application/json' } };

export const ADMIN_PERMISSION_PATH = '/rest/api/3/mypermissions?permissions=ADMINISTER';
export const PRIORITIES_PATH = '/rest/api/3/priority';

// Error codes for the admin page. The page shows its own text for each.
export const SETTINGS_ERROR = {
  NOT_ADMIN: 'not-admin',
  INVALID: 'invalid',
  CONFLICT: 'conflict',
  // The stored settings come from a newer CareSignal (PR #43 review, item 3).
  NEWER: 'newer-version',
  UNAVAILABLE: 'unavailable',
  UNEXPECTED: 'unexpected',
};

/**
 * Is the signed-in user a Jira admin? Only a clear `havePermission: true`
 * counts. The consent error is let through (Forge then shows "Allow
 * access"); any other failure is "no".
 */
export const isJiraAdmin = async (requestJira) => {
  let response;
  try {
    response = await requestJira(ADMIN_PERMISSION_PATH, GET_JSON);
  } catch (error) {
    if (isConsentError(error)) throw error;
    return false;
  }
  if (!response || !response.ok) return false;
  const body = (await response.json().catch(() => null)) || {};
  const admin = body.permissions && body.permissions.ADMINISTER;
  return Boolean(admin && admin.havePermission === true);
};

/**
 * The site's priorities as [{ id, name }] in Jira's order, or null when they
 * could not be read. Only well-formed entries are kept.
 */
export const readPriorities = async (requestJira) => {
  try {
    const response = await requestJira(PRIORITIES_PATH, GET_JSON);
    if (!response || !response.ok) return null;
    const body = await response.json();
    if (!Array.isArray(body)) return null;
    return body.map((p) => cleanPriority({ id: p && p.id, name: p && p.name })).filter(Boolean);
  } catch (error) {
    if (isConsentError(error)) throw error;
    return null;
  }
};

/** The presets for the form: [{ value, label }] in a fixed order. */
export const presetOptions = () => PRESET_KEYS.map((key) => ({ value: key, label: PRESETS[key].label }));

/**
 * Build the two resolvers.
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the USER.
 * @param {object} [deps.kvs]          The KVS client (the real one by default).
 * @param {object} [deps.logger]
 * @param {Function} [deps.now]        Returns a Date.
 * @param {Function} [deps.audit]      The audit log writer (issue #55,
 *        ../audit/log.js); never throws. Logs nothing by default.
 */
export const createSettingsResolvers = ({ requestJira, kvs, logger = console, now = () => new Date(), audit = noAudit } = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createSettingsResolvers needs requestJira');
  const storeDeps = { ...(kvs ? { kvs } : {}), logger };

  // Run one resolver body: admins only, and every failure becomes a code.
  // Logs carry only our code or an HTTP status, never a setting value.
  const adminOnly = (name, fn) => async (req) => {
    try {
      if (!(req && req.context && req.context.accountId) || !(await isJiraAdmin(requestJira))) {
        return { ok: false, error: { code: SETTINGS_ERROR.NOT_ADMIN } };
      }
      return await fn(req);
    } catch (error) {
      if (isConsentError(error)) throw error;
      logger.error(`CareSignal settings: ${name} failed: ${errorSummary(error)}`);
      const code = error && error.code === 'settings-unavailable' ? SETTINGS_ERROR.UNAVAILABLE : SETTINGS_ERROR.UNEXPECTED;
      return { ok: false, error: { code } };
    }
  };

  const getSettings = adminOnly('getSettings', async () => {
    const [current, audit, priorities] = await Promise.all([
      readSettings(storeDeps),
      readAudit(storeDeps),
      readPriorities(requestJira),
    ]);
    return {
      ok: true,
      settings: current.settings,
      revision: current.revision,
      updatedAt: current.updatedAt,
      updatedBy: current.updatedBy,
      // 'fallback' means storage could not be read: the page says so and
      // does not offer Save, so nothing is written over what is there.
      source: current.source,
      // Saved by a newer CareSignal: the page says so and does not offer
      // Save, because a save here would lose the newer settings.
      newer: current.newer === true,
      audit,
      presets: presetOptions(),
      priorities,
      defaultPriority: DEFAULT_TARGET_PRIORITY,
    };
  });

  /**
   * Payload: { settings, revision }. `revision` is the one getSettings
   * returned; a save made on top of a newer one is refused (conflict).
   */
  const saveSettings = adminOnly('saveSettings', async (req) => {
    const payload = (req && req.payload) || {};
    const input = payload.settings;

    // The target priority must be one of the site's priorities when we can
    // read them. By id when the form sent one, else by name.
    const priorities = await readPriorities(requestJira);
    const target = cleanPriority(input && input.targetPriority);
    if (priorities && target) {
      const match = priorities.find((p) => (target.id ? p.id === target.id : p.name.toLowerCase() === target.name.toLowerCase()));
      if (!match) return { ok: false, error: { code: SETTINGS_ERROR.INVALID, fields: ['targetPriority'] } };
    }

    const result = await storeSettings({
      ...storeDeps,
      input,
      revision: payload.revision,
      accountId: req.context.accountId,
      now,
    });
    if (result.newer) {
      return { ok: false, error: { code: SETTINGS_ERROR.NEWER }, settings: result.settings, revision: result.revision };
    }
    if (result.conflict) {
      return { ok: false, error: { code: SETTINGS_ERROR.CONFLICT }, settings: result.settings, revision: result.revision };
    }
    if (!result.ok) return { ok: false, error: { code: SETTINGS_ERROR.INVALID, fields: result.errors } };
    // The audit log (issue #55): the same entry the settings log got.
    if (!result.unchanged && Array.isArray(result.audit)) await audit(settingsEvent({ entry: result.audit.at(-1), revision: result.revision }));
    // Only which fields changed is logged, never values.
    logger.log(`CareSignal settings: saved revision ${result.revision}${result.unchanged ? ' (no change)' : ''}`);
    return {
      ok: true,
      unchanged: result.unchanged === true,
      settings: result.settings,
      revision: result.revision,
      updatedAt: result.updatedAt || null,
      audit: result.audit || (await readAudit(storeDeps)),
    };
  });

  return { getSettings, saveSettings };
};
