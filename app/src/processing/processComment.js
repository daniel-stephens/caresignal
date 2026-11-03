// Check one later customer comment on a Jira Service Management ticket
// (issue #27): detect vulnerability signals in it, merge them into the
// stored `caresignal` property, and, only when the comment brought something
// new that matters, raise the priority and add an internal note.
//
// Like ./processIssue.js, this module does not import @forge/api: the caller
// passes `requestJira(path, init)`, so tests can use a fake Jira. Every path
// encodes its dynamic parts with encodeURIComponent.
//
// Which comments are checked (the author filter)
// ----------------------------------------------
// Only PUBLIC comments from the CUSTOMER SIDE. An agent's public reply often
// repeats the customer's situation ("I'm so sorry to hear your husband
// died"), and an internal note is agent talk, so both are skipped. In order:
//   1. Cheap checks on the event, before any REST call (see preFilterEvent):
//      `selfGenerated` events (CareSignal's own note; the manifest also sets
//      `filter.ignoreSelf`), comments the event already marks internal
//      (`jsdPublic: false`), and comments by an app account.
//   2. The comment is read again from Jira
//      (GET /rest/api/3/issue/{id}/comment/{commentId}, scope read:jira-work).
//      The Forge events reference does not document the fields of the
//      event's `comment` object, and its body can be a string or ADF
//      depending on how the comment was made (JRACLOUD-84074), so the REST
//      copy is the one we trust. It must say `jsdPublic: true`.
//   3. The author must be the ticket's reporter, or a portal customer
//      (`accountType: "customer"`). Any other account (a licensed Jira user
//      who is not the reporter, such as an agent) is skipped. App accounts
//      are always skipped. Checking against the app's own account id would
//      need GET /rest/api/3/myself and the read:jira-user scope; the checks
//      above cover CareSignal's own comments without a new scope.
//      Belt and braces: a comment from an account that is NOT a portal
//      customer and that contains one of our note markers is skipped too
//      (it can only be our own note, copied). A portal customer who pastes
//      our text (for example from a forwarded email) is still checked.
//   4. CareSignal's own sent reply ("Send reply", issue #40) is skipped as
//      'own-reply' when the agent who sent it is also the reporter, so it
//      passed step 3. It is recognised by its text or its comment id, with
//      one storage read and before any write (see ./ownReply.js).
//   Known overlap: an Automation for Jira rule whose actor is "User who
//   triggered the event" posts as the customer, so its comments pass this
//   filter. If such a rule repeats the customer's words, the same text is
//   checked twice; the merge is idempotent, so nothing is counted twice.
//   Known gap: a licensed Jira user who is a request participant (not the
//   reporter) is treated as service team and skipped. Missing a relative's
//   comment is safer than flagging every agent reply.
//
// What is stored per comment
// --------------------------
//   - A comment WITH signals gets a record in `property.comments`
//     ({ id, at, signals, changed, escalate, noteCommentId, ... }, see
//     mergeCommentIntoProperty). Its `signals` hold no quotes; the quotes are
//     stored once, in the merged signal's `commentEvidence`. At most
//     MAX_COMMENTS such records per ticket, with one exception (PR #52
//     review round 4, B3): on a ticket an agent marked as a support need, or
//     one in Priority Care, a comment over the cap is still checked, and its
//     record is kept when it re-opens the marked ticket or is a crisis that
//     escalates or re-opens it (see capExempt). Every other comment over the
//     cap is skipped as before.
//   - A comment with NO signals ("thanks", "any update?") only has its id
//     added to `property.quietComments` (at most MAX_QUIET_COMMENTS, oldest
//     dropped first). It does not count toward MAX_COMMENTS and does not
//     change the panel's revision token, so a chatty thread can neither use
//     up the cap nor make an agent's Confirm fail with a conflict. Such a
//     comment can still name a PSR need (issue #28): its matching sentence
//     goes into `psr`, or into `pendingPsr` while the ticket has no signal
//     that opens the full-text scan (see withPsr). Never the comment itself.
//     A quiet write that changes `psr` or `pendingPsr`, or that lands on a
//     ticket a person decided (Confirm, Dismiss or a support mark, PR #52
//     review round 4 S4), is read back and merged again like a comment with
//     signals (see storeChecked), so a concurrent writer cannot silently
//     drop the PSR suggestion and a quiet comment never writes an older copy
//     over a decision. Any other quiet write only adds
//     the id and is not read back: losing a quiet id only means an edit of
//     that comment is checked again, which finds nothing again.
// Only the first MAX_COMMENT_CHARS characters of a comment are read (the LLM
// then shortens it further, like a long ticket, see truncateTicket in
// ../detection/llm.js). A comment is checked once: an edited comment fires
// the same event, but its id is already recorded, so it is not checked again.
// One exception (PR #52 review round 6, N2): on a ticket an agent marked as
// a support need, an edited comment whose id is only in `quietComments` and
// whose text is no longer calm (see calmText) is checked again, so "Thanks"
// edited to say more re-opens the ticket. A comment that already has a
// record is never checked again; an edit that adds a signal to a ticket
// that is not marked is not checked again either, exactly as before #39.
// A comment with an attachment (a photo or a file that adfToText drops,
// see hasUnreadContent in ./adf.js) is never calm, and on a marked ticket a
// photo with no text is checked instead of skipped as empty (round 6, S1).
//
// Concurrency and idempotency
// ---------------------------
// Jira issue properties have no version or compare-and-set: a PUT replaces
// the whole value, and the last write wins. Two comments close together, the
// issue-created trigger, and an agent's Confirm/Dismiss can all write the
// property. So every write here is a read-merge-write followed by a check:
//   - read the property, merge this comment into it (a pure function, see
//     ../detection/commentMerge.js), write it;
//   - wait SETTLE_MS, read it back, and look for this comment's record;
//   - if another writer replaced it (the record is gone), merge again on top
//     of the newer value, up to MAX_MERGE_ATTEMPTS times. Then ask Forge to
//     retry the event later.
// Merging is idempotent: a comment whose id is already recorded is never
// merged twice, so the same event delivered twice changes nothing.
// The record's presence also proves its signals were merged, because every
// writer keeps the records and signals it read (processIssue re-applies the
// records when it runs again, see applyCommentRecords).
//
// Notes and priority: a record that escalates (or re-opens a dismissed
// ticket) needs actions. Only the delivery whose `claim` token is on the record
// after the read-back acts. A second delivery of the same event that arrives
// while the first is still working sees a fresh claim that is not its own and
// asks Forge to retry later; by then the work is done and it stops. Before
// posting, we also look for an internal note that already carries this
// comment's marker. A claim older than CLAIM_TTL_MS belongs to a run that has
// ended (a Forge function stops after 25 s), so a retry may take it over.
//
// When the record is gone at the last write (step 7, after the note was
// posted), the comment is merged again from this run's detection, so the
// panel always shows what the note points at. A retry run that did not
// detect anything itself asks Forge to retry instead, and that retry merges
// the comment from scratch (the note is found by its marker, not posted
// twice).
//
// Remaining risk: a writer whose read-to-write gap is longer than SETTLE_MS
// can still replace our record after we checked it. Detection (the slow LLM
// call) happens before the read, and processIssue reads the property again
// just before each of its writes, so that gap is normally one GET and one
// PUT.
//
// Time budget: a Forge function stops after 25 s. This run can sleep
// SETTLE_MS up to 2 * MAX_MERGE_ATTEMPTS times and makes more Jira calls
// than processIssue, so the LLM gets less of the budget here (see
// commentReserveMs). The note is posted only while there is time left to
// save its id straight after (NOTE_DEADLINE_MS); otherwise the run saves what
// it has, releases its claim and asks Forge to retry.

