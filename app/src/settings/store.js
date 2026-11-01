// Reading and writing CareSignal settings in Forge storage (issue #37).
//
// Storage: the Forge Key-Value Store, through the `@forge/kvs` package (the
// current KVS client; the older `storage` export of @forge/api is "legacy"
// and gets no feature updates since 17 March 2025, per the Forge docs,
// checked 1 Nov 2026). It needs the `storage:app` scope (manifest.yml).
// KVS is Forge-hosted storage, so the app stays eligible for Runs on
// Atlassian (it uses only Atlassian-hosted compute and storage, and the data
// follows the site's data residency).
//
// Two keys, both small:
//   SETTINGS_KEY  { ...settings, revision, updatedAt, updatedBy }
//   AUDIT_KEY     the last MAX_AUDIT changes [{ at, by, fields, changes }]
// A save writes both in one KVS transaction (kvs.transact()), so the log can
// never miss a change that was stored, or list one that was not.
//
// KVS limits (Forge docs "KVS and Custom Entity Store limits"): keys up to
// 500 characters matching /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/, values up to
// 240 KiB. Ours are a few hundred bytes.
//
// Who can write: only the saveSettings resolver, after it has checked that
// the user is a Jira admin (../resolvers/settings.js). KVS has no client-side
// API, so the browser can never write here directly. Everything is read as
// the app, because the settings belong to the installation, not to a user.
//
// Reading: every reader (the triggers, the panel) loads the settings ONCE per
// invocation and passes that copy down (see `once`). There is no cache that
// outlives the invocation, so a change takes effect on the next event. A
// failed read falls back to DEFAULT_SETTINGS (today's behaviour) and logs a
// short line with no values.

import { kvs as forgeKvs } from '@forge/kvs';
import { DEFAULT_SETTINGS, normaliseSettings, validateSettings, auditEntry, appendAudit, cleanAudit, changedFields } from '../shared/settings.js';

export const SETTINGS_KEY = 'caresignal-settings';
export const AUDIT_KEY = 'caresignal-settings-audit';

/**
 * Load the settings. Never throws.
 *
 * @returns {Promise<{ settings, revision, updatedAt, updatedBy, source }>}
 *   source is 'stored', 'migrated', 'default' (nothing stored yet) or
 *   'fallback' (the read failed).
 */
export const readSettings = async ({ kvs = forgeKvs, logger = console } = {}) => {
  let stored;
  try {
    stored = await kvs.get(SETTINGS_KEY);
  } catch (error) {
    // Only the error name, never a value.
    logger.error(`CareSignal: reading settings failed (${(error && (error.code || error.name)) || 'error'}); using defaults`);
    return { settings: { ...DEFAULT_SETTINGS }, revision: 0, updatedAt: null, updatedBy: null, source: 'fallback' };
  }
  const { settings, stored: found, migratedFrom } = normaliseSettings(stored);
  if (migratedFrom !== undefined) {
    logger.warn(`CareSignal: settings version ${JSON.stringify(migratedFrom)} read as version ${settings.version}`);
  }
  return {
    settings,
    revision: found && Number.isInteger(stored.revision) && stored.revision > 0 ? stored.revision : 0,
    updatedAt: found && typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
    updatedBy: found && typeof stored.updatedBy === 'string' ? stored.updatedBy : null,
    source: !found ? 'default' : migratedFrom !== undefined ? 'migrated' : 'stored',
  };
};

/** Just the settings (DEFAULT_SETTINGS when the read fails). Never throws. */
export const loadSettings = async (deps = {}) => (await readSettings(deps)).settings;

/**
 * Wrap a loader so it runs at most once: the "once per invocation" cache.
 * Create one per invocation (per event, per resolver call), never at module
 * level, or a warm Forge container would keep an old copy.
 */
export const once = (load) => {
  let pending = null;
  return () => {
    if (!pending) pending = Promise.resolve().then(load);
    return pending;
  };
};

/** The audit log (newest last). Never throws; [] on failure. */
export const readAudit = async ({ kvs = forgeKvs, logger = console } = {}) => {
  try {
    return cleanAudit(await kvs.get(AUDIT_KEY));
  } catch (error) {
    logger.error(`CareSignal: reading the settings log failed (${(error && (error.code || error.name)) || 'error'})`);
    return [];
  }
};

/**
 * Save new settings and log the change. The caller must already have checked
 * that the user is a Jira admin.
 *
 * Concurrency: `revision` is the revision the admin loaded. If someone else
 * saved since, nothing is written and { conflict: true } comes back, so one
 * admin never silently overwrites another. KVS has no compare-and-set on a
 * plain key, so two saves in the same instant can still both pass this
 * check; the last one wins, and both are in the log.
 *
 * @returns {Promise<{ ok: true, unchanged?: true, ... } | { ok: false, errors } | { ok: false, conflict: true, ... }>}
 */
export const saveSettings = async ({ kvs = forgeKvs, logger = console, input, revision, accountId, now = () => new Date() }) => {
  const valid = validateSettings(input);
  if (!valid.ok) return { ok: false, errors: valid.errors };

  const current = await readSettings({ kvs, logger });
  if (current.source === 'fallback') {
    // Could not read what is there: do not write blind.
    const error = new Error('Reading settings failed');
    error.code = 'settings-unavailable';
    throw error;
  }
  if (Number(revision) !== current.revision) {
    return { ok: false, conflict: true, settings: current.settings, revision: current.revision };
  }
  if (changedFields(current.settings, valid.settings).length === 0) {
    return { ok: true, unchanged: true, settings: current.settings, revision: current.revision };
  }

  const at = now().toISOString();
  const next = { ...valid.settings, revision: current.revision + 1, updatedAt: at, updatedBy: accountId || null };
  const log = appendAudit(await readAudit({ kvs, logger }), auditEntry({ before: current.settings, after: valid.settings, accountId, at }));
  await kvs.transact().set(SETTINGS_KEY, next).set(AUDIT_KEY, log).execute();
  return { ok: true, settings: valid.settings, revision: next.revision, updatedAt: at, updatedBy: next.updatedBy, audit: log };
};
