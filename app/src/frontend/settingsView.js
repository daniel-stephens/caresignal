// Plain helpers for the "CareSignal settings" admin page (issue #37, see
// ./admin.jsx): labels, help text, turning the stored settings into form
// defaults and the form values back into settings, and the change log rows.
// Kept out of admin.jsx so they can be unit tested without UI Kit.

import {
  PRESETS,
  PRESET_KEYS,
  DEFAULT_SETTINGS,
  DEFAULT_TARGET_PRIORITY,
  TOGGLES,
  MIN_RETENTION_YEARS,
  MAX_RETENTION_YEARS,
  isRetentionYears,
  settingsOf,
} from '../shared/settings.js';
import { HEALTH, BACKFILL_STATUS } from '../shared/getStarted.js';
import { GET_STARTED_TITLE } from './getStartedView.js';
import { formatDateTime } from './view.js';

export const PAGE_TITLE = 'CareSignal settings';
export const PAGE_INTRO =
  'Choose how CareSignal works on this site. Changes apply to tickets and comments checked after you save; tickets already checked keep what was stored, and the panel shows them with the new wording.';

// Labels and help for each field, in the order the page shows them.
export const FIELD_TEXT = {
  preset: {
    label: 'Industry preset',
    help: 'Sets the suggested next steps, the suggested replies, the register section and the regulator line in the internal note. What CareSignal looks for in tickets is the same for every preset.',
  },
  raisePriority: {
    label: 'Raise the priority of escalated tickets',
    help: 'Only ever raises the priority, never lowers it, and only once per ticket. A possible risk to life is always raised, even when this is off.',
  },
  targetPriority: {
    label: 'Raise to',
    help: 'Used only when the ticket\'s priority is lower and the ticket\'s priority scheme allows this priority. A possible risk to life is always raised to at least High, even if you choose a lower priority here.',
  },
  addNote: {
    label: 'Add an internal note to escalated tickets',
    help: 'The note is internal and never visible to the customer. A possible risk to life always gets the note, even when this is off.',
  },
  aiCheck: {
    label: 'Use the AI check',
    help: 'Atlassian-hosted AI (Forge LLM) reads the ticket as well as the phrase rules. A developer can still turn it off for the whole app with the CARESIGNAL_LLM variable. If you turn this off, some crisis disclosures will not be detected, because the AI check finds subtle wording that the phrase rules miss.',
  },
  monitorComments: {
    label: 'Check later customer comments',
    help: 'Public comments from the customer side are checked like a new ticket. If you turn this off, a crisis that a customer discloses in a later comment will not be detected, except on a ticket an agent marked as a support need: there a possible risk to life in a later comment still puts it back in Priority Care.',
  },
  showHistory: {
    label: 'Show earlier flagged tickets from the same reporter',
    help: 'Shown in the CareSignal panel on each ticket, for portal customers only.',
  },
  auditRetentionYears: {
    label: 'Keep the audit log and saved reports for',
    help: 'Whole years. CareSignal deletes audit events and saved reports older than this every day. Set it to meet your own record-keeping obligations and UK GDPR storage limitation: keep them as long as you need them, and no longer. Making it shorter deletes older entries at the next daily run.',
  },
};

/** The retention options for the Select: [{ label, value }], 1 to 30 years. */
export const retentionOptions = () =>
  Array.from({ length: MAX_RETENTION_YEARS - MIN_RETENTION_YEARS + 1 }, (_, i) => {
    const years = MIN_RETENTION_YEARS + i;
    return { label: years === 1 ? '1 year' : `${years} years`, value: years };
  });

// What the register section is for each preset, under the preset field.
export const PRESET_REGISTER_TEXT = {
  energy: 'Register section: Priority Services Register (energy needs list).',
  water: 'Register section: Priority Services Register (water needs list, following Ofwat\'s PSR standards).',
  telecoms: 'No register section. Next steps suggest recording the customer\'s needs with their consent (Ofcom General Condition C5).',
  finance: 'No register section. The panel asks agents to record the customer\'s needs in line with FCA FG21/1, with their consent or after the appropriate checks.',
};