import { detect } from '../detection/index.js';
import { DEFAULT_TIMEOUT_MS } from '../detection/llm.js';
import { shouldEscalate, hasCrisis, outcomeOf, CONFIDENCE_LEVELS } from '../detection/rules.js';
import { isCalmComment, reporterNames } from '../detection/calm.js';
import { suggestPsr, canScanText, pendingFromTexts, psrNeedsFor } from '../detection/psr.js';
import { settingsOf } from '../shared/settings.js';
import {
  mergeCommentSignals,
  compactSignals,
  recordSignals,
  shouldEscalateComment,
  shouldReopen,
} from '../detection/commentMerge.js';
import { MODERATED_REASON, isModerated } from '../shared/status.js';
import { adfToText, hasUnreadContent } from './adf.js';
import { commentEvents, actionEvents, noAudit } from '../audit/events.js';
import { isOwnReply } from './ownReply.js';
import {
  GET,
  issuePath,
  failure,
  readProperty,
  writeProperty,
  raisePriority,
  actionsFor,
  priorityOpen,
  isCrisisLevel,
  findExistingNote,
  postInternalNote,
  signalLine,
  crisisLine,
  psrLine,
  llmTimeBudget,
  isTransientStatus,
  RESERVE_AFTER_LLM_MS,
  TIME_BUDGET_MS,
  errorSummary,
  NOTE_MARKER,
  NOTE_OUTRO,
  noteFooterLines,
  COMMENT_NOTE_MARKER,
  COMMENT_NOT_INTERNAL,
  PROPERTY_VERSION,
  firstDetectedAtFor,
  isMarkedSupport,
  isTrue,
  DECIDED_STATUSES,
} from './processIssue.js';

// At most this many comments WITH signals are recorded on one ticket.
export const MAX_COMMENTS = 20;
// At most this many ids of comments with no signals are kept.
export const MAX_QUIET_COMMENTS = 100;
// At most this many earlier decisions are kept in `history`.
export const MAX_HISTORY = 10;
// Only this much of a comment is read.
export const MAX_COMMENT_CHARS = 10000;
// How long to wait after a write before reading it back.
export const SETTLE_MS = 1000;
// How many times to merge again when another writer replaced ours.
export const MAX_MERGE_ATTEMPTS = 3;
// A claim older than this belongs to a run that has ended.
export const CLAIM_TTL_MS = 30 * 1000;
// Retry wait (seconds) when another delivery is working on the same comment.
export const BUSY_RETRY_AFTER = 30;
// The note is not posted after this many ms from the start of the run, so
// saving its id (one GET, one PUT, a SETTLE_MS wait and a GET) still fits in
// the 25 s Forge limit.
export const NOTE_DEADLINE_MS = TIME_BUDGET_MS;
// The `noteError` stored on a record whose note failed with an error that
// would fail the same way again (for example HTTP 400 or 403), so the note
// is not tried again on every edit of the comment.
export const NOTE_FAILED = 'note-failed';

/**
 * Time kept back from the LLM for the work after it: processIssue's reserve
 * plus every SETTLE_MS wait this run may make (two storeChecked calls, each
 * up to MAX_MERGE_ATTEMPTS writes).
 */
export const commentReserveMs = (settleMs = SETTLE_MS) => RESERVE_AFTER_LLM_MS + MAX_MERGE_ATTEMPTS * 2 * settleMs;

const FIELDS = ['project', 'priority', 'reporter'];

// Comment ids are numbers in Jira Cloud. Anything else is ignored, so the id
// is always safe inside a REST path and inside the note marker.
const COMMENT_ID = /^\d{1,20}$/;

const bool = (value) => (value ? 'true' : 'false');
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isText = (value) => typeof value === 'string' && value !== '';

/** The first line of the note for a comment: unique per comment. */
export const commentNoteMarker = (commentId) => `${COMMENT_NOTE_MARKER} (comment ${commentId})`;

/**
 * Reasons to ignore an event before making any REST call, or null when it
 * should be checked. Uses only the event payload.
 */
export const preFilterEvent = (event) => {
  const issueId = event && event.issue && event.issue.id;
  if (issueId == null || issueId === '') return 'no-issue';
  const comment = event.comment;
  const commentId = comment && comment.id != null ? String(comment.id) : '';
  if (!COMMENT_ID.test(commentId)) return 'no-comment';
  if (event.selfGenerated === true) return 'self-generated';
  if (comment.jsdPublic === false) return 'internal';
  if (comment.author && comment.author.accountType === 'app') return 'app-author';
  return null;
};

/**
 * Is this author on the customer side of the ticket? The reporter, or a
 * portal customer. Never an app account. See the top of this file.
 */
export const isCustomerSide = (author, reporter) => {
  if (!author || !isText(author.accountId)) return false;
  if (author.accountType === 'app') return false;
  if (reporter && reporter.accountId === author.accountId) return true;
  return author.accountType === 'customer';
};

// Plain text of a comment body: ADF from the REST API, or a plain string.
export const commentText = (body) => (typeof body === 'string' ? body : adfToText(body));

// One of our own notes, copied by an account that is not a portal customer.
// Belt and braces only: our notes are internal and posted by the app, so the
// checks before this one already skip them.
const isOwnNote = (text, author) =>
  !(author && author.accountType === 'customer') && (text.includes(NOTE_MARKER) || text.includes(COMMENT_NOTE_MARKER));

const recordsOf = (property) => (property && Array.isArray(property.comments) ? property.comments : []);
const recordFor = (property, commentId) => recordsOf(property).find((c) => c && String(c.id) === commentId) || null;
const quietOf = (property) => (property && Array.isArray(property.quietComments) ? property.quietComments : []);
const isQuiet = (property, commentId) => quietOf(property).some((id) => String(id) === commentId);

