// Words and display helpers for "My support preferences" (issue #38): the
// customer portal profile panel (./preferences.jsx), the small panel on each
// portal request (./requestNudge.jsx) and the section at the top of the agent
// panel (./index.jsx). Plain JavaScript with no Forge imports, so the wording
// can be tested in Node (test/preferences.test.mjs).
//
// How the customer copy is written (issue #38):
//   - About support and preferences, never labels. Never "flagged",
//     "detected", "vulnerable" or "risk"; the tests check for these words.
//   - Plain English, around reading age 9: short sentences, everyday words.
//   - Every question says why we ask.
//   - Warm, not gushing. No emojis.
//   - The customer is in control: it is optional, and they can change or
//     remove it at any time.
// The customer's own choices are shown in the first person ("Please don't
// phone me"), because they are the customer's words.

import { CONTACT_OPTIONS, FORMAT_OPTIONS, LIMITS, PREFERENCE_ERROR, readRecord } from '../shared/preferences.js';

// ---------------------------------------------------------------------------
// The profile panel: first visit (nothing saved yet)

export const INTRO_TITLE = 'How we can support you';
export const INTRO_TEXT = [
  'You can tell us how you would like us to help you. Then you will not have to tell us again each time you get in touch.',
  'Everything here is optional. Share as much or as little as you like. You can change it or remove it at any time.',
];
export const PRIVATE_TEXT = 'Only our support team can see this.';
export const START_BUTTON = 'Tell us your preferences';

// ---------------------------------------------------------------------------
// The form

export const FORM_TITLE = 'Your support preferences';
export const FORM_DESCRIPTION = 'Everything is optional. Leave anything you do not need.';

export const CONTACT_TITLE = 'How should we contact you?';
export const CONTACT_WHY = 'So we can contact you in the way that works for you. Tick any that suit you.';
export const NO_PHONE_LABEL = "Please don't phone me";

export const FORMAT_TITLE = 'Would another format help?';
export const FORMAT_WHY = 'So you can read and understand what we send you.';
export const LANGUAGE_LABEL = 'Which language?';
export const LANGUAGE_HELP = 'For example, Welsh or Polish.';

export const TIME_TITLE = 'Time to talk things through';
export const TIME_WHY = 'So we can go at a pace that suits you.';
export const EXTRA_TIME_LABEL = 'I may need extra time, or for things to be explained more than once';

export const HELPER_TITLE = 'Someone who helps you';
export const HELPER_WHY = 'So we know who helps you with your account.';
export const HAS_HELPER_LABEL = 'Someone helps me manage my account';
export const HELPER_NAME_LABEL = 'Their name';
export const HELPER_RELATIONSHIP_LABEL = 'How they know you';
export const HELPER_RELATIONSHIP_HELP = 'For example, my daughter or my carer.';
export const HELPER_PERMISSION_TEXT =
  'Telling us their name does not give them access to your account. We will still need your permission before we talk to them.';

export const PSR_TITLE = 'Free extra support';
export const PSR_WHY =
  'The Priority Services Register is a free service. It can give you extra help, for example during a power cut.';
export const PSR_LABEL = "I'd like to hear about the Priority Services Register";

export const NOTES_LABEL = "Anything else you'd like us to know";
export const NOTES_HELP = `Only our support team can see this. Up to ${LIMITS.notes} characters.`;

export const SAVE_BUTTON = 'Save my preferences';
export const CANCEL_BUTTON = 'Cancel';

// ---------------------------------------------------------------------------
// Saved: the summary

export const SUMMARY_TITLE = 'Your support preferences';
export const CHANGE_BUTTON = 'Change';
export const REMOVE_BUTTON = 'Remove my preferences';

export const SAVED_TITLE = 'Thank you';
export const SAVED_TEXT = 'Your preferences are saved. Our support team will see them when they help you.';

// The inline confirm step (no browser dialog).
export const CONFIRM_TITLE = 'Remove your preferences?';
export const CONFIRM_TEXT =
  'This deletes everything you have told us here. Our support team will not see it any more. You can tell us again at any time.';
