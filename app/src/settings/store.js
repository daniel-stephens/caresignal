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
// failed read falls back to FALLBACK_SETTINGS and logs a short line with no
// values: the defaults for the safety actions (priority, note, comments), but
// the AI check and the customer history OFF, because an admin may have
// turned those off for data protection (PR #43 review, item 4).

import { kvs as forgeKvs } from '@forge/kvs';
import { isStorableAccountId } from '../shared/accountId.js';
import { DEFAULT_SETTINGS, FALLBACK_SETTINGS, SETTINGS_VERSION, normaliseSettings, isRetentionYears, validateSettings, auditEntry, appendAudit, cleanAudit, changedFields } from '../shared/settings.js';

export const SETTINGS_KEY = 'caresignal-settings';
export const AUDIT_KEY = 'caresignal-settings-audit';

// A short code for a KVS error, never its message (which could echo a value).
const errorCode = (error) => (error && (error.code || error.name)) || 'error';

const unavailable = (what) => {
  const error = new Error(`Reading ${what} failed`);
  error.code = 'settings-unavailable';
  return error;
};

/**
 * Load the settings. Never throws.
 *
 * @returns {Promise<{ settings, revision, updatedAt, updatedBy, source, newer }>}
 *   source is 'stored', 'migrated', 'default' (nothing stored yet) or
 *   'fallback' (the read failed; settings are FALLBACK_SETTINGS). `newer` is
 *   true when the stored value has a higher version than this code knows (a
 *   later CareSignal wrote it, then the app was rolled back): it is read
 *   field by field, but never saved over (see saveSettings).
 */
export const readSettings = async ({ kvs = forgeKvs, logger = console } = {}) => {
  let stored;
  try {
    stored = await kvs.get(SETTINGS_KEY);
  } catch (error) {
    // Only the error name, never a value.
    logger.error(`CareSignal: reading settings failed (${errorCode(error)}); using defaults, with the AI check and customer history off`);
    return { settings: { ...FALLBACK_SETTINGS }, revision: 0, updatedAt: null, updatedBy: null, source: 'fallback', newer: false };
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
    newer: found && typeof stored.version === 'number' && stored.version > SETTINGS_VERSION,
    // How the audit log retention (issue #55) was read: 'none' (nothing
    // stored), 'absent' (stored before #55, so the default applies),
    // 'valid', or 'invalid' (a value this version does not accept, which
    // `settings` replaced with the default). The retention purge deletes
    // only for 'none', 'absent' and 'valid'.
    retention: !found
      ? 'none'
      : !Object.hasOwn(stored, 'auditRetentionYears')
        ? 'absent'
        : isRetentionYears(stored.auditRetentionYears)
          ? 'valid'
          : 'invalid',
  };
};

/** Just the settings (FALLBACK_SETTINGS when the read fails). Never throws. */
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

/**
 * The audit log (newest last), for display. Never throws; [] on failure.
 * The save path uses readAuditStrict instead.
 */
export const readAudit = async ({ kvs = forgeKvs, logger = console } = {}) => {
  try {
    return cleanAudit(await kvs.get(AUDIT_KEY));
  } catch (error) {
    logger.error(`CareSignal: reading the settings log failed (${errorCode(error)})`);
    return [];
  }
};

/**
 * The audit log for a save: throws `settings-unavailable` when it cannot be
 * read. A save writes the whole log back, so reading it as [] after a failed
 * read would wipe it (PR #43 review, item 2).
 */
export const readAuditStrict = async ({ kvs = forgeKvs, logger = console } = {}) => {
  try {
    return cleanAudit(await kvs.get(AUDIT_KEY));
  } catch (error) {
    logger.error(`CareSignal: reading the settings log failed (${errorCode(error)}); not saving`);
    throw unavailable('the settings log');
  }
};

/**
 * Save new settings and log the change. The caller must already have checked
 * that the user is a Jira admin.
 *
 * Concurrency: `revision` is the revision the admin loaded, and must be a
 * whole number (0 when nothing was stored). If someone else saved since,
 * nothing is written and { conflict: true } comes back, so one admin never
 * silently overwrites another. KVS has no compare-and-set on a plain key, so
 * two saves in the same instant can still both pass this check; the last one
 * wins, and both are in the log.
 *
 * Versions: a stored value from a newer CareSignal (version above
 * SETTINGS_VERSION) is never saved over, because this version would drop
 * the fields it does not know and write its own version over it
 * ({ newer: true }, PR #43 review item 3).
 *
 * Reads: both keys are read strictly. If either cannot be read, nothing is
 * written and `settings-unavailable` is thrown.
 *
 * @returns {Promise<{ ok: true, unchanged?: true, ... } | { ok: false, errors } | { ok: false, conflict: true, ... } | { ok: false, newer: true, version }>}
 */
export const saveSettings = async ({ kvs = forgeKvs, logger = console, input, revision, accountId, now = () => new Date() }) => {
  const valid = validateSettings(input);
  if (!valid.ok) return { ok: false, errors: valid.errors };

  // A revision that is not a whole number (true, null, '', '1') is refused
  // outright, never coerced (PR #43 review, item 8).
  if (!Number.isInteger(revision) || revision < 0) return { ok: false, errors: ['revision'] };

  const current = await readSettings({ kvs, logger });
  // Could not read what is there: do not write blind.
  if (current.source === 'fallback') throw unavailable('settings');
  if (current.newer) {
    logger.warn('CareSignal: settings were saved by a newer version; not saving over them');
    return { ok: false, newer: true, settings: current.settings, revision: current.revision };
  }
  if (revision !== current.revision) {
    return { ok: false, conflict: true, settings: current.settings, revision: current.revision };
  }
  if (changedFields(current.settings, valid.settings).length === 0) {
    return { ok: true, unchanged: true, settings: current.settings, revision: current.revision };
  }

  const at = now().toISOString();
  const next = { ...valid.settings, revision: current.revision + 1, updatedAt: at, updatedBy: isStorableAccountId(accountId) ? accountId : null };
  const log = appendAudit(await readAuditStrict({ kvs, logger }), auditEntry({ before: current.settings, after: valid.settings, accountId, at }));
  await kvs.transact().set(SETTINGS_KEY, next).set(AUDIT_KEY, log).execute();
  return { ok: true, settings: valid.settings, revision: next.revision, updatedAt: at, updatedBy: next.updatedBy, audit: log };
};