// Does this record get a note? When it escalates, and when it re-opened a
// dismissed ticket (so the agent knows why the ticket came back).
const wantsNote = (record) => Boolean(record) && (record.escalate === true || record.reopened === true);
const noteOpen = (property, record) => !record.noteCommentId && !record.noteError && !property.noteError;

// A record without its claim fields.
const unclaimed = (record) => {
  const out = { ...record };
  delete out.claim;
  delete out.claimAt;
  return out;
};

// Does this comment record carry a crisis (a possible risk to life)? Then
// its actions are forced, whatever the settings say (PR #43 review, item 1;
// see actionsFor in ./processIssue.js).
export const isCrisisRecord = (record) => wantsNote(record) && hasCrisis(record.signals);

// The actions for this record: the settings, or both for a crisis.
const actionsForRecord = (record, settings) => actionsFor(settings, { crisis: isCrisisRecord(record) });

/**
 * Does this comment record still need its actions (priority, note)? Only a
 * record that escalates or re-opened the ticket, and only while its note is
 * not posted (and may be), or (when it escalates) the priority is still to be
 * checked (see priorityOpen). An action turned off in the settings (issue
 * #37) is never needed, unless the record is a crisis, so a non-crisis
 * record whose actions are all off is done at once.
 */
export const needsActions = (property, record, settings) => {
  const actions = actionsForRecord(record, settings);
  return (
    wantsNote(record) &&
    ((actions.addNote && noteOpen(property, record)) ||
      (actions.raisePriority && record.escalate === true && priorityOpen(property, actions)))
  );
};

/**
 * The PSR fields to store after a comment (issue #28): `psr` worked out from
 * `signals` and this comment's `texts`, plus the stored `pendingPsr`. When
 * the signals open the full-text scan (see canScanText), the pending quotes
 * are scanned and `pendingPsr` is dropped. Otherwise the comment's needs are
 * added to `pendingPsr`. A ticket with no signals never gets `psr` entries
 * from this, and its `psr` field is left as it was.
 */
const withPsr = (property, current, signals, texts, needs = psrNeedsFor()) => {
  // A preset with no register (issue #37): `psr` and `pendingPsr` are left
  // exactly as they were.
  if (!needs) return { ...property };
  const out = { ...property };
  delete out.pendingPsr;
  if (canScanText(signals)) {
    out.psr = suggestPsr(signals, { texts, earlier: current.psr, pending: current.pendingPsr, needs });
    return out;
  }
  if (signals.length) out.psr = suggestPsr(signals, { texts, earlier: current.psr, needs });
  const pending = pendingFromTexts(texts, current.pendingPsr, needs);
  if (pending.length) out.pendingPsr = pending;
  return out;
};

const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);

// A comment that is only a short thank-you or acknowledgement ("Lovely,
// thank you very much.") is calm: it does not re-open a marked ticket.
// Anything else is not (see ../detection/calm.js).
const calmText = (text, names) => isCalmComment(text, { names });

/**
 * Round 4 (B3): may this ticket take a comment record over MAX_COMMENTS? A
 * ticket an agent marked as a support need (a later comment must still be
 * able to re-open it) or one in Priority Care (a crisis in a later comment
 * must still force its actions). Every other ticket stops at the cap, as
 * before.
 */
export const capExempt = (property) => isMarkedSupport(property) || isTrue(property && property.escalated);

/**
 * Round 4 (B3): the only records kept over MAX_COMMENTS: a comment that
 * re-opens a marked ticket, or a crisis comment that escalates or re-opens
 * the ticket. `result` is from mergeCommentIntoProperty.
 */
const overCapAllowed = (result) =>
  Boolean(result.record) &&
  (result.record.supportReopened === true ||
    (hasCrisis(result.record.signals) && (result.escalate === true || result.reopened === true)));

/**
 * Does this comment bring new information about urgency (issue #39)? True
 * when the comment is anything more than a short thank-you or
 * acknowledgement (see isCalmComment in ../detection/calm.js), carries a
 * crisis, or adds or raises a signal to medium or high. Such a comment
 * re-opens a ticket an agent marked as a support need (see
 * mergeCommentIntoProperty): new information overrides an earlier human
 * downgrade. `changes` are the merge changes (see mergeCommentSignals).
 */
export const bringsNewInformation = ({ text, names = [], signals = [], changes = [], calm }) =>
  !(typeof calm === 'boolean' ? calm : calmText(text, names)) ||
  hasCrisis(signals) ||
  changes.some((c) => c.newCrisis === true || rank(c.confidence) >= rank('medium'));

/**
 * Merge one comment into a stored property. Pure: returns a new property and
 * never changes the input.
 *
 * A comment with no signals only adds its id to `quietComments` (record is
 * then null, see the top of this file). The exception (issue #39): on a
 * ticket an agent marked as a support need, a comment that is not calm (see
 * calmText) gets a record, because it re-opens the ticket.
 *
 * `text` is the comment's plain text (optional). It is used for the
 * Priority Services Register suggestions: when the ticket has a signal that
 * is not low, a few needs that no signal covers (young children, pensionable
 * age, life changes, English) are also looked for in it, and only the
 * matching sentence is stored (issue #28, see ../detection/psr.js). The
 * ticket text is not available here, so earlier suggestions are kept.
 * Before such a signal exists, the matching sentences wait in `pendingPsr`
 * (see withPsr), so the order the comments arrive in does not matter.
 * It is also checked for a calm thank-you (issue #39, see
 * bringsNewInformation); `names` is the reporter's name words, so their own
 * sign-off passes.
 *
 * @returns {{ property, record, changes, escalate, reopened }}
 *   record  what is stored in `property.comments` for this comment:
 *           { id, at, signals, changed, escalate, noteCommentId, claim?, claimAt?, reopened?, supportReopened? }
 *           `signals` is the comment's own signals without quotes (see
 *           recordSignals), so a re-run of processIssue can apply them again;
 *           `changed` lists the categories the comment added or raised.
 *           A record that escalates or re-opens the ticket is claimed by
 *           `token`, the run that will post its note.
 *
 * Status rules:
 *   - "clear" becomes "pending" once there is any signal;
 *   - "dismissed" goes back to "pending" when the comment adds or raises a
 *     signal to medium or high, or adds a crisis. The agent's decision moves
 *     to `history` ({ status, decidedBy, decidedAt, reopenedAt, commentId });
 *   - marked as a support need by an agent (issue #39, see isMarkedSupport):
 *     goes back to "pending" in Priority Care (`escalated: "true"`, outcome
 *     priority or crisis) when the comment brings new information (see
 *     bringsNewInformation). The record escalates, so the priority is raised
 *     again per the settings and a note says why. The agent's mark moves to
 *     `history` ({ status: 'support', decidedBy, decidedAt, reopenedAt,
 *     commentId }). Any other comment leaves the mark as it is;
 *   - "confirmed" stays confirmed; the new signals are added.
 * A dismissed ticket that is not re-opened is never escalated.
 */
