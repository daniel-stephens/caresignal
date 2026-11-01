// Process one Jira Service Management ticket: detect vulnerability signals,
// store the result on the issue, and (if escalated) quietly raise the priority
// and add an internal, agent-only note.
//
// This module deliberately does NOT import @forge/api. Callers inject a
// `requestJira(path, init)` function instead. That gives us two things:
//
//   1. The caller chooses who the request runs as. The issue-created trigger
//      has no user, so it passes an `asApp()` requester (see ../trigger.js).
//      The agent panel (a later issue) can pass an `asUser()` requester from a
//      resolver so Jira's own permission checks apply to the agent.
//   2. Unit tests can pass a fake requester and check every call we make
//      without touching a real Jira site.
//
// `requestJira` must behave like Forge's `requestJira`: it receives a path
// such as `/rest/api/3/issue/10001` plus fetch-style options, and resolves to
// a fetch-style Response ({ ok, status, headers, json(), text() }). Every path
// built here encodes its dynamic parts with encodeURIComponent, which is why
// the trigger adapter can safely wrap paths with `assumeTrustedRoute`.

import { hasCrisis, outcomeOf, isEscalatedOutcome } from '../detection/rules.js';
import { detect } from '../detection/index.js';
import { DEFAULT_TIMEOUT_MS } from '../detection/llm.js';
import { suggestPsr, cleanPsr, canScanText, psrNeedsFor } from '../detection/psr.js';
import { settingsOf, presetInfo } from '../shared/settings.js';
import { adfToText } from './adf.js';
import { applyCommentRecords, keepCommentEvidence } from '../detection/commentMerge.js';
import { reporterNames } from '../detection/allowlist.js';
import { fitProperty } from './propertySize.js';
import { ticketDetectionEvent, ticketActionEvents, noAudit } from '../audit/events.js';
import {
  MODERATED_TEXT,
  SUBJECT_PREFIX,
  COMMENT_PREFIX,
  isModerated,
  isModerationOnly,
  signalTitle,
} from '../shared/status.js';

// Issue property key. The `jira:entityProperty` module in manifest.yml indexes
// this property so JQL can query it.
export const PROPERTY_KEY = 'caresignal';

// Bump when the stored shape changes so readers can migrate old values.
// v2 added `crisis`, `priorityChecked` and `noteError`.
// v3 added `llmStatus`, `llmError` and a `source` on each signal.
// A v3 signal may also carry `reason: "moderated"` (a blocked AI check, issue
// #19), and `subjectEvidence`: quotes found only in the ticket summary (issue
// #20). Older readers ignore unknown fields, so these did not need a new
// version.
// Issue #25 added `psr`: suggested Priority Services Register needs, as
// [{ id, need, code?, why, summary? }]. It is a new field that older readers
// ignore, so the version stays 3. A property written before #25 has no
// `psr`; the panel then works the suggestions out from the stored signals.
// Issue #27 (customer comments) added, again without a new version:
//   - `comments`: one record per customer comment that had signals (at most
//     20), see ./processComment.js. A record holds no quotes;
//   - `quietComments`: the ids of comments that had no signals (at most
//     100), so they are not checked twice;
//   - on a signal, `commentEvidence` ([{ commentId, text }], quotes from
//     later comments), `fromComment: true` when a comment added the
//     category, `raisedByComment: true` when a comment only raised its
//     confidence, and `crisisFromComment: true` when a comment added the
//     crisis flag;
//   - on a PSR suggestion, `comment: true` when its quote is from a comment;
//   - `history`: earlier decisions, kept when a comment re-opens a dismissed
//     ticket.
// Issue #39 (outcomes; CareSignal never lowers urgency automatically, only
// a person can) added, again without a new version:
//   - `outcome`: "crisis" | "priority" | "none" as worked out from the
//     signals (see outcomeOf in ../detection/rules.js), or "support" when an
//     agent chose "Mark as support need" in the panel (see markSupport in
//     ../resolvers/panel.js). Indexed for JQL as caresignalOutcome;
//   - `supportMarked: true` with that "support": the mark is a person's
//     decision, recorded with `decidedBy`/`decidedAt` (status "confirmed")
//     and a `history` entry. Only such a property counts as support (see
//     outcomeFromProperty). `escalated` is then "false": the ticket left the
//     Priority Care queue. The priority is never changed for it;
//   - `suggestedOutcome: "support"`: the panel's calm suggestion ("This looks
//     like a request for an adjustment, not an emergency."), see detect in
//     ../detection/index.js. A suggestion only: escalation is unchanged;
//   - `supportEligible`: true | false, whether the ticket text is on the
//     support allowlist with no harm now (see ../detection/allowlist.js).
//     Missing (older properties) means false;
//   - `supportBlockedByComment`: true once a customer comment brought new
//     information (see processComment). The suggestion never comes back
//     after that, not even when the ticket is checked again. Never cleared.
//   `escalated` keeps its meaning for JQL: the ticket is in the Priority Care
//   queue (priority or crisis, and not marked as a support need). A property
//   written before #39 has no `outcome`; readers work it out from the
//   signals (see outcomeFromProperty).
// Issue #46 (compliance report) added `firstDetectedAt`, when the first
// signal was found, set once, and `firstDetectedAtFrom: 'detectedAt'` when
// it was copied from a pre-#46 `detectedAt` (see firstDetectedAtFor). No
// new version.
// Every write goes through fitProperty (./propertySize.js), which keeps the
// value well under Jira's 32 KB limit.
export const PROPERTY_VERSION = 3;

/**
 * True when an agent marked this ticket as a support need (issue #39, see
 * markSupport in ../resolvers/panel.js): `outcome: "support"` together with
 * `supportMarked: "true"` (or `true`, as the round 4 build stored it), and no
 * crisis. A "support" written by an earlier
 * build of PR #52 (no `supportMarked`) does not count: CareSignal never
 * lowers urgency automatically.
 */
