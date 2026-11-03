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
// key for this ticket and this text (a SHA-256 of the text with its
// whitespace normalised, never the text itself; see replyGuardKey in
// ../processing/ownReply.js), with `keyPolicy: 'FAIL_IF_EXISTS'` (the same
// pattern as ../audit/log.js and ../privacy/staff.js). Only the call that
// wins the claim posts; any other call finds the key and posts nothing:
//   - state 'sent':    the reply is already on the ticket, so the call says
//                      so ({ ok: true, duplicate: true });
//   - state 'sending': another call is posting it right now
//                      (REPLY_ERROR.IN_PROGRESS);
//   - state 'unclear': a post ended in a way that does not tell us whether
//                      Jira stored the comment (a timeout, a network error or
//                      a 5xx). We never guess: the panel asks the agent to
//                      look at the comments first (REPLY_ERROR.UNCLEAR).
// An unclear claim blocks a second send for REPLY_UNCLEAR_MINUTES only (PR
// #73 review S3): it is written again with that shorter ttl, and its `at`
// is the time of the failure. After that the agent can send again. A
// 'sending' claim older than SENDING_STALE_MS belongs to a call that died
// (a Forge function stops after 25 s), so it counts as unclear from then
// on. If storage still returns an unclear claim after its time is up (a
// ttl is not exact), the next call takes it over with a second
// FAIL_IF_EXISTS key named after that claim's `at`, so two retries at the
// same moment still post only once.
// When Jira clearly did not store the comment (a 4xx answer, including
// 429), the claim is removed, so the agent can try again straight away.
// Every key expires by itself (KVS `ttl`), so nothing is left behind and the
// same words can be sent again later if the agent really means to.
//
// Own comments
// ------------
// The comment is posted as the agent, so the comment-created trigger sees
// an agent's public comment. processComment skips it as 'not-customer' (an
// agent who is not the reporter). An agent who IS the reporter (PR #73
// review S1) is customer-side there, so the trigger also recognises our own
// reply and skips it as 'own-reply' (see ../processing/ownReply.js):
//   - by its text, through the claim above, which is written BEFORE the
//     post, so this works even if the trigger runs before the post returns;
//   - by its comment id, through a marker written after a successful post
//     (REPLY_COMMENT_PREFIX; no text, no accountId).
// So the reply never adds signals or re-opens the ticket. If the agent later
// edits the comment, the edited text is checked as a normal comment.

import { checkReply } from '../shared/reply.js';
import { replySentEvent, noAudit } from '../audit/events.js';
import { REPLY_GUARD_MINUTES, REPLY_GUARD_PREFIX, REPLY_COMMENT_PREFIX, replyGuardKey, replyCommentKey } from '../processing/ownReply.js';
import { readIssueInfo, issueIdFrom, isConsentError, toPanelError, ERROR } from './panel.js';
import { errorSummary } from '../processing/processIssue.js';

export { REPLY_GUARD_MINUTES, REPLY_GUARD_PREFIX, REPLY_COMMENT_PREFIX, replyGuardKey, replyCommentKey };

// How long an unclear claim blocks a second send (review S3).
export const REPLY_UNCLEAR_MINUTES = 2;
const UNCLEAR_MS = REPLY_UNCLEAR_MINUTES * 60 * 1000;

// A 'sending' claim older than this belongs to a call that has stopped.
export const SENDING_STALE_MS = 60 * 1000;

// The error codes this resolver adds to the panel ones (see ./panel.js).
export const REPLY_ERROR = {
  EMPTY: 'reply-empty',
  TOO_LONG: 'reply-too-long',
  NOT_SERVICE_DESK: 'not-service-desk',
  // Another call is sending the same reply right now.
  IN_PROGRESS: 'reply-in-progress',
  // An earlier send may have gone through (see "Double sends" above).
  UNCLEAR: 'reply-unclear',
  // Storage failed before the post, so nothing was posted (review N1).
  NOT_PREPARED: 'reply-not-prepared',
  // Jira answered with a 4xx that a retry will not fix (review N2).
  REJECTED: 'reply-rejected',
};

const replyPath = (issueId) => `/rest/servicedeskapi/request/${encodeURIComponent(issueId)}/comment`;

const failWith = (code, status) => Object.assign(new Error(code), { panelCode: code }, status ? { status } : {});

// A Jira comment id: digits only (it goes into a storage key).
const COMMENT_ID = /^[0-9]{1,30}$/;

// The 4xx answers the panel has its own text for (./panel.js toPanelError).
const KNOWN_4XX = new Set([401, 403, 404, 429]);

