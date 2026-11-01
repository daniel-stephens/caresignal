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
// in as `kvs` ({ get, set, delete }) so tests can use a fake. KVS is only
// reachable from a Forge function (never from the browser), and it stays in
// Atlassian's hosting, which keeps the app eligible for Runs on Atlassian.
//
// Privacy: nothing the customer wrote is ever logged. A failure logs only our
// own code and the error name. Deletion calls `kvs.delete`, which removes
// the whole record; nothing else holds a copy.

import {
  PREFERENCES_VERSION,
  PREFERENCE_ERROR,
  preferencesKey,
  fieldsFromForm,
  isEmpty,
  readRecord,
  showRegisterOffer,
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
 * @param {{ get: Function, set: Function, delete: Function }} deps.kvs  KVS.
 * @param {Function} [deps.loadSettings]  Returns the CareSignal admin
 *   settings (issue #37); called once per call. They decide whether the form
 *   offers the Priority Services Register (showRegisterOffer). If they cannot
 *   be loaded, the offer is shown.
 * @param {Function} [deps.now]  () => Date, for tests.
 * @param {object} [deps.logger]
 */
export const createPortalResolvers = ({ kvs, loadSettings = async () => undefined, now = () => new Date(), logger = console } = {}) => {
  if (!kvs || typeof kvs.get !== 'function' || typeof kvs.set !== 'function' || typeof kvs.delete !== 'function') {
    throw new TypeError('createPortalResolvers needs kvs with get, set and delete');
  }

  // The register offer for this call, from the admin industry preset. A
  // failed read shows the offer (see showRegisterOffer).
  const registerOfferNow = async () => {
    try {
      return showRegisterOffer(await loadSettings());
    } catch (error) {
      logger.error(`CareSignal preferences: reading settings failed: ${errorName(error)}; showing the register offer`);
      return true;
    }
  };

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
    const preferences = readRecord(await kvs.get(key));
    return { ok: true, preferences, registerOffer: await registerOfferNow() };
  });

  const saveMyPreferences = guarded('saveMyPreferences', async (req, key) => {
    const payload = (req && req.payload) || {};
    // The form offers the register group only when this says so, so a save
    // never keeps `psrInfo` for a preset without a register.
    const registerOffer = await registerOfferNow();
    const result = fieldsFromForm(payload.preferences, { registerOffer });
    if (result.error) return { ok: false, error: result.error };
    // Nothing chosen: there is nothing to keep, so remove any old record
    // rather than storing an empty one.
    if (isEmpty(result.fields)) {
      await kvs.delete(key);
      return { ok: true, preferences: null, cleared: true, registerOffer };
    }
    const record = { version: PREFERENCES_VERSION, updatedAt: now().toISOString(), ...result.fields };
    await kvs.set(key, record);
    return { ok: true, preferences: readRecord(record), registerOffer };
  });

  const removeMyPreferences = guarded('removeMyPreferences', async (req, key) => {
    await kvs.delete(key);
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
 * @param {{ get: Function }} deps.kvs  KVS.
 * @param {object} [deps.logger]
 */
export const createCustomerPreferencesResolver = ({ requestJira, kvs, logger = console } = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createCustomerPreferencesResolver needs requestJira');
  if (!kvs || typeof kvs.get !== 'function') throw new TypeError('createCustomerPreferencesResolver needs kvs');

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
      return { ok: true, preferences: readRecord(await kvs.get(key)) };
    } catch (error) {
      if (isConsentError(error)) throw error;
      logger.error(`CareSignal panel: getCustomerPreferences failed: ${errorName(error)}`);
      return { ok: true, preferences: null };
    }
  };
};
