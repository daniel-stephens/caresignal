// The rules for "Send reply" (issue #40), shared by the panel (to warn the
// agent before they press Send) and the sendReply resolver (which checks the
// text again, because a resolver must never trust what the browser sends).
//
// Plain JavaScript with no imports, so the UI bundle, the function bundle and
// the tests can all use it.

// The longest reply CareSignal will send. Jira keeps a comment body to at
// most 32,767 characters (the "jira.text.field.character.limit" default of
// Jira Cloud). We stop a little below that, so the plain text JSM turns into
// the stored comment can never go over the limit. A real reply is a few
// hundred characters; this is only a guard.
export const MAX_REPLY_CHARS = 32000;

// The error codes the check below gives. The panel has its own text for each
// (see replyErrorText in ../frontend/view.js).
export const REPLY_EMPTY = 'reply-empty';
export const REPLY_TOO_LONG = 'reply-too-long';

/**
 * Check a reply before it is sent. Returns { ok: true, text } with the text
 * trimmed (that is exactly what is posted), or { ok: false, code } when it is
 * not a string, is empty or only spaces (REPLY_EMPTY), or is longer than
 * MAX_REPLY_CHARS after trimming (REPLY_TOO_LONG).
 */
export const checkReply = (value) => {
  if (typeof value !== 'string') return { ok: false, code: REPLY_EMPTY };
  const text = value.trim();
  if (text === '') return { ok: false, code: REPLY_EMPTY };
  if (text.length > MAX_REPLY_CHARS) return { ok: false, code: REPLY_TOO_LONG };
  return { ok: true, text };
};