export const isMarkedSupport = (property) =>
  Boolean(property) &&
  property.outcome === 'support' &&
  isTrue(property.supportMarked) &&
  property.crisis !== 'true' &&
  !hasCrisis(property.signals);

/**
 * The outcome of a stored property: "support" only when an agent marked it
 * (see isMarkedSupport); otherwise worked out from its signals, which always
 * gives crisis, priority or none, exactly as before issue #39.
 */
export const outcomeFromProperty = (property) => (isMarkedSupport(property) ? 'support' : outcomeOf(property && property.signals));

// Statuses that mean a person has already made a decision. Re-processing must
// never overwrite these.
export const DECIDED_STATUSES = ['confirmed', 'dismissed'];

// Priority set on escalated tickets (only ever raised, never lowered). Since
// issue #37 an admin can choose another one (settings.targetPriority, matched
// by id or name); this is the default, matched by name as before.
export const TARGET_PRIORITY = 'High';

// Every note we post starts with this exact text. Before posting, we look for
// it in the existing internal comments, so a crash or a retry can never
// produce a second note. Plain words only, so Jira's wiki markup leaves it
// unchanged.
export const NOTE_MARKER = 'CareSignal internal note';

// The note added for a later customer comment (issue #27) starts with this
// text and then "(comment <id>)". It does not contain NOTE_MARKER, so the
// duplicate check for the first note never mistakes a comment note for it.
export const COMMENT_NOTE_MARKER = 'CareSignal comment note';

// Error code used when Jira created our note as a PUBLIC comment. We delete it
// straight away and remember the code in the property, so we never try again
// on this ticket (trying again would risk another public comment).
export const COMMENT_NOT_INTERNAL = 'comment-not-internal';

// Booleans are stored as the strings "true" / "false".
//
// Why: Jira's entity property index supports the types number, string, text,
// user and date; there is no boolean type. Indexing these fields as `string`
// and storing string values makes exact-match JQL reliable:
//
//   issue.property[caresignal].escalated = "true"
//   caresignalEscalated = "true"                      (same, via searchAlias)
//   caresignalFlagged = "true" AND caresignalStatus = "pending"
//   caresignalCategory = "medical"                    (matches any array item)
//   caresignalCrisis = "true"                         (possible risk to life)
//
// Readers should compare with `=== 'true'` (see `isTrue` below) rather than
// relying on truthiness, because the string "false" is truthy in JavaScript.
const bool = (value) => (value ? 'true' : 'false');
export const isTrue = (value) => value === true || value === 'true';

const FIELDS = ['summary', 'description', 'priority', 'project', 'reporter'];

const defaultLogger = console;

// Time budget. A Forge function (this includes the product-event trigger) is
// stopped after 25 s (Forge invocation limits, checked Oct 31, 2026). We aim
// to finish within TIME_BUDGET_MS so a cold start or slow log flush still
// fits, and keep RESERVE_AFTER_LLM_MS for the Jira calls that come after
// detection (property, edit metadata, priority, comments, note, property).
// The LLM gets whatever is left, at most DEFAULT_TIMEOUT_MS (8 s). With less
// than MIN_LLM_MS left, the LLM is skipped and the rules are used on their own.
export const TIME_BUDGET_MS = 20000;
export const RESERVE_AFTER_LLM_MS = 8000;
export const MIN_LLM_MS = 1500;

/**
 * How long the LLM may take, given when processing started. Returns 0 when
 * there is not enough time left to make a call worth it.
 */
export const llmTimeBudget = (startedMs, nowMs, maxMs = DEFAULT_TIMEOUT_MS, reserveMs = RESERVE_AFTER_LLM_MS) => {
  const left = startedMs + TIME_BUDGET_MS - reserveMs - nowMs;
  const allowed = Math.min(maxMs, left);
  return allowed >= MIN_LLM_MS ? allowed : 0;
};

// Default wait (seconds) when Jira asks us to slow down but gives no
// Retry-After header.
export const DEFAULT_RETRY_AFTER = 30;

/**
 * True for errors worth retrying later: rate limiting (429) and Jira-side
 * failures (5xx). A 4xx such as 403 or 404 would fail the same way next time.
 */
export const isTransientStatus = (status) => status === 429 || (typeof status === 'number' && status >= 500);

/**
 * Read the Retry-After header as a number of seconds. Jira sends a number of
 * seconds, but the HTTP standard also allows a date, so we accept both.
 * Returns undefined when there is no usable header.
 */
export const retryAfterSeconds = (response, nowMs = Date.now()) => {
  let raw = null;
  try {
    raw = response && response.headers && typeof response.headers.get === 'function' ? response.headers.get('Retry-After') : null;
  } catch {
    return undefined;
  }
  if (raw == null || raw === '') return undefined;
  if (/^\d+$/.test(String(raw).trim())) {
    const seconds = Number.parseInt(raw, 10);
    return seconds > 0 ? seconds : undefined;
  }
  const date = Date.parse(raw);
  if (Number.isNaN(date)) return undefined;
  const seconds = Math.ceil((date - nowMs) / 1000);
  return seconds > 0 ? seconds : undefined;
};

