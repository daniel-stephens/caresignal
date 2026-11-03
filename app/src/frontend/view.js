// Plain helpers for the agent panel: text and colours for each state. Kept out
// of index.jsx so they can be unit tested without UI Kit.

// The status helpers (title, review lozenge, status at a glance) live in
// ../shared/status.js, because the backend dynamicProperties function uses
// them too. They are re-exported here so the panels can keep importing from
// one place.
export {
  PANEL_TITLE,
  statusLozenge,
  CRISIS_TITLE,
  glanceStatus,
  headerStatus,
  dynamicStatus,
  GLANCE_UNAVAILABLE,
  GLANCE_OPEN_TO_CHECK,
  MODERATED_TEXT,
  MODERATED_LABEL,
  crisisBanner,
  SUPPORT_TITLE,
  SUPPORT_TEXT,
  SUPPORT_TEXT_COMMENTS_OFF,
  MARK_SUPPORT_CONFIRM_TEXT,
  MARK_SUPPORT_CONFIRM_TEXT_COMMENTS_OFF,
  LOWER_PRIORITY_HINT,
} from '../shared/status.js';
import {
  MODERATED_TEXT,
  MODERATED_LABEL,
  SUBJECT_PREFIX,
  COMMENT_PREFIX,
  FROM_COMMENT_TEXT,
  RAISED_BY_COMMENT_TEXT,
  isFromComment,
  isRaisedByComment,
  isModerated,
  isModerationOnly,
  isRealCrisis,
  signalTitle,
  statusLozenge as reviewLozenge,
  SUPPORT_LOZENGE,
} from '../shared/status.js';

export { COMMENT_PREFIX, FROM_COMMENT_TEXT, RAISED_BY_COMMENT_TEXT };
import { crisisBanner } from '../shared/status.js';
import { checkReply, MAX_REPLY_CHARS, REPLY_EMPTY, REPLY_TOO_LONG } from '../shared/reply.js';

export const FOOTER_TEXT =
  'CareSignal highlights signals for a trained person to review; it does not make decisions about customers.';

// Lozenge for a signal's confidence. Red ('removed') is kept for "Possible
// risk to life" only, so it always means the same thing.
const CONFIDENCE = {
  high: { text: 'High confidence', appearance: 'moved' },
  medium: { text: 'Medium confidence', appearance: 'inprogress' },
  low: { text: 'Low confidence', appearance: 'default' },
};
export const confidenceLozenge = (confidence) => CONFIDENCE[confidence] || CONFIDENCE.low;

export const NO_EVIDENCE_TEXT = 'No quoted text was stored for this signal.';

/**
 * How one signal is shown in the agent panel:
 *   { title, confidence, crisis, evidence, subjectEvidence, subjectPrefix, note, emptyText }
 *   title            bold heading: "Possible risk to life (<category name>)"
 *                    for a crisis signal (see signalTitle), otherwise the
 *                    category name;
 *   confidence       the confidence lozenge, or null to show none;
 *   crisis           true to show the red "Possible risk to life" lozenge. It
 *                    is only needed when the title does not already say so
 *                    (a crisis merged with a blocked AI check);
 *   evidence         the description quotes to show;
 *   subjectEvidence  quotes found only in the ticket summary, shown after the
 *                    others as `Summary: "..."` (subjectPrefix is "Summary");
 *   commentEvidence  quotes from later customer comments (issue #27), shown
 *                    as `From a comment: "..."` (commentPrefix);
 *   fromComment      true to show a "from a comment" tag: a later comment
 *                    added this category or its crisis flag;
 *   raisedByComment  true to show a "raised by a comment" tag instead: the
 *                    category was in the ticket and a comment only raised
 *                    its confidence;
 *   note             an extra line (MODERATED_TEXT for a blocked AI check), or null;
 *   emptyText        shown when there are no quotes and no note, or null.
 *
 * A blocked AI check on its own (reason "moderated", no quotes) is NOT shown
 * as a medical finding: no category name, no confidence and no risk lozenge,
 * only "AI check blocked" and MODERATED_TEXT. When the block was merged into
 * a signal the rules really found, that signal is shown as usual with
 * MODERATED_TEXT added under its quotes.
 */
