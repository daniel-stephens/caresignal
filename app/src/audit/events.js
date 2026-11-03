// Audit events (issue #55): what goes into the append-only audit log, and
// how each event gets its id.
//
// This file only BUILDS events. It is pure (no Forge import, no storage), so
// ../processing/processIssue.js and ./processComment.js can import it without
// pulling in @forge/kvs, and tests can check every event without a fake
// store. Writing happens in ./log.js, through the `audit` function the
// caller passes in.
//
// Event types
// -----------
//   detection  CareSignal checked a ticket (origin "ticket") or a customer
//              comment (origin "comment"): the categories with confidence,
//              crisis flag and source (rules, llm, both, or comment), and the
//              AI check status. A ticket with no signals is logged too
//              (categories []), because "checked, nothing found" is evidence.
//   decision   An agent pressed Confirm or Dismiss: the decision, the status
//              before it (so a switch from Confirm to Dismiss shows as one),
//              who decided (as a pseudonym, see below) and the time.
//   action     CareSignal raised the priority or added an internal note.
//   reopen     A later customer comment re-opened a dismissed ticket, or
//              one an agent had marked as a support need (previous
//              "support", issue #39).
//   support    An agent pressed "Mark as support need" (decision
//              "support-marked") or "Move back to Priority Care"
//              ("support-undone"), issue #39: the status before and after,
//              who acted (as a pseudonym, see below) and the time. CareSignal never lowers
//              urgency on its own, so this is the only way a ticket leaves
//              Priority Care, and every one is logged.
//   reply      An agent sent a reply to the customer from the panel ("Send
//              reply", issue #40; action "reply-sent"): the ticket, the id
//              of the public comment Jira created, who sent it (as a
//              pseudonym) and the time. Never the reply text.
//   settings   A Jira admin saved the CareSignal settings: which fields
//              changed, old and new values for the preset and the on/off
//              settings (the priority name is not recorded, as in the
//              settings log), who saved (as a pseudonym) and the revision.
//
// Never customer text
// -------------------
// No quote, summary, description, comment body, name or customer accountId
// ever goes into an event. cleanEvent() below is an allow-list: it copies
// only known fields, and every string must match a strict pattern (digits for
// Jira ids, a fixed list of words for categories and statuses, the
// pseudonym pattern for the agent or admin). Anything else is dropped, so
// even a bug in a caller cannot put free text in the log. The customer's
// accountId is never read here.
//
// No accountIds either (issue #62)
// --------------------------------
// The builders below take the agent's or admin's accountId as `by`, but the
// writer (./log.js) swaps it for that person's pseudonym
// (../privacy/staff.js) before cleanEvent() runs, and cleanEvent() keeps
// `by` only when it is a pseudonym. So a stored event never holds an
// accountId, and once Atlassian reports the account closed and the
// pseudonym's link is erased, the event is anonymous without being changed.
// For the same reason no event id is computed from an accountId: an id
// built from one could be checked against a guessed accountId.
//
// Idempotency
// -----------
// Forge retries a trigger up to four times, and processComment can run
// twice for one comment. Each event's id is a SHA-256 of what makes it one
// real change, never of the time the run happened:
//   detection (ticket)   issue, the stored signals before this run, the
//                        stored check's `detectedAt`, and the signals this
//                        run stores. A retry of the same transition starts
//                        from the same stored property, so it gives the same
//                        id; a later change (A to B, B to A, A to B again)
//                        starts from a different `detectedAt`, so each one
//                        gets its own. No change at all gives no event.
//   detection (comment)  issue and comment id: a comment is merged once.
//   reopen               issue and comment id.
//   action               issue, what was done, and the ticket or comment
//                        run that did it (and the note's own id for a note).
//   decision             issue, decision and the decision's time (not the
//                        agent: see "No accountIds either" above).
//   support              issue, "support-marked" or "support-undone", and
//                        the time; never the agent either (see
//                        supportEvent), so markSupport's own retries and a
//                        repair write it once.
//                        `decide` keeps one time across its own retries,
//                        and the panel can rebuild a missing one from the
//                        stored decidedBy/decidedAt (previous "unknown").
//   settings             the new revision and the save time.
//   reply                issue and the id of the comment Jira created (one
//                        send makes one comment); never the agent or the
//                        text.
// ./log.js writes with KVS `keyPolicy: 'FAIL_IF_EXISTS'`, so the second
// write of the same id changes nothing.
//
// SHA-256: the Forge Node.js runtime lets an app "import any built-in, local,
// or third-party Node modules" (Forge docs, Node.js runtime, checked 1 Nov
// 2026), so node:crypto's createHash is used here and for the report
// snapshots.

