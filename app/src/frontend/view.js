// Plain helpers for the agent panel: text and colours for each state. Kept out
// of index.jsx so they can be unit tested without UI Kit.

export const PANEL_TITLE = 'CareSignal';

export const FOOTER_TEXT =
  'CareSignal highlights signals for a trained person to review; it does not make decisions about customers.';

// Lozenge for the review status.
const STATUS = {
  pending: { text: 'Pending review', appearance: 'inprogress' },
  confirmed: { text: 'Confirmed', appearance: 'success' },
  dismissed: { text: 'Dismissed', appearance: 'default' },
};
export const statusLozenge = (status) => STATUS[status] || STATUS.pending;

// Lozenge for a signal's confidence. Red ('removed') is kept for "Possible
// risk to life" only, so it always means the same thing.
const CONFIDENCE = {
  high: { text: 'High confidence', appearance: 'moved' },
  medium: { text: 'Medium confidence', appearance: 'inprogress' },
  low: { text: 'Low confidence', appearance: 'default' },
};
export const confidenceLozenge = (confidence) => CONFIDENCE[confidence] || CONFIDENCE.low;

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
 * `action` is 'check' or 'confirm' / 'dismiss'.
 */
export const noticeFor = (action, result) => {
  if (!result || !result.ok) return { appearance: 'error', text: errorText(result && result.error) };
  if (action === 'check') return result.actionErrors ? { appearance: 'warning', text: ACTION_ERRORS_TEXT } : null;
  if (result.conflict) return { appearance: 'warning', text: CONFLICT_TEXT };
  return { appearance: 'success', text: action === 'confirm' ? 'Signals confirmed.' : 'Signals dismissed.' };
};

export const REPLY_HELP =
  'Edit the reply here, then select all of it (Ctrl+A or Cmd+A) and copy it into your response. Nothing is sent automatically.';

/** The text for the "decided by" line, without the user's name. */
export const decisionText = (view, locale) => {
  if (!view || (view.status !== 'confirmed' && view.status !== 'dismissed')) return '';
  const verb = view.status === 'confirmed' ? 'Confirmed' : 'Dismissed';
  const when = formatDateTime(view.decidedAt, locale);
  return when ? `${verb} on ${when} by` : `${verb} by`;
};

// ---------------------------------------------------------------------------
// Status at a glance (jira:issueContext, see manifest.yml)
// ---------------------------------------------------------------------------

/**
 * The short CareSignal status for a ticket, built from the same `view` object
 * that getPanel returns (see buildView in ../resolvers/panel.js). The status
 * panel and its dynamicProperties function both use it, so the two always
 * agree and the property is only parsed in one place.
 *
 * Returns { label, appearance, crisis, hasSignals, text }:
 *   label       short text for the lozenge, such as "Crisis" or
 *               "2 signals · Pending review";
 *   appearance  a UI Kit Lozenge appearance. Red ('removed') is used only
 *               for a crisis, the same rule as in the panel;
 *   crisis      true when the crisis should be shown prominently;
 *   hasSignals  true when the ticket has signals (pending or decided);
 *   text        the full line, such as "CareSignal: Crisis".
 *
 * A crisis that an agent dismissed is no longer shown as a crisis: the agent
 * decided the signals do not apply. Tickets with no signals get a neutral
 * grey label.
 */
export const glanceStatus = (view) => {
  const state = view && view.state;
  let result;
  if (state === 'signals') {
    const count = Array.isArray(view.signals) ? view.signals.length : 0;
    const status = view.status || 'pending';
    if (view.crisis && status !== 'dismissed') {
      result = {
        label: status === 'confirmed' ? 'Crisis · Confirmed' : 'Crisis',
        appearance: 'removed',
        crisis: true,
      };
    } else {
      const review = statusLozenge(status);
      result = {
        label: `${count} ${count === 1 ? 'signal' : 'signals'} · ${review.text}`,
        appearance: review.appearance,
        crisis: false,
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
  return { ...result, hasSignals: state === 'signals', text: `${PANEL_TITLE}: ${result.label}` };
};

// Used when the status could not be read (for example, Jira was busy).
export const GLANCE_UNAVAILABLE = {
  label: 'Status unavailable',
  appearance: 'default',
  crisis: false,
  hasSignals: false,
  text: `${PANEL_TITLE}: Status unavailable`,
};

/**
 * The object a Jira issue context `dynamicProperties` function returns: a
 * lozenge whose label and colour come from glanceStatus. Jira shows it next
 * to the module's label ("CareSignal") at the top of the panel.
 */
export const dynamicStatus = ({ label, appearance }) => ({
  status: { type: 'lozenge', value: { label, type: appearance } },
});