export const SAVE_TEXT = 'Save';
export const SAVED_TEXT = 'Settings saved.';
export const UNCHANGED_TEXT = 'Nothing changed, so nothing was saved.';
export const AUDIT_TITLE = 'Recent changes';
export const AUDIT_EMPTY_TEXT = 'No changes yet. CareSignal is using its default settings.';
export const AUDIT_HELP = 'The last 20 changes. Priority names are not recorded, only that the priority changed.';
export const FALLBACK_TEXT =
  'CareSignal could not read its saved settings. Until it can, it raises the priority, adds the internal note and checks later comments as usual, but keeps the AI check and the customer history off, in case you had turned them off. Reload the page to try again; saving is turned off until the settings can be read.';
export const NEWER_TEXT =
  'These settings were saved by a newer version of CareSignal. This version can use them, but saving here would lose the newer settings, so saving is turned off. Update CareSignal to the latest version to change them.';
export const PRIORITIES_UNAVAILABLE_TEXT =
  'The list of priorities could not be loaded, so only the saved priority and "High" are offered.';

// What the page says for each error code from ../resolvers/settings.js.
const ERRORS = {
  'not-admin': 'Only Jira admins can view or change CareSignal settings.',
  invalid: 'Some settings were not valid. Check them and try again.',
  conflict: 'Someone else saved CareSignal settings while you were editing. The latest settings are shown below; make your change again.',
  unavailable: 'CareSignal could not read its saved settings, so nothing was saved. Please try again in a moment.',
  'newer-version': NEWER_TEXT,
  unexpected: 'Something went wrong. Please try again.',
};
export const settingsErrorText = (error) => ERRORS[error && error.code] || ERRORS.unexpected;

/** The preset options for the Select: [{ label, value }]. */
export const presetSelectOptions = () => PRESET_KEYS.map((key) => ({ label: PRESETS[key].label, value: key }));

// A priority as a Select option. The value is a string the page can map
// back: "id:<id>" when Jira gave an id, else "name:<name>".
const priorityValue = (p) => (p.id ? `id:${p.id}` : `name:${p.name}`);
const priorityOption = (p) => ({ label: p.name, value: priorityValue(p) });

/**
 * The priority options for the Select, in Jira's order. When the list could
 * not be loaded (null), only the saved priority and "High" are offered. The
 * saved priority is always in the list, even if Jira no longer has it.
 */
export const priorityOptions = (priorities, saved) => {
  const list = Array.isArray(priorities) && priorities.length ? [...priorities] : [DEFAULT_TARGET_PRIORITY];
  const current = saved && saved.name ? saved : DEFAULT_TARGET_PRIORITY;
  const has = list.some((p) => (current.id && p.id ? p.id === current.id : p.name.toLowerCase() === current.name.toLowerCase()));
  if (!has) list.unshift(current);
  return list.map(priorityOption);
};

/** The option for the saved priority (matched by id, else name). */
const savedPriorityOption = (options, saved, priorities) => {
  const current = saved && saved.name ? saved : DEFAULT_TARGET_PRIORITY;
  const byId = current.id && options.find((o) => o.value === `id:${current.id}`);
  if (byId) return byId;
  // A saved name with no id (the default "High"): the site's priority of
  // that name, so saving picks up its id.
  const named = (Array.isArray(priorities) ? priorities : []).find((p) => p.name.toLowerCase() === current.name.toLowerCase());
  return (named && options.find((o) => o.value === priorityValue(named))) || options.find((o) => o.label === current.name) || options[0];
};

/**
 * The form's default values from the stored settings: the two Select
 * fields hold option objects, the toggles hold booleans.
 */
export const formDefaults = (settings, priorities) => {
  const s = settingsOf(settings);
  const options = priorityOptions(priorities, s.targetPriority);
  return {
    preset: presetSelectOptions().find((o) => o.value === s.preset),
    targetPriority: savedPriorityOption(options, s.targetPriority, priorities),
    ...Object.fromEntries(TOGGLES.map((t) => [t, s[t]])),
    auditRetentionYears: retentionOptions().find((o) => o.value === s.auditRetentionYears),
  };
};

// The value of a Select field: an option object, or a plain value.
const optionValue = (value) => (value && typeof value === 'object' ? value.value : value);

/**
 * The settings to send to saveSettings from the form values. A field the
 * form did not send keeps its value from `base` (the saved settings). The
 * resolver validates everything again.
 */