export const CONFIRM_YES = 'Yes, remove them';
export const CONFIRM_NO = 'Keep them';

export const REMOVED_TITLE = 'Your preferences have been removed';
export const REMOVED_TEXT = 'We have deleted what you told us. You can add your preferences again whenever you like.';
// Saving a form with nothing chosen removes the old record (see
// ../resolvers/preferences.js).
export const CLEARED_TITLE = 'Nothing saved';
export const CLEARED_TEXT =
  'You did not choose anything, so there is nothing to keep. If you had preferences before, we have removed them.';

// ---------------------------------------------------------------------------
// Problems

export const LOADING_LABEL = 'Loading your support preferences';
export const LOAD_ERROR_TITLE = 'We could not load your preferences';
export const LOAD_ERROR_TEXT = 'Something went wrong on our side. Please try again in a moment.';
export const TRY_AGAIN_BUTTON = 'Try again';
export const SAVE_ERROR_TITLE = 'We could not save that';
export const SAVE_ERROR_TEXT = 'Something went wrong on our side. Your answers are still here. Please try again.';
export const REMOVE_ERROR_TITLE = 'We could not remove your preferences';
export const REMOVE_ERROR_TEXT = 'Something went wrong on our side. Nothing has changed. Please try again.';
export const SIGNED_OUT_TEXT = 'Please log in to see your support preferences.';
export const PHONE_CONFLICT_TEXT = `You ticked "Phone call" and "${NO_PHONE_LABEL}". Please untick one of them.`;
export const tooLongText = (limit) => `Please keep this to ${limit} characters or fewer.`;

/**
 * What to say about a failed save, and which field it belongs to (so the
 * form can show it next to that field). `field` is null for a general
 * problem, shown above the Save button.
 */
export const saveErrorFor = (result) => {
  const error = (result && result.error) || {};
  if (error.code === PREFERENCE_ERROR.PHONE_CONFLICT) return { field: 'noPhone', text: PHONE_CONFLICT_TEXT };
  if (error.code === PREFERENCE_ERROR.TOO_LONG && LIMITS[error.field]) {
    return { field: error.field, text: tooLongText(LIMITS[error.field]) };
  }
  if (error.code === 'not-signed-in') return { field: null, title: SAVE_ERROR_TITLE, text: SIGNED_OUT_TEXT };
  return { field: null, title: SAVE_ERROR_TITLE, text: SAVE_ERROR_TEXT };
};

// ---------------------------------------------------------------------------
// The small panel on each portal request

// Shown when nothing is saved yet. The wording is from issue #38.
export const NUDGE_TEXT = 'Need anything to make this easier? You can tell us your support preferences.';
export const NUDGE_LINK = 'Set my support preferences';
// Shown when something is saved.
export const NUDGE_SAVED_TEXT = 'Your support preferences are saved.';
export const NUDGE_SAVED_LINK = 'Change them';
// The portal's own profile page, where the profile panel lives. A relative
// link, so it always stays on this help centre.
export const PROFILE_PATH = '/servicedesk/customer/user/profile';

// ---------------------------------------------------------------------------
// Dates

/** "1 November 2026" (or the browser's own way of writing a long date). */
export const formatLongDate = (iso, locale) => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleDateString(locale, { dateStyle: 'long' });
  } catch {
    return date.toISOString().slice(0, 10);
  }
};

const labelsFor = (values, options, side) =>
  options.filter((option) => values.includes(option.value)).map((option) => option[side]);

// ---------------------------------------------------------------------------
// The customer's summary

/**
 * The saved record as the customer sees it: a few short groups, each with a
 * title and plain-text lines, in the same order as the form. Groups with
 * nothing chosen are left out. Returns null when nothing is saved.
 */
