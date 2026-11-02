// Status text and colours shared by the frontend (the panels) and the backend
// (the dynamicProperties function in ../resolvers/status.js).
//
// This file must stay plain JavaScript with no imports from @forge/react,
// @forge/bridge or @forge/api, so that both the UI bundle and the function
// bundle can import it safely.

export const PANEL_TITLE = 'CareSignal';

// Lozenge for the review status.
const STATUS = {
  pending: { text: 'Pending review', appearance: 'inprogress' },
  confirmed: { text: 'Confirmed', appearance: 'success' },
  dismissed: { text: 'Dismissed', appearance: 'default' },
};
export const statusLozenge = (status) => STATUS[status] || STATUS.pending;
// A ticket an agent marked as a support need (issue #39): blue, never green,
// so it never reads as "resolved".
export const SUPPORT_LOZENGE = { text: 'Support need', appearance: 'new' };

// The wording the agent panel uses for a crisis. The status banner uses the
// same words, so the two never disagree.
export const CRISIS_TITLE = 'Possible risk to life';

// A support need (issue #39): a current need that calls for an adjustment,
// a record or a register offer, with no urgent action. CareSignal never
// decides this itself: an agent marks it ("Mark as support need"). The panel
// then shows SUPPORT_TEXT in a calm information message, and the status
// lozenge says "Support needs" in the review colour, never red or yellow.
export const SUPPORT_TITLE = 'Support needs';
export const SUPPORT_TEXT =
  'An agent marked this ticket as a support need: a request for an adjustment, not an emergency. It is not in the Priority Care queue. If the customer writes again with anything more than an adjustment request or a thank-you, CareSignal puts it back in Priority Care.';
// The same with "Check later customer comments" turned off (PR #52 review
// round 4, S1): then only a possible risk to life in a later comment puts the
// ticket back (see processComment), so the text must not promise more.
export const SUPPORT_TEXT_COMMENTS_OFF =
  'An agent marked this ticket as a support need: a request for an adjustment, not an emergency. It is not in the Priority Care queue. Later customer comments are not checked on this site, so a later comment will not put it back in Priority Care unless it suggests a possible risk to life.';
// CareSignal's calm suggestion, before any agent has decided.
export const SUGGESTION_TITLE = 'Possible support need';
export const SUGGESTION_TEXT = 'This looks like a request for an adjustment, not an emergency.';
// The inline confirm of "Mark as support need" (round 4, N2): who records
// it, what stays, what changes. It says nothing about lowering the priority.
export const MARK_SUPPORT_CONFIRM_TEXT =
  'This records your decision, under your name, that this is a support need. The ticket leaves Priority Care. The earlier internal note and any priority CareSignal raised stay as they are. If the customer writes again with anything more than an adjustment request or a thank-you, CareSignal puts it back in Priority Care.';
export const MARK_SUPPORT_CONFIRM_TEXT_COMMENTS_OFF =
  'This records your decision, under your name, that this is a support need. The ticket leaves Priority Care. The earlier internal note and any priority CareSignal raised stay as they are. Later customer comments are not checked on this site, so a later comment will not put it back in Priority Care unless it suggests a possible risk to life.';
// Shown on a marked ticket only (never in the confirm): the priority is the
// agent's, and CareSignal has not touched it.
export const LOWER_PRIORITY_HINT = 'CareSignal did not change the priority. Any change to it is for you to decide.';

/** The marked-ticket text for the comment monitoring setting. */
export const supportText = (monitorComments) => (monitorComments === false ? SUPPORT_TEXT_COMMENTS_OFF : SUPPORT_TEXT);
/** The confirm text for the comment monitoring setting. */
export const markSupportConfirmText = (monitorComments) =>
  monitorComments === false ? MARK_SUPPORT_CONFIRM_TEXT_COMMENTS_OFF : MARK_SUPPORT_CONFIRM_TEXT;

// A signal with `reason: MODERATED_REASON` was added because the AI check was
// blocked by moderation or a safety refusal (see MODERATION_SIGNAL in
// ../detection/index.js). It is a "please check" flag, not a finding about the
// customer, so every place that shows it uses MODERATED_TEXT instead of a
// category name. These live here because the detection code, the note, the
// panel and the status context all need the same words.
export const MODERATED_REASON = 'moderated';
export const MODERATED_TEXT = 'The AI check was blocked. Please read the ticket carefully.';
// Short lozenge text for the status context when the only crisis is a
// blocked AI check.
export const MODERATED_LABEL = 'AI check blocked';

/** True for a signal (or a panel view signal) marked as a blocked AI check. */
export const isModerated = (signal) => Boolean(signal) && signal.reason === MODERATED_REASON;

/**
 * True for the synthetic moderation signal on its own: marked as moderated
 * and with no evidence, so nothing about it came from the ticket text.
 */
export const isModerationOnly = (signal) =>
  isModerated(signal) &&
  !hasQuotes(signal.evidence) &&
  !hasQuotes(signal.subjectEvidence) &&
  !hasQuotes(signal.commentEvidence);