export const signalDisplay = (signal) => {
  const evidence = Array.isArray(signal && signal.evidence) ? signal.evidence : [];
  const subjectEvidence = Array.isArray(signal && signal.subjectEvidence) ? signal.subjectEvidence : [];
  const commentEvidence = (Array.isArray(signal && signal.commentEvidence) ? signal.commentEvidence : [])
    .map((e) => (e && typeof e.text === 'string' ? e.text : ''))
    .filter(Boolean);
  const fromComment = isFromComment(signal);
  const raisedByComment = isRaisedByComment(signal);
  if (isModerationOnly(signal)) {
    return {
      title: MODERATED_LABEL,
      confidence: null,
      crisis: false,
      evidence: [],
      subjectEvidence: [],
      subjectPrefix: SUBJECT_PREFIX,
      commentEvidence: [],
      commentPrefix: COMMENT_PREFIX,
      fromComment,
      raisedByComment,
      note: MODERATED_TEXT,
      emptyText: null,
    };
  }
  const note = isModerated(signal) ? MODERATED_TEXT : null;
  const title = signalTitle(signal);
  return {
    title,
    confidence: confidenceLozenge(signal.confidence),
    // No second "Possible risk to life" when the title already says it.
    crisis: signal.crisis === true && !isRealCrisis(signal),
    evidence,
    subjectEvidence,
    subjectPrefix: SUBJECT_PREFIX,
    commentEvidence,
    commentPrefix: COMMENT_PREFIX,
    fromComment,
    raisedByComment,
    note,
    emptyText:
      evidence.length === 0 && subjectEvidence.length === 0 && commentEvidence.length === 0 && !note
        ? NO_EVIDENCE_TEXT
        : null,
  };
};

/**
 * A short readable time of day, such as "14:32" (or "2:32 PM"). Uses the
 * agent's own locale and time zone. Returns '' for a missing or bad value.
 */
export const formatTime = (iso, locale) => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleTimeString(locale, { timeStyle: 'short' });
  } catch {
    return date.toISOString().slice(11, 16);
  }
};

/**
 * A short readable date and time, such as "31 Oct 2026, 14:05". Uses the
 * agent's own locale and time zone. Returns '' for a missing or bad value.
 */
export const formatDateTime = (iso, locale) => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return date.toISOString();
  }
};

// What the panel says for each error code from the resolvers.
const ERRORS = {
  'no-issue': 'CareSignal could not tell which ticket this is. Reload the page and try again.',
  'no-permission': 'You do not have permission to view or change CareSignal data on this ticket.',
  'not-found': 'This ticket could not be found. It may have been moved or deleted.',
  'try-again': 'Jira is busy right now. Please try again in a moment.',
  'no-property': 'This ticket has not been checked yet. Reload the panel and use "Check this ticket".',
  'nothing-to-decide': 'There are no signals on this ticket to confirm or dismiss.',
  'bad-decision': 'That action is not available. Reload the panel and try again.',
  'not-signed-in': 'You need to be signed in to confirm or dismiss signals.',
  'not-allowed': 'That is not available for this ticket any more (for example a crisis or abuse signal, or it changed). Reload the panel to see the latest.',
  unexpected: 'Something went wrong. Please try again.',
};
export const errorText = (error) => ERRORS[error && error.code] || ERRORS.unexpected;

// Shown when a decision was not saved because the ticket changed.
export const CONFLICT_TEXT =
  'This ticket changed while you were looking at it (someone else may have decided, or it was checked again). Please review the latest signals below.';

// Shown after "Check this ticket" when a priority or note step failed.
export const ACTION_ERRORS_TEXT =
  'Signals were saved, but raising the priority or adding the internal note did not finish. Please check the priority yourself and add an internal note if one is needed.';

