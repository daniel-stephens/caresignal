// Forge trigger handler for `avi:jira:created:issue` (see manifest.yml).
//
// Triggers run without a signed-in user, so Jira calls go through `asApp()`
// (the app's own identity, limited to the scopes in manifest.yml). All of the
// real work lives in processing/processIssue.js so the agent panel can re-run
// it later with an `asUser()` requester.

import api, { assumeTrustedRoute } from '@forge/api';
import { InvocationError, InvocationErrorCode } from '@forge/events';
import {
  processIssue as defaultProcessIssue,
  isTransientStatus,
  DEFAULT_RETRY_AFTER,
} from './processing/processIssue.js';
import { OUTCOMES as OUTCOME_WORDS } from './detection/rules.js';
import { DEFAULT_SETTINGS, FALLBACK_SETTINGS, effectiveLlm } from './shared/settings.js';
import { loadSettings as loadStoredSettings } from './settings/store.js';
import { createAuditWriter } from './audit/log.js';

// Adapter from the plain `(path, init)` requester that processIssue expects to
// Forge's `requestJira`, which only accepts Route objects. processIssue builds
// every path itself and encodes all dynamic parts with encodeURIComponent, so
// marking the path as trusted is safe here.
export const appRequester = (path, init) => api.asApp().requestJira(assumeTrustedRoute(path), init);

/**
 * Whether the trigger uses the Forge LLM as well as the phrase rules. On by
 * default. Set the Forge environment variable CARESIGNAL_LLM to "off" (or
 * "false", "0", "no") to use the rules only, for example during a demo if
 * the LLM is slow or rate limited:
 *   forge variables set CARESIGNAL_LLM off
 * Since issue #37 a Jira admin can also turn the AI check off on the
 * CareSignal settings page. The LLM runs only when both allow it, so this
 * variable still works as a kill switch (see effectiveLlm).
 */
export const llmEnabled = (env = process.env) => !/^(off|false|0|no)$/i.test(String(env?.CARESIGNAL_LLM ?? '').trim());

// Forge caps `retryAfter` at 900 seconds (15 minutes).
export const MAX_RETRY_AFTER = 900;

/**
 * Ask Forge to deliver this event again later.
 *
 * Forge docs (Atlassian app events, "Retry request"): a product-event trigger
 * requests a retry by RETURNING (not throwing) an InvocationError from
 * `@forge/events`. Forge retries an event at most four times, and
 * `retryAfter` is in seconds with a maximum of 900.
 *
 * Re-running is safe: processIssue never raises the priority twice and never
 * posts a second note (see its comments).
 *
 * Note: the InvocationError constructor returns a plain object
 * ({ _retry: true, retryOptions }), so `instanceof InvocationError` is false
 * for the value it gives back. That plain object is what Forge reads.
 */
export const retryLater = (retryAfter) =>
  new InvocationError({
    retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
    retryAfter: Math.min(Math.max(Number(retryAfter) || DEFAULT_RETRY_AFTER, 1), MAX_RETRY_AFTER),
  });

/**
 * Build the trigger handler. Dependencies can be swapped so tests can check
 * the event handling without Forge or Jira.
 *
 * `loadSettings` returns the CareSignal settings (issue #37). It is called
 * once per event and the result is passed to processIssue, so one event
 * always works with one copy. The default is DEFAULT_SETTINGS; the real
 * handler below passes the Forge storage loader, which never throws (a
 * failed read gives the defaults and a log line).
 */
export const createHandler =
  ({
    processIssue = defaultProcessIssue,
    requestJira = appRequester,
    logger = console,
    llm = llmEnabled(),
    loadSettings = async () => DEFAULT_SETTINGS,
    // The audit log writer (issue #55); none by default, the real one below.
    audit = null,
  } = {}) =>
  async (event) => {
    const issueId = event && event.issue && event.issue.id;
    if (!issueId) {
      logger.warn('CareSignal: issue-created event without an issue id; ignoring');
      return undefined;
    }
    // On a retry, Forge adds `retryContext` with the attempt number.
    const attempt = event.retryContext && event.retryContext.retryCount ? ` retry=${event.retryContext.retryCount}` : '';

    const settings = await readSettingsSafely(loadSettings, logger);

    let result;
    try {
      result = await processIssue(issueId, { requestJira, logger, llm: effectiveLlm(llm, settings) ? llm : false, settings, ...(audit ? { audit } : {}) });
    } catch (error) {
      // Rate limits (429) and Jira outages (5xx) are worth a retry. Anything
      // else (403, 404, bad data) would fail the same way again, so log it
      // and stop; the agent panel can re-run processing later.
      if (isTransientStatus(error.status)) {
        logger.warn(`CareSignal: issue ${issueId} hit HTTP ${error.status}${attempt}; asking Forge to retry`);
        return retryLater(error.retryAfter);
      }
      logger.error(`CareSignal: failed to process issue ${issueId}${attempt}: HTTP ${error.status || 'n/a'}`);
      return undefined;
    }

    // Log only yes/no flags and counts. Never categories, evidence or ticket
    // text: Forge logs leave the customer's site and the developer can read
    // them.
    const property = result.outcome === 'stored' ? result.property : null;
    const errors = result.errors || [];
    logger.log(
      `CareSignal: issue ${issueId} ${result.outcome}${attempt}` +
        (result.reason ? ` (${result.reason})` : '') +
        (property ? ` flagged=${property.flagged} escalated=${property.escalated} signals=${property.signals.length}` : '') +
        // The outcome (issue #39) is one of a fixed set of words, safe to log.
        (property && OUTCOME_WORDS.includes(property.outcome) ? ` outcome=${property.outcome}` : '') +
        (property && property.llmStatus ? ` llm=${property.llmStatus}` : '') +
        (errors.length ? ` errors=${errors.length}` : '')
    );

    // An action (priority or note) hit a rate limit or outage. The property is
    // already stored, and a retry finishes only what is still undone.
    const transient = errors.find((e) => e.transient);
    if (transient) return retryLater(transient.retryAfter);
    return undefined;
  };

/**
 * Call a settings loader and fall back to FALLBACK_SETTINGS if it throws, so
 * a storage problem never stops a ticket being checked: the safety actions
 * keep their defaults, and the AI check and customer history stay off (PR
 * #43 review, item 4). Logs only that it failed, never a value.
 */
export const readSettingsSafely = async (loadSettings, logger = console) => {
  try {
    return (await loadSettings()) || DEFAULT_SETTINGS;
  } catch {
    logger.error('CareSignal: reading settings failed; using defaults, with the AI check off');
    return FALLBACK_SETTINGS;
  }
};

// The env flag is read on each event, so `forge variables set` takes effect
// on the next deploy without a code change. The settings are read from Forge
// storage on each event (issue #37).
export const handler = (event) =>
  createHandler({ llm: llmEnabled(), loadSettings: () => loadStoredSettings({ logger: console }), audit: createAuditWriter({ logger: console }) })(event);