import { createHash } from 'node:crypto';
import { isPseudonym } from '../shared/accountId.js';

// Bump when the stored shape changes, so a reader can tell old events apart.
export const AUDIT_EVENT_VERSION = 1;

export const EVENT_TYPES = ['detection', 'decision', 'action', 'reopen', 'settings', 'support', 'reply'];

// Fixed words only. Categories are checked by shape, not against the list in
// ../detection/rules.js, so a new category from a later detection change is
// still logged (it is still a short lowercase key, never text).
const CATEGORY = /^[a-z][a-z_]{0,29}$/;
const CONFIDENCE = ['low', 'medium', 'high'];
const SOURCES = ['rules', 'llm', 'both', 'comment'];
const LLM_STATUSES = ['off', 'ok', 'failed', 'skipped'];
// 'unknown': a decision event rebuilt from the stored property, where the
// status before the decision is no longer known.
// 'support': a ticket an agent marked as a support need (issue #39).
const STATUSES = ['pending', 'clear', 'confirmed', 'dismissed', 'none', 'unknown', 'support'];
const DECISIONS = ['confirmed', 'dismissed', 'support-marked', 'support-undone'];
// 'reply-sent': an agent's "Send reply" (issue #40), on a 'reply' event.
const ACTIONS = ['priority-raised', 'note-added', 'reply-sent'];
const ORIGINS = ['ticket', 'comment'];
// Jira issue and comment ids are whole numbers.
const JIRA_ID = /^\d{1,20}$/;
// The panel may only know the issue key (for example "ES-12").
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,49}-\d{1,20}$/;
// Settings field names and their non-text values: a preset key, a boolean or
// a whole number (the audit log retention in years).
const SETTING_FIELD = /^[A-Za-z]{1,40}$/;
const SETTING_VALUE = /^[a-z]{1,20}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const oneOf = (list, value) => (list.includes(value) ? value : undefined);
const matches = (pattern, value) => (typeof value === 'string' && pattern.test(value) ? value : undefined);
const idOf = (value) => (value == null ? undefined : matches(JIRA_ID, String(value)));

/** SHA-256 of a string, as 64 lowercase hex characters. */
export const sha256Hex = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');

/** The event id: SHA-256 of the parts that make the event one real change. */
export const eventId = (parts) => sha256Hex(JSON.stringify(parts));

/**
 * The signal list an event stores: category, confidence, crisis, source.
 * Never a quote. A category a later comment added is marked source
 * "comment".
 */
export const signalSummary = (signals) =>
  (Array.isArray(signals) ? signals : [])
    .filter((s) => s && matches(CATEGORY, s.category))
    .map((s) => ({
      category: s.category,
      confidence: oneOf(CONFIDENCE, s.confidence) || 'low',
      crisis: s.crisis === true,
      source: s.fromComment === true ? 'comment' : oneOf(SOURCES, s.source) || 'rules',
    }))
    .sort((a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : 0));

// A stable key for "what the ticket shows": null when it was never checked.
const signature = (property) =>
  property && typeof property === 'object' && (property.status || property.signals)
    ? JSON.stringify(signalSummary(property.signals).map((s) => [s.category, s.confidence, s.crisis]))
    : null;

/**
 * Copy an event through the allow-list. Returns null when it is not a valid
 * event (no id, unknown type or a bad time). Unknown or malformed fields are
 * dropped, never stored.
 */