export const mergeCommentIntoProperty = (current, { commentId, signals, at, token, text = '', preset, names = [], calm }) => {
  // The PSR needs list of the industry preset, or null for none (issue #37).
  const needs = psrNeedsFor(preset);
  const before = Array.isArray(current.signals) ? current.signals : [];
  const compact = compactSignals(signals);
  // This comment's text, for the PSR full-text scan (issue #28).
  const texts = typeof text === 'string' && text ? [{ text, comment: true }] : [];
  // Issue #39: a ticket an agent marked as a support need, and whether this
  // comment says more than a thank-you (before any signal merge).
  const marked = isMarkedSupport(current);
  // `calm` (see calmText) when the caller worked it out already.
  const unrecognised = !(typeof calm === 'boolean' ? calm : calmText(text, names));
  if (compact.length === 0 && !(marked && unrecognised)) {
    const quiet = isQuiet(current, commentId) ? quietOf(current) : [...quietOf(current), commentId];
    // A comment without signals can still name a PSR need ("my 2 year old
    // lives with me"). On a ticket whose signals open the full-text scan it
    // goes straight into `psr`. Otherwise only the need and its quoted
    // sentence wait in `pendingPsr` until a signal arrives (issue #28 review
    // item 5, see pendingFromTexts in ../detection/psr.js).
    const base = { ...current, quietComments: quiet.slice(-MAX_QUIET_COMMENTS) };
    return {
      property: texts.length ? withPsr(base, current, before, texts, needs) : base,
      record: null,
      changes: [],
      escalate: false,
      reopened: false,
    };
  }
  const merged = mergeCommentSignals(before, { id: commentId, signals: compact });
  const newInformation = bringsNewInformation({ text, names, signals: compact, changes: merged.changes, calm: !unrecognised });
  // Re-open a ticket an agent marked as a support need (see the status
  // rules above). Any other comment leaves the human mark alone: outcome
  // "support" and not escalated.
  // Round 6 (S2): a marked ticket never keeps an abuse signal. Marking
  // refuses a ticket with any abuse signal (canMarkSupport in
  // ../resolvers/panel.js), so one that arrives later, at any confidence
  // and even from a calm comment, re-opens the ticket like a crisis does.
  const supportReopened = marked && (newInformation || merged.signals.some((s) => s && s.category === 'abuse'));
  const keepMark = marked && !supportReopened;
  const reopened = (current.status === 'dismissed' && shouldReopen(merged.changes)) || supportReopened;
  const escalate =
    !keepMark &&
    (supportReopened ||
      (shouldEscalateComment(before, merged.signals, merged.changes) && (current.status !== 'dismissed' || reopened)));
  // The automated outcome after this comment, or the agent's mark.
  const automated = outcomeOf(merged.signals);
  // A re-opened ticket is back in Priority Care even if (unusually) its
  // signals are all low now.
  const outcome = keepMark ? 'support' : supportReopened && automated === 'none' ? 'priority' : automated;

  const record = {
    id: commentId,
    at,
    signals: recordSignals(compact),
    changed: merged.changes.map((c) => c.category),
    escalate,
    noteCommentId: null,
    ...(escalate || reopened ? { claim: token, claimAt: at } : {}),
    ...(reopened ? { reopened: true } : {}),
    ...(supportReopened ? { supportReopened: true } : {}),
  };

  // PSR suggestions, with the pending ones moved in once the scan is open
  // (see withPsr).
  const property = withPsr({
    ...current,
    version: PROPERTY_VERSION,
    flagged: bool(merged.signals.length > 0),
    // Exactly as before #39 (shouldEscalate), except on a marked ticket: it
    // stays out of Priority Care unless this comment re-opens it.
    escalated: bool(keepMark ? false : supportReopened || shouldEscalate(merged.signals)),
    crisis: bool(hasCrisis(merged.signals)),
    categories: merged.signals.map((s) => s.category),
    signals: merged.signals,
    comments: [...recordsOf(current), record],
    // Issue #39: the outcome after this comment.
    outcome,
    // Set once (issue #46): this comment's time when it brings the ticket's
    // first signal; otherwise whatever was stored (see firstDetectedAtFor).
    ...firstDetectedAtFor(current, merged.signals.length > 0, at),
  }, current, merged.signals, texts, needs);

  if (reopened) {
    property.status = 'pending';
    property.history = [
      ...(Array.isArray(current.history) ? current.history : []),
      {
        status: supportReopened ? 'support' : 'dismissed',
        decidedBy: current.decidedBy || null,
        decidedAt: current.decidedAt || null,
        reopenedAt: at,
        commentId,
      },
    ].slice(-MAX_HISTORY);
    delete property.decidedBy;
    delete property.decidedAt;
    if (supportReopened) {
      delete property.supportMarked;
      // The agent may have lowered the priority after marking the ticket.
      // Priority Care again means the priority is raised again (per the
      // settings): our one priority decision is open again.
      property.priorityChecked = false;
    }
  } else if (current.status !== 'confirmed' && current.status !== 'dismissed') {
    property.status = merged.signals.length > 0 ? 'pending' : 'clear';
  }

  return { property, record, changes: merged.changes, escalate, reopened };
};

const NOTE_REOPENED =
  'An agent had dismissed this ticket. A later comment from the customer brought a new or stronger signal, so it has been re-opened for review (status back to pending; the earlier decision is kept in the history).';

// A comment that re-opened a ticket an agent marked as a support need (issue
// #39). The comment is not quoted here: it may have no signal of its own.
const NOTE_SUPPORT_REOPENED =
  'An agent had marked this ticket as a support need, so it had left Priority Care. A later comment from the customer says more than a thank-you, or brings a new or stronger signal, so it is back in Priority Care for review (status back to pending; the earlier decision is kept in the history). Please read the latest comment.';

/**
 * The internal note for a comment that escalated the ticket or re-opened a
 * dismissed one. It says that the signals come from a later comment (and,
 * for a re-open, that the ticket came back for that reason), names only the
 * categories that comment added or raised, and quotes the comment (the short
 * evidence snippets, never the whole comment). Quotes are escaped like every
 * other note (see escapeWiki in ./processIssue.js). The first line is
 * commentNoteMarker(id), which makes the note idempotent (see
 * findExistingNote).
 *
 * @param {object} property  The stored property after the merge.
 * @param {object} record    This comment's record.
 * @param {Array} [ownSignals]  This comment's signals WITH quotes, from this
 *   run's detection. Without them (a retry), the quotes are taken from the
 *   stored `commentEvidence` that carries this comment's id.
 * @param {string} [text]  The comment's plain text. Its full-text PSR needs
 *   (issue #28, for example "my baby is 1") are named in the note's PSR line
 *   too, like the panel shows them (issue #28 review item 6). Only the need
 *   names go into the note, never the text.
 * @param {string} [preset]  The industry preset (issue #37): its PSR needs
 *   list (none without a register) and its regulator line at the end.
 */
