// CareSignal's own sent reply (issue #40, PR #73 review S1).
//
// "Send reply" posts the reply as the agent, so the comment trigger sees an
// agent's public comment. Usually that is skipped as 'not-customer'. But an
// agent can also be the ticket's REPORTER (they raised it for a phone
// call), and then isCustomerSide counts them as the customer. The reply is
// CareSignal's own wording, and checking it like a customer comment could
// re-open a dismissed ticket, raise its priority and post a note. So
// processComment skips a comment as 'own-reply' when either:
//   (a) its text matches a reply sendReply CLAIMED on this ticket in the
//       last REPLY_GUARD_MINUTES. The claim (the double-send guard, see
//       ../resolvers/reply.js) is written BEFORE the post, so this works
//       even when the comment trigger runs before the post has returned
//       and before we know the new comment's id; or
//   (b) its id has a marker sendReply wrote after a successful post. This
//       covers a reply whose stored text no longer matches ours exactly
//       (JSM reads the plain-string body as wiki markup, so `*word*`
//       comes back as bold "word").
// Both keys are read with ONE storage call (kvs.batchGet), and only for a
// customer-side comment by an account that is not a portal customer (an
// agent sending a reply is never a portal customer) on a ticket that has a
// CareSignal property. A portal customer's comment costs no read at all.
//
// Matching the text: the reply is posted as a plain string, and the REST
// API returns the comment as ADF (paragraphs and hardBreaks), which
// adfToText turns back into text with different line breaks. Both sides
// therefore go through normaliseReplyText: Unicode NFC, every run of
// whitespace (including \r\n, \n, tabs and non-breaking spaces) becomes one
// space, and the ends are trimmed. The guard key is the SHA-256 of that.
//
// Known limit: if the agent later EDITS the sent comment, the edited text
// no longer matches the claim. The edit event is then checked like any
// other comment by the reporter (and the comment-id marker only lasts
// REPLY_GUARD_MINUTES). That is accepted: the edited words are the agent's
// own, not CareSignal's suggestion.
//
// Nothing here stores reply text or an accountId: the guard key holds a
// truncated hash, the marker only the comment id (in its key) and a time.

import { sha256Hex } from '../audit/events.js';

// How long a claim on one reply lasts, and so how long a sent reply is
// recognised by its text or its comment id.
export const REPLY_GUARD_MINUTES = 10;

// The storage key prefixes. Like the other CareSignal keys they start with
// "caresignal-", and neither starts with the preferences prefix the privacy
// reporter scans.
export const REPLY_GUARD_PREFIX = 'caresignal-reply-sent:';
export const REPLY_COMMENT_PREFIX = 'caresignal-reply-comment:';

/** The text as both sides compare it. See the top of this file. */
export const normaliseReplyText = (text) =>
  String(text == null ? '' : text)
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * The guard key for one reply on one ticket: the prefix, the issue id and
 * the first 32 hex characters (128 bits) of the SHA-256 of the normalised
 * text. Never the text, and never the agent's accountId.
 */
export const replyGuardKey = (issueId, text) =>
  `${REPLY_GUARD_PREFIX}${issueId}:${sha256Hex(normaliseReplyText(text)).slice(0, 32)}`;

/** The marker for the comment a successful send created. */
export const replyCommentKey = (issueId, commentId) => `${REPLY_COMMENT_PREFIX}${issueId}:${commentId}`;

const GUARD_MS = REPLY_GUARD_MINUTES * 60 * 1000;

// Is this stored value from the last REPLY_GUARD_MINUTES? The keys have a
// KVS ttl as well; this check does not rely on it being exact.
const recent = (value, nowMs) => {
  if (!value || typeof value !== 'object') return false;
  const at = Date.parse(value.at);
  return Number.isFinite(at) && nowMs - at <= GUARD_MS && at - nowMs <= GUARD_MS;
};

/**
 * Was this comment CareSignal's own sent reply? One kvs.batchGet of the
 * guard key for its text and the marker for its id. A storage error is
 * logged and counts as "no": missing a real customer comment would be worse
 * than the rare case this guards.
 *
 * @returns {Promise<boolean>}
 */
export const isOwnReply = async ({ kvs, issueId, commentId, text, now = () => new Date(), logger = console }) => {
  if (!kvs || typeof kvs.batchGet !== 'function') return false;
  const guard = replyGuardKey(issueId, text);
  const marker = replyCommentKey(issueId, commentId);
  let result;
  try {
    result = await kvs.batchGet([{ key: guard }, { key: marker }]);
  } catch {
    logger.warn('CareSignal: could not read the sent-reply keys; checking the comment as usual');
    return false;
  }
  const nowMs = now().getTime();
  const found = (result && Array.isArray(result.successfulKeys) ? result.successfulKeys : []).filter(
    (item) => item && (item.key === guard || item.key === marker)
  );
  return found.some((item) => recent(item.value, nowMs));
};
