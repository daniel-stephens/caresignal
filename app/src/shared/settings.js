// CareSignal settings (issue #37): the shape, the safe defaults, validation
// and migration. Shared by the admin page (../frontend/admin.jsx), its
// resolvers (../resolvers/settings.js), the settings store
// (../settings/store.js) and every reader (the triggers and the panel).
//
// Like ./status.js, this file must stay plain JavaScript with no imports from
// @forge/react, @forge/bridge, @forge/api or @forge/kvs, so the UI bundle and
// the function bundle can both import it, and tests can run it in plain Node.
//
// The defaults are today's behaviour exactly (UK energy wording, raise the
// priority to "High", add the internal note, use the AI check, watch customer
// comments, show customer history). Until an admin saves something, nothing
// changes. A reader that cannot load the settings uses these defaults too.

import { isStorableAccountId } from './accountId.js';

// Bump when the stored shape changes, and teach normaliseSettings to read the
// older shape.
export const SETTINGS_VERSION = 1;

// The industry presets. Each one changes WORDING only (guidance, suggested
// replies, the register section, the regulator line in the internal note).
// Detection categories, confidence and escalation are the same for every
// preset. The wording itself, with its sources, lives in
// ../detection/guidance.js and ../detection/psr.js.
//
//   register  'psr'   a Priority Services Register section (energy, water);
//             'fca'   no register; the panel says to record the customer's
//                     needs in line with FCA FG21/1, with their consent or
//                     after the appropriate checks;
//             null    no register section at all (telecoms).
//   noteFooter        an extra last line in the internal note naming the
//                     regulator's guidance, or null. Energy has none, so its
//                     note stays byte-identical to the note before #37.
//
// Sources (checked 1 Nov 2026):
//   - Ofgem, Priority Services Register:
//     https://www.ofgem.gov.uk/your-energy-supply/how-manage-your-energy-supply/join-your-suppliers-priority-services-register
//   - Ofwat, the final "Priority Services Register standards" for water
//     companies in England and Wales (in force from 1 April 2025), which
//     confirmed the needs list proposed in its November 2024 consultation,
//     and Ofwat's "Service For All" vulnerability guidance (ofwat.gov.uk).
//   - Ofcom, General Conditions of Entitlement, Condition C5 (C5.2 and C5.3:
//     policies for customers whose circumstances may make them vulnerable,
//     including how their needs are recorded; C5.11: priority fault repair
//     for disabled customers with a genuine need), and Ofcom's guide "Treating
//     vulnerable customers fairly" (July 2020, updated 2022):
//     https://www.ofcom.org.uk/phones-and-broadband/vulnerable-customers/treating-vulnerable-consumers-fairly/
//   - FCA, FG21/1 "Guidance for firms on the fair treatment of vulnerable
//     customers" (Feb 2021), paragraphs 3.17 to 3.19 on recording needs, and
//     3.20 on data protection: firms record needs with the customer's
//     explicit consent or after appropriate checks ("TEXAS": eXplicit
//     consent is sought or cheXs made), and "need not rely on consent to
//     process data". Also the Consumer Duty:
//     https://www.fca.org.uk/publication/finalised-guidance/fg21-1.pdf
export const PRESETS = {
  energy: { label: 'Energy (UK)', register: 'psr', noteFooter: null },
  water: {
    label: 'Water (UK)',
    register: 'psr',
    noteFooter: "Guidance: Ofwat's Service For All vulnerability guidance and Priority Services Register standards.",
  },
  telecoms: {
    label: 'Telecoms (UK)',
    register: null,
    noteFooter: "Guidance: Ofcom General Condition C5 and Ofcom's guide to treating vulnerable customers fairly.",
  },
  finance: {
    label: 'Financial services (UK)',
    register: 'fca',
    noteFooter: 'Guidance: FCA FG21/1 (fair treatment of vulnerable customers) and the Consumer Duty.',
  },
};
export const PRESET_KEYS = Object.keys(PRESETS);
export const DEFAULT_PRESET = 'energy';

/** The preset's metadata, or the energy preset for an unknown key. */
export const presetInfo = (preset) => PRESETS[preset] || PRESETS[DEFAULT_PRESET];

// The priority CareSignal raised escalated tickets to before #37. Matched by
// name (case-insensitive) when no id is stored, exactly as before.
export const DEFAULT_TARGET_PRIORITY = Object.freeze({ id: null, name: 'High' });

