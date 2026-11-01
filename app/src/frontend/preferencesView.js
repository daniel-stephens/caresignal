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
//   - GOV.UK style: no contractions in customer copy ("do not", not
//     "don't"; "I would", not "I'd"). The tests check for them.
//   - Honest about who sees it: the record is keyed by the person's account,
//     so it shows on every request they raise on this site, to the people
//     who answer those requests. Hence "Only the people who answer your
//     requests can see this", never "only our support team".
// The customer's own choices are shown in the first person ("Please do not
// phone me"), because they are the customer's words.

import { CONTACT_OPTIONS, FORMAT_OPTIONS, LIMITS, PREFERENCE_ERROR, readRecord } from '../shared/preferences.js';

// ---------------------------------------------------------------------------
// The profile panel: first visit (nothing saved yet)

export const INTRO_TITLE = 'How we can support you';
export const INTRO_TEXT = [
  'You can tell us how you would like us to help you. Then you will not have to tell us again each time you get in touch.',
  'Everything here is optional. Share as much or as little as you like. You can change it or remove it at any time.',
];
export const PRIVATE_TEXT = 'Only the people who answer your requests can see this.';
export const START_BUTTON = 'Tell us your preferences';

// ---------------------------------------------------------------------------
// The form

// No form title: the module title ("My support preferences") already heads
// the panel, so the form starts with this line only.
export const FORM_DESCRIPTION = 'Everything is optional. Skip anything that does not apply to you.';

export const CONTACT_TITLE = 'How should we contact you?';
export const CONTACT_WHY = 'So we can contact you in the way that works for you. Tick any that suit you.';
export const NO_PHONE_LABEL = 'Please do not phone me';

export const FORMAT_TITLE = 'Would another format help?';
export const FORMAT_WHY = 'So you can read and understand what we send you.';
// The checkbox is the source of truth (../shared/preferences.js), so the
// hints say the text is only kept with its box ticked.
const LANGUAGE_OPTION = FORMAT_OPTIONS.find((o) => o.value === 'other-language').form;
export const LANGUAGE_LABEL = 'Which language?';
export const LANGUAGE_HELP = `For example, Welsh or Polish. We only keep this if you tick "${LANGUAGE_OPTION}".`;

export const TIME_TITLE = 'Time to talk things through';
export const TIME_WHY = 'So we can go at a pace that suits you.';
export const EXTRA_TIME_LABEL = 'I may need extra time, or for things to be explained more than once';

export const HELPER_TITLE = 'Someone who helps you';
export const HELPER_WHY = 'So we know who helps you with your account.';
export const HAS_HELPER_LABEL = 'Someone helps me manage my account';
export const HELPER_NAME_LABEL = 'Their name';
export const HELPER_RELATIONSHIP_LABEL = 'How they know you';
export const HELPER_RELATIONSHIP_HELP = 'For example, my daughter or my carer.';
export const HELPER_KEEP_TEXT = `We only keep their details if you tick "${HAS_HELPER_LABEL}".`;
export const HELPER_CONSENT_TEXT = 'Only add someone if they are happy for you to tell us about them.';
export const HELPER_PERMISSION_TEXT =
  'Telling us their name does not give them access to your account. We will still need your permission before we talk to them.';

// Shown only when showRegisterOffer() says so (../shared/preferences.js):
// for the energy and water presets of the admin settings (issue #37).
export const PSR_TITLE = 'Free extra support';
export const PSR_WHY =
  'Energy and water companies keep a free list of people who may need extra help, for example during a power cut. It is called the Priority Services Register.';
export const PSR_LABEL = 'I would like to hear about the Priority Services Register';

export const NOTES_LABEL = 'Anything else you would like us to know';
export const NOTES_HELP = `Only tell us what you are happy to share. ${PRIVATE_TEXT} Up to ${LIMITS.notes} characters.`;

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
// "on this page": an agent may have copied a detail into a request, and that
// copy is not ours to delete.
export const REMOVED_TEXT = 'We have deleted what you told us on this page. You can add your preferences again whenever you like.';
// Saving a form with nothing chosen removes the old record (see
// ../resolvers/preferences.js). The form knows whether there was one, so it
// says exactly what happened (see clearedNoticeFor below).
export const CLEARED_HAD_TITLE = 'Your preferences have been removed';
export const CLEARED_HAD_TEXT =
  'You unticked everything, so we deleted what you told us before. You can add your preferences again at any time.';
