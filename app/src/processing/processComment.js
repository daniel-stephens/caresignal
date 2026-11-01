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
//      are always skipped, and so is any text that contains one of our note
//      markers. Checking against the app's own account id would need
//      GET /rest/api/3/myself and the read:jira-user scope; the checks above
//      cover CareSignal's own comments without a new scope.
//   Known gap: a licensed Jira user who is a request participant (not the
//   reporter) is treated as service team and skipped. Missing a relative's
//   comment is safer than flagging every agent reply.
//
// Limits: at most MAX_COMMENTS comment records per ticket, and only the first
// MAX_COMMENT_CHARS characters of a comment are read (the LLM then shortens
// it further, like a long ticket, see truncateTicket in ../detection/llm.js).
// A comment is checked once: an edited comment fires the same event, but its
// id is already recorded, so it is not checked again.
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
// Notes and priority: only the delivery whose `claim` token is on the record
// after the read-back acts. A second delivery of the same event that arrives
// while the first is still working sees a fresh claim that is not its own and
// asks Forge to retry later; by then the work is done and it stops. Before
// posting, we also look for an internal note that already carries this
// comment's marker. A claim older than CLAIM_TTL_MS belongs to a run that has
// ended (a Forge function stops after 25 s), so a retry may take it over.
//
// Remaining risk: a writer whose read-to-write gap is longer than SETTLE_MS
// can still replace our record after we checked it. Detection (the slow LLM
// call) happens before the read, so that gap is normally one GET and one PUT.

import { detect } from '../detection/index.js';
import { DEFAULT_TIMEOUT_MS } from '../detection/llm.js';
import { shouldEscalate, hasCrisis } from '../detection/rules.js';
import { suggestPsr } from '../detection/psr.js';
import { mergeCommentSignals, compactSignals, shouldEscalateComment, shouldReopen } from '../detection/commentMerge.js';
import { MODERATED_REASON, isModerated } from '../shared/status.js';
import { adfToText } from './adf.js';
import {
  GET,
  issuePath,
  failure,
  readProperty,
  writeProperty,
  raisePriority,
  findExistingNote,
  postInternalNote,
  signalLine,
  crisisLine,
  psrLine,
  llmTimeBudget,
  isTransientStatus,
  errorSummary,
  NOTE_MARKER,
  NOTE_OUTRO,
  COMMENT_NOTE_MARKER,
  COMMENT_NOT_INTERNAL,
  PROPERTY_VERSION,
} from './processIssue.js';

// At most this many comments are checked on one ticket.
export const MAX_COMMENTS = 20;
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

// One of our own notes, whatever its author or visibility says.
const isOwnNote = (text) => text.includes(NOTE_MARKER) || text.includes(COMMENT_NOTE_MARKER);

const recordsOf = (property) => (property && Array.isArray(property.comments) ? property.comments : []);
const recordFor = (property, commentId) => recordsOf(property).find((c) => c && String(c.id) === commentId) || null;

/**
 * Does this comment record still need its actions (priority, note)? Only an
 * escalating record, and only while the note is not posted (and may be), or
 * the priority was never checked.
 */
export const needsActions = (property, record) =>
  Boolean(record) &&
  record.escalate === true &&
  ((!record.noteCommentId && !record.noteError && !property.noteError) || property.priorityChecked !== true);

/**
 * Merge one comment into a stored property. Pure: returns a new property and
 * never changes the input.
 *
 * @returns {{ property, record, changes, escalate, reopened }}
 *   record  what is stored in `property.comments` for this comment:
 *           { id, at, signals, changed, escalate, noteCommentId, claim?, claimAt?, reopened? }
 *           `signals` is the comment's own (compact) signals, so a re-run of
 *           processIssue can apply them again; `changed` lists the categories
 *           the comment added or raised.
 *
 * Status rules:
 *   - "clear" becomes "pending" once there is any signal;
 *   - "dismissed" goes back to "pending" when the comment adds or raises a
 *     signal to medium or high, or adds a crisis. The agent's decision moves
 *     to `history` ({ status, decidedBy, decidedAt, reopenedAt, commentId });
 *   - "confirmed" stays confirmed; the new signals are added.
 * A dismissed ticket that is not re-opened is never escalated.
 */