export const settingsFromForm = (data, base, priorities) => {
  const s = settingsOf(base);
  const values = data || {};
  const presetKey = optionValue(values.preset);
  const priorityKey = optionValue(values.targetPriority);
  let targetPriority = s.targetPriority;
  if (typeof priorityKey === 'string') {
    const list = Array.isArray(priorities) && priorities.length ? priorities : [];
    const found = list.find((p) => priorityValue(p) === priorityKey);
    if (found) targetPriority = { id: found.id, name: found.name };
    else if (priorityKey.startsWith('name:')) targetPriority = { id: null, name: priorityKey.slice(5) };
  }
  return {
    version: DEFAULT_SETTINGS.version,
    preset: PRESET_KEYS.includes(presetKey) ? presetKey : s.preset,
    targetPriority,
    ...Object.fromEntries(TOGGLES.map((t) => [t, typeof values[t] === 'boolean' ? values[t] : s[t]])),
    auditRetentionYears: isRetentionYears(optionValue(values.auditRetentionYears)) ? optionValue(values.auditRetentionYears) : s.auditRetentionYears,
  };
};

// How a value reads in the log.
const valueText = (field, value) => {
  if (field === 'preset') return (PRESETS[value] && PRESETS[value].label) || 'unknown';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (field === 'auditRetentionYears' && Number.isInteger(value)) return value === 1 ? '1 year' : `${value} years`;
  return 'changed';
};

// The short field name in the log.
const FIELD_SHORT = {
  preset: 'Industry preset',
  raisePriority: 'Raise priority',
  targetPriority: 'Target priority',
  addNote: 'Internal note',
  aiCheck: 'AI check',
  monitorComments: 'Customer comments',
  showHistory: 'Customer history',
  auditRetentionYears: 'Audit log retention',
};

/** One change as text, such as "AI check: on → off" or "Target priority changed". */
export const changeText = (change) => {
  const name = FIELD_SHORT[change && change.field] || 'Setting';
  if (!change || !('to' in change)) return `${name} changed`;
  return `${name}: ${valueText(change.field, change.from)} → ${valueText(change.field, change.to)}`;
};

/**
 * The change log rows, newest first:
 * [{ key, when, by, what }] where `by` is an accountId (or null) for the UI
 * Kit User component, and `what` is one line of text.
 */
export const auditRows = (audit, locale) =>
  (Array.isArray(audit) ? audit : [])
    .filter((e) => e && typeof e.at === 'string')
    .map((e, i) => ({
      key: `${e.at}-${i}`,
      when: formatDateTime(e.at, locale),
      by: typeof e.by === 'string' && e.by ? e.by : null,
      what: (Array.isArray(e.changes) && e.changes.length ? e.changes.map(changeText) : (e.fields || []).map((f) => changeText({ field: f }))).join('; '),
    }))
    .reverse();

// ---------------------------------------------------------------------------
// Page tabs (issue #71)
// ---------------------------------------------------------------------------

// The three tabs, in order. The index of each is what UI Kit Tabs use.
export const SETTINGS_TABS = Object.freeze([
  { key: 'start', label: GET_STARTED_TITLE },
  { key: 'settings', label: 'Settings' },
  { key: 'changes', label: AUDIT_TITLE },
]);

/** The index of a tab key in SETTINGS_TABS (0, Get started, when unknown). */
export const settingsTabIndex = (key) => Math.max(0, SETTINGS_TABS.findIndex((t) => t.key === key));

/**
 * Which tab the page opens on, from what getGetStarted returned:
 *   'settings'  when all three health checks show Working (the AI check, the
 *               search fields and the last ticket checked, so at least one
 *               ticket has been checked) and no "Check recent tickets" run
 *               is going;
 *   'start'     otherwise: something still needs doing, the checks could
 *               not be read, or a run needs to be seen. That is a run that
 *               is going (its progress), has stopped reporting (stale), has
 *               failed, has tickets that could not be checked or whose
 *               priority change or note failed, or whose state could not be
 *               read (backfillUnavailable).
 */
export const defaultSettingsTab = (getStarted) => {
  if (!getStarted || getStarted.ok !== true) return 'start';
  if (getStarted.backfillUnavailable === true) return 'start';
  const run = getStarted.backfill;
  if (run) {
    const active = run.status === BACKFILL_STATUS.RUNNING || run.status === BACKFILL_STATUS.STOPPING;
    const count = (n) => (Number.isFinite(n) ? n : 0);
    if (active || run.stale || run.status === BACKFILL_STATUS.FAILED || count(run.failed) > 0 || count(run.actionErrors) > 0) {
      return 'start';
    }
  }
  const health = getStarted.health || {};
  const working = ['llm', 'index', 'lastChecked'].every((key) => health[key] && health[key].status === HEALTH.PASS);
  return working ? 'settings' : 'start';
};
