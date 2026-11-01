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

// The wording the agent panel uses for a crisis. The status banner uses the
// same words, so the two never disagree.
export const CRISIS_TITLE = 'Possible risk to life';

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