export const buildCommentNoteText = (property, record, ownSignals = null, text = '', preset) => {
  const needs = psrNeedsFor(preset);
  const changed = Array.isArray(record.changed) ? record.changed : [];
  const own = Array.isArray(ownSignals) ? ownSignals : Array.isArray(record.signals) ? record.signals : [];
  const stored = Array.isArray(property.signals) ? property.signals : [];
  const quotesFor = (category) => {
    const signal = own.find((s) => s.category === category);
    const fromRun = signal && Array.isArray(signal.evidence) ? signal.evidence.filter(isText) : [];
    if (fromRun.length) return fromRun;
    const merged = stored.find((s) => s && s.category === category);
    return (merged && Array.isArray(merged.commentEvidence) ? merged.commentEvidence : [])
      .filter((e) => e && String(e.commentId) === String(record.id) && isText(e.text))
      .map((e) => e.text);
  };
  const noteSignals = changed
    .map((category) => stored.find((s) => s && s.category === category) || own.find((s) => s.category === category))
    .filter(Boolean)
    .map((s) => ({
      category: s.category,
      label: s.label,
      confidence: s.confidence,
      crisis: s.crisis === true,
      evidence: quotesFor(s.category),
      ...(isModerated(s) ? { reason: MODERATED_REASON } : {}),
    }));

  // A ticket an agent had marked as a support need, re-opened (issue #39).
  const supportReopened = record.supportReopened === true;
  const intro =
    record.escalate === true && !supportReopened
      ? 'possible vulnerability signals in a later comment from the customer.'
      : 'this ticket was re-opened by a later comment from the customer.';
  return [
    `${commentNoteMarker(record.id)}: ${intro} This note is internal and not visible to the customer.`,
    ...(record.reopened === true ? ['', supportReopened ? NOTE_SUPPORT_REOPENED : NOTE_REOPENED] : []),
    ...crisisLine(noteSignals),
    '',
    ...noteSignals.map((s) => `* ${signalLine(s)}`),
    ...(needs ? psrLine(suggestPsr(noteSignals, { texts: isText(text) ? [{ text, comment: true }] : [], needs })) : []),
    '',
    NOTE_OUTRO,
    ...noteFooterLines(preset),
  ].join('\n');
};

/**
 * Check one comment. See the top of this file.
 *
 * @param {string|number} issueId
 * @param {string|number} commentId
 * @param {object} options
 * @param {Function} options.requestJira  (path, init) => Promise<Response>, as the app.
 * @param {object} [options.logger]
 * @param {boolean|object} [options.llm]  As for processIssue.
 * @param {Function} [options.now]    Returns a Date.
 * @param {Function} [options.clock]  Returns ms.
 * @param {Function} [options.sleep]  (ms) => Promise; swapped in tests.
 * @param {number} [options.settleMs]
 * @param {string} [options.token]    This run's claim token; random by default.
 * @param {object} [options.kvs]  Forge storage (@forge/kvs), as the app.
 *   Only used to recognise CareSignal's own sent reply ('own-reply', see
 *   ./ownReply.js); without it that check is skipped.
 * @param {object} [options.settings] The CareSignal settings (issue #37),
 *   loaded once by the caller. Defaults to DEFAULT_SETTINGS. With
 *   monitorComments off only the property is read ('skipped',
 *   'comments-off'), except on a ticket an agent marked as a support need,
 *   where a crisis comment still re-opens it (PR #52 review round 4, S1);
 *   aiCheck off means no LLM; raisePriority, targetPriority and addNote
 *   control the actions, except for a crisis comment, which always gets the
 *   note and a priority of at least "High" (see isCrisisRecord); the preset
 *   picks the PSR list and note wording.
 *
 * @returns {Promise<object>} { outcome, reason?, property?, record?, changes?,
 *   escalated?, reopened?, retryAfter?, errors[] } where outcome is one of:
 *   'stored'    merged (and acted, if it escalated);
 *   'skipped'   nothing to do (see `reason`);
 *   'deferred'  the ticket has no CareSignal property yet (the issue-created
 *               trigger has not finished), try again later;
 *   'busy'      another delivery of this event is working on it, try again;
 *   'conflict'  our merge kept being replaced, try again.
 */