// Empty states for a ticket with no CareSignal data yet.
export const NOT_CHECKED_TEXT = {
  header: 'Not checked yet',
  description: 'CareSignal has not checked this ticket yet.',
};
export const CHECKING_TEXT = {
  header: 'CareSignal is still checking this ticket',
  description: 'This ticket was created a moment ago. Reload in a minute to see the result.',
};

// Under "Your decision".
export const DECISION_HELP =
  'Confirm if the signals look right after reading the ticket. Dismiss if the signals do not apply to this customer.';

/**
 * Which body the panel shows. Kept here (not in index.jsx) so it can be unit
 * tested without UI Kit. Returns one of: 'loading', 'error', 'not-checked',
 * 'checking', 'not-service-desk', 'clear', 'signals'.
 */
export const panelBody = ({ loading, loadError, view }) => {
  if (loading) return 'loading';
  if (loadError) return 'error';
  const state = view && view.state;
  if (['checking', 'not-service-desk', 'clear', 'signals'].includes(state)) return state;
  return 'not-checked';
};

/**
 * The notice to show after a resolver call, or null.
 * `action` is 'check', 'confirm' / 'dismiss', or 'markSupport' / 'undoSupport'.
 */
export const noticeFor = (action, result) => {
  if (!result || !result.ok) return { appearance: 'error', text: errorText(result && result.error) };
  if (action === 'check') return result.actionErrors ? { appearance: 'warning', text: ACTION_ERRORS_TEXT } : null;
  if (result.conflict) return { appearance: 'warning', text: CONFLICT_TEXT };
  // "Mark as support need" and its undo (issue #39).
  if (action === 'markSupport') return { appearance: 'success', text: 'Marked as a support need. The ticket has left Priority Care.' };
  if (action === 'undoSupport') return { appearance: 'success', text: 'Moved back to Priority Care.' };
  return { appearance: 'success', text: action === 'confirm' ? 'Signals confirmed.' : 'Signals dismissed.' };
};

// Priority Services Register section (issue #25). The intro and consent
// lines live in ../detection/psr.js next to the matching, so the wording is
// kept in one place.
export { PSR_CONSENT_TEXT, PSR_INTRO_TEXT } from '../detection/psr.js';
export const PSR_TITLE = 'Priority Services Register';
export const PSR_COPY_TITLE = 'Copy PSR summary';
export const PSR_COPY_HELP =
  'Select all of the summary (Ctrl+A or Cmd+A) and paste it into your CRM. Nothing is registered automatically.';

/**
 * The PSR suggestions to show, from a panel view: [{ key, need, why, prefix }]
 * where `prefix` is "Summary" for a quote from the ticket summary, "From a
 * comment" for a quote from a later customer comment, or null.
 * Returns [] when there are none (older views have no `psr` at all), and
 * when the ticket was dismissed (the resolver already sends none then; this
 * is a second guard).
 */
export const psrDisplay = (view) =>
  (Array.isArray(view && view.psr) && view.status !== 'dismissed' ? view.psr : [])
    .filter((p) => p && typeof p.need === 'string' && p.need)
    .map((p, i) => ({
      key: `${p.id || 'psr'}-${i}`,
      need: p.need,
      why: typeof p.why === 'string' ? p.why : '',
      prefix: p.summary === true ? SUBJECT_PREFIX : p.comment === true ? COMMENT_PREFIX : null,
    }));

export const REPLY_HELP =
  'Edit the reply here. Use "Send reply" to post it to the customer as a public comment, or select all of it (Ctrl+A or Cmd+A) and copy it into your response. Nothing is sent automatically.';

// ---------------------------------------------------------------------------
// "Send reply" (issue #40): the agent sends the reply above as a public
// comment, in two clicks (Send reply, then "Yes, send to customer"). Never
// automatic. The length rule is shared with the resolver.
// ---------------------------------------------------------------------------

export { MAX_REPLY_CHARS } from '../shared/reply.js';