const hasQuotes = (list) => Array.isArray(list) && list.length > 0;

/**
 * The heading for one signal in the internal note and the agent panel.
 *
 * A crisis signal (`crisis: true`) starts with CRISIS_TITLE ("Possible risk to
 * life"), with its category name after it in brackets, for example
 * "Possible risk to life (Abuse or coercion)". The risk comes first because
 * it is what the agent needs to know first. The category stays, because the
 * LLM can mark any category as a crisis, and abuse needs a different
 * procedure from self-harm; without it two crisis signals would look the
 * same. The stored `category` does not change, so JQL searches still work.
 *
 * A blocked AI check (`reason: 'moderated'`) keeps its category name here,
 * because the note and the panel already add MODERATED_TEXT for it (or show
 * MODERATED_LABEL when it has no quotes at all).
 */
export const signalTitle = (signal) => {
  if (!signal) return '';
  const name = signal.label || signal.category || '';
  if (isRealCrisis(signal)) return name ? `${CRISIS_TITLE} (${name})` : CRISIS_TITLE;
  return name;
};

// A crisis found in the ticket text, not only a blocked AI check.
export const isRealCrisis = (signal) => Boolean(signal) && signal.crisis === true && !isModerated(signal);

// Evidence quoted from the ticket summary, not from the description, is shown
// with this word in front, so the agent can tell that it is the title the
// customer typed. "Summary" is what Jira calls that field. See
// `subjectEvidence` in ../detection/subject.js.
export const SUBJECT_PREFIX = 'Summary';

// Evidence quoted from a later customer comment (issue #27), not from the
// ticket itself, is shown with this text in front, in the panel and in the
// internal note. FROM_COMMENT_TEXT is the short tag on a signal that a
// comment added (a new category, or the crisis flag). RAISED_BY_COMMENT_TEXT
// is the tag on a signal that was in the ticket and a comment only raised its
// confidence: the risk itself was in the ticket, so it is not "from" the
// comment.
export const COMMENT_PREFIX = 'From a comment';
export const FROM_COMMENT_TEXT = 'from a comment';
export const RAISED_BY_COMMENT_TEXT = 'raised by a comment';

// The crisis flag of this signal was added by a comment: a category the
// comment added with a crisis, or a crisis the comment added to a category
// (commentMerge.js sets `crisisFromComment` in both cases).
const isCrisisFromComment = (signal) => Boolean(signal) && signal.crisisFromComment === true;

/** True for a signal whose category or crisis flag a later comment added. */
export const isFromComment = (signal) =>
  Boolean(signal) && (signal.fromComment === true || signal.crisisFromComment === true);

/** True for a ticket signal whose confidence a later comment only raised. */
export const isRaisedByComment = (signal) => Boolean(signal) && signal.raisedByComment === true && !isFromComment(signal);

/**
 * The short CareSignal status for a ticket, built from the same `view` object
 * that getPanel returns (see buildView in ../resolvers/panel.js). The status
 * panel content and the dynamicProperties function both use it, so the two
 * always agree and the property is only parsed in one place.
 *
 * Returns { label, appearance, crisis, hasSignals, text }:
 *   label       short text for the lozenge, such as "Crisis" or
 *               "2 signals · Pending review";
 *   appearance  a UI Kit Lozenge appearance. Red ('removed') is used only
 *               for a crisis, the same rule as in the panel;
 *   crisis      true when the crisis should be shown prominently;
 *   moderated   true when that crisis is only a blocked AI check (the label
 *               is then "AI check blocked", not "Crisis");
 *   support     true for a support outcome (issue #39), shown as
 *               "Support needs · Pending review" (only present then);
 *   hasSignals  true when the ticket has signals (pending or decided);
 *   text        the full line, such as "CareSignal: Crisis".
 *
 * A crisis that an agent dismissed is no longer shown as a crisis: the agent
 * decided the signals do not apply.
 */
