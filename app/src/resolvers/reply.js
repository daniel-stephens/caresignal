// "Send reply" (issue #40): the agent sends CareSignal's suggested reply, as
// they edited it in the panel, to the customer as a PUBLIC comment.
//
// Who it runs as
// --------------
// Every Jira call runs as the signed-in agent (`asUser()`, see ./index.js),
// never as the app. The reply is the agent's own words to the customer, so
// the comment must show the agent as its author, and Jira's own permission
// checks decide whether this agent may comment on this ticket.
//
// Endpoint and scope
// ------------------
// POST /rest/servicedeskapi/request/{issueIdOrKey}/comment with
// { body, public: true }: the documented Jira Service Management way to add
// a customer-visible comment. It needs write:servicedesk-request, which the
// app already has for its internal note (manifest.yml), so this feature adds
// NO scope. The Jira platform comment API would need a JSM-specific
// `sd.public.comment` property to set the visibility, which is less clear.
//
// What the resolver checks, in order
// ----------------------------------
//   1. The ticket comes from the Forge context, never from the payload, so
//      the panel can only reply on the ticket it is shown on.
//   2. The agent is signed in (an accountId in the context).
//   3. The text from the payload is a string, trimmed, not empty and at most
//      MAX_REPLY_CHARS (see ../shared/reply.js). The text is never logged.
//   4. As the agent: the ticket is one they can see (Jira answers 404 if
//      not) and it is in a service desk project.
//   5. The double-send guard (below).
//   6. As the agent: the public comment is posted.
//   7. The audit log records that a reply was sent: never its text.
// Nothing here changes the ticket's status or the CareSignal decision.
//
// Double sends
// ------------
// The panel disables the button while a send is running, but a double click,
// a second browser tab or a retry of the resolver call can still reach here
// twice. So before posting, the resolver claims a short-lived Forge storage
// key for this ticket and this exact text (a SHA-256 of the trimmed text,
// never the text itself), with `keyPolicy: 'FAIL_IF_EXISTS'` (the same
// pattern as ../audit/log.js and ../privacy/staff.js). Only the call that
// wins the claim posts; any other call within REPLY_GUARD_MINUTES finds the
// key and posts nothing:
//   - state 'sent':    the reply is already on the ticket, so the call says
//                      so ({ ok: true, duplicate: true });
//   - state 'sending': another call is posting it right now, or a post
//                      ended in a way that does not tell us whether Jira
//                      stored the comment (a timeout or a 5xx). We never
//                      guess: the panel asks the agent to look at the
//                      comments first.
// When Jira clearly did not store the comment (a 4xx answer, including
// 429), the claim is removed, so the agent can try again straight away.
// The key expires by itself (KVS `ttl`), so nothing is left behind and the
// same words can be sent again later if the agent really means to.
//
// Own comments
// ------------
// The comment is posted as the agent, so the comment-created trigger sees
// an agent's public comment. processComment skips it as 'not-customer' (an
// agent is not the reporter and not a portal customer), so the reply never
// adds signals or re-opens the ticket. See ../processing/processComment.js
// and test/sendReply.test.mjs.

import { checkReply } from '../shared/reply.js';
import { replySentEvent, noAudit, sha256Hex } from '../audit/events.js';
import { readIssueInfo, issueIdFrom, isConsentError, toPanelError, ERROR } from './panel.js';
import { errorSummary } from '../processing/processIssue.js';

// How long a claim on one reply lasts.
export const REPLY_GUARD_MINUTES = 10;

// The storage key prefix for the double-send guard. Like the other
// CareSignal keys, it starts with "caresignal-", and it does not start with
// the preferences prefix the privacy reporter scans.
export const REPLY_GUARD_PREFIX = 'caresignal-reply-sent:';

// The error codes this resolver adds to the panel ones (see ./panel.js).
export const REPLY_ERROR = {
  EMPTY: 'reply-empty',
  TOO_LONG: 'reply-too-long',
  NOT_SERVICE_DESK: 'not-service-desk',
  // Another call is sending the same reply, or an earlier send may have
  // gone through (see "Double sends" above).
  IN_PROGRESS: 'reply-in-progress',
};

/**
 * The guard key for one reply on one ticket: the prefix, the issue id and
 * the first 32 hex characters (128 bits) of the SHA-256 of the trimmed
 * text. Never the text, and never the agent's accountId.
 */
export const replyGuardKey = (issueId, text) => `${REPLY_GUARD_PREFIX}${issueId}:${sha256Hex(text).slice(0, 32)}`;

const replyPath = (issueId) => `/rest/servicedeskapi/request/${encodeURIComponent(issueId)}/comment`;

const failWith = (code) => Object.assign(new Error(code), { panelCode: code });