export const SEND_REPLY_LABEL = 'Send reply';
export const SEND_REPLY_CRISIS_LABEL = 'Send reply (crisis procedure first)';
export const SEND_REPLY_CONFIRM_LABEL = 'Yes, send to customer';
export const SEND_REPLY_CONFIRM_TITLE = 'Send this reply to the customer?';
export const SEND_REPLY_CONFIRM_TEXT =
  'This exact text will be added to the ticket as a public comment from you. The customer will see it.';
export const SEND_REPLY_CRISIS_TEXT =
  'This ticket shows a possible risk to life. Follow your crisis procedure first; a written reply is not a substitute for it.';
export const REPLY_SENT_TEXT = 'Reply sent to the customer.';
// With the time (review N4): "Reply sent to the customer at 14:32."
export const replySentText = (sentAt, locale) => {
  const when = formatTime(sentAt, locale);
  return when ? `Reply sent to the customer at ${when}.` : REPLY_SENT_TEXT;
};
export const REPLY_ALREADY_SENT_TEXT = 'This reply was already sent to the customer a moment ago, so it was not sent again.';

/**
 * The "Send reply" button. On a crisis ticket (the crisis banner is shown)
 * the label says the crisis procedure comes first, and the button is quiet
 * ('subtle'), so it is never the most prominent action there. Otherwise it
 * is a normal button: Confirm stays the panel's primary action.
 * "Yes, send to customer" in the inline confirm is a normal ('default')
 * button on every ticket (review N3), so sending is a deliberate click and
 * the panel never shows two primary buttons.
 * Returns { label, appearance, confirmAppearance, crisis }.
 */
export const sendReplyButton = (view) => {
  const crisis = Boolean(crisisBanner(view));
  return crisis
    ? { label: SEND_REPLY_CRISIS_LABEL, appearance: 'subtle', confirmAppearance: 'default', crisis: true }
    : { label: SEND_REPLY_LABEL, appearance: 'default', confirmAppearance: 'default', crisis: false };
};

/**
 * Can this draft be sent? Returns { ok: true, text } with the trimmed text
 * that will be sent, or { ok: false, message } with why not: empty or only
 * spaces, or longer than MAX_REPLY_CHARS (the message gives the count).
 */
export const replyDraftCheck = (draft) => {
  const checked = checkReply(draft);
  if (checked.ok) return checked;
  if (checked.code === REPLY_TOO_LONG) {
    const length = typeof draft === 'string' ? draft.trim().length : 0;
    return { ok: false, message: replyTooLongText(length) };
  }
  return { ok: false, message: REPLY_ERRORS[REPLY_EMPTY] };
};

const number = (n) => {
  try {
    return n.toLocaleString('en-GB');
  } catch {
    return String(n);
  }
};

export const replyTooLongText = (length) =>
  `This reply is too long to send (${number(length)} characters; the limit is ${number(MAX_REPLY_CHARS)}). Please shorten it.`;

// The panel's own code for a sendReply call that got no answer at all (the
// invoke failed: a network drop or a timeout). The resolver may have posted
// the reply, so the text never says it was not sent (review S2).
export const SEND_UNKNOWN = 'send-unknown';