export const customerSummary = (record, locale) => {
  const saved = readRecord(record);
  if (!saved) return null;
  const groups = [];

  const contactLines = [];
  const contact = labelsFor(saved.contact, CONTACT_OPTIONS, 'customer');
  if (contact.length) contactLines.push(contact.join(', '));
  if (saved.noPhone) contactLines.push(NO_PHONE_LABEL);
  if (contactLines.length) groups.push({ key: 'contact', title: 'How to contact me', lines: contactLines });

  if (saved.formats.length) {
    const formats = labelsFor(saved.formats, FORMAT_OPTIONS, 'customer').map((label) =>
      label === 'Another language' && saved.language ? `${label}: ${saved.language}` : label
    );
    groups.push({ key: 'formats', title: 'Formats that help me', lines: [formats.join(', ')] });
  }

  if (saved.extraTime) groups.push({ key: 'time', title: 'Time to talk things through', lines: [EXTRA_TIME_LABEL] });

  if (saved.helper) {
    const { name, relationship } = saved.helper;
    let line = HAS_HELPER_LABEL;
    if (name && relationship) line = `${name} (${relationship})`;
    else if (name || relationship) line = name || relationship;
    groups.push({ key: 'helper', title: 'Someone who helps me', lines: [line] });
  }

  if (saved.psrInfo) groups.push({ key: 'psr', title: 'Free extra support', lines: [PSR_LABEL] });

  if (saved.notes) groups.push({ key: 'notes', title: 'Anything else', lines: [saved.notes] });

  const date = formatLongDate(saved.updatedAt, locale);
  return {
    groups,
    savedLine: date ? `Saved on ${date}. ${PRIVATE_TEXT}` : PRIVATE_TEXT,
  };
};

// ---------------------------------------------------------------------------
// The agent panel section

export const AGENT_TITLE = "Customer's own support preferences";
export const AGENT_READ_ONLY_TEXT = 'Only the customer can change this, from their help centre profile.';
export const AGENT_HELPER_PERMISSION_TEXT = "Check you have the customer's permission before you discuss the account with them.";

/**
 * The reporter's saved preferences for the agent panel, or null to leave the
 * section out. Each item is { key, label, text } in plain text; the agent
 * cannot change any of it.
 */
export const agentPreferencesDisplay = (result, locale) => {
  const saved = result && result.ok ? readRecord(result.preferences) : null;
  if (!saved) return null;
  const items = [];

  const contact = labelsFor(saved.contact, CONTACT_OPTIONS, 'agent');
  if (contact.length) items.push({ key: 'contact', label: 'Contact by', text: contact.join(', ') });
  if (saved.noPhone) items.push({ key: 'no-phone', label: 'Please do not phone', text: 'The customer asked not to be phoned.' });

  if (saved.formats.length) {
    const formats = labelsFor(saved.formats, FORMAT_OPTIONS, 'agent').map((label) =>
      label === 'Another language' && saved.language ? `${label} (${saved.language})` : label
    );
    items.push({ key: 'formats', label: 'Formats', text: formats.join(', ') });
  }

  if (saved.extraTime) {
    items.push({ key: 'time', label: 'Time', text: 'May need extra time, or for things to be explained more than once.' });
  }

  if (saved.helper) {
    const { name, relationship } = saved.helper;
    const who = [name, relationship ? `(${relationship})` : ''].filter(Boolean).join(' ');
    items.push({
      key: 'helper',
      label: 'Someone helps them manage their account',
      text: who ? `${who}. ${AGENT_HELPER_PERMISSION_TEXT}` : AGENT_HELPER_PERMISSION_TEXT,
    });
  }

  if (saved.psrInfo) {
    items.push({ key: 'psr', label: 'Priority Services Register', text: 'Would like to hear about it.' });
  }

  if (saved.notes) items.push({ key: 'notes', label: 'In their own words', text: saved.notes, quote: true });

  const date = formatLongDate(saved.updatedAt, locale);
  return {
    items,
    sharedLine: date ? `Shared by the customer on ${date}.` : 'Shared by the customer.',
  };
};
