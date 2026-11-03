// Forge trigger handler for `avi:jira:commented:issue` (see manifest.yml):
// checks later customer comments for vulnerability signals (issue #27).
//
// Like the issue-created trigger (./trigger.js), it runs without a user, so
// every Jira call goes through `asApp()`. The work lives in
// processing/processComment.js; this file only reads the event, filters out
// what is clearly not a customer comment, and turns the result into a log
// line and, when needed, a retry request.
//
// Forge docs (checked Nov 1, 2026): the event is sent when a comment is
// created OR edited, needs read:jira-work, and carries `selfGenerated`
// (true when this app caused it). The manifest also sets
// `filter.ignoreSelf: true`, so Forge drops our own events before the
// function runs; the handler checks `selfGenerated` as well, in case the
// filter is not applied.

import { processComment as defaultProcessComment, preFilterEvent } from './processing/processComment.js';
import { isTransientStatus } from './processing/processIssue.js';
import { appRequester, llmEnabled, retryLater, readSettingsSafely } from './trigger.js';
import { OUTCOMES as OUTCOME_WORDS } from './detection/rules.js';
import { DEFAULT_SETTINGS, effectiveLlm } from './shared/settings.js';
import { loadSettings as loadStoredSettings } from './settings/store.js';
import { createAuditWriter } from './audit/log.js';
import { kvs as forgeKvs } from '@forge/kvs';

// How long to wait when the ticket has no CareSignal property yet (the
// issue-created trigger is still running), and how many times. Forge allows
// at most four retries of one event.
export const NOT_CHECKED_RETRY_AFTER = 60;
export const MAX_NOT_CHECKED_RETRIES = 3;

/**
 * Build the handler. Dependencies can be swapped in tests. `loadSettings`
 * works as in ./trigger.js: once per event, DEFAULT_SETTINGS by default.
 */
export const createCommentHandler =
  ({
    processComment = defaultProcessComment,
    requestJira = appRequester,
    logger = console,
    llm = llmEnabled(),
    loadSettings = async () => DEFAULT_SETTINGS,
    // The audit log writer (issue #55); none by default, the real one below.
    audit = null,
    // Forge storage, to recognise CareSignal's own sent reply (PR #73
    // review S1, ../processing/ownReply.js); none by default, the real one
    // below.
    kvs = null,
  } = {}) =>
  async (event) => {
    const skip = preFilterEvent(event);
    if (skip) {
      // Only our own short reason code, never comment text.
      logger.log(`CareSignal: comment event skipped (${skip})`);
      return undefined;
    }
    // Read only after the cheap event checks, so our own notes and internal
    // comments cost no storage read.
    // With comment monitoring off on the settings page (issue #37),
    // processComment still reads the property, so a crisis comment can
    // re-open a ticket an agent marked as a support need (PR #52 review
    // round 4, S1); every other comment is skipped there ('comments-off').
    const settings = await readSettingsSafely(loadSettings, logger);
    const issueId = event.issue.id;
    const commentId = String(event.comment.id);
    const retryCount = (event.retryContext && event.retryContext.retryCount) || 0;
    const attempt = retryCount ? ` retry=${retryCount}` : '';

    let result;
    try {
      result = await processComment(issueId, commentId, { requestJira, logger, llm: effectiveLlm(llm, settings) ? llm : false, settings, ...(audit ? { audit } : {}), ...(kvs ? { kvs } : {}) });
    } catch (error) {
      if (isTransientStatus(error.status)) {
        logger.warn(`CareSignal: comment ${commentId} on ${issueId} hit HTTP ${error.status}${attempt}; asking Forge to retry`);
        return retryLater(error.retryAfter);
      }
      logger.error(`CareSignal: failed to check comment ${commentId} on ${issueId}${attempt}: HTTP ${error.status || 'n/a'}`);
      return undefined;
    }

    // Yes/no flags and counts only: never categories, evidence or text.
    const errors = result.errors || [];
    logger.log(
      `CareSignal: comment ${commentId} on ${issueId} ${result.outcome}${attempt}` +
        (result.reason ? ` (${result.reason})` : '') +
        (result.outcome === 'stored'
          ? ` changes=${(result.changes || []).length} escalated=${result.escalated === true} reopened=${result.reopened === true}` +
            // The outcome after the comment (issue #39): a fixed word, safe to log.
            (OUTCOME_WORDS.includes(result.property?.outcome) ? ` outcome=${result.property.outcome}` : '')
          : '') +
        (errors.length ? ` errors=${errors.length}` : '')
    );

    if (result.outcome === 'deferred') {
      // A ticket created before CareSignal was installed never gets a
      // property from the trigger; after a few tries we stop. The agent can
      // use "Check this ticket" in the panel.
      return retryCount < MAX_NOT_CHECKED_RETRIES ? retryLater(NOT_CHECKED_RETRY_AFTER) : undefined;
    }
    if (result.outcome === 'busy') return retryLater(result.retryAfter);
    const transient = errors.find((e) => e.transient);
    if (transient) return retryLater(transient.retryAfter);
    return undefined;
  };

// The LLM flag and the settings are read on each event, like the
// issue-created trigger.
export const handler = (event) =>
  createCommentHandler({
    llm: llmEnabled(),
    loadSettings: () => loadStoredSettings({ logger: console }),
    audit: createAuditWriter({ logger: console }),
    kvs: forgeKvs,
  })(event);