// What the panel says for each sendReply error code. Any other code gets
// the "unexpected" text, which also says the reply was not sent (the
// resolver answered, so it knows nothing was posted).
const REPLY_ERRORS = {
  'no-issue': errorText({ code: 'no-issue' }),
  [REPLY_EMPTY]: 'There is no reply to send. Write a reply first.',
  [REPLY_TOO_LONG]: `This reply is too long to send (the limit is ${number(MAX_REPLY_CHARS)} characters). Please shorten it.`,
  'not-signed-in': 'You need to be signed in to send a reply.',
  'no-permission': 'You do not have permission to add a public comment on this ticket, so the reply was not sent.',
  'not-found': 'This ticket could not be found, so the reply was not sent. It may have been moved or deleted.',
  'not-service-desk': 'Replies can only be sent on Jira Service Management tickets.',
  // Another call is posting the same reply right now.
  'reply-in-progress': "This reply is being sent right now. Check the ticket's comments in a moment before you try again.",
  // A timeout or a 5xx: Jira may have stored it. The guard blocks a second
  // send for about 2 minutes (REPLY_UNCLEAR_MINUTES in ../resolvers/reply.js).
  'reply-unclear':
    "Jira didn't confirm the reply, so CareSignal can't tell whether it was sent. Check the ticket's comments. If the reply isn't in the comments, you can try again in about 2 minutes.",
  [SEND_UNKNOWN]: "CareSignal couldn't confirm whether the reply was sent. Check the ticket's comments before trying again.",
  // Storage failed before the post, so nothing was posted (review N1).
  'reply-not-prepared': "CareSignal couldn't prepare the reply. Try again in a moment.",
  // A 400, 409, 413...: a retry would fail the same way (review N2).
  'reply-rejected': "Jira didn't accept this reply, so it was not sent.",
  'try-again': 'Jira is busy right now, so the reply was not sent. Please try again in a moment.',
  unexpected: 'Something went wrong, so the reply was not sent. Please try again.',
};
export const replyErrorText = (error) => REPLY_ERRORS[error && error.code] || REPLY_ERRORS.unexpected;

/**
 * The message under the reply after a sendReply call:
 * { appearance, text } for SectionMessage.
 */
export const replyNotice = (result, locale) => {
  if (!result || !result.ok) {
    const code = result && result.error && result.error.code;
    // "We can't tell" is a warning, not an error: the reply may be there.
    const unsure = code === SEND_UNKNOWN || code === 'reply-unclear' || code === 'reply-in-progress';
    return { appearance: unsure ? 'warning' : 'error', text: replyErrorText(result && result.error) };
  }
  if (result.duplicate) return { appearance: 'information', text: REPLY_ALREADY_SENT_TEXT };
  return { appearance: 'success', text: replySentText(result.sentAt, locale) };
};

/** The text for the "decided by" line, without the user's name. */
export const decisionText = (view, locale) => {
  if (!view || (view.status !== 'confirmed' && view.status !== 'dismissed')) return '';
  // A ticket an agent marked as a support need (issue #39, round 4 N3): the
  // decision is the mark, not a Confirm.
  const verb = view.outcome === 'support' ? 'Marked as a support need' : view.status === 'confirmed' ? 'Confirmed' : 'Dismissed';
  const when = formatDateTime(view.decidedAt, locale);
  return when ? `${verb} on ${when} by` : `${verb} by`;
};

// Customer history section (issue #31): earlier tickets from the same
// reporter that CareSignal flagged. Labels only, never quotes from them.
// The wording says "reporter", not "customer": Jira only tells us who raised
// the ticket, and a shared account can raise tickets for several people.
export const HISTORY_TITLE = 'Earlier flagged tickets from this reporter';
export const HISTORY_INTRO_TEXT =
  'CareSignal flagged these earlier tickets from this reporter. Open one to see what has already been shared, so the customer does not have to explain again.';
export const HISTORY_SEEN_BEFORE_TEXT = 'Seen before';
export const HISTORY_SEEN_BEFORE_HELP = 'An agent confirmed signals, or marked a support need, on an earlier ticket from this reporter.';
export const HISTORY_SHARED_TEXT =
  'This reporter has raised several flagged tickets. If this is a shared or organisation account, these may be about different people.';
export const HISTORY_MORE_TEXT = 'Only the newest 5 are shown.';
export const HISTORY_CRISIS_TEXT = 'Crisis';

// The same key shape the resolver accepts (see ../resolvers/history.js).
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** A short date, such as "31 Oct 2026", or '' for a missing or bad value. */
export const formatDate = (iso, locale) => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleDateString(locale, { dateStyle: 'medium' });
  } catch {
    return date.toISOString().slice(0, 10);
  }
};

/**
 * Does the panel show the history section under this body (see panelBody)?
 * Yes for every service desk ticket once the panel has loaded, including a
 * clean or not-yet-checked one: "tell us once" matters most when this
 * ticket's own text says nothing. Not while loading, after a load error
 * (the agent may not be able to see this ticket), or on a non service desk
 * ticket, which CareSignal does not check.
 */