export const cleanEvent = (event) => {
  if (!event || typeof event !== 'object') return null;
  const type = oneOf(EVENT_TYPES, event.type);
  const id = matches(/^[0-9a-f]{64}$/, event.id);
  const at = matches(ISO_TIME, event.at);
  if (!type || !id || !at) return null;
  const out = { version: AUDIT_EVENT_VERSION, id, type, at };
  const put = (key, value) => {
    if (value !== undefined) out[key] = value;
  };
  put('issueId', idOf(event.issueId) || matches(ISSUE_KEY, event.issueId));
  put('origin', oneOf(ORIGINS, event.origin));
  put('commentId', idOf(event.commentId));
  if (Array.isArray(event.categories)) put('categories', signalSummary(event.categories));
  if (Array.isArray(event.changed)) put('changed', event.changed.filter((c) => matches(CATEGORY, c)));
  if (typeof event.crisis === 'boolean') put('crisis', event.crisis);
  if (typeof event.escalated === 'boolean') put('escalated', event.escalated);
  put('llmStatus', oneOf(LLM_STATUSES, event.llmStatus));
  put('decision', oneOf(DECISIONS, event.decision));
  put('previous', oneOf(STATUSES, event.previous));
  // The status after a support event (issue #39).
  put('status', oneOf(STATUSES, event.status));
  put('action', oneOf(ACTIONS, event.action));
  put('noteCommentId', idOf(event.noteCommentId));
  // Who acted: a staff pseudonym only, never an accountId (issue #62).
  put('by', isPseudonym(event.by) ? event.by : undefined);
  if (Number.isInteger(event.revision) && event.revision > 0) put('revision', event.revision);
  if (Array.isArray(event.fields)) put('fields', event.fields.filter((f) => matches(SETTING_FIELD, f)));
  if (Array.isArray(event.changes)) {
    put(
      'changes',
      event.changes
        .filter((c) => c && matches(SETTING_FIELD, c.field))
        .map((c) => {
          const value = (v) => (typeof v === 'boolean' || (Number.isInteger(v) && v >= 0 && v <= 1000) ? v : matches(SETTING_VALUE, v));
          const from = value(c.from);
          const to = value(c.to);
          return from !== undefined && to !== undefined ? { field: c.field, from, to } : { field: c.field };
        })
    );
  }
  return out;
};

// ---------------------------------------------------------------------------
// Builders, one per place an event comes from. Each returns an event, a list
// of events, or null/[] when there is nothing to log. They never throw.
// ---------------------------------------------------------------------------

/**
 * processIssue stored a check of the ticket. `prior` is the property it read
 * just before (or {}), `property` the one it stored. Null when the signals
 * did not change (a retry that found the same thing).
 */
export const ticketDetectionEvent = (issueId, prior, property, at) => {
  const before = signature(prior);
  const after = signature(property);
  if (!property || before === after) return null;
  return {
    id: eventId(['detection', String(issueId), 'ticket', before, (prior && prior.detectedAt) || null, after]),
    type: 'detection',
    origin: 'ticket',
    at,
    issueId,
    // Category, confidence, crisis and source only: never a quote.
    categories: signalSummary(property.signals),
    crisis: property.crisis === 'true' || property.crisis === true,
    escalated: property.escalated === 'true' || property.escalated === true,
    llmStatus: property.llmStatus,
  };
};

/**
 * processComment merged a comment with signals (`record`, see
 * mergeCommentIntoProperty). Also the re-open, when it re-opened a dismissed
 * ticket. The comment's own signals carry no quotes in the record.
 */
export const commentEvents = (issueId, commentId, record, { reopened = false } = {}, at) => {
  if (!record) return [];
  const events = [
    {
      id: eventId(['detection', String(issueId), 'comment', String(commentId)]),
      type: 'detection',
      origin: 'comment',
      at: typeof record.at === 'string' ? record.at : at,
      issueId,
      commentId,
      categories: signalSummary((Array.isArray(record.signals) ? record.signals : []).map((s) => ({ ...s, fromComment: true }))),
      changed: record.changed,
      escalated: record.escalate === true,
    },
  ];
  if (reopened || record.reopened === true) {
    events.push({
      id: eventId(['reopen', String(issueId), String(commentId)]),
      type: 'reopen',
      origin: 'comment',
      at: typeof record.at === 'string' ? record.at : at,
      issueId,
      commentId,
      // A ticket an agent marked as a support need (issue #39), or dismissed.
      previous: record.supportReopened === true ? 'support' : 'dismissed',
    });
  }
  return events;
};

/**
 * The actions one run took: `raised` when this run changed the priority,
 * `noteCommentId` when this run posted (or found its own earlier) note.
 * `commentId` is set for a comment run.
 */
