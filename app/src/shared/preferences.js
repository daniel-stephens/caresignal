// "My support preferences" (issue #38): what a customer tells us, in their
// own words and in their own time, about how they want to be supported.
//
// This module is shared by the portal resolver (../resolvers/preferences.js),
// the portal UI (../frontend/preferences.jsx, ../frontend/requestNudge.jsx)
// and the agent panel (../frontend/index.jsx). It has no Forge imports, so it
// runs in the browser, in a Forge function and in plain Node tests.
//
// Design rules (from issue #38, non-negotiable):
//   - It is about support and preferences, never labels. The customer is
//     never told they were "flagged", "detected" or called "vulnerable".
//   - Opt-in only: nothing is pre-ticked and every field is optional.
//   - The customer is in control: they can see it, change it and delete it.
//
// The stored record (Forge KVS, key `preferencesKey(accountId)`):
//   {
//     version: 1,
//     updatedAt: '2026-11-01T09:00:00.000Z',
//     contact: ['email', 'text'],        // how we may contact them
//     noPhone: true,                     // "Please don't phone me"
//     formats: ['large-print'],          // formats that help
//     language: 'Welsh',                 // another language (free text)
//     extraTime: true,                   // extra time / explain again
//     helper: { name, relationship } | null,
//     psrInfo: true,                     // hear about the PSR
//     notes: '...',                      // anything else (free text)
//   }
// Only the fields the customer chose are meaningful; an empty list, `false`
// or '' means "not chosen". The free text is stored as plain text, never as
// markup, and every UI shows it inside a UI Kit <Text>, which renders it as
// text.

export const PREFERENCES_VERSION = 1;

// The KVS key prefix. One record per person, keyed by their Atlassian
// accountId. KVS keys must match /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/ and be at
// most 500 characters (Forge "KVS and Custom Entity Store limits"); an
// accountId that passes ACCOUNT_ID below always fits.
export const KEY_PREFIX = 'caresignal-preferences:';

// Atlassian accountIds only use these characters (for example
// "712020:3f2a1b4c-..." or "qm:..."), the same allow-list as
// ../resolvers/history.js.
export const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

// Forge gives every anonymous visitor the same accountId, "unidentified"
// (Forge docs, "Access to Forge apps for unlicensed JSM users"). Storing
// under it would share one record between strangers, so it is refused.
export const ANONYMOUS_ACCOUNT_ID = 'unidentified';

/**
 * The KVS key for this accountId, or null when the accountId is missing,
 * anonymous or not of the usual shape. Callers treat null as "not signed in".
 */
export const preferencesKey = (accountId) => {
  if (typeof accountId !== 'string' || accountId === ANONYMOUS_ACCOUNT_ID || !ACCOUNT_ID.test(accountId)) return null;
  return `${KEY_PREFIX}${accountId}`;
};

// Length caps for the free text, in characters. The form fields use the same
// numbers as `maxLength`, and the resolver checks them again.
export const LIMITS = {
  language: 60,
  helperName: 80,
  helperRelationship: 60,
  notes: 500,
};

// The options. `value` is what is stored. `customer` is the customer's own
// words (the form and their summary). `agent` is how the agent panel says it.
export const CONTACT_OPTIONS = [
  { value: 'email', customer: 'Email', agent: 'Email' },
  { value: 'text', customer: 'Text message', agent: 'Text message' },
  { value: 'phone', customer: 'Phone call', agent: 'Phone call' },
  { value: 'letter', customer: 'Letter', agent: 'Letter' },
];

export const FORMAT_OPTIONS = [
  { value: 'large-print', customer: 'Large print', agent: 'Large print' },
  { value: 'braille', customer: 'Braille', agent: 'Braille' },
  { value: 'audio', customer: 'Audio', agent: 'Audio' },
  { value: 'easy-read', customer: 'Easy read', agent: 'Easy read' },
  { value: 'other-language', customer: 'Another language', agent: 'Another language' },
];

const CONTACT_VALUES = CONTACT_OPTIONS.map((o) => o.value);
const FORMAT_VALUES = FORMAT_OPTIONS.map((o) => o.value);

// Validation error codes. The UI has its own words for each (see
// ../frontend/preferencesView.js), so no raw value is ever echoed back.
export const PREFERENCE_ERROR = {
  PHONE_CONFLICT: 'phone-conflict',
  TOO_LONG: 'too-long',
  BAD_INPUT: 'bad-input',
};

// Control characters, apart from tab and newline (allowed in the notes
// only). They have no place in a name or a language, and could hide text.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
// eslint-disable-next-line no-control-regex
const LINE_BREAKS = /[\t\n\r]+/g;

/**
 * Clean one free-text value: a string, control characters removed, trimmed.
 * Single-line fields also turn tabs and newlines into one space. Anything
 * that is not a string becomes ''.
 */
export const cleanText = (value, { multiline = false } = {}) => {
  if (typeof value !== 'string') return '';
  let text = value.replace(CONTROL_CHARS, '');
  text = multiline ? text.replace(/\r\n?/g, '\n') : text.replace(LINE_BREAKS, ' ');
  return text.trim();
};