export const showsHistory = (body) => ['signals', 'clear', 'not-checked', 'checking'].includes(body);

/**
 * What the history section shows, from the getHistory result, or null to
 * show nothing: no earlier tickets, the search failed, or the call itself
 * failed. Returns { items, seenBefore, more, shared }; each item is
 *   { key, href, date, labels, status: { text, appearance }, crisis }.
 * `href` is a relative /browse/<key> link, so it stays on this Jira site.
 */
export const historyDisplay = (result, locale) => {
  const history = result && result.ok ? result.history : null;
  const items = (history && Array.isArray(history.items) ? history.items : [])
    .filter((item) => item && typeof item.key === 'string' && ISSUE_KEY.test(item.key))
    // The resolver already leaves dismissed tickets out; this is a second guard.
    .filter((item) => item.status !== 'dismissed')
    .map((item) => ({
      key: item.key,
      href: `/browse/${item.key}`,
      date: formatDate(item.created, locale),
      labels: (Array.isArray(item.labels) ? item.labels : []).filter((l) => typeof l === 'string' && l),
      // A marked support need (issue #39) is blue "Support need", never a
      // green "Confirmed".
      status: item.outcome === 'support' && !item.crisis ? SUPPORT_LOZENGE : reviewLozenge(item.status),
      crisis: item.crisis === true,
    }));
  if (items.length === 0) return null;
  return { items, seenBefore: history.seenBefore === true, more: history.more === true, shared: history.shared === true };
};

// ---------------------------------------------------------------------------
// Panel layout (issue #71): a summary header at the top, each quote once, and
// tabs for the reply, the next steps and the Priority Services Register.
// ---------------------------------------------------------------------------

const signalsOf = (view) => (Array.isArray(view && view.signals) ? view.signals : []);

/**
 * The status lozenge in the summary header. A ticket an agent marked as a
 * support need is stored as "confirmed", but it is not resolved: the header
 * says "Support need" in blue (SUPPORT_LOZENGE, the same as in the earlier
 * flagged tickets list), never the green of "Confirmed" (issue #39). A dismissed ticket always says "Dismissed".
 */
export const headerStatusLozenge = (view) => {
  if (view && view.outcome === 'support' && view.status !== 'dismissed') {
    return SUPPORT_LOZENGE;
  }
  return reviewLozenge(view && view.status);
};

/**
 * The signal categories at a glance, for the summary header:
 *   [{ key, title, confidence, crisis, fromComment, raisedByComment }]
 * with the same title, lozenges and "from a comment" tags as signalDisplay.
 */
export const signalGlance = (view) =>
  signalsOf(view).map((signal, i) => {
    const shown = signalDisplay(signal);
    return {
      key: `${(signal && signal.category) || 'signal'}-${i}`,
      title: shown.title,
      confidence: shown.confidence,
      crisis: shown.crisis,
      fromComment: shown.fromComment,
      raisedByComment: shown.raisedByComment,
    };
  });

/** The small "Checked … · priority raised · internal note added" line, or ''. */
export const checkedLine = (view, locale) => {
  const when = formatDateTime(view && view.detectedAt, locale);
  if (!when) return '';
  return `Checked ${when}${view.priorityRaised ? ' · priority raised' : ''}${view.noteAdded ? ' · internal note added' : ''}`;
};

// The heading over the quotes, under the summary header.
export const EVIDENCE_TITLE = 'Why CareSignal flagged this';

/**
 * Why the ticket was flagged: each quote once, under the signals it backs.
 * Several categories that quote the same words share one line, such as
 * "Bereavement · Financial hardship" over one quote. Returns
 *   [{ key, labels, quote, prefix, note, subtle }]
 * where a quote line has `quote` (and `prefix` "Summary" or "From a comment"
 * or null), and a note line (the blocked AI check text, or "No quoted text
 * was stored") has `note` instead, with `subtle` for the "no quotes" line.
 * Lines keep the order of the signals.
 */