export const glanceStatus = (view) => {
  const state = view && view.state;
  let result;
  if (state === 'signals') {
    const count = Array.isArray(view.signals) ? view.signals.length : 0;
    const status = view.status || 'pending';
    if (view.crisis && status !== 'dismissed') {
      // A crisis that comes only from a blocked AI check says so, so it is
      // never read as a risk found in the ticket. It stays red because the
      // block can mean the ticket mentions self-harm.
      const moderated = view.crisisReason === MODERATED_REASON;
      // "Crisis · from a comment" only when every crisis flag was added by a
      // later customer comment. A comment that only raised the confidence of
      // a crisis already in the ticket does not count.
      const crisisSignals = (Array.isArray(view.signals) ? view.signals : []).filter((s) => s && s.crisis === true);
      const crisisFromComment = crisisSignals.length > 0 && crisisSignals.every(isCrisisFromComment);
      const base = `${moderated ? MODERATED_LABEL : 'Crisis'}${crisisFromComment ? ` · ${FROM_COMMENT_TEXT}` : ''}`;
      result = {
        label: status === 'confirmed' ? `${base} · Confirmed` : base,
        appearance: 'removed',
        crisis: true,
        moderated,
      };
    } else {
      const review = statusLozenge(status);
      // "2 signals · 1 from a comment · Pending review" (issue #27).
      const fromComment = (Array.isArray(view.signals) ? view.signals : []).filter(isFromComment).length;
      const commentPart = fromComment ? ` · ${fromComment} ${FROM_COMMENT_TEXT}` : '';
      // A support outcome says "Support needs" instead of the count (issue
      // #39), in the same calm review colour. A dismissed ticket shows the
      // count as before: the agent decided the signals do not apply.
      const support = view.outcome === 'support' && status !== 'dismissed';
      const what = support ? SUPPORT_TITLE : `${count} ${count === 1 ? 'signal' : 'signals'}`;
      result = {
        label: `${what}${commentPart} · ${review.text}`,
        appearance: review.appearance,
        crisis: false,
        ...(support ? { support: true } : {}),
      };
    }
  } else if (state === 'clear') {
    result = { label: 'No signals', appearance: 'default', crisis: false };
  } else if (state === 'checking') {
    result = { label: 'Checking', appearance: 'default', crisis: false };
  } else if (state === 'not-service-desk') {
    result = { label: 'Not a service desk ticket', appearance: 'default', crisis: false };
  } else {
    result = { label: 'Not checked', appearance: 'default', crisis: false };
  }
  return { moderated: false, ...result, hasSignals: state === 'signals', text: `${PANEL_TITLE}: ${result.label}` };
};

// The crisis banner text when the crisis comes from the ticket text.
export const CRISIS_BANNER_TEXT =
  'One or more signals suggest the customer may be at risk. Follow your crisis procedure first, before anything else on this ticket.';

/**
 * Title and text for the red crisis banner in the agent panel and the status
 * context, built from a panel `view`. When the only crisis is a blocked AI
 * check (`view.crisisReason === 'moderated'`) it says so, instead of saying a
 * risk was found. Returns null when the view has no crisis.
 */
export const crisisBanner = (view) => {
  if (!view || !view.crisis) return null;
  if (view.crisisReason === MODERATED_REASON) return { title: MODERATED_LABEL, text: MODERATED_TEXT, moderated: true };
  return { title: crisisBannerTitle(view.signals), text: CRISIS_BANNER_TEXT, moderated: false };
};

// "Possible risk to life (Abuse or coercion)": the banner title names the
// categories of the crisis signals, the same way signalTitle does, so the
// status view and the panel agree. With no named crisis signal, it is just
// CRISIS_TITLE.
const crisisBannerTitle = (signals) => {
  const names = [];
  for (const signal of Array.isArray(signals) ? signals : []) {
    const name = isRealCrisis(signal) && (signal.label || signal.category);
    if (typeof name === 'string' && name && !names.includes(name)) names.push(name);
  }
  return names.length ? `${CRISIS_TITLE} (${names.join(', ')})` : CRISIS_TITLE;
};

// Used when the status could not be read for a reason that says nothing about
// the ticket (for example, the user cannot see it). Grey and neutral.
export const GLANCE_UNAVAILABLE = {
  label: 'Status unavailable',
  appearance: 'default',
  crisis: false,
  hasSignals: false,
  text: `${PANEL_TITLE}: Status unavailable`,
};

// Used when we could not check the ticket but it might be flagged: Jira was
// busy, the user has not allowed access yet, or Jira left the issue out of the
// request. Yellow ('moved'), not grey, so it never looks like "all clear" and
// asks the agent to open the panel. Red stays reserved for a known crisis.
export const GLANCE_OPEN_TO_CHECK = {
  label: 'Open to check',
  appearance: 'moved',
  crisis: false,
  hasSignals: false,
  text: `${PANEL_TITLE}: Open to check`,
};

// Ticket states that get no lozenge in the issue view header: a clean ticket,
// a ticket that was never checked, and a non service desk ticket. Issue #14
// asks for "nothing for clean tickets", and a grey lozenge on every ticket
// would make the red one less noticeable. On the dev site, returning `{}`
// from dynamicProperties removed the lozenge (checked Oct 31, 2026).
const NO_LOZENGE_STATES = ['clear', 'not-checked', 'not-service-desk'];

/**
 * What the dynamicProperties function returns for a `view`: a lozenge for
 * flagged and brand-new tickets, and `{}` (no lozenge) for the rest.
 */
export const headerStatus = (view) => {
  const state = (view && view.state) || 'not-checked';
  if (NO_LOZENGE_STATES.includes(state)) return {};
  return dynamicStatus(glanceStatus(view));
};

/**
 * The object a Jira issue context `dynamicProperties` function returns: a
 * lozenge whose label and colour come from glanceStatus. Jira shows it next
 * to the module's label ("CareSignal") at the top of the panel.
 */
export const dynamicStatus = ({ label, appearance }) => ({
  status: { type: 'lozenge', value: { label, type: appearance } },
});
