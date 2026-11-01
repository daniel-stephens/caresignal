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

// Lozenge for a signal's confidence.
const CONFIDENCE = {
  high: { text: 'High confidence', appearance: 'removed' },
  medium: { text: 'Medium confidence', appearance: 'moved' },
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

export const REPLY_HELP =
  'Edit the reply here, then select all of it (Ctrl+A or Cmd+A) and copy it into your response. Nothing is sent automatically.';

/** The text for the "decided by" line, without the user's name. */
export const decisionText = (view, locale) => {
  if (!view || (view.status !== 'confirmed' && view.status !== 'dismissed')) return '';
  const verb = view.status === 'confirmed' ? 'Confirmed' : 'Dismissed';
  const when = formatDateTime(view.decidedAt, locale);
  return when ? `${verb} on ${when} by` : `${verb} by`;
};