export const processComment = async (issueId, commentId, options = {}) => {
  const {
    requestJira,
    logger = console,
    llm = false,
    now = () => new Date(),
    clock = Date.now,
    sleep = defaultSleep,
    settleMs = SETTLE_MS,
    // Node 24 has the Web Crypto API as a global.
    token = globalThis.crypto.randomUUID(),
  } = options;
  const settings = settingsOf(options.settings);
  const { preset } = settings;
  // The audit log writer (issue #55, ../audit/log.js); never throws.
  const audit = options.audit || noAudit;
  const startedMs = clock();
  if (typeof requestJira !== 'function') throw new TypeError('processComment needs options.requestJira');
  if (issueId == null || issueId === '') throw new TypeError('processComment needs an issue id');
  const id = commentId == null ? '' : String(commentId);
  if (!COMMENT_ID.test(id)) return { outcome: 'skipped', reason: 'no-comment', errors: [] };
  // Comment monitoring turned off in the settings (issue #37): nothing is
  // read or stored, with one exception (PR #52 review round 4, S1). A
  // ticket an agent marked as a support need left Priority Care on the
  // promise that a later comment can bring it back, so on such a ticket a
  // comment is still checked, and only a possible risk to life (a crisis)
  // is acted on: it re-opens the ticket and forces the note and the
  // priority, like the crisis override of the #37 actions. Any other comment
  // on it, and every comment on any other ticket, is skipped with one
  // property read and no detection.
  // A ticket that already holds a record for this comment goes on too
  // (round 5, should-fix 2): the first run re-opened it, so it is no longer
  // marked, and a retry must still finish its crisis note and priority.
  const crisisOnly = !settings.monitorComments;
  const gate = crisisOnly ? await readProperty(requestJira, issueId) : null;
  if (crisisOnly && !isMarkedSupport(gate) && !(gate && recordFor(gate, id))) {
    return { outcome: 'skipped', reason: 'comments-off', errors: [] };
  }

  // 1. The ticket: service desk only. The reporter and priority are used below.
  const issueResponse = await requestJira(`${issuePath(issueId)}?fields=${FIELDS.join(',')}`, GET);
  if (!issueResponse.ok) throw await failure(`Fetching issue ${issueId}`, issueResponse);
  const fields = ((await issueResponse.json()) || {}).fields || {};
  if (!fields.project || fields.project.projectTypeKey !== 'service_desk') {
    return { outcome: 'skipped', reason: 'not-service-desk', errors: [] };
  }

  // 2. The comment, as Jira stores it now.
  const commentResponse = await requestJira(`${issuePath(issueId)}/comment/${encodeURIComponent(id)}`, GET);
  if (commentResponse.status === 404) return { outcome: 'skipped', reason: 'comment-not-found', errors: [] };
  if (!commentResponse.ok) throw await failure('Fetching comment', commentResponse);
  const comment = (await commentResponse.json()) || {};
  if (comment.jsdPublic !== true) return { outcome: 'skipped', reason: 'internal', errors: [] };
  if (comment.author && comment.author.accountType === 'app') return { outcome: 'skipped', reason: 'app-author', errors: [] };
  const text = commentText(comment.body).slice(0, MAX_COMMENT_CHARS);
  if (isOwnNote(text, comment.author)) return { outcome: 'skipped', reason: 'own-note', errors: [] };
  if (!isCustomerSide(comment.author, fields.reporter)) return { outcome: 'skipped', reason: 'not-customer', errors: [] };
  // A photo, a file or anything else adfToText cannot read (PR #52 review
  // round 6, S1). It only matters on a ticket an agent marked as a support
  // need, see `calm` and `blank` below.
  const unread = hasUnreadContent(comment.body);
  const blank = text.trim() === '';
  // No text and nothing hidden: skipped at once, exactly as before #39.
  if (blank && !unread) return { outcome: 'skipped', reason: 'empty', errors: [] };
  // Is the comment only a short thank-you (issue #39, see
  // bringsNewInformation)? The reporter's name words let their own sign-off
  // pass. Worked out once and passed to every merge below. A comment with an
  // attachment is never calm: "Thanks." plus a photo of a final-warning
  // letter is more than a thank-you, and only a person can read the photo.
  const names = reporterNames(fields.reporter);
  const calm = !unread && calmText(text, names);
  // Round 6 (N2): Jira sends the same event when a comment is edited. A
  // comment whose id is in `quietComments` was checked and found nothing,
  // so it is skipped as already checked, exactly as before #39, with one
  // exception: on a ticket an agent marked as a support need, a comment
  // that is not calm now (the customer edited "Thanks" to say more) is
  // checked again, so it re-opens the ticket.
  const reopensSupport = (p) => isMarkedSupport(p) && !calm;
  const seenQuiet = (p) => isQuiet(p, id) && !reopensSupport(p);

  // 3. A quick look at the property, so a repeat delivery or a full ticket
  //    costs no detection call. The merge below checks again.
  const early = await readProperty(requestJira, issueId);
  // A comment with no text but a photo or file (S1): only a ticket an agent
  // marked as a support need goes on, so the photo re-opens it (and a retry
  // of a run that already stored its record). On every other ticket it is
  // skipped as empty, exactly as before #39, at the cost of one property
  // read.
  if (blank && !(early && (isMarkedSupport(early) || recordFor(early, id)))) {
    return { outcome: 'skipped', reason: 'empty', errors: [] };
  }
  if (!early) return { outcome: 'deferred', reason: 'not-checked', errors: [] };
  // CareSignal's own sent reply (issue #40, PR #73 review S1), when the
  // agent who sent it is also the reporter: skipped before any write,
  // detection or re-open. One storage read, only for a customer-side author
  // who is not a portal customer (an agent never is). See ./ownReply.js.
  if (
    !blank &&
    options.kvs &&
    !(comment.author && comment.author.accountType === 'customer') &&
    (await isOwnReply({ kvs: options.kvs, issueId: String(issueId), commentId: id, text: commentText(comment.body), now, logger }))
  ) {
    return { outcome: 'skipped', reason: 'own-reply', errors: [] };
  }
  const earlyRecord = recordFor(early, id);
  if ((earlyRecord && !needsActions(early, earlyRecord, settings)) || (!earlyRecord && seenQuiet(early))) {
    // Write this comment's audit events again (issue #55): if the first
    // delivery's audit write failed, this is the only chance. Same ids, so
    // a duplicate changes nothing.
    await audit(commentEvents(issueId, id, earlyRecord, {}, now().toISOString()));
    return { outcome: 'skipped', reason: 'already-checked', property: early, errors: [] };
  }
  // At the cap, a marked or escalated ticket still has the comment checked
  // (round 4, B3): only a re-open or a crisis is then kept (see capExempt).
  if (!earlyRecord && recordsOf(early).length >= MAX_COMMENTS && !capExempt(early)) {
    return { outcome: 'skipped', reason: 'comment-cap', errors: [] };
  }

  // 4. Detect, with the same detect() as a new ticket. The comment is plain
  //    text (no summary), so its quotes are all `evidence`. The LLM gets
  //    less time than in processIssue, because more work follows it here
  //    (see commentReserveMs).
  let detection = null;
  if (!earlyRecord) {
    let llmOption = false;
    // The AI check setting can only turn the LLM off (issue #37).
    if (llm && settings.aiCheck) {
      const base = llm === true ? {} : llm;
      const timeoutMs = llmTimeBudget(startedMs, clock(), base.timeoutMs ?? DEFAULT_TIMEOUT_MS, commentReserveMs(settleMs));
      if (timeoutMs > 0) llmOption = { ...base, timeoutMs };
    }
    // A photo or file with no text (S1, only on a marked ticket, see above)
    // has nothing to detect: no LLM call, no signals; it goes on to re-open
    // the ticket (5a, 5b).
    detection = blank ? { signals: [] } : await detect(text, { llm: llmOption, log: logger });
    // Comment monitoring off (see crisisOnly above): only a crisis goes on.
    if (crisisOnly && !hasCrisis(detection.signals)) return { outcome: 'skipped', reason: 'comments-off', errors: [] };
  }
  // This comment's own signals, with their quotes (for the note).
  const ownSignals = detection ? compactSignals(detection.signals) : null;

  // 5a. Nothing found: remember the id (see the top of this file), and any
  //     PSR need the comment names. The merge is always made on the property
  //     read just now, after detection. When only the id changes on a ticket
  //     no person has decided, it is written straight away, with no settle
  //     wait and no read-back, because there is nothing to lose beyond the
  //     id (exactly as before #39). Otherwise the write is checked and merged
  //     again like 5b (storeChecked): when `psr` or `pendingPsr` change
  //     (issue #28 review item 7), and on a ticket
  //     with a Confirm, a Dismiss or a support mark (PR #52 review round 4,
  //     S4), so each attempt merges onto the newest property and a quiet
  //     comment never writes an older copy over an agent's decision. (The
  //     mark itself also reads back after SETTLE_MS, see markSupport in
  //     ../resolvers/panel.js, so a write that still slips in between is
  //     caught there.)
  //     The exception (issue #39): on a ticket an agent marked as a support
  //     need, a comment that is not calm (see calmText) goes on to 5b, where
  //     it re-opens the ticket (see mergeCommentIntoProperty). That is
  //     checked on every read, so a mark made a moment ago is re-opened too.
  let quietCurrent = null;
  if (ownSignals && ownSignals.length === 0) {
    const current = await readProperty(requestJira, issueId);
    if (!current) return { outcome: 'deferred', reason: 'not-checked', errors: [] };
    if (recordFor(current, id) || seenQuiet(current)) {
      return { outcome: 'skipped', reason: 'already-checked', property: current, errors: [] };
    }
    quietCurrent = current;
  }
  if (quietCurrent !== null && !reopensSupport(quietCurrent)) {
    const current = quietCurrent;
    // Over the cap (round 4, B3; only a marked or escalated ticket gets
    // here), a quiet comment is not stored, as before.
    if (recordsOf(current).length >= MAX_COMMENTS) return { outcome: 'skipped', reason: 'comment-cap', errors: [] };
    const mergeQuiet = (latest) =>
      mergeCommentIntoProperty(latest, { commentId: id, signals: [], at: now().toISOString(), token, text, preset, names, calm });
    let quietProperty = mergeQuiet(current).property;
    const psrKey = (p) => JSON.stringify([p.psr ?? null, p.pendingPsr ?? null]);
    const decidedByPerson = (p) => DECIDED_STATUSES.includes(p.status) || isMarkedSupport(p);
    if (psrKey(quietProperty) === psrKey(current) && !decidedByPerson(current)) {
      await writeProperty(requestJira, issueId, quietProperty);
    } else {
      const stored = await storeChecked(requestJira, issueId, {
        sleep,
        settleMs,
        mutate: (latest) => {
          if (!latest) return { done: { outcome: 'deferred', reason: 'not-checked', errors: [] } };
          if (recordFor(latest, id) || seenQuiet(latest)) {
            return { done: { outcome: 'skipped', reason: 'already-checked', property: latest, errors: [] } };
          }
          // Marked since the first read: this comment re-opens it (5b).
          if (reopensSupport(latest)) return { done: { toMerge: true } };
          if (recordsOf(latest).length >= MAX_COMMENTS) return { done: { outcome: 'skipped', reason: 'comment-cap', errors: [] } };
          return { property: mergeQuiet(latest).property };
        },
        check: (after) => (after && (isQuiet(after, id) || recordFor(after, id)) ? 'ok' : 'lost'),
      });
      // The quiet id stands in for the whole write in `check`: every writer
      // keeps `quietComments`, `psr` entries from comments and `pendingPsr`
      // together (see processIssue), so if the id survived, so did the rest.
      if (stored.conflict) return { outcome: 'conflict', reason: 'merge-conflict', errors: [conflictError()] };
      if (stored.done && !stored.done.toMerge) return stored.done;
      quietProperty = stored.done ? null : stored.property;
    }
    if (quietProperty) {
      return {
        outcome: 'stored',
        reason: 'no-signals',
        property: quietProperty,
        record: null,
        changes: [],
        escalated: false,
        reopened: false,
        errors: [],
      };
    }
  }

  // 5b. Merge (or, for a retry, claim the unfinished actions), write, check.
  const merge = await storeChecked(requestJira, issueId, {
    sleep,
    settleMs,
    mutate: (current) => {
      if (!current) return { done: { outcome: 'deferred', reason: 'not-checked', errors: [] } };
      const at = now().toISOString();
      const existing = recordFor(current, id);
      if (existing) {
        if (!needsActions(current, existing, settings)) {
          return { done: { outcome: 'skipped', reason: 'already-checked', property: current, errors: [] } };
        }
        const claimedAt = Date.parse(existing.claimAt || '');
        const fresh = existing.claim && !Number.isNaN(claimedAt) && now().getTime() - claimedAt < CLAIM_TTL_MS;
        if (fresh && existing.claim !== token) {
          return { done: { outcome: 'busy', reason: 'claimed', retryAfter: BUSY_RETRY_AFTER, errors: [] } };
        }
        const comments = recordsOf(current).map((c) => (c === existing ? { ...c, claim: token, claimAt: at } : c));
        return { property: { ...current, comments }, info: { changes: [], reopened: false } };
      }
      const capped = recordsOf(current).length >= MAX_COMMENTS;
      if (capped && !capExempt(current)) {
        return { done: { outcome: 'skipped', reason: 'comment-cap', errors: [] } };
      }
      if (!detection) {
        // Our early read saw a record that has since gone (another writer
        // replaced it). Nothing was detected, so let a retry start over.
        return { done: { outcome: 'conflict', reason: 'record-lost', errors: [conflictError()] } };
      }
      const result = mergeCommentIntoProperty(current, { commentId: id, signals: detection.signals, at, token, text, preset, names, calm });
      // Over the cap only a re-open or a crisis is kept (round 4, B3).
      if (capped && !overCapAllowed(result)) return { done: { outcome: 'skipped', reason: 'comment-cap', errors: [] } };
      // No action to take (both turned off, or only the priority and it was
      // already checked): store the record without a claim, so no stale
      // `claim`/`claimAt` is left behind (PR #43 review, item 11).
      if (result.record && !needsActions(result.property, result.record, settings)) {
        const comments = recordsOf(result.property).map((c) => (c === result.record ? unclaimed(c) : c));
        return { property: { ...result.property, comments }, info: { changes: result.changes, reopened: result.reopened } };
      }
      return { property: result.property, info: { changes: result.changes, reopened: result.reopened } };
    },
    check: (after) => {
      const record = recordFor(after, id);
      // A comment with no signals that went on to 5b (see 5a) on a ticket
      // whose support mark was undone by the time of the merge is stored as
      // a quiet comment.
      if (!record) return after && isQuiet(after, id) && ownSignals && ownSignals.length === 0 ? 'ok' : 'lost';
      if (needsActions(after, record, settings) && record.claim !== token) return 'other';
      return 'ok';
    },
  });
  if (merge.done) {
    // As above: an already-checked comment gets its audit events again.
    if (merge.done.reason === 'already-checked') await audit(commentEvents(issueId, id, recordFor(merge.done.property, id), {}, now().toISOString()));
    return merge.done;
  }
  if (merge.conflict) return { outcome: 'conflict', reason: 'merge-conflict', errors: [conflictError()] };

  let property = merge.property;
  const record = recordFor(property, id);
  if (!record) {
    return { outcome: 'stored', reason: 'no-signals', property, record: null, changes: [], escalated: false, reopened: false, errors: [] };
  }
  const base = {
    outcome: 'stored',
    record,
    changes: merge.info.changes,
    escalated: record.escalate === true,
    reopened: merge.info.reopened,
  };
  await audit(commentEvents(issueId, id, record, merge.info, now().toISOString()));
  // Another delivery of this event claimed the actions after our write.
  if (merge.verdict === 'other' || !needsActions(property, record, settings)) return { ...base, property, errors: [] };

  // 6. Actions, as in processIssue: priority at most once per ticket (only
  //    when the comment escalates), then the note. Each failure is recorded
  //    and the rest still runs. The note POST is the last call before the
  //    save in step 7, so its id is stored as soon as possible after it.
  const errors = [];
  const fail = (action, error, transient = isTransientStatus(error.status)) => {
    errors.push({
      action,
      code: error.code,
      message: error.message,
      status: error.status,
      retryAfter: error.retryAfter,
      transient,
    });
    logger.error(`CareSignal: ${action} failed on ${issueId} (comment): ${errorSummary(error)}`);
  };

  // A crisis comment forces both actions (PR #43 review, item 1).
  const actions = actionsForRecord(record, settings);
  const patch = {
    priorityChecked: false,
    priorityRaised: false,
    crisisPriorityChecked: false,
    noteCommentId: null,
    noteError: null,
    ticketNoteError: null,
  };
  if (actions.raisePriority && record.escalate === true && priorityOpen(property, actions)) {
    try {
      const result = await raisePriority(requestJira, issueId, fields.priority, actions.targetPriority, { crisis: actions.crisis });
      patch.priorityRaised = result.raised;
      patch.priorityChecked = true;
      if (actions.crisis && !isCrisisLevel(actions.targetPriority)) patch.crisisPriorityChecked = true;
      if (!result.raised) logger.info(`CareSignal: priority unchanged on ${issueId} (${result.reason})`);
    } catch (error) {
      fail('priority', error);
      patch.priorityChecked = !isTransientStatus(error.status);
    }
  }
  if (actions.addNote && noteOpen(property, record)) {
    if (clock() - startedMs > NOTE_DEADLINE_MS) {
      // Too late to post and still save the note's id before Forge stops
      // this run. Save what we have (step 7 releases the claim) and retry.
      fail('comment', Object.assign(new Error('Not enough time left to post the note'), { code: 'out-of-time' }), true);
    } else {
      try {
        patch.noteCommentId =
          (await findExistingNote(requestJira, issueId, commentNoteMarker(id))) ||
          (await postInternalNote(requestJira, issueId, buildCommentNoteText(property, record, ownSignals, text, preset)));
      } catch (error) {
        fail('comment', error);
        if (error.code === COMMENT_NOT_INTERNAL) {
          // Never post again on this ticket (see processIssue).
          patch.noteError = COMMENT_NOT_INTERNAL;
          patch.ticketNoteError = COMMENT_NOT_INTERNAL;
        } else if (typeof error.status === 'number' && !isTransientStatus(error.status)) {
          // A 400, 403 or 404 would fail the same way next time. Mark this
          // comment's note as given up, so an edit of the comment (which
          // fires the event again) does not try again.
          patch.noteError = NOTE_FAILED;
        }
      }
    }
  }

  // 7. Store the results on the newest property, checked the same way. If
  //    this comment's record has gone (another writer replaced the property
  //    since step 5), merge the comment again from this run's detection, so
  //    the signals the note points at are back on the ticket.
  const finish = (stored) => {
    const next = {
      ...stored,
      escalate: stored.escalate === true || record.escalate === true,
      noteCommentId: patch.noteCommentId || stored.noteCommentId || null,
    };
    if (record.reopened === true) next.reopened = true;
    if (patch.noteError) next.noteError = patch.noteError;
    // Done with the actions: release the claim so a retry (for a step that
    // hit a rate limit) does not have to wait for it to expire.
    return unclaimed(next);
  };
  const saved = await storeChecked(requestJira, issueId, {
    sleep,
    settleMs,
    mutate: (current) => {
      if (!current) return { done: { lost: true } };
      let latest = current;
      if (!recordFor(latest, id)) {
        // A run that only claimed (a retry) has no detection to merge
        // again: ask Forge to retry, and that run merges from scratch.
        if (!detection) return { done: { lost: true } };
        latest = mergeCommentIntoProperty(current, { commentId: id, signals: detection.signals, at: record.at, token, text, preset, names, calm }).property;
      }
      const comments = recordsOf(latest).map((c) => (String(c.id) === id ? finish(c) : c));
      return {
        property: {
          ...latest,
          comments,
          priorityChecked: latest.priorityChecked === true || patch.priorityChecked,
          priorityRaised: latest.priorityRaised === true || patch.priorityRaised,
          ...(latest.crisisPriorityChecked === true || patch.crisisPriorityChecked ? { crisisPriorityChecked: true } : {}),
          noteError: latest.noteError || patch.ticketNoteError || null,
        },
      };
    },
    check: (after) => {
      const r = recordFor(after, id);
      if (!r) return 'lost';
      if (patch.noteCommentId && r.noteCommentId !== patch.noteCommentId) return 'lost';
      if (patch.priorityChecked && after.priorityChecked !== true) return 'lost';
      return 'ok';
    },
  });
  if (saved.property) property = saved.property;
  await audit(actionEvents(issueId, { raised: patch.priorityRaised, noteCommentId: patch.noteCommentId, commentId: id }, now().toISOString()));
  // The record could not be put back: a retry merges the comment again.
  if (saved.done || saved.conflict) errors.push(conflictError());
  return { ...base, property, record: recordFor(property, id) || record, errors };
};

// An error entry that asks the trigger to retry the event later.
const conflictError = () => ({
  action: 'merge',
  code: 'merge-conflict',
  message: 'The CareSignal property kept changing while we merged a comment',
  transient: true,
});

/**
 * Read, change, write, wait, read back, check. Repeats while `check` says
 * our write was lost, at most MAX_MERGE_ATTEMPTS times.
 *
 * `mutate(current)` returns { done } to stop without writing, or
 * { property, info } to write `property`. `check(after)` returns 'ok',
 * 'other' (kept, but someone else owns the follow-up) or 'lost'.
 *
 * Returns { done } | { property, info, verdict } | { conflict: true }.
 */
export const storeChecked = async (requestJira, issueId, { mutate, check, sleep = defaultSleep, settleMs = SETTLE_MS }) => {
  for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt += 1) {
    const current = await readProperty(requestJira, issueId);
    const step = mutate(current);
    if (step.done) return { done: step.done };
    await writeProperty(requestJira, issueId, step.property);
    await sleep(settleMs);
    const after = await readProperty(requestJira, issueId);
    const verdict = check(after);
    if (verdict !== 'lost') return { property: after, info: step.info || {}, verdict };
  }
  return { conflict: true };
};