export const evidenceDisplay = (view) => {
  const lines = [];
  const byQuote = new Map();
  const addQuote = (title, quote, prefix) => {
    const id = `${prefix || ''}|${quote}`;
    const line = byQuote.get(id);
    if (line) {
      if (!line.labels.includes(title)) line.labels.push(title);
      return;
    }
    const added = { key: `q-${lines.length}`, labels: [title], quote, prefix, note: null, subtle: false };
    byQuote.set(id, added);
    lines.push(added);
  };
  for (const signal of signalsOf(view)) {
    const shown = signalDisplay(signal);
    for (const quote of shown.evidence) addQuote(shown.title, quote, null);
    for (const quote of shown.subjectEvidence) addQuote(shown.title, quote, shown.subjectPrefix);
    for (const quote of shown.commentEvidence) addQuote(shown.title, quote, shown.commentPrefix);
    for (const [note, subtle] of [
      [shown.note, false],
      [shown.emptyText, true],
    ]) {
      if (note) lines.push({ key: `n-${lines.length}`, labels: [shown.title], quote: null, prefix: null, note, subtle });
    }
  }
  return lines;
};

// Headings for the next step groups that are not a category.
export const STEPS_FIRST_TITLE = 'Do this first';
export const STEPS_OTHER_TITLE = 'Other steps';

/**
 * The Next steps tab: [{ key, title, steps }]. Uses the grouped steps from
 * the view (`nextStepGroups`, see groupNextSteps in
 * ../detection/guidance.js), with each category's name as its title. A view
 * without groups shows the flat list under no title, so nothing is lost.
 */
export const nextStepsDisplay = (view) => {
  const flat = (Array.isArray(view && view.nextSteps) ? view.nextSteps : []).filter((s) => typeof s === 'string' && s);
  const groups = Array.isArray(view && view.nextStepGroups) ? view.nextStepGroups : null;
  if (!groups) return flat.length ? [{ key: 'all', title: null, steps: flat }] : [];
  const nameOf = (category) => {
    const signal = signalsOf(view).find((s) => s && s.category === category);
    return (signal && signal.label) || category;
  };
  return groups
    .filter((g) => g && Array.isArray(g.steps) && g.steps.length)
    .map((g) => ({
      key: g.key || g.category || 'group',
      title: g.key === 'first' ? STEPS_FIRST_TITLE : g.category ? nameOf(g.category) : STEPS_OTHER_TITLE,
      steps: g.steps,
    }));
};

/**
 * The PSR suggestions grouped by quote: [{ key, needs, why, prefix }], so
 * two needs found in the same sentence (Oxygen concentrator and Oxygen use)
 * share one quote. Built from psrDisplay, so a dismissed ticket has none.
 */
export const psrGroups = (view) => {
  const groups = [];
  const byQuote = new Map();
  for (const item of psrDisplay(view)) {
    const id = `${item.prefix || ''}|${item.why}`;
    const group = byQuote.get(id);
    if (group) {
      if (!group.needs.includes(item.need)) group.needs.push(item.need);
      continue;
    }
    const added = { key: item.key, needs: [item.need], why: item.why, prefix: item.prefix };
    byQuote.set(id, added);
    groups.push(added);
  }
  return groups;
};

// The tab labels under the summary header.
export const TAB_REPLY = 'Reply';
export const TAB_STEPS = 'Next steps';

/**
 * Which tabs the panel shows, in order: [{ key, label }]. Reply comes first,
 * so it is the default. Each tab is shown only when it has something in it:
 * the PSR tab only with PSR suggestions, and the Next steps tab also holds
 * the FCA note for the financial services preset.
 */
export const panelTabs = (view) => {
  const tabs = [];
  if (view && view.reply) tabs.push({ key: 'reply', label: TAB_REPLY });
  if (nextStepsDisplay(view).length || (view && view.registerNote && view.status !== 'dismissed')) {
    tabs.push({ key: 'steps', label: TAB_STEPS });
  }
  if (psrDisplay(view).length) tabs.push({ key: 'psr', label: PSR_TITLE });
  return tabs;
};