export const mergeCommentIntoProperty = (current, { commentId, signals, at, token }) => {
  const before = Array.isArray(current.signals) ? current.signals : [];
  const compact = compactSignals(signals);
  const merged = mergeCommentSignals(before, { id: commentId, signals: compact });
  const reopened = current.status === 'dismissed' && shouldReopen(merged.changes);
  const escalate =
    shouldEscalateComment(before, merged.signals, merged.changes) && (current.status !== 'dismissed' || reopened);

  const record = {
    id: commentId,
    at,
    signals: compact,
    changed: merged.changes.map((c) => c.category),
    escalate,
    noteCommentId: null,
    ...(escalate ? { claim: token, claimAt: at } : {}),
    ...(reopened ? { reopened: true } : {}),
  };

  const property = {
    ...current,
    version: PROPERTY_VERSION,
    flagged: bool(merged.signals.length > 0),
    escalated: bool(shouldEscalate(merged.signals)),
    crisis: bool(hasCrisis(merged.signals)),
    categories: merged.signals.map((s) => s.category),
    signals: merged.signals,
    psr: suggestPsr(merged.signals),
    comments: [...recordsOf(current), record],
  };

  if (reopened) {
    property.status = 'pending';
    property.history = [
      ...(Array.isArray(current.history) ? current.history : []),
      {
        status: 'dismissed',
        decidedBy: current.decidedBy || null,
        decidedAt: current.decidedAt || null,
        reopenedAt: at,
        commentId,
      },
    ];
    delete property.decidedBy;
    delete property.decidedAt;
  } else if (current.status !== 'confirmed' && current.status !== 'dismissed') {
    property.status = merged.signals.length > 0 ? 'pending' : 'clear';
  }

  return { property, record, changes: merged.changes, escalate, reopened };
};

/**
 * The internal note for a comment that escalated the ticket. It says that
 * the signals come from a later comment, names only the categories that
 * comment added or raised, and quotes the comment (the short evidence
 * snippets, never the whole comment). Quotes are escaped like every other
 * note (see escapeWiki in ./processIssue.js).
 */