export const actionEvents = (issueId, { raised = false, noteCommentId = null, commentId = null } = {}, at) => {
  const origin = commentId ? 'comment' : 'ticket';
  const run = commentId ? `comment:${commentId}` : 'ticket';
  const events = [];
  if (raised) {
    events.push({
      id: eventId(['action', 'priority-raised', String(issueId), run]),
      type: 'action',
      action: 'priority-raised',
      origin,
      at,
      issueId,
      ...(commentId ? { commentId } : {}),
    });
  }
  if (noteCommentId) {
    events.push({
      id: eventId(['action', 'note-added', String(issueId), String(noteCommentId)]),
      type: 'action',
      action: 'note-added',
      origin,
      at,
      issueId,
      noteCommentId,
      ...(commentId ? { commentId } : {}),
    });
  }
  return events;
};

/**
 * The actions processIssue took on this run: compares what it stored
 * (`property`, this run's own results) with what was there before
 * (`prior`). Only this run's changes, never another run's.
 */
export const ticketActionEvents = (issueId, prior, property, at) =>
  actionEvents(
    issueId,
    {
      raised: property.priorityRaised === true && prior.priorityRaised !== true,
      noteCommentId: property.noteCommentId && property.noteCommentId !== prior.noteCommentId ? property.noteCommentId : null,
    },
    at
  );

/**
 * An agent's Confirm or Dismiss, including a switch from one to the other.
 * `by` is the agent's accountId; the writer stores their pseudonym instead.
 */
export const decisionEvent = ({ issueId, decision, previous, by, at }) => ({
  id: eventId(['decision', String(issueId), decision, at]),
  type: 'decision',
  at,
  issueId,
  decision,
  previous: previous || 'none',
  by,
});

/**
 * The id the #55 build gave the same decision: it hashed the agent's
 * accountId too. Only ever computed, never stored as a new event's id. The
 * panel checks it before rebuilding a decision event, so a decision that
 * build already logged is not logged again under a pseudonym; a second
 * entry would let anyone who can read the log match the two (same issue,
 * decision and time) and link the pseudonym to the accountId (PR #65
 * review, item 2).
 */
export const legacyDecisionEventId = ({ issueId, decision, by, at }) => eventId(['decision', String(issueId), decision, by, at]);

/**
 * "Mark as support need" (`undo` false) or its undo (`undo` true: "Move
 * back to Priority Care", or a Confirm or Dismiss on a marked ticket), issue
 * #39. `previous` and `status` are the review status before and after; for
 * the mark, `status` is "support". The id is built from the issue, the
 * support status ("support-marked" or "support-undone") and the time only,
 * never from `by` (PR #52 review round 4, as for decisions since #62: an
 * id built from an accountId could be checked against a guessed one). `by`
 * is the agent's accountId, passed through to the audit writer, which
 * stores the agent's pseudonym (see "No accountIds either" above). A retry
 * of the same call, and a repair from the stored property, give the same
 * id. No build before this one logged support events on main, so there is
 * no older id to check (compare legacyDecisionEventId).
 */
export const supportEvent = ({ issueId, undo = false, previous, status, by, at }) => {
  const decision = undo ? 'support-undone' : 'support-marked';
  return {
    id: eventId(['support', String(issueId), decision, at]),
    type: 'support',
    at,
    issueId,
    decision,
    previous: previous || 'none',
    status: status || (undo ? 'pending' : 'support'),
    by,
  };
};

/**
 * An agent sent a reply to the customer with "Send reply" (issue #40). It
 * records only THAT a reply was sent: the ticket, the id of the public
 * comment Jira created, who sent it and when. There is no field for the
 * text, and cleanEvent() would drop one anyway. The id is built from the
 * issue and the comment id only, never from `by` (see "No accountIds
 * either" above): one send makes one comment, so a retry of the audit write
 * gives the same id. `by` is the agent's accountId; the writer stores their
 * pseudonym instead.
 */
export const replySentEvent = ({ issueId, commentId, by, at }) => ({
  id: eventId(['reply', String(issueId), 'reply-sent', commentId == null ? `at:${at}` : String(commentId)]),
  type: 'reply',
  action: 'reply-sent',
  at,
  issueId,
  ...(commentId == null ? {} : { commentId: String(commentId) }),
  by,
});

/** A settings save, from the settings log entry it wrote (see auditEntry). */
export const settingsEvent = ({ entry, revision }) =>
  entry
    ? {
        id: eventId(['settings', revision, entry.at]),
        type: 'settings',
        at: entry.at,
        by: entry.by,
        revision,
        fields: entry.fields,
        changes: entry.changes,
      }
    : null;

/** The default `audit` function: logs nothing. Used when none is passed. */
export const noAudit = async () => ({ written: 0, duplicate: 0, failed: 0 });
