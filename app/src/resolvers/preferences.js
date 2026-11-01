// Resolvers for "My support preferences" (issue #38).
//
// Two sets, on two different Forge functions (see manifest.yml):
//
//   1. The customer's own preferences, for the portal modules
//      (jiraServiceManagement:portalProfilePanel and portalRequestDetailPanel,
//      function `portal-resolver`):
//        getMyPreferences     read my record
//        saveMyPreferences    store my record (an empty form removes it)
//        removeMyPreferences  delete my record
//      Whose record: always the signed-in person's, from `req.context.accountId`,
//      which Forge sets from the session. Any accountId in the payload is
//      ignored, so a customer can only ever read or write their own record.
//      The portal function defines nothing else, so a portal customer cannot
//      reach the agent resolvers (getPanel, decide, ...) through it.
//
//   2. The agent side, on the agent panel's own `resolver` function:
//        getCustomerPreferences  the reporter's record, read-only
//      It first reads the ticket's reporter as the agent (`asUser()`), which
//      also proves the agent can see this ticket, then reads the reporter's
//      record. Only a portal customer's record is shown (`accountType`
//      "customer"): licensed staff can open the help centre profile too, but
//      the section is "Customer's own support preferences", so a ticket an
//      agent raised for themselves shows nothing. A request raised *on behalf
//      of* a customer has the customer as reporter, so it still shows. Agents
//      can never write it.
//
// Storage is Forge Key-Value Storage (@forge/kvs, scope `storage:app`), passed
// in as `store` ({ get, set, delete }) so tests can use a fake. KVS is only
// reachable from a Forge function (never from the browser), and it stays in
// Atlassian's hosting, which keeps the app eligible for Runs on Atlassian.
//
// Privacy: nothing the customer wrote is ever logged. A failure logs only our
// own code and the error name. Deletion calls `store.delete`, which removes
// the whole record; nothing else holds a copy.

import {
  PREFERENCES_VERSION,
  PREFERENCE_ERROR,
  preferencesKey,
  fieldsFromForm,
  isEmpty,
  readRecord,
} from '../shared/preferences.js';
import { issueIdFrom, isConsentError } from './panel.js';
import { isCustomerReporter } from './history.js';

// Error codes the UI has its own words for (../frontend/preferencesView.js).
export const PREFS_ERROR = {
  ...PREFERENCE_ERROR,
  NOT_SIGNED_IN: 'not-signed-in',
  TRY_AGAIN: 'try-again',
  NO_ISSUE: 'no-issue',
};

// A short, content-free description of an error for the log: never the
// message (a storage error could echo the value), only its name or status.
const errorName = (error) => {
  if (!error) return 'unknown';
  if (error.status) return `HTTP ${Number(error.status)}`;
  return typeof error.name === 'string' ? error.name.slice(0, 60) : 'Error';
};

const fail = (code, extra = {}) => ({ ok: false, error: { code, ...extra } });

/**
 * The signed-in person's KVS key, from the Forge context only. Null for an
 * anonymous visitor or a missing or unusual accountId.
 */
export const ownKey = (req) => preferencesKey(req && req.context && req.context.accountId);

/**
 * Build the portal resolvers.
 *
 * @param {object} deps
 * @param {{ get: Function, set: Function, delete: Function }} deps.store  KVS.
 * @param {Function} [deps.now]  () => Date, for tests.
 * @param {object} [deps.logger]
 */
export const createPortalResolvers = ({ store, now = () => new Date(), logger = console } = {}) => {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function' || typeof store.delete !== 'function') {
    throw new TypeError('createPortalResolvers needs a store with get, set and delete');
  }

  const guarded = (name, fn) => async (req) => {
    const key = ownKey(req);
    if (!key) return fail(PREFS_ERROR.NOT_SIGNED_IN);
    try {
      return await fn(req, key);
    } catch (error) {
      logger.error(`CareSignal preferences: ${name} failed: ${errorName(error)}`);
      return fail(PREFS_ERROR.TRY_AGAIN);
    }
  };

  const getMyPreferences = guarded('getMyPreferences', async (req, key) => {
    const preferences = readRecord(await store.get(key));
    return { ok: true, preferences };
  });

  const saveMyPreferences = guarded('saveMyPreferences', async (req, key) => {
    const payload = (req && req.payload) || {};
    const result = fieldsFromForm(payload.preferences);
    if (result.error) return { ok: false, error: result.error };
    // Nothing chosen: there is nothing to keep, so remove any old record
    // rather than storing an empty one.
    if (isEmpty(result.fields)) {
      await store.delete(key);
      return { ok: true, preferences: null, cleared: true };
    }
    const record = { version: PREFERENCES_VERSION, updatedAt: now().toISOString(), ...result.fields };
    await store.set(key, record);
    return { ok: true, preferences: readRecord(record) };
  });

  const removeMyPreferences = guarded('removeMyPreferences', async (req, key) => {
    await store.delete(key);
    return { ok: true, preferences: null };
  });

  return { getMyPreferences, saveMyPreferences, removeMyPreferences };
};

const GET_JSON = { method: 'GET', headers: { Accept: 'application/json' } };

/**
 * Build the agent-side read. Resolves to { ok: true, preferences } where
 * preferences is the reporter's record or null. Any failure gives null too,
 * so the panel just leaves the section out; only Forge's consent error is
 * rethrown, so Forge can show "Allow access".
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, as the AGENT.
 * @param {{ get: Function }} deps.store  KVS.
 * @param {object} [deps.logger]
 */
export const createCustomerPreferencesResolver = ({ requestJira, store, logger = console } = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createCustomerPreferencesResolver needs requestJira');
  if (!store || typeof store.get !== 'function') throw new TypeError('createCustomerPreferencesResolver needs a store');

  return async (req) => {
    try {
      // The ticket from the Forge context, never from the payload.
      const issueId = issueIdFrom(req && req.context);
      if (!issueId) return { ok: true, preferences: null };
      // As the agent: Jira answers 404 if they cannot see this ticket.
      const response = await requestJira(`/rest/api/3/issue/${encodeURIComponent(issueId)}?fields=reporter`, GET_JSON);
      if (!response.ok) return { ok: true, preferences: null };
      const body = (await response.json()) || {};
      const reporter = body.fields && body.fields.reporter;
      // Customers only (the same check as the history section).
      if (!isCustomerReporter(reporter)) return { ok: true, preferences: null };
      const key = preferencesKey(reporter.accountId);
      if (!key) return { ok: true, preferences: null };
      return { ok: true, preferences: readRecord(await store.get(key)) };
    } catch (error) {
      if (isConsentError(error)) throw error;
      logger.error(`CareSignal panel: getCustomerPreferences failed: ${errorName(error)}`);
      return { ok: true, preferences: null };
    }
  };
};