/**
 * Build the sendReply resolver. Takes the Forge resolver request
 * ({ payload: { text }, context }) and resolves to
 *   { ok: true, sentAt }                   the reply was posted;
 *   { ok: true, duplicate: true }          the same reply was already sent
 *                                          on this ticket a moment ago;
 *   { ok: false, error: { code } }         nothing was posted (or, for
 *                                          REPLY_ERROR.UNCLEAR and
 *                                          IN_PROGRESS, we cannot tell).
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
  const unclearTtl = { value: REPLY_UNCLEAR_MINUTES, unit: 'MINUTES' };

  // Since when (ms) has this claim been unclear? null while a call may
  // still be sending it. A claim with no readable time counts as unclear
  // since long ago, so it never blocks for ever.
  const unclearSince = (claim) => {
    const at = Date.parse(claim && claim.at);
    if (!Number.isFinite(at)) return 0;
    if (claim.state === 'unclear') return at;
    const stale = at + SENDING_STALE_MS;
    return now().getTime() >= stale ? stale : null;
  };

  // Remove a claim after Jira clearly did not store the comment. A failure
  // here only means the agent waits for the key to expire.
  const release = async (key) => {
    try {
      await kvs.delete(key);
    } catch {
      logger.error('CareSignal panel: sendReply could not release its guard');
    }
  };

  // Claim the guard key for this reply, or explain why not. Returns null
  // when this call may post, or the resolver's answer when it may not.
  const claim = async (key, at) => {
    const sending = { state: 'sending', at };
    try {
      await kvs.set(key, sending, { keyPolicy: 'FAIL_IF_EXISTS', ttl });
      return null;
    } catch {
      // The KVS docs do not name the error for an existing key, so read it.
    }
    let existing = null;
    try {
      existing = await kvs.get(key);
    } catch {
      existing = null;
    }
    // Not there: storage itself failed. We cannot guard, so we do not post.
    if (!existing) throw failWith(REPLY_ERROR.NOT_PREPARED);
    if (existing.state === 'sent') return { ok: true, duplicate: true };
    const since = unclearSince(existing);
    if (since === null) throw failWith(REPLY_ERROR.IN_PROGRESS);
    if (now().getTime() - since < UNCLEAR_MS) throw failWith(REPLY_ERROR.UNCLEAR);
    // Its time is up, but storage still returns it: take it over, once. Two
    // calls that read the same old claim race for the same second key.
    try {
      await kvs.set(`${key}:retry:${Date.parse(existing.at) || 0}`, { at }, { keyPolicy: 'FAIL_IF_EXISTS', ttl });
    } catch {
      throw failWith(REPLY_ERROR.IN_PROGRESS);
    }
    try {
      await kvs.set(key, sending, { keyPolicy: 'OVERRIDE', ttl });
    } catch {
      throw failWith(REPLY_ERROR.NOT_PREPARED);
    }
    return null;
  };

  // A post that ended unclearly: Jira may have stored the comment. Keep the
  // claim, so a retry cannot post twice, but only for REPLY_UNCLEAR_MINUTES.
  const markUnclear = async (key) => {
    try {
      await kvs.set(key, { state: 'unclear', at: now().toISOString() }, { keyPolicy: 'OVERRIDE', ttl: unclearTtl });
    } catch {
      // The 'sending' claim stays. It counts as unclear after
      // SENDING_STALE_MS, so the agent only waits a little longer.
      logger.error('CareSignal panel: sendReply could not shorten its guard');
    }
    return failWith(REPLY_ERROR.UNCLEAR);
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
      const blocked = await claim(key, at);
      if (blocked) return blocked;
      claimed = key;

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
        // A network error or timeout: keep the claim, for a short time.
        claimed = null;
        throw await markUnclear(key);
      }
      if (!response.ok) {
        const status = response.status;
        if (status >= 500) {
          // A 5xx can come after Jira stored the comment: keep the claim.
          claimed = null;
          throw await markUnclear(key);
        }
        // A 4xx (or 429): Jira did not store it. The catch below releases.
        // 401, 403, 404 and 429 have their own text; any other 4xx (400,
        // 409, 413...) will fail the same way again.
        if (!KNOWN_4XX.has(status)) throw failWith(REPLY_ERROR.REJECTED, status);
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
      // And mark the new comment as ours for the comment trigger (S1): no
      // text, no accountId, only the id in the key and the time.
      if (commentId && COMMENT_ID.test(commentId)) {
        try {
          await kvs.set(replyCommentKey(issueId, commentId), { at }, { keyPolicy: 'OVERRIDE', ttl });
        } catch {
          // The guard key above still lets the trigger recognise the text.
          logger.error('CareSignal panel: sendReply could not mark its comment');
        }
      }

      // The audit log: that a reply was sent, by whom and when. No text.
      await audit(replySentEvent({ issueId, commentId, by: accountId, at }));
      return { ok: true, sentAt: at };
    } catch (error) {
      if (claimed) await release(claimed);
      if (isConsentError(error)) throw error;
      const code = error && error.panelCode;
      const status = error && error.status;
      const result = { ok: false, error: code ? { code, ...(status ? { status } : {}) } : toPanelError(error) };
      // Only the error code or HTTP status, never the reply text.
      logger.error(`CareSignal panel: sendReply failed: ${code ? `${code}${status ? ` HTTP ${status}` : ''}` : errorSummary(error)}`);
      return result;
    }
  };
};