export const CLEARED_TITLE = 'Nothing saved';
export const CLEARED_TEXT = 'You did not choose anything. That is fine. You can come back at any time.';

/**
 * The notice after saving a form with nothing chosen. `hadRecord` is true
 * when the customer had saved preferences before (so they were just deleted).
 */
export const clearedNoticeFor = (hadRecord) =>
  hadRecord
    ? { appearance: 'information', title: CLEARED_HAD_TITLE, text: CLEARED_HAD_TEXT }
    : { appearance: 'information', title: CLEARED_TITLE, text: CLEARED_TEXT };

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
const PHONE_OPTION = CONTACT_OPTIONS.find((o) => o.value === 'phone').form;
export const PHONE_CONFLICT_TEXT = `You ticked "${PHONE_OPTION}" and "${NO_PHONE_LABEL}". Please untick one of them.`;
export const tooLongText = (limit) => `Please keep this to ${limit} characters or fewer.`;

// A field error sits next to its field, but the customer has just pressed
// Save at the bottom of a long form (and UI Kit's Checkbox has no
// aria-describedby, so a screen reader may not announce the field error).
// So every field error also gets this summary above the buttons.
export const CHECK_ANSWER_TITLE = 'Please check one answer';
export const PHONE_CONFLICT_SUMMARY = `You ticked "${PHONE_OPTION}" and "${NO_PHONE_LABEL}". Untick one of them, then save again.`;
export const TOO_LONG_SUMMARY = 'One of your answers is too long. Shorten it, then save again.';

/**
 * What to say about a failed save, and which field it belongs to (so the
 * form can show it next to that field). `field` is null for a general
 * problem, shown above the Save button. A field problem also has a
 * `summary` ({ title, text }), shown above the Save button as well.
 */
export const saveErrorFor = (result) => {
  const error = (result && result.error) || {};
  if (error.code === PREFERENCE_ERROR.PHONE_CONFLICT) {
    return { field: 'noPhone', text: PHONE_CONFLICT_TEXT, summary: { title: CHECK_ANSWER_TITLE, text: PHONE_CONFLICT_SUMMARY } };
  }
  if (error.code === PREFERENCE_ERROR.TOO_LONG && LIMITS[error.field]) {
    return {
      field: error.field,
      text: tooLongText(LIMITS[error.field]),
      summary: { title: CHECK_ANSWER_TITLE, text: TOO_LONG_SUMMARY },
    };
  }
  if (error.code === 'not-signed-in') return { field: null, title: SAVE_ERROR_TITLE, text: SIGNED_OUT_TEXT };
  return { field: null, title: SAVE_ERROR_TITLE, text: SAVE_ERROR_TEXT };
};

// ---------------------------------------------------------------------------
// The small panel on each portal request

// Shown when nothing is saved yet. Softer than the issue's first draft
// ("Need anything to make this easier?"), which could read as "this seems
// hard for you" on every request.
export const NUDGE_TEXT = 'You can tell us how you would like us to support you.';
export const NUDGE_LINK = 'Tell us your support preferences';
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
 *
 * `registerOffer` is the portal resolver's answer from showRegisterOffer()
 * (the admin industry preset, issue #37). When it is false, the register
 * group is left out, as the form leaves it out.
 */
export const customerSummary = (record, locale, { registerOffer = true } = {}) => {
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

  // Only while the form offers it (the admin preset decides, issue #37).
  if (saved.psrInfo && registerOffer) groups.push({ key: 'psr', title: 'Free extra support', lines: [PSR_LABEL] });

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
  if (saved.noPhone) items.push({ key: 'no-phone', label: 'Do not phone', text: 'The customer asked us not to phone them.' });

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