// Keep only known option values, once each, in the options' own order.
const pick = (list, allowed) => {
  const given = Array.isArray(list) ? list : [];
  return allowed.filter((value) => given.includes(value));
};

const yes = (value) => value === true;

/**
 * Turn the form values into the fields we store, or say what is wrong.
 *
 * The form (../frontend/preferences.jsx) sends one boolean per checkbox
 * (`contact_email`, `format_braille`, `noPhone`, ...) and the free text. The
 * resolver calls this again on whatever arrives, so it never trusts the
 * payload: unknown fields are dropped, and booleans must be `true`.
 *
 * Two kind rules, so nothing the customer typed is quietly lost:
 *   - Typing a language counts as choosing "Another language".
 *   - Typing a helper's name or relationship counts as ticking "Someone
 *     helps me manage my account".
 *
 * Returns { fields } or { error: { code, field?, limit? } }.
 */
export const fieldsFromForm = (form) => {
  if (!form || typeof form !== 'object' || Array.isArray(form)) {
    return { error: { code: PREFERENCE_ERROR.BAD_INPUT } };
  }
  const contact = CONTACT_VALUES.filter((value) => yes(form[`contact_${value}`]));
  const noPhone = yes(form.noPhone);
  if (noPhone && contact.includes('phone')) {
    return { error: { code: PREFERENCE_ERROR.PHONE_CONFLICT, field: 'noPhone' } };
  }

  const language = cleanText(form.language);
  const helperName = cleanText(form.helperName);
  const helperRelationship = cleanText(form.helperRelationship);
  const notes = cleanText(form.notes, { multiline: true });
  const texts = { language, helperName, helperRelationship, notes };
  for (const [field, limit] of Object.entries(LIMITS)) {
    if (texts[field].length > limit) return { error: { code: PREFERENCE_ERROR.TOO_LONG, field, limit } };
  }

  const formats = FORMAT_VALUES.filter((value) => yes(form[`format_${value}`]) || (value === 'other-language' && language));
  const hasHelper = yes(form.hasHelper) || Boolean(helperName || helperRelationship);

  return {
    fields: {
      contact,
      noPhone,
      formats,
      // Only kept with "Another language", which typing it already ticks.
      language: formats.includes('other-language') ? language : '',
      extraTime: yes(form.extraTime),
      helper: hasHelper ? { name: helperName, relationship: helperRelationship } : null,
      psrInfo: yes(form.psrInfo),
      notes,
    },
  };
};

/**
 * True when the customer chose nothing at all. Saving an empty form removes
 * the record instead of storing an empty one (see ../resolvers/preferences.js).
 */
export const isEmpty = (fields) =>
  !fields ||
  (fields.contact.length === 0 &&
    !fields.noPhone &&
    fields.formats.length === 0 &&
    !fields.extraTime &&
    !fields.helper &&
    !fields.psrInfo &&
    !fields.notes);

/**
 * Read a stored record back, defensively: anything unexpected is dropped, so
 * an old or damaged record can never break the portal or the agent panel.
 * Returns null when there is no usable record.
 */
export const readRecord = (record) => {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const helper = record.helper && typeof record.helper === 'object' ? record.helper : null;
  const fields = {
    contact: pick(record.contact, CONTACT_VALUES),
    noPhone: yes(record.noPhone),
    formats: pick(record.formats, FORMAT_VALUES),
    language: cleanText(record.language).slice(0, LIMITS.language),
    extraTime: yes(record.extraTime),
    helper: helper
      ? {
          name: cleanText(helper.name).slice(0, LIMITS.helperName),
          relationship: cleanText(helper.relationship).slice(0, LIMITS.helperRelationship),
        }
      : null,
    psrInfo: yes(record.psrInfo),
    notes: cleanText(record.notes, { multiline: true }).slice(0, LIMITS.notes),
  };
  if (isEmpty(fields)) return null;
  const updatedAt = typeof record.updatedAt === 'string' && !Number.isNaN(Date.parse(record.updatedAt)) ? record.updatedAt : null;
  return { version: PREFERENCES_VERSION, updatedAt, ...fields };
};

/**
 * The form's starting values for a saved record (or for a new form when
 * `record` is null). Every checkbox gets a boolean, so the form starts with
 * exactly what was saved and, for a new form, nothing ticked.
 */
export const formDefaults = (record) => {
  const saved = readRecord(record);
  const values = {};
  for (const value of CONTACT_VALUES) values[`contact_${value}`] = Boolean(saved && saved.contact.includes(value));
  for (const value of FORMAT_VALUES) values[`format_${value}`] = Boolean(saved && saved.formats.includes(value));
  values.noPhone = Boolean(saved && saved.noPhone);
  values.extraTime = Boolean(saved && saved.extraTime);
  values.hasHelper = Boolean(saved && saved.helper);
  values.psrInfo = Boolean(saved && saved.psrInfo);
  values.language = (saved && saved.language) || '';
  values.helperName = (saved && saved.helper && saved.helper.name) || '';
  values.helperRelationship = (saved && saved.helper && saved.helper.relationship) || '';
  values.notes = (saved && saved.notes) || '';
  return values;
};