// Build a readable error for a failed REST call. The error carries `status`
// (and `retryAfter` when Jira sent one) so callers can decide whether to
// retry. The message may contain a short Jira error body; it is returned to
// the caller but never written to the logs (see `errorSummary`).
export const failure = async (what, response) => {
  let detail = '';
  try {
    detail = await response.text();
  } catch {
    // Ignore: body may be unreadable.
  }
  const error = new Error(`${what} failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
  error.status = response.status;
  const retryAfter = retryAfterSeconds(response);
  if (retryAfter !== undefined) error.retryAfter = retryAfter;
  return error;
};

// Short, privacy-safe description of an error for logs: our own error code or
// the HTTP status, never a response body.
export const errorSummary = (error) =>
  error && error.code ? error.code : error && error.status ? `HTTP ${error.status}` : 'unexpected error';

export const jsonInit = (method, body) => ({
  method,
  headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export const GET = { method: 'GET', headers: { Accept: 'application/json' } };

export const issuePath = (issueId) => `/rest/api/3/issue/${encodeURIComponent(issueId)}`;

// ---------------------------------------------------------------------------
// Priority helpers
// ---------------------------------------------------------------------------

/**
 * Position of a priority in a list ordered highest first, matching by id or
 * (case-insensitive) name. Returns -1 when it is not in the list.
 */
export const priorityIndex = (priority, ordered) => {
  if (!priority || !Array.isArray(ordered)) return -1;
  const name = typeof priority === 'string' ? priority : priority.name;
  const id = typeof priority === 'string' ? undefined : priority.id;
  return ordered.findIndex(
    (p) => (id != null && String(p.id) === String(id)) || (name && p.name && p.name.toLowerCase() === name.toLowerCase())
  );
};

/**
 * Decide whether moving from `current` to `target` is a raise.
 *
 * `ordered` is the list of priorities this issue may use, taken from
 * `GET /rest/api/3/issue/{id}/editmeta` (`fields.priority.allowedValues`).
 *
 * ASSUMPTION: Jira lists allowedValues in the priority scheme's order, most
 * urgent first. Jira does not document this order. It matches what the Jira
 * UI shows, but it must be checked on a live site (see the PR notes).
 *
 * Returns false when the target is not allowed for this issue, or when the
 * current priority is not in the list (we would rather leave it alone than
 * risk lowering it). A ticket with no priority at all is raised.
 */
export const shouldRaisePriority = (current, target, ordered) => {
  const targetIndex = priorityIndex(target, ordered);
  if (targetIndex === -1) return false;
  if (!current) return true;
  const currentIndex = priorityIndex(current, ordered);
  if (currentIndex === -1) return false;
  return targetIndex < currentIndex;
};

/**
 * The priorities this issue can be set to, or null when the priority field is
 * not editable on this issue (not on the edit screen, or no permission).
 *
 * `GET /rest/api/3/issue/{id}/editmeta` needs only `read:jira-work`, and it
 * lists only the values valid in this issue's priority scheme, so the PUT
 * that follows cannot be rejected for using a priority outside the scheme.
 * (The old `GET /rest/api/3/priority` is deprecated, and its replacement
 * `/priority/search` needs `manage:jira-configuration`.)
 */
export const fetchAllowedPriorities = async (requestJira, issueId) => {
  const response = await requestJira(`${issuePath(issueId)}/editmeta`, GET);
  if (!response.ok) throw await failure('Fetching edit metadata', response);
  const meta = await response.json();
  const priority = meta && meta.fields && meta.fields.priority;
  return priority && Array.isArray(priority.allowedValues) ? priority.allowedValues : null;
};

// ---------------------------------------------------------------------------
// The crisis override (PR #43 review, item 1)
//
// A crisis (any signal with `crisis`, a possible risk to life) always gets
// the internal note and always has its priority raised, whatever the "Raise
// the priority" and "Add an internal note" settings say. Those two settings
// apply to non-crisis escalations only. Both actions are internal and can be
// undone; a missed crisis cannot. With the default settings (both on, target
// "High") nothing changes: the same calls, the same note, the same property.
//
// The crisis priority is at least "High". An admin can set the target to any
// of the site's priorities, including "Low", which would quietly mean a
// crisis is never raised (we only ever raise). So for a crisis:
//   - a target at or above "High" in this issue's list is used as it is;
//   - a target below "High", or one this issue does not allow, becomes
//     "High" from the allowed values;
//   - when the list has no "High", "Highest" is the floor instead;
//   - when it has neither, the configured target is used as it is (or left
//     alone if not allowed), because we cannot tell which values are urgent.
// We do not take "the first value in the list" as the floor: Jira does not
// document the order of allowedValues (see shouldRaisePriority).
// ---------------------------------------------------------------------------

// The floor for a crisis, by name, in order of preference.
export const CRISIS_FLOOR = ['High', 'Highest'];

const priorityName = (priority) =>
  typeof priority === 'string' ? priority : priority && typeof priority.name === 'string' ? priority.name : '';

/** True when the target is named "High" or "Highest" (case-insensitive). */
export const isCrisisLevel = (priority) => CRISIS_FLOOR.some((name) => priorityName(priority).trim().toLowerCase() === name.toLowerCase());

/**
 * The priority a crisis is raised to, from this issue's allowed values: the
 * configured target, but never below the crisis floor (see above). Returns
 * one of `allowed`, or undefined when there is nothing to raise to.
 */
export const crisisTarget = (targetPriority, allowed) => {
  if (!Array.isArray(allowed)) return undefined;
  const target = priorityIndex(targetPriority, allowed);
  const high = priorityIndex(CRISIS_FLOOR[0], allowed);
  const floor = high !== -1 ? high : priorityIndex(CRISIS_FLOOR[1], allowed);
  if (target === -1) return high !== -1 ? allowed[high] : undefined;
  if (floor === -1 || target <= floor) return allowed[target];
  return allowed[floor];
};

/**
 * Which actions to take for one escalation. `crisis` forces both, with the
 * crisis floor on the priority; otherwise the settings decide.
 *
 * @returns {{ raisePriority: boolean, addNote: boolean, targetPriority, crisis: boolean }}
 */
export const actionsFor = (settings, { crisis = false } = {}) => {
  const s = settingsOf(settings);
  return {
    raisePriority: crisis || s.raisePriority,
    addNote: crisis || s.addNote,
    targetPriority: s.targetPriority,
    crisis: Boolean(crisis),
  };
};

/**
 * Is the priority still to be checked? Normally once per ticket
 * (`priorityChecked`), so a later manual lowering is respected. One
 * exception: a crisis after a check whose target may have been below the
 * crisis floor (the target is not named "High" or "Highest"), and no crisis
 * check yet (`crisisPriorityChecked`). With the default target, "High", this
 * is exactly `priorityChecked !== true`, as before.
 */
export const priorityOpen = (property, { crisis = false, targetPriority } = {}) =>
  (property && property.priorityChecked) !== true ||
  (crisis && property.crisisPriorityChecked !== true && !isCrisisLevel(targetPriority));

/**
 * Raise the priority to `targetPriority` (a name, or { id, name } from the
 * settings; TARGET_PRIORITY by default) when that is a raise. A target this
 * issue's priority scheme does not allow is left alone. With `crisis`, the
 * target is never below the crisis floor (see crisisTarget).
 */
export const raisePriority = async (requestJira, issueId, current, targetPriority = TARGET_PRIORITY, { crisis = false } = {}) => {
  const allowed = await fetchAllowedPriorities(requestJira, issueId);
  if (!allowed) return { raised: false, reason: 'priority-not-editable' };

  const target = crisis ? crisisTarget(targetPriority, allowed) : allowed[priorityIndex(targetPriority, allowed)];
  if (!target) return { raised: false, reason: 'target-not-allowed' };
  if (!shouldRaisePriority(current, target, allowed)) return { raised: false, reason: 'already-same-or-higher' };

  const response = await requestJira(issuePath(issueId), jsonInit('PUT', { fields: { priority: { id: String(target.id) } } }));
  if (!response.ok) throw await failure('Raising priority', response);
  return { raised: true };
};

// ---------------------------------------------------------------------------
// Internal note
// ---------------------------------------------------------------------------

const NOTE_INTRO = 'possible vulnerability signals in this ticket. This note is internal and not visible to the customer.';
const NOTE_CRISIS =
  'One or more signals suggest a possible risk to life. Please follow your crisis procedure first.';
const NOTE_MODERATED_CRISIS =
  'The AI check was blocked, which can happen when a ticket mentions self-harm. Please read the ticket carefully and follow your crisis procedure if it is needed.';
export const NOTE_OUTRO =
  'Please review the CareSignal panel on this ticket and confirm or dismiss. Signals support, never replace, the judgement of a trained person.';

// The JSM comment body is a plain string that Jira renders as wiki markup.
// Evidence is customer text, so it must not be able to change how the note
// looks. Two steps:
//   1. Line breaks (and any spaces around them) become one space. Wiki markup
//      for bullets ("* "), numbered lists ("# "), headings ("h1. ") and quotes
//      ("bq. ") only works at the start of a line, so a quote that stays on
//      its own bullet line cannot add a fake bullet or heading.
//   2. Characters that start wiki formatting get a backslash in front, so they
//      show as typed: {macros}, [links], |tables|, !images!, *bold*,
//      _italic_, +underline+, ^sup^, ~sub~, # and the backslash itself.
//      Two very common characters are escaped only where they can format:
//      "-" when it is not inside a word (so "self-harm" stays as it is, but
//      "-strike-" and "---" are escaped), and "?" only as "??" (citation).
// Bare web addresses are still shown as links by Jira; there is no escape for
// that in wiki markup.
const LINE_BREAKS = /\s*(?:\r\n|[\r\n\u0085\u2028\u2029])\s*/gu;
const WIKI_SPECIAL = /[{}[\]|!\\*_+^~#]|\?\?|(?<![\p{L}\p{N}])-|-(?![\p{L}\p{N}])/gu;
export const escapeWiki = (text) =>
  String(text)
    .replace(LINE_BREAKS, ' ')
    .replace(WIKI_SPECIAL, (match) => match.replace(/./gu, (ch) => `\\${ch}`));

// A blocked AI check on its own (see MODERATION_SIGNAL) is not a finding, so
// its line is MODERATED_TEXT, never "Serious illness or medical dependency".
// When the block was merged into a signal the rules found, MODERATED_TEXT is
// added after that signal's quotes.
// A crisis signal is headed "Possible risk to life", not its category name
// (see signalTitle). A quote from the ticket summary is shown as
// Summary: "...", after the description quotes.
export const signalLine = (signal) => {
  if (isModerationOnly(signal)) return MODERATED_TEXT;
  const quotes = [
    ...(Array.isArray(signal.evidence) ? signal.evidence : []).map((e) => `"${escapeWiki(e)}"`),
    ...(Array.isArray(signal.subjectEvidence) ? signal.subjectEvidence : []).map(
      (e) => `${SUBJECT_PREFIX}: "${escapeWiki(e)}"`
    ),
    // Quotes from later customer comments (issue #27).
    ...(Array.isArray(signal.commentEvidence) ? signal.commentEvidence : [])
      .filter((e) => e && typeof e.text === 'string' && e.text)
      .map((e) => `${COMMENT_PREFIX}: "${escapeWiki(e.text)}"`),
  ];
  const evidence = quotes.length ? `: ${quotes.join('; ')}` : '';
  const moderated = isModerated(signal) ? ` ${MODERATED_TEXT}` : '';
  return `${signalTitle(signal)} (${signal.confidence} confidence)${evidence}${moderated}`;
};

// The crisis line. When every crisis flag comes from a blocked AI check, the
// note does not claim a risk was found in the ticket.
export const crisisLine = (signals) => {
  if (!hasCrisis(signals)) return [];
  const realCrisis = signals.some((s) => s && s.crisis === true && !isModerated(s));
  return ['', realCrisis ? NOTE_CRISIS : NOTE_MODERATED_CRISIS];
};

// The Priority Services Register line (issue #25): one line naming the
// suggested needs, or nothing when there are none. The need names are our own
// text, but they are escaped like customer text anyway, so a future need name
// with a "-" or "*" cannot change how the note looks.
const NOTE_PSR_PREFIX = 'Possible Priority Services Register needs to discuss with the customer (only register with their consent)';
export const psrLine = (psr) => {
  const needs = (Array.isArray(psr) ? psr : []).filter((p) => p && typeof p.need === 'string' && p.need);
  return needs.length ? ['', `${NOTE_PSR_PREFIX}: ${needs.map((p) => escapeWiki(p.need)).join('; ')}`] : [];
};

/**
 * The regulator line after NOTE_OUTRO for an industry preset (issue #37), as
 * a list of lines: [] for energy, so the energy note is exactly the note
 * from before #37.
 */
export const noteFooterLines = (preset) => {
  const footer = presetInfo(preset).noteFooter;
  return footer ? [footer] : [];
};

/**
 * Plain-text body of the internal note: the categories found, the evidence
 * phrases, a crisis line when any signal carries `crisis`, a Priority
 * Services Register line when `psr` has suggestions, and a pointer to the
 * CareSignal panel. Evidence is quoted exactly as detected (short snippets,
 * never the full ticket). `preset` adds that industry's regulator line at
 * the end (none for energy, see noteFooterLines).
 */
export const buildNoteText = (signals, { psr, preset } = {}) =>
  [
    `${NOTE_MARKER}: ${NOTE_INTRO}`,
    ...crisisLine(signals),
    '',
    ...signals.map((s) => `* ${signalLine(s)}`),
    ...psrLine(psr),
    '',
    NOTE_OUTRO,
    ...noteFooterLines(preset),
  ].join('\n');

/**
 * Look for a note we already posted (it starts with NOTE_MARKER, or with the
 * `marker` passed in) among the 100 newest comments. Only an internal comment
 * (`jsdPublic === false`) counts. Returns its id, or null.
 *
 * This is the second guard against duplicate notes. The first is the
 * `noteCommentId` in our issue property, but a crash or timeout between
 * posting the comment and saving the property would lose that id.
 * `GET /rest/api/3/issue/{id}/comment` needs only `read:jira-work`.
 */
export const findExistingNote = async (requestJira, issueId, marker = NOTE_MARKER) => {
  const response = await requestJira(`${issuePath(issueId)}/comment?orderBy=-created&maxResults=100`, GET);
  if (!response.ok) throw await failure('Checking existing comments', response);
  const page = await response.json();
  const match = ((page && page.comments) || []).find(
    (c) => c && c.jsdPublic === false && adfToText(c.body).includes(marker)
  );
  return match && match.id != null ? String(match.id) : null;
};

// Delete a comment that came back public. Returns true when it was deleted.
// `DELETE /rest/api/3/issue/{id}/comment/{commentId}` needs `write:jira-work`.
const deleteComment = async (requestJira, issueId, commentId) => {
  try {
    const response = await requestJira(`${issuePath(issueId)}/comment/${encodeURIComponent(commentId)}`, {
      method: 'DELETE',
    });
    return response.ok;
  } catch {
    return false;
  }
};

/**
 * Post the internal note and return its comment id.
 *
 * We use the documented Jira Service Management endpoint
 * `POST /rest/servicedeskapi/request/{issueIdOrKey}/comment` with
 * `{ body, public: false }` (scope `write:servicedesk-request`). The Jira
 * platform docs say this is the way to create a comment that is not visible
 * to the customer. The other route (platform comment API plus the
 * `sd.public.comment` property) is not documented, so we do not use it.
 *
 * Customer privacy comes first: the note quotes health, money or abuse
 * evidence. So we still check the response. If it does not say
 * `public: false`, we delete the comment at once and throw an error with
 * code `comment-not-internal`. The caller stores that code so we never try
 * again on this ticket.
 */
export const addInternalNote = (requestJira, issueId, signals, { psr, preset } = {}) =>
  postInternalNote(requestJira, issueId, buildNoteText(signals, { psr, preset }));

/**
 * Post `text` as an internal note and return its comment id. The checks are
 * the ones described for addInternalNote above; the comment trigger (issue
 * #27) uses this directly with its own note text.
 */
export const postInternalNote = async (requestJira, issueId, text) => {
  const response = await requestJira(
    `/rest/servicedeskapi/request/${encodeURIComponent(issueId)}/comment`,
    jsonInit('POST', { body: text, public: false })
  );
  if (!response.ok) throw await failure('Adding internal note', response);

  const comment = (await response.json()) || {};
  if (comment.public === false && comment.id != null) return String(comment.id);

  const deleted = comment.id != null && (await deleteComment(requestJira, issueId, String(comment.id)));
  const error = new Error(`Internal note was not internal; ${deleted ? 'it was deleted' : 'DELETE FAILED, check the ticket'}`);
  error.code = COMMENT_NOT_INTERNAL;
  error.deleted = deleted;
  throw error;
};

// ---------------------------------------------------------------------------
// Issue property
// ---------------------------------------------------------------------------

const propertyPath = (issueId) => `${issuePath(issueId)}/properties/${encodeURIComponent(PROPERTY_KEY)}`;

// Read the existing property, or null when it has never been set.
export const readProperty = async (requestJira, issueId) => {
  const response = await requestJira(propertyPath(issueId), GET);
  if (response.status === 404) return null;
  if (!response.ok) throw await failure('Reading CareSignal property', response);
  const body = await response.json();
  return body ? body.value : null;
};

// Every write is trimmed to fit first (see ./propertySize.js), so a long
// comment thread can never push the property over Jira's 32 KB limit.
export const writeProperty = async (requestJira, issueId, value) => {
  const response = await requestJira(propertyPath(issueId), jsonInit('PUT', fitProperty(value)));
  if (!response.ok) throw await failure('Storing CareSignal property', response);
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * The `firstDetectedAt` field for a property this run writes (issue #46), as
 * an object to spread: { firstDetectedAt }, or {} for a ticket with no
 * signal yet.
 *
 * Why: `detectedAt` is rewritten every time processIssue runs (a trigger
 * retry, the panel's "Check this ticket"), so a time measured from it would
 * shift after a re-run. `firstDetectedAt` is set once and never moved:
 *   - already set: kept as it is, with its `firstDetectedAtFrom` marker
 *     when it has one;
 *   - not set, but the stored property is already flagged (written before
 *     #46): its `detectedAt`, the earliest time we still know, with
 *     `firstDetectedAtFrom: 'detectedAt'`. That `detectedAt` is the last
 *     run's time, which an earlier re-run may already have moved, so the
 *     marker lets the report keep counting the ticket as a fallback ("may
 *     be shorter than it really was"; decisionStart in ../report/figures.js);
 *   - not set, and this run finds the first signal: this run's time, with
 *     no marker (it is the real first detection).
 * A later customer comment that brings the first signal sets it too (see
 * mergeCommentIntoProperty in ./processComment.js). Both fields are small
 * top-level values, which fitProperty (./propertySize.js) never trims.
 */
export const FIRST_DETECTED_FROM_DETECTED_AT = 'detectedAt';
export const firstDetectedAtFor = (prior, flagged, detectedAt) => {
  const isTime = (value) => typeof value === 'string' && value !== '';
  if (prior && isTime(prior.firstDetectedAt)) {
    return {
      firstDetectedAt: prior.firstDetectedAt,
      ...(prior.firstDetectedAtFrom === FIRST_DETECTED_FROM_DETECTED_AT ? { firstDetectedAtFrom: FIRST_DETECTED_FROM_DETECTED_AT } : {}),
    };
  }
  if (!flagged) return {};
  const earlier = prior && isTrue(prior.flagged) && isTime(prior.detectedAt) ? prior.detectedAt : null;
  return earlier ? { firstDetectedAt: earlier, firstDetectedAtFrom: FIRST_DETECTED_FROM_DETECTED_AT } : { firstDetectedAt: detectedAt };
};

/**
 * Detect, store and act on one issue.
 *
 * @param {string|number} issueId  Issue id or key.
 * @param {object} options
 * @param {Function} options.requestJira  (path, init) => Promise<Response>.
 *        Pass `asApp()` from a trigger, `asUser()` from a resolver.
 * @param {object} [options.logger]       Defaults to console.
 * @param {Function} [options.now]        Returns a Date; injectable for tests.
 * @param {boolean|object} [options.llm]  false (default): phrase rules only.
 *        true: rules + Forge LLM. An object: rules + LLM with these options
 *        for detectWithLlm (for example { client } in tests). The LLM gets
 *        the time left in the budget (see llmTimeBudget), and any failure
 *        falls back to the rules only.
 * @param {Function} [options.clock]      Returns ms (Date.now); for tests.
 * @param {object} [options.settings]     The CareSignal settings (issue #37),
 *        loaded once by the caller for this invocation. Defaults to
 *        DEFAULT_SETTINGS (today's behaviour). They decide:
 *          - the industry preset: the PSR needs list (or no `psr` at all
 *            for a preset without a register) and the note's wording;
 *          - raisePriority / targetPriority: whether and to what the
 *            priority is raised;
 *          - addNote: whether the internal note is added;
 *          A crisis overrides the two actions: it always gets the note and
 *          a priority of at least "High" (see actionsFor, crisisTarget);
 *          - aiCheck: off means no LLM, whatever `llm` says.
 *        Detection itself is the same for every setting.
 *
 * @returns {Promise<object>} { outcome, reason?, property?, errors[] } where
 *   outcome is 'stored' or 'skipped'. Each error is
 *   { action, code?, message, status?, retryAfter?, transient }.
 *
 * Stored property shape (issue property `caresignal`):
 *   {
 *     version: 2,
 *     flagged: "true" | "false",        // any signal at all
 *     escalated: "true" | "false",      // any medium/high signal, unless an
 *                                       // agent marked a support need
 *     outcome: "crisis" | "priority" | "support" | "none",  // issue #39;
 *                                       // "support" only from an agent
 *     suggestedOutcome?: "support",     // issue #39: the panel suggestion
 *     crisis: "true" | "false",         // any signal marks a risk to life
 *     categories: ["medical", ...],
 *     signals: [...],                   // merged rule + LLM signals, each with
 *                                       // `source` (rules/llm/both); evidence
 *                                       // snippets only, never the full text;
 *                                       // quotes found only in the summary
 *                                       // are in `subjectEvidence`
 *     psr: [{ id, need, code?, why, summary? }],  // suggested Priority
 *                                       // Services Register needs; `why` is
 *                                       // the evidence quote behind each
 *     llmStatus: "off" | "ok" | "failed" | "skipped",  // skipped: no time left
 *     llmError: string | null,          // short code when llmStatus is failed
 *     status: "pending" | "clear" | "confirmed" | "dismissed",
 *     detectedAt: ISO timestamp,        // this run; rewritten on every run
 *     firstDetectedAt?: ISO timestamp,  // first signal found; set once
 *                                       // (issue #46, firstDetectedAtFor)
 *     firstDetectedAtFrom?: "detectedAt", // firstDetectedAt was copied from
 *                                       // a pre-#46 detectedAt
 *     priorityChecked: boolean,         // we made our one priority decision;
 *                                       // never evaluated again, so a later
 *                                       // manual lowering is respected
 *     priorityRaised: boolean,          // we changed the priority
 *     crisisPriorityChecked?: true,     // a crisis re-check ran (only when
 *                                       // the target is not High/Highest,
 *                                       // see priorityOpen)
 *     noteCommentId: string | null,     // id of our internal note, if added
 *     noteError: "comment-not-internal" | null  // never post again if set
 *     comments?: [...],                 // customer comments with signals,
 *                                       // checked later (issue #27,
 *                                       // ./processComment.js)
 *     quietComments?: [id, ...],        // comments that had no signals
 *     history?: [...]                   // decisions undone by a comment
 *   }
 *
 * Order of work, chosen so a crash, timeout or retry at any point is safe:
 *   1. Write the property (status pending/clear) BEFORE any action, so the
 *      ticket shows up in JQL even if an action later times out. The
 *      property is read again just before this write, and the result is
 *      merged onto that fresh copy (see step 5 below).
 *   2. Raise the priority, at most once per ticket (`priorityChecked`).
 *   3. Post the note, unless we already have its id, or a note with our
 *      marker already exists, or a note once came back public.
 *   4. Write the property again with the results.
 *
 * If a person already confirmed or dismissed the signals, nothing is changed.
 */
export const processIssue = async (issueId, options = {}) => {
  const { requestJira, logger = defaultLogger, now = () => new Date(), llm: llmRequested = false, clock = Date.now } = options;
  // The audit log writer (issue #55, ../audit/log.js); never throws.
  const audit = options.audit || noAudit;
  const settings = settingsOf(options.settings);
  // The AI check setting can only turn the LLM off (issue #37).
  const llm = settings.aiCheck ? llmRequested : false;
  // The PSR needs list for the preset, or null when it has no register.
  const psrNeeds = psrNeedsFor(settings.preset);
  const startedMs = clock();
  if (typeof requestJira !== 'function') throw new TypeError('processIssue needs options.requestJira');
  if (issueId == null || issueId === '') throw new TypeError('processIssue needs an issue id');

  // 1. Fetch only the fields we need.
  const issueResponse = await requestJira(`${issuePath(issueId)}?fields=${FIELDS.join(',')}`, GET);
  if (!issueResponse.ok) throw await failure(`Fetching issue ${issueId}`, issueResponse);
  const issue = await issueResponse.json();
  const fields = issue.fields || {};

  // 2. Only Jira Service Management (service desk) projects.
  if (!fields.project || fields.project.projectTypeKey !== 'service_desk') {
    return { outcome: 'skipped', reason: 'not-service-desk', errors: [] };
  }

  // 3. Never overwrite a human decision.
  const existing = await readProperty(requestJira, issueId);
  if (existing && DECIDED_STATUSES.includes(existing.status)) {
    return { outcome: 'skipped', reason: 'already-decided', property: existing, errors: [] };
  }

  // 4. Detect. The text only lives in memory; we store evidence snippets.
  //    The summary and the description are passed apart, so evidence can
  //    prefer the description and show a summary quote as "Summary: ..."
  //    (see ../detection/subject.js).
  const ticket = { summary: fields.summary || '', description: adfToText(fields.description) };
  //    The LLM (when on) gets only the time left in the budget.
  let llmOption = false;
  let llmStatus = 'off';
  if (llm) {
    const base = llm === true ? {} : llm;
    const timeoutMs = llmTimeBudget(startedMs, clock(), base.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (timeoutMs > 0) llmOption = { ...base, timeoutMs };
    else llmStatus = 'skipped';
  }
  // The reporter's name lets their own sign-off pass the support allowlist
  // (issue #39, only used for the suggestion).
  const detection = await detect(ticket, { llm: llmOption, log: logger, names: reporterNames(fields.reporter) });

  // 5a. Read the property again, just before writing it. Detection can take
  //     up to 8 s (the LLM call), and on a retry of this trigger a customer
  //     comment (./processComment.js) or an agent's Confirm/Dismiss may have
  //     been stored in that time. The copy read in step 3 knows nothing of
  //     them, so everything that is not ours comes from this fresh copy:
  //     comment records, quiet comment ids, comment quotes, history, and the
  //     results of earlier actions. A decision that appeared is never
  //     overwritten. (Issue #27 review, item 1.) The gap left is one GET and
  //     one PUT; the comment trigger checks its own write and merges again
  //     if it lands in that gap.
  const fresh = await readProperty(requestJira, issueId);
  if (fresh && DECIDED_STATUSES.includes(fresh.status)) {
    return { outcome: 'skipped', reason: 'already-decided', property: fresh, errors: [] };
  }
  const prior = fresh || {};
  // Keep what later comments found (issue #27): re-apply their records to
  // the fresh ticket signals, then put back their quotes, which only live on
  // the stored signals. With no comments this is detection.signals.
  const signals = keepCommentEvidence(applyCommentRecords(detection.signals, prior.comments), prior.signals);
  if (llmOption) llmStatus = detection.llmStatus;
  const flagged = signals.length > 0;
  // The automated outcome (issue #39): crisis, priority or none, exactly as
  // the escalation before #39. CareSignal never lowers urgency on its own.
  const outcome = outcomeOf(signals);
  const escalated = isEscalatedOutcome(outcome);
  // The calm suggestion for the panel (issue #39), only for a priority
  // ticket with no abuse signal. A customer comment that brought new
  // information (`supportBlockedByComment`, see processComment) blocks it
  // for good, so checking the ticket again cannot bring it back.
  const blockedByComment = prior.supportBlockedByComment === true;
  const suggested =
    detection.suggestedOutcome === 'support' &&
    !blockedByComment &&
    outcome === 'priority' &&
    !signals.some((s) => s.category === 'abuse');

  const detectedAt = now().toISOString();
  // A v1 property has no priorityChecked. If we raised the priority then, we
  // clearly checked it then.
  const property = {
    version: PROPERTY_VERSION,
    flagged: bool(flagged),
    escalated: bool(escalated),
    crisis: bool(hasCrisis(signals)),
    categories: signals.map((s) => s.category),
    signals,
    // Suggested Priority Services Register needs, worked out from the
    // evidence quotes above (see ../detection/psr.js). Never a registration.
    // A few needs that no signal covers (young children, pensionable age,
    // life changes, English) are also looked for in the summary and
    // description, but only when there is a signal; only the matching
    // sentence is stored (issue #28). This run cannot see the customer's
    // comments, so suggestions that came from a comment are kept, and the
    // quotes a quiet comment left in `pendingPsr` are checked too (see
    // pendingFromTexts in ../detection/psr.js).
    // A preset with no register (telecoms, financial services) stores no
    // `psr` at all (issue #37).
    ...(psrNeeds
      ? {
          psr: suggestPsr(signals, {
            texts: [{ text: ticket.description }, { text: ticket.summary, summary: true }],
            earlier: (Array.isArray(prior.psr) ? prior.psr : []).filter((p) => p && p.comment === true),
            pending: prior.pendingPsr,
            needs: psrNeeds,
          }),
        }
      : {}),
    llmStatus,
    llmError: detection.llmError || null,
    status: flagged ? 'pending' : 'clear',
    detectedAt,
    // Set once, when the first signal is found (issue #46).
    ...firstDetectedAtFor(prior, flagged, detectedAt),
    priorityChecked: prior.priorityChecked === true || prior.priorityRaised === true,
    priorityRaised: prior.priorityRaised === true,
    ...(prior.crisisPriorityChecked === true ? { crisisPriorityChecked: true } : {}),
    noteCommentId: prior.noteCommentId || null,
    noteError: prior.noteError || null,
    // Kept from the fresh copy, only when there are some (issue #27).
    ...(Array.isArray(prior.comments) && prior.comments.length ? { comments: prior.comments } : {}),
    ...(Array.isArray(prior.quietComments) && prior.quietComments.length ? { quietComments: prior.quietComments } : {}),
    ...(Array.isArray(prior.history) && prior.history.length ? { history: prior.history } : {}),
    // Pending PSR quotes from quiet comments wait until a signal opens the
    // full-text scan; once it is open they are in `psr` above (issue #28).
    ...(!canScanText(signals) && Array.isArray(prior.pendingPsr) && prior.pendingPsr.length
      ? { pendingPsr: cleanPsr(prior.pendingPsr, psrNeeds || undefined) }
      : {}),
    // Issue #39. Last, so the fields above keep the order they always had.
    outcome,
    // Whether the whole ticket text (summary and description) is on the
    // support allowlist with no harm now (PR #52 review round 2). A property
    // without it (written before this field existed) counts as false.
    supportEligible: detection.supportEligible === true,
    ...(blockedByComment ? { supportBlockedByComment: true } : {}),
    // The panel's calm suggestion. A suggestion only: `escalated` above and
    // the actions below are exactly what they would be without it.
    ...(suggested ? { suggestedOutcome: 'support' } : {}),
  };

  // 5b. Store the result BEFORE acting. A failure here throws (the trigger
  //    retries on 429/5xx). The audit event (issue #55) is written only
  //    once the property is stored, so the log never holds a check that
  //    was not saved.
  await writeProperty(requestJira, issueId, property);
  await audit(ticketDetectionEvent(issueId, prior, property, detectedAt));
  if (!escalated) return { outcome: 'stored', property, errors: [] };
  // A crisis forces both actions; otherwise the settings decide (issue #37,
  // PR #43 review item 1). Both off and no crisis: nothing else to do.
  const actions = actionsFor(settings, { crisis: hasCrisis(signals) });
  if (!actions.raisePriority && !actions.addNote) return { outcome: 'stored', property, errors: [] };

  // 6. Quiet actions for escalated tickets. Each is independent: a failure is
  //    logged and recorded, and we still store the final property.
  const errors = [];
  const record = (action, error) => {
    errors.push({
      action,
      code: error.code,
      message: error.message,
      status: error.status,
      retryAfter: error.retryAfter,
      transient: isTransientStatus(error.status),
    });
    // Log only the code or HTTP status, never a response body.
    logger.error(`CareSignal: ${action} failed on ${issueId}: ${errorSummary(error)}`);
  };

  // Each action can be turned off in the settings (issue #37), except for a
  // crisis. A step that is off is skipped completely: nothing is recorded as
  // checked or posted, so turning it on again later works on the next run.
  if (actions.raisePriority && priorityOpen(property, actions)) {
    try {
      const result = await raisePriority(requestJira, issueId, fields.priority, actions.targetPriority, { crisis: actions.crisis });
      property.priorityRaised = property.priorityRaised || result.raised;
      property.priorityChecked = true;
      if (actions.crisis && !isCrisisLevel(actions.targetPriority)) property.crisisPriorityChecked = true;
      if (!result.raised) logger.info(`CareSignal: priority unchanged on ${issueId} (${result.reason})`);
    } catch (error) {
      record('priority', error);
      // A rate limit or outage decided nothing, so let a retry try again.
      // Any other failure (for example 400 or 403) counts as our one try.
      property.priorityChecked = !isTransientStatus(error.status);
    }
  }

  if (actions.addNote && !property.noteCommentId && !property.noteError) {
    try {
      property.noteCommentId =
        (await findExistingNote(requestJira, issueId)) ||
        (await addInternalNote(requestJira, issueId, signals, { psr: property.psr, preset: settings.preset }));
    } catch (error) {
      record('comment', error);
      if (error.code === COMMENT_NOT_INTERNAL) property.noteError = COMMENT_NOT_INTERNAL;
    }
  }

  // 7. Store the final result. A failure here is a real failure, so throw.
  //    Only the action results are new, so they are written on top of the
  //    property as it is NOW. A later customer comment (issue #27) or an
  //    agent's decision may have been stored since step 5, and writing our
  //    in-memory copy would wipe it. Issue properties have no compare-and-set,
  //    so a write in the short gap between this read and this write can still
  //    be lost; the comment trigger checks its own write and merges again if
  //    so (see ./processComment.js).
  const latest = await readProperty(requestJira, issueId);
  const final = latest
    ? {
        ...latest,
        // Never undo what another run (the comment trigger) already did.
        priorityChecked: property.priorityChecked || latest.priorityChecked === true,
        priorityRaised: property.priorityRaised || latest.priorityRaised === true,
        ...(property.crisisPriorityChecked || latest.crisisPriorityChecked === true ? { crisisPriorityChecked: true } : {}),
        noteCommentId: property.noteCommentId || latest.noteCommentId || null,
        noteError: property.noteError || latest.noteError || null,
      }
    : property;
  await writeProperty(requestJira, issueId, final);
  await audit(ticketActionEvents(issueId, prior, property, now().toISOString()));
  return { outcome: 'stored', property: final, errors };
};