/**
 * Build the sendReply resolver. Takes the Forge resolver request
 * ({ payload: { text }, context }) and resolves to
 *   { ok: true, sentAt }                   the reply was posted;
 *   { ok: true, duplicate: true }          the same reply was already sent
 *                                          on this ticket a moment ago;
 *   { ok: false, error: { code } }         nothing was posted (or, for
 *                                          REPLY_ERROR.IN_PROGRESS, we
 *                                          cannot tell).
 * It throws only Forge's consent error, so Forge can show "Allow access".
 *
 * @param {object} deps
 * @param {Function} deps.requestJira  (path, init) => Response, AS THE USER.
 * @param {object}   deps.kvs          Forge storage (@forge/kvs), as the app.
 * @param {Function} [deps.audit]      The audit log writer; never throws.
 * @param {Function} [deps.now]        Returns a Date.
 * @param {object}   [deps.logger]
 */
export const createReplyResolver = ({ requestJira, kvs, audit = noAudit, now = () => new Date(), logger = console } = {}) => {
  if (typeof requestJira !== 'function') throw new TypeError('createReplyResolver needs requestJira');
  if (!kvs) throw new TypeError('createReplyResolver needs kvs');

  const ttl = { value: REPLY_GUARD_MINUTES, unit: 'MINUTES' };

  // Remove a claim after Jira clearly did not store the comment. A failure
  // here only means the agent waits for the key to expire.
  const release = async (key) => {
    try {
      await kvs.delete(key);
    } catch {
      logger.error('CareSignal panel: sendReply could not release its guard');
    }
  };

  return async (req) => {
    let claimed = null;
    try {
      const issueId = issueIdFrom(req && req.context);
      if (!issueId) throw failWith(ERROR.NO_ISSUE);
      const accountId = req && req.context && req.context.accountId;
      if (!accountId) throw failWith(ERROR.NOT_SIGNED_IN);
      const payload = (req && req.payload) || {};
      const checked = checkReply(payload.text);
      if (!checked.ok) throw failWith(checked.code);
      const { text } = checked;

      // As the agent: can they see the ticket, and is it a service desk one?
      const info = await readIssueInfo(requestJira, issueId);
      if (info.projectTypeKey !== 'service_desk') throw failWith(REPLY_ERROR.NOT_SERVICE_DESK);

      // The double-send guard (see the top of this file).
      const key = replyGuardKey(issueId, text);
      const at = now().toISOString();
      try {
        await kvs.set(key, { state: 'sending', at }, { keyPolicy: 'FAIL_IF_EXISTS', ttl });
        claimed = key;
      } catch (error) {
        // The KVS docs do not name the error for an existing key, so read it.
        // If it is not there, storage itself failed: we cannot guard, so we
        // do not post (try again later).
        let existing = null;
        try {
          existing = await kvs.get(key);
        } catch {
          existing = null;
        }
        if (existing && existing.state === 'sent') return { ok: true, duplicate: true };
        if (existing) throw failWith(REPLY_ERROR.IN_PROGRESS);
        throw failWith(ERROR.TRY_AGAIN);
      }

      // As the agent: the public comment.
      let response;
      try {
        response = await requestJira(replyPath(issueId), {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: text, public: true }),
        });
      } catch (error) {
        // A consent error comes before anything is sent: release and rethrow.
        if (isConsentError(error)) throw error;
        // A network error or timeout: Jira may have stored the comment. Keep
        // the claim, so a retry cannot post it twice.
        claimed = null;
        throw failWith(REPLY_ERROR.IN_PROGRESS);
      }
      if (!response.ok) {
        const status = response.status;
        if (status >= 500) {
          // A 5xx can come after Jira stored the comment. Keep the claim.
          claimed = null;
          throw failWith(REPLY_ERROR.IN_PROGRESS);
        }
        // A 4xx (or 429): Jira did not store it. The finally below releases.
        throw Object.assign(new Error(`Posting reply failed with HTTP ${status}`), { status });
      }
      const body = (await response.json().catch(() => null)) || {};
      const commentId = body.id == null ? null : String(body.id);

      // Posted: mark the claim as sent, so a repeat says "already sent".
      claimed = null;
      try {
        await kvs.set(key, { state: 'sent', at }, { keyPolicy: 'OVERRIDE', ttl });
      } catch {
        // The 'sending' claim stays, which still blocks a second post.
        logger.error('CareSignal panel: sendReply could not mark its guard as sent');
      }

      // The audit log: that a reply was sent, by whom and when. No text.
      await audit(replySentEvent({ issueId, commentId, by: accountId, at }));
      return { ok: true, sentAt: at };
    } catch (error) {
      if (claimed) await release(claimed);
      if (isConsentError(error)) throw error;
      const code = error && error.panelCode;
      const result = { ok: false, error: code ? { code } : toPanelError(error) };
      // Only the error code or HTTP status, never the reply text.
      logger.error(`CareSignal panel: sendReply failed: ${code || errorSummary(error)}`);
      return result;
    }
  };
};