// Today's behaviour. Frozen so no reader can change the shared copy.
export const DEFAULT_SETTINGS = Object.freeze({
  version: SETTINGS_VERSION,
  preset: DEFAULT_PRESET,
  // Automatic actions on escalated tickets.
  raisePriority: true,
  targetPriority: DEFAULT_TARGET_PRIORITY,
  addNote: true,
  // The Forge LLM check. The CARESIGNAL_LLM env var still works as a kill
  // switch (see effectiveLlm).
  aiCheck: true,
  // Check later customer comments (issue #27).
  monitorComments: true,
  // Earlier flagged tickets from the same reporter in the panel (issue #31).
  showHistory: true,
  // How long the audit log and saved reports are kept, in whole years
  // (issue #55). The firm sets it to meet its own record-keeping duties and
  // UK GDPR storage limitation; see README.md, "Audit log and saved
  // reports".
  auditRetentionYears: 6,
});

// The audit log retention an admin can choose: whole years in this range.
export const MIN_RETENTION_YEARS = 1;
export const MAX_RETENTION_YEARS = 30;
export const isRetentionYears = (value) =>
  Number.isInteger(value) && value >= MIN_RETENTION_YEARS && value <= MAX_RETENTION_YEARS;

// What a reader uses when the stored settings cannot be read (a KVS outage;
// PR #43 review, item 4). The safety actions keep their defaults (raise the
// priority, add the note, check later comments), so an outage can never turn
// them off. The two settings an admin may have turned off for data
// protection stay OFF: the AI check (ticket text sent to the Forge LLM) and
// the customer history (another ticket's details shown to agents). Failing
// closed there only costs some recall, and the phrase rules still run.
export const FALLBACK_SETTINGS = Object.freeze({
  ...DEFAULT_SETTINGS,
  aiCheck: false,
  showHistory: false,
});

// The on/off settings, in the order the admin page shows them.
export const TOGGLES = ['raisePriority', 'addNote', 'aiCheck', 'monitorComments', 'showHistory'];

// Every field an admin can change, in a fixed order (used for the audit log).
export const FIELDS = ['preset', 'raisePriority', 'targetPriority', 'addNote', 'aiCheck', 'monitorComments', 'showHistory', 'auditRetentionYears'];

// Fields whose values are admin-typed text (a priority name is set up by the
// site admin). The audit log records only that they changed, never the
// values (issue #37: "no values for free text").
export const TEXT_FIELDS = ['targetPriority'];

// A Jira priority id is a whole number; a name is short plain text.
const PRIORITY_ID = /^\d{1,18}$/;
const MAX_PRIORITY_NAME = 255;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * A clean target priority { id, name }, or null when the value is not one.
 * `id` may be null (match by name only, like the default).
 */
export const cleanPriority = (value) => {
  if (!value || typeof value !== 'object') return null;
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name || name.length > MAX_PRIORITY_NAME || CONTROL_CHARS.test(name)) return null;
  const id = value.id == null || value.id === '' ? null : String(value.id);
  if (id !== null && !PRIORITY_ID.test(id)) return null;
  return { id, name };
};

/**
 * Validate settings an admin wants to save. Strict: every field must be
 * present and of the right type, so a broken or tampered request never
 * stores half a change.
 *
 * @returns {{ ok: true, settings } | { ok: false, errors: string[] }}
 *   `errors` lists the field names that were wrong.
 */
export const validateSettings = (input) => {
  const errors = [];
  const value = input && typeof input === 'object' ? input : {};
  if (!PRESET_KEYS.includes(value.preset)) errors.push('preset');
  for (const field of TOGGLES) if (typeof value[field] !== 'boolean') errors.push(field);
  const targetPriority = cleanPriority(value.targetPriority);
  if (!targetPriority) errors.push('targetPriority');
  if (!isRetentionYears(value.auditRetentionYears)) errors.push('auditRetentionYears');
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    settings: {
      version: SETTINGS_VERSION,
      preset: value.preset,
      raisePriority: value.raisePriority,
      targetPriority,
      addNote: value.addNote,
      aiCheck: value.aiCheck,
      monitorComments: value.monitorComments,
      showHistory: value.showHistory,
      auditRetentionYears: value.auditRetentionYears,
    },
  };
};

/**
 * Read a stored value as settings. Lenient: any field that is missing or
 * broken gets its default, so one bad field never switches everything back
 * (or off).
 *
 * Versions:
 *   - SETTINGS_VERSION: read as it is, field by field.
 *   - anything else (no version, an older one, or a newer one written by a
 *     later CareSignal that was then rolled back): the fields this version
 *     knows are kept when they are valid, the rest get their defaults, and
 *     `migratedFrom` says which version it was. We do not drop a newer value
 *     outright, because that would quietly turn back on an action an admin
 *     had turned off.
 *
 * @returns {{ settings, migratedFrom?: any, stored: boolean }}
 *   `stored` is false when there was nothing usable (defaults only).
 */