export const buildCommentNoteText = (property, record) => {
  const changed = Array.isArray(record.changed) ? record.changed : [];
  const own = Array.isArray(record.signals) ? record.signals : [];
  const quotesFor = (category) => {
    const signal = own.find((s) => s.category === category);
    return signal && Array.isArray(signal.evidence) ? signal.evidence.filter(isText) : [];
  };
  const stored = Array.isArray(property.signals) ? property.signals : [];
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

  return [
    `${commentNoteMarker(record.id)}: possible vulnerability signals in a later comment from the customer. This note is internal and not visible to the customer.`,
    ...crisisLine(noteSignals),
    '',
    ...noteSignals.map((s) => `* ${signalLine(s)}`),
    ...psrLine(suggestPsr(noteSignals)),
    '',
    NOTE_OUTRO,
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
  const startedMs = clock();
  if (typeof requestJira !== 'function') throw new TypeError('processComment needs options.requestJira');
  if (issueId == null || issueId === '') throw new TypeError('processComment needs an issue id');
  const id = commentId == null ? '' : String(commentId);
  if (!COMMENT_ID.test(id)) return { outcome: 'skipped', reason: 'no-comment', errors: [] };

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
  if (isOwnNote(text)) return { outcome: 'skipped', reason: 'own-note', errors: [] };
  if (!isCustomerSide(comment.author, fields.reporter)) return { outcome: 'skipped', reason: 'not-customer', errors: [] };
  if (text.trim() === '') return { outcome: 'skipped', reason: 'empty', errors: [] };

  // 3. A quick look at the property, so a repeat delivery or a full ticket
  //    costs no detection call. The merge below checks again.
  const early = await readProperty(requestJira, issueId);
  if (!early) return { outcome: 'deferred', reason: 'not-checked', errors: [] };
  const earlyRecord = recordFor(early, id);
  if (earlyRecord && !needsActions(early, earlyRecord)) {
    return { outcome: 'skipped', reason: 'already-checked', property: early, errors: [] };
  }
  if (!earlyRecord && recordsOf(early).length >= MAX_COMMENTS) {
    return { outcome: 'skipped', reason: 'comment-cap', errors: [] };
  }

  // 4. Detect, with the same detect() as a new ticket. The comment is plain
  //    text (no summary), so its quotes are all `evidence`.
  let detection = null;
  if (!earlyRecord) {
    let llmOption = false;
    if (llm) {
      const base = llm === true ? {} : llm;
      const timeoutMs = llmTimeBudget(startedMs, clock(), base.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      if (timeoutMs > 0) llmOption = { ...base, timeoutMs };
    }
    detection = await detect(text, { llm: llmOption, log: logger });
  }

  // 5. Merge (or, for a retry, claim the unfinished actions), write, check.
  const merge = await storeChecked(requestJira, issueId, {
    sleep,
    settleMs,
    mutate: (current) => {
      if (!current) return { done: { outcome: 'deferred', reason: 'not-checked', errors: [] } };
      const at = now().toISOString();
      const existing = recordFor(current, id);
      if (existing) {
        if (!needsActions(current, existing)) {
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
      if (recordsOf(current).length >= MAX_COMMENTS) {
        return { done: { outcome: 'skipped', reason: 'comment-cap', errors: [] } };
      }
      if (!detection) {
        // Our early read saw a record that has since gone (another writer
        // replaced it). Nothing was detected, so let a retry start over.
        return { done: { outcome: 'conflict', reason: 'record-lost', errors: [conflictError()] } };
      }
      const result = mergeCommentIntoProperty(current, { commentId: id, signals: detection.signals, at, token });
      return { property: result.property, info: { changes: result.changes, reopened: result.reopened } };
    },
    check: (after) => {
      const record = recordFor(after, id);
      if (!record) return 'lost';
      if (record.escalate && record.claim !== token) return 'other';
      return 'ok';
    },
  });
  if (merge.done) return merge.done;
  if (merge.conflict) return { outcome: 'conflict', reason: 'merge-conflict', errors: [conflictError()] };

  let property = merge.property;
  const record = recordFor(property, id);
  const base = {
    outcome: 'stored',
    record,
    changes: merge.info.changes,
    escalated: record.escalate === true,
    reopened: merge.info.reopened,
  };
  // Another delivery of this event claimed the actions after our write.
  if (merge.verdict === 'other' || !needsActions(property, record)) return { ...base, property, errors: [] };

  // 6. Actions, as in processIssue: priority at most once per ticket, then
  //    the note. Each failure is recorded and the rest still runs.
  const errors = [];
  const fail = (action, error) => {
    errors.push({
      action,
      code: error.code,
      message: error.message,
      status: error.status,
      retryAfter: error.retryAfter,
      transient: isTransientStatus(error.status),
    });
    logger.error(`CareSignal: ${action} failed on ${issueId} (comment): ${errorSummary(error)}`);
  };

  const patch = { priorityChecked: false, priorityRaised: false, noteCommentId: null, noteError: null };
  if (property.priorityChecked !== true) {
    try {
      const result = await raisePriority(requestJira, issueId, fields.priority);
      patch.priorityRaised = result.raised;
      patch.priorityChecked = true;
      if (!result.raised) logger.info(`CareSignal: priority unchanged on ${issueId} (${result.reason})`);
    } catch (error) {
      fail('priority', error);
      patch.priorityChecked = !isTransientStatus(error.status);
    }
  }
  if (!record.noteCommentId && !record.noteError && !property.noteError) {
    try {
      patch.noteCommentId =
        (await findExistingNote(requestJira, issueId, commentNoteMarker(id))) ||
        (await postInternalNote(requestJira, issueId, buildCommentNoteText(property, record)));
    } catch (error) {
      fail('comment', error);
      if (error.code === COMMENT_NOT_INTERNAL) patch.noteError = COMMENT_NOT_INTERNAL;
    }
  }

  // 7. Store the results on the newest property, checked the same way.
  const saved = await storeChecked(requestJira, issueId, {
    sleep,
    settleMs,
    mutate: (current) => {
      if (!current || !recordFor(current, id)) return { done: { lost: true } };
      const comments = recordsOf(current).map((c) => {
        if (String(c.id) !== id) return c;
        const next = { ...c, noteCommentId: patch.noteCommentId || c.noteCommentId || null };
        if (patch.noteError) next.noteError = patch.noteError;
        // Done with the actions: release the claim so a retry (for a step
        // that hit a rate limit) does not have to wait for it to expire.
        delete next.claim;
        delete next.claimAt;
        return next;
      });
      return {
        property: {
          ...current,
          comments,
          priorityChecked: current.priorityChecked === true || patch.priorityChecked,
          priorityRaised: current.priorityRaised === true || patch.priorityRaised,
          noteError: current.noteError || patch.noteError || null,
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
  if (saved.conflict) errors.push(conflictError());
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