export const normaliseSettings = (stored) => {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return { settings: { ...DEFAULT_SETTINGS }, stored: false };
  }
  const settings = {
    version: SETTINGS_VERSION,
    preset: PRESET_KEYS.includes(stored.preset) ? stored.preset : DEFAULT_SETTINGS.preset,
    raisePriority: typeof stored.raisePriority === 'boolean' ? stored.raisePriority : DEFAULT_SETTINGS.raisePriority,
    targetPriority: cleanPriority(stored.targetPriority) || { ...DEFAULT_TARGET_PRIORITY },
    addNote: typeof stored.addNote === 'boolean' ? stored.addNote : DEFAULT_SETTINGS.addNote,
    aiCheck: typeof stored.aiCheck === 'boolean' ? stored.aiCheck : DEFAULT_SETTINGS.aiCheck,
    monitorComments: typeof stored.monitorComments === 'boolean' ? stored.monitorComments : DEFAULT_SETTINGS.monitorComments,
    showHistory: typeof stored.showHistory === 'boolean' ? stored.showHistory : DEFAULT_SETTINGS.showHistory,
    auditRetentionYears: isRetentionYears(stored.auditRetentionYears) ? stored.auditRetentionYears : DEFAULT_SETTINGS.auditRetentionYears,
  };
  return stored.version === SETTINGS_VERSION
    ? { settings, stored: true }
    : { settings, stored: true, migratedFrom: stored.version ?? null };
};

/** Settings from any value: normaliseSettings without the extra fields. */
export const settingsOf = (value) => normaliseSettings(value).settings;

/**
 * Whether to use the Forge LLM: the env var (`CARESIGNAL_LLM`, see
 * ../trigger.js) AND the admin setting. Either one can turn it off, so the
 * env var still works as a kill switch when the setting is on.
 */
export const effectiveLlm = (envEnabled, settings) => Boolean(envEnabled) && settingsOf(settings).aiCheck === true;

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

// How many changes the log keeps (newest last).
export const MAX_AUDIT = 20;

// Two target priorities are the same when they pick the same Jira priority.
// With both ids known, the ids and names must match (as before). When either
// has no id (the default "High", or a site whose priorities could not be
// read), it is matched by name, case-insensitively, exactly as processIssue
// matches it. So the default { id: null, name: 'High' } and the site's
// { id: '2', name: 'High' } that the form resolves it to on a first save are
// not a change (issue #48).
const samePriority = (a, b) => {
  const p = a || {};
  const q = b || {};
  if (p.id && q.id) return p.id === q.id && p.name === q.name;
  return typeof p.name === 'string' && typeof q.name === 'string' && p.name.toLowerCase() === q.name.toLowerCase();
};

/** The fields that differ between two settings objects, in FIELDS order. */
export const changedFields = (before, after) => {
  const a = settingsOf(before);
  const b = settingsOf(after);
  return FIELDS.filter((field) => (field === 'targetPriority' ? !samePriority(a[field], b[field]) : a[field] !== b[field]));
};

/**
 * One audit entry: who, when, which fields changed. Values are kept only for
 * the preset and the on/off settings (fixed, non-personal values); a text
 * field records its name only.
 */
export const auditEntry = ({ before, after, accountId, at }) => {
  const a = settingsOf(before);
  const b = settingsOf(after);
  const fields = changedFields(a, b);
  return {
    at,
    // Never "unknown" or "unidentified" (./accountId.js).
    by: isStorableAccountId(accountId) ? accountId : null,
    fields,
    changes: fields.map((field) => (TEXT_FIELDS.includes(field) ? { field } : { field, from: a[field], to: b[field] })),
  };
};

/** Add an entry to a stored log, keeping the newest MAX_AUDIT. */
export const appendAudit = (log, entry) => [...cleanAudit(log), entry].slice(-MAX_AUDIT);

/** Keep only well-formed entries of a stored log (newest MAX_AUDIT). */
export const cleanAudit = (log) =>
  (Array.isArray(log) ? log : [])
    .filter((e) => e && typeof e === 'object' && typeof e.at === 'string' && Array.isArray(e.fields))
    .map((e) => ({
      at: e.at,
      by: typeof e.by === 'string' ? e.by : null,
      fields: e.fields.filter((f) => FIELDS.includes(f)),
      changes: (Array.isArray(e.changes) ? e.changes : [])
        .filter((c) => c && FIELDS.includes(c.field))
        .map((c) =>
          TEXT_FIELDS.includes(c.field) || !('to' in c) ? { field: c.field } : { field: c.field, from: c.from, to: c.to }
        ),
    }))
    .slice(-MAX_AUDIT);
