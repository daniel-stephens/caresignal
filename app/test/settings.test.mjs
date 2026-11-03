// Tests for the CareSignal settings and industry presets (issue #37):
// validation, defaults and migration, the KVS store and its change log, the
// admin resolvers, the preset wording, each setting's effect on processIssue
// and processComment, the triggers, the panel and the history resolver, and
// the energy snapshot that proves the defaults are today's behaviour.
// Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULT_SETTINGS,
  FALLBACK_SETTINGS,
  SETTINGS_VERSION,
  PRESET_KEYS,
  PRESETS,
  MAX_AUDIT,
  validateSettings,
  normaliseSettings,
  settingsOf,
  effectiveLlm,
  changedFields,
  auditEntry,
  appendAudit,
  cleanAudit,
  cleanPriority,
} from '../src/shared/settings.js';
import { readSettings, loadSettings, saveSettings, readAudit, readAuditStrict, once, SETTINGS_KEY, AUDIT_KEY } from '../src/settings/store.js';
import { createSettingsResolvers, isJiraAdmin, ADMIN_PERMISSION_PATH, PRIORITIES_PATH } from '../src/resolvers/settings.js';
import { buildGuidance, GUIDANCE, GUIDANCE_BY_PRESET, CRISIS_REPLY, PSR_REPLY, presetWording } from '../src/detection/guidance.js';
import { suggestPsr, cleanPsr, psrNeedsFor, PSR_NEEDS, WATER_PSR_NEEDS } from '../src/detection/psr.js';
import { detectSignals, outcomeOf } from '../src/detection/rules.js';
import { processIssue, buildNoteText, NOTE_OUTRO, crisisTarget, actionsFor, priorityOpen, isCrisisLevel } from '../src/processing/processIssue.js';
import { processComment, needsActions, buildCommentNoteText } from '../src/processing/processComment.js';
import { buildView, createPanelResolvers, FCA_REGISTER_TEXT } from '../src/resolvers/panel.js';
import { createHistoryResolver } from '../src/resolvers/history.js';
import { createHandler } from '../src/trigger.js';
import { createCommentHandler } from '../src/commentTrigger.js';
import { snapshotJira, buildSnapshot, fixtureOf, withoutOutcomeField } from '../scripts/energy-snapshot.mjs';
import {
  formDefaults,
  settingsFromForm,
  priorityOptions,
  auditRows,
  changeText,
  settingsErrorText,
  presetSelectOptions,
  FIELD_TEXT,
  NEWER_TEXT,
} from '../src/frontend/settingsView.js';

const quiet = () => {
  const lines = [];
  const push = (m) => lines.push(String(m));
  return { lines, log: push, info: push, warn: push, error: push };
};
const NOW = () => new Date('2026-11-01T09:00:00.000Z');
const CLOCK = () => Date.parse('2026-11-01T09:00:00.000Z');

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => '',
});

const settingsWith = (changes) => ({ ...DEFAULT_SETTINGS, ...changes });

// A fake KVS: get/set/transact like @forge/kvs. `fail` makes get throw;
// `failKeys` makes it throw for those keys only.
const fakeKvs = (initial = {}, { fail = false, failKeys = [] } = {}) => {
  const data = { ...initial };
  const calls = [];
  return {
    data,
    calls,
    get: async (key) => {
      calls.push(['get', key]);
      if (fail || failKeys.includes(key)) throw Object.assign(new Error('boom: secret value'), { code: 'INTERNAL_ERROR' });
      return data[key];
    },
    set: async (key, value) => {
      calls.push(['set', key]);
      data[key] = value;
    },
    transact: () => {
      const sets = [];
      const builder = {
        set: (key, value) => {
          sets.push([key, value]);
          return builder;
        },
        execute: async () => {
          calls.push(['transact', sets.map(([k]) => k)]);
          for (const [k, v] of sets) data[k] = v;
        },
      };
      return builder;
    },
  };
};

const TEXT_ESCALATE = 'My husband passed away last week and I cannot pay the bill.';
const TEXT_MEDICAL = 'My son is on home dialysis and we cannot afford the bill. I am also registered blind.';

// --- Schema -------------------------------------------------------------------

describe('settings schema', () => {
  test('defaults are today\'s behaviour', () => {
    assert.deepEqual({ ...DEFAULT_SETTINGS }, {
      version: SETTINGS_VERSION,
      preset: 'energy',
      raisePriority: true,
      targetPriority: { id: null, name: 'High' },
      addNote: true,
      aiCheck: true,
      monitorComments: true,
      showHistory: true,
      // Issue #55: the audit log retention, 6 years by default.
      auditRetentionYears: 6,
    });
    assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
    assert.deepEqual(PRESET_KEYS, ['energy', 'water', 'telecoms', 'finance']);
    assert.equal(PRESETS.energy.noteFooter, null);
  });

  test('validateSettings accepts a full, valid object and cleans it', () => {
    const result = validateSettings({ ...DEFAULT_SETTINGS, preset: 'water', targetPriority: { id: 2, name: ' High ' }, extra: 'x' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.settings.targetPriority, { id: '2', name: 'High' });
    assert.equal(result.settings.preset, 'water');
    assert.equal('extra' in result.settings, false);
  });

  test('validateSettings refuses missing or wrong fields, and names them', () => {
    assert.deepEqual(validateSettings(null).errors.sort(), [
      'addNote', 'aiCheck', 'auditRetentionYears', 'monitorComments', 'preset', 'raisePriority', 'showHistory', 'targetPriority',
    ]);
    assert.deepEqual(validateSettings({ ...DEFAULT_SETTINGS, preset: 'gas' }).errors, ['preset']);
    assert.deepEqual(validateSettings({ ...DEFAULT_SETTINGS, addNote: 'false' }).errors, ['addNote']);
    for (const bad of [null, {}, { name: '' }, { name: 'x\ny' }, { id: 'abc', name: 'High' }, { name: 'x'.repeat(256) }]) {
      assert.deepEqual(validateSettings({ ...DEFAULT_SETTINGS, targetPriority: bad }).errors, ['targetPriority'], JSON.stringify(bad));
    }
    assert.deepEqual(cleanPriority({ id: '', name: 'Low' }), { id: null, name: 'Low' });
    // Issue #55: whole years, at least 1, at most 30.
    for (const bad of [0, -1, 2.5, '6', null, 31]) {
      assert.deepEqual(validateSettings({ ...DEFAULT_SETTINGS, auditRetentionYears: bad }).errors, ['auditRetentionYears'], String(bad));
    }
    assert.equal(validateSettings({ ...DEFAULT_SETTINGS, auditRetentionYears: 1 }).settings.auditRetentionYears, 1);
    // A stored value without it (saved before #55), or with a broken one, reads as 6.
    assert.equal(settingsOf({ version: SETTINGS_VERSION, preset: 'water' }).auditRetentionYears, 6);
    assert.equal(settingsOf({ version: SETTINGS_VERSION, auditRetentionYears: 0 }).auditRetentionYears, 6);
    assert.deepEqual(auditEntry({ before: DEFAULT_SETTINGS, after: { ...DEFAULT_SETTINGS, auditRetentionYears: 10 }, accountId: 'a', at: 't' }).changes, [
      { field: 'auditRetentionYears', from: 6, to: 10 },
    ]);
  });

  test('normaliseSettings: nothing stored gives the defaults', () => {
    for (const value of [undefined, null, 'x', 42, []]) {
      const result = normaliseSettings(value);
      assert.deepEqual(result.settings, { ...DEFAULT_SETTINGS }, String(value));
      assert.equal(result.stored, false);
    }
  });

  test('normaliseSettings: a broken field gets its default, the rest are kept', () => {
    const result = normaliseSettings({ version: 1, preset: 'telecoms', addNote: 'no', raisePriority: false, targetPriority: 7 });
    assert.equal(result.migratedFrom, undefined);
    assert.equal(result.settings.preset, 'telecoms');
    assert.equal(result.settings.raisePriority, false);
    assert.equal(result.settings.addNote, true);
    assert.deepEqual(result.settings.targetPriority, { id: null, name: 'High' });
  });

  test('normaliseSettings: an unknown version is migrated, keeping valid known fields', () => {
    const newer = normaliseSettings({ version: 99, preset: 'finance', addNote: false, futureField: { a: 1 } });
    assert.equal(newer.migratedFrom, 99);
    assert.equal(newer.settings.version, SETTINGS_VERSION);
    assert.equal(newer.settings.preset, 'finance');
    // An action an admin turned off stays off.
    assert.equal(newer.settings.addNote, false);
    assert.equal('futureField' in newer.settings, false);
    const noVersion = normaliseSettings({ aiCheck: false });
    assert.equal(noVersion.migratedFrom, null);
    assert.equal(noVersion.settings.aiCheck, false);
    assert.equal(noVersion.settings.preset, 'energy');
  });

  test('effectiveLlm: both the env var and the setting must allow it', () => {
    assert.equal(effectiveLlm(true, DEFAULT_SETTINGS), true);
    assert.equal(effectiveLlm(true, settingsWith({ aiCheck: false })), false);
    assert.equal(effectiveLlm(false, DEFAULT_SETTINGS), false);
    assert.equal(effectiveLlm(false, settingsWith({ aiCheck: true })), false);
    assert.equal(effectiveLlm(true, undefined), true);
  });

  test('changedFields and auditEntry: which fields changed, no priority names', () => {
    const before = DEFAULT_SETTINGS;
    const after = settingsWith({ preset: 'water', aiCheck: false, targetPriority: { id: '1', name: 'Highest' } });
    assert.deepEqual(changedFields(before, after), ['preset', 'targetPriority', 'aiCheck']);
    const entry = auditEntry({ before, after, accountId: 'acc-1', at: '2026-11-01T09:00:00.000Z' });
    assert.deepEqual(entry, {
      at: '2026-11-01T09:00:00.000Z',
      by: 'acc-1',
      fields: ['preset', 'targetPriority', 'aiCheck'],
      changes: [
        { field: 'preset', from: 'energy', to: 'water' },
        { field: 'targetPriority' },
        { field: 'aiCheck', from: true, to: false },
      ],
    });
    assert.equal(JSON.stringify(entry).includes('Highest'), false);
  });

  test('changedFields: the unset default and the same site priority by id are no change (issue #48)', () => {
    const resolved = settingsWith({ targetPriority: { id: '2', name: 'High' } });
    assert.deepEqual(changedFields(DEFAULT_SETTINGS, resolved), []);
    assert.deepEqual(changedFields(resolved, DEFAULT_SETTINGS), []);
    assert.deepEqual(changedFields(DEFAULT_SETTINGS, settingsWith({ targetPriority: { id: null, name: 'high' } })), []);
    // Still a change: a different name, or a different id.
    assert.deepEqual(changedFields(DEFAULT_SETTINGS, settingsWith({ targetPriority: { id: '1', name: 'Highest' } })), ['targetPriority']);
    assert.deepEqual(changedFields(resolved, settingsWith({ targetPriority: { id: '7', name: 'High' } })), ['targetPriority']);
  });

  test('first save from the form: only the preset is logged (issue #48)', async () => {
    const kvs = fakeKvs();
    const priorities = [
      { id: '1', name: 'Highest' },
      { id: '2', name: 'High' },
      { id: '3', name: 'Medium' },
    ];
    // What the admin page does: load the defaults, change only the preset.
    const values = { ...formDefaults(DEFAULT_SETTINGS, priorities), preset: { value: 'water', label: 'Water (UK)' } };
    const input = settingsFromForm(values, DEFAULT_SETTINGS, priorities);
    assert.deepEqual(input.targetPriority, { id: '2', name: 'High' });
    const result = await saveSettings({ kvs, logger: quiet(), input, revision: 0, accountId: 'acc-1', now: NOW });
    assert.equal(result.ok, true);
    assert.deepEqual(kvs.data[AUDIT_KEY][0].fields, ['preset']);
    assert.deepEqual(kvs.data[AUDIT_KEY][0].changes, [{ field: 'preset', from: 'energy', to: 'water' }]);
    // Saving the untouched form on a fresh site is no change at all.
    const fresh = fakeKvs();
    const same = settingsFromForm(formDefaults(DEFAULT_SETTINGS, priorities), DEFAULT_SETTINGS, priorities);
    const none = await saveSettings({ kvs: fresh, logger: quiet(), input: same, revision: 0, accountId: 'acc-1', now: NOW });
    assert.equal(none.unchanged, true);
  });

  test('the log keeps the newest MAX_AUDIT entries and drops values of text fields', () => {
    let log = [];
    for (let i = 0; i < 25; i += 1) log = appendAudit(log, { at: `t${i}`, by: 'a', fields: ['addNote'], changes: [] });
    assert.equal(MAX_AUDIT, 20);
    assert.equal(log.length, 20);
    assert.equal(log[0].at, 't5');
    assert.equal(log[19].at, 't24');
    const cleaned = cleanAudit([
      { at: 'x', by: 'a', fields: ['targetPriority', 'bogus'], changes: [{ field: 'targetPriority', from: 'Low', to: 'High' }, { field: 'bogus' }] },
      { by: 'no date' },
      'junk',
    ]);
    assert.deepEqual(cleaned, [{ at: 'x', by: 'a', fields: ['targetPriority'], changes: [{ field: 'targetPriority' }] }]);
  });
});

// --- Store ----------------------------------------------------------------------

describe('settings store (KVS)', () => {
  test('nothing stored: defaults, revision 0', async () => {
    const kvs = fakeKvs();
    const result = await readSettings({ kvs, logger: quiet() });
    assert.equal(result.source, 'default');
    assert.equal(result.revision, 0);
    assert.deepEqual(result.settings, { ...DEFAULT_SETTINGS });
  });

  test('a failed read: defaults for the safety actions, AI check and history off, no value logged', async () => {
    const logger = quiet();
    const kvs = fakeKvs({}, { fail: true });
    const result = await readSettings({ kvs, logger });
    assert.equal(result.source, 'fallback');
    assert.deepEqual(result.settings, { ...FALLBACK_SETTINGS });
    assert.deepEqual(await loadSettings({ kvs, logger }), { ...FALLBACK_SETTINGS });
    // Fail open for safety, closed for data protection (PR #43 review, item 4).
    for (const field of ['raisePriority', 'addNote', 'monitorComments']) assert.equal(result.settings[field], true, field);
    assert.deepEqual(result.settings.targetPriority, DEFAULT_SETTINGS.targetPriority);
    assert.equal(result.settings.preset, DEFAULT_SETTINGS.preset);
    assert.equal(result.settings.aiCheck, false);
    assert.equal(result.settings.showHistory, false);
    assert.ok(logger.lines.some((l) => /reading settings failed \(INTERNAL_ERROR\); using defaults/.test(l)));
    assert.ok(logger.lines.every((l) => !l.includes('secret value')));
    assert.deepEqual(await readAudit({ kvs, logger }), []);
  });

  test('an unknown version is read as migrated and logged', async () => {
    const logger = quiet();
    const kvs = fakeKvs({ [SETTINGS_KEY]: { version: 2, preset: 'water', revision: 4 } });
    const result = await readSettings({ kvs, logger });
    assert.equal(result.source, 'migrated');
    assert.equal(result.settings.preset, 'water');
    assert.equal(result.revision, 4);
    assert.ok(logger.lines.some((l) => /settings version 2 read as version 1/.test(l)));
  });

  test('save: never stores the accountIds "unknown" or "unidentified" (#44)', async () => {
    for (const accountId of ['unknown', 'unidentified']) {
      const kvs = fakeKvs();
      const input = settingsWith({ preset: 'finance' });
      const result = await saveSettings({ kvs, logger: quiet(), input, revision: 0, accountId, now: NOW });
      assert.equal(result.ok, true);
      assert.equal(kvs.data[SETTINGS_KEY].updatedBy, null);
      assert.equal(kvs.data[AUDIT_KEY][0].by, null);
    }
  });

  test('save: writes the settings and the log in one transaction', async () => {
    const kvs = fakeKvs();
    const input = settingsWith({ preset: 'finance', showHistory: false });
    const result = await saveSettings({ kvs, logger: quiet(), input, revision: 0, accountId: 'acc-1', now: NOW });
    assert.equal(result.ok, true);
    assert.equal(result.revision, 1);
    assert.deepEqual(kvs.calls.at(-1), ['transact', [SETTINGS_KEY, AUDIT_KEY]]);
    assert.equal(kvs.data[SETTINGS_KEY].preset, 'finance');
    assert.equal(kvs.data[SETTINGS_KEY].revision, 1);
    assert.equal(kvs.data[SETTINGS_KEY].updatedBy, 'acc-1');
    assert.deepEqual(kvs.data[AUDIT_KEY][0].fields, ['preset', 'showHistory']);
    const read = await readSettings({ kvs, logger: quiet() });
    assert.equal(read.source, 'stored');
    assert.equal(read.settings.showHistory, false);
  });

  test('save: refuses a stale revision, invalid input, and does nothing for no change', async () => {
    const kvs = fakeKvs({ [SETTINGS_KEY]: { ...settingsWith({ preset: 'water' }), revision: 3 } });
    const stale = await saveSettings({ kvs, logger: quiet(), input: DEFAULT_SETTINGS, revision: 2, accountId: 'a', now: NOW });
    assert.equal(stale.conflict, true);
    assert.equal(stale.revision, 3);
    const invalid = await saveSettings({ kvs, logger: quiet(), input: { preset: 'x' }, revision: 3, accountId: 'a', now: NOW });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.errors.includes('preset'));
    const same = await saveSettings({ kvs, logger: quiet(), input: settingsWith({ preset: 'water' }), revision: 3, accountId: 'a', now: NOW });
    assert.equal(same.unchanged, true);
    assert.equal(kvs.calls.some((c) => c[0] === 'transact'), false);
  });

  test('save: never writes when the current settings cannot be read', async () => {
    const kvs = fakeKvs({}, { fail: true });
    await assert.rejects(
      saveSettings({ kvs, logger: quiet(), input: DEFAULT_SETTINGS, revision: 0, accountId: 'a', now: NOW }),
      (error) => error.code === 'settings-unavailable'
    );
    assert.equal(kvs.calls.some((c) => c[0] === 'transact'), false);
  });

  test('save: a log that cannot be read is never overwritten (PR #43 review, item 2)', async () => {
    const log = [1, 2, 3, 4, 5].map((n) => ({ at: `2026-10-0${n}T09:00:00.000Z`, by: 'a', fields: ['preset'], changes: [] }));
    const kvs = fakeKvs({ [AUDIT_KEY]: log }, { failKeys: [AUDIT_KEY] });
    const logger = quiet();
    await assert.rejects(
      saveSettings({ kvs, logger, input: settingsWith({ preset: 'water' }), revision: 0, accountId: 'a', now: NOW }),
      (error) => error.code === 'settings-unavailable'
    );
    assert.equal(kvs.calls.some((c) => c[0] === 'transact'), false);
    assert.equal(kvs.data[AUDIT_KEY].length, 5);
    assert.ok(logger.lines.every((l) => !l.includes('secret value')));
    await assert.rejects(readAuditStrict({ kvs, logger }), (error) => error.code === 'settings-unavailable');
    // The display read is still lenient.
    assert.deepEqual(await readAudit({ kvs, logger }), []);
  });

  test('save: never writes over settings from a newer version (PR #43 review, item 3)', async () => {
    const newer = { ...settingsWith({ addNote: false }), version: SETTINGS_VERSION + 1, revision: 4, newField: { keep: true } };
    const kvs = fakeKvs({ [SETTINGS_KEY]: newer });
    const logger = quiet();
    const read = await readSettings({ kvs, logger });
    assert.equal(read.newer, true);
    assert.equal(read.settings.addNote, false, 'still read field by field');
    const result = await saveSettings({ kvs, logger, input: DEFAULT_SETTINGS, revision: 4, accountId: 'a', now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.newer, true);
    assert.equal(kvs.calls.some((c) => c[0] === 'transact'), false);
    assert.deepEqual(kvs.data[SETTINGS_KEY], newer, 'the newer value is untouched');
    // An older or unversioned value is still migrated and saved as before.
    const older = fakeKvs({ [SETTINGS_KEY]: { ...settingsWith({ addNote: false }), version: 0, revision: 2 } });
    assert.equal((await readSettings({ kvs: older, logger })).newer, false);
    const saved = await saveSettings({ kvs: older, logger, input: DEFAULT_SETTINGS, revision: 2, accountId: 'a', now: NOW });
    assert.equal(saved.ok, true);
    assert.equal(older.data[SETTINGS_KEY].version, SETTINGS_VERSION);
  });

  test('save: the revision must be a whole number, never coerced (PR #43 review, item 8)', async () => {
    for (const revision of [true, false, null, undefined, '', '0', '1', 1.5, -1, NaN, {}]) {
      const kvs = fakeKvs();
      const result = await saveSettings({ kvs, logger: quiet(), input: settingsWith({ preset: 'water' }), revision, accountId: 'a', now: NOW });
      assert.deepEqual(result, { ok: false, errors: ['revision'] }, String(revision));
      assert.deepEqual(kvs.calls, [], String(revision));
    }
    // `true` used to pass as revision 1.
    const kvs = fakeKvs({ [SETTINGS_KEY]: { ...DEFAULT_SETTINGS, revision: 1 } });
    const result = await saveSettings({ kvs, logger: quiet(), input: settingsWith({ preset: 'water' }), revision: true, accountId: 'a', now: NOW });
    assert.equal(result.ok, false);
    assert.equal(kvs.data[SETTINGS_KEY].preset, 'energy');
  });

  test('once: the loader runs at most once', async () => {
    let calls = 0;
    const load = once(async () => {
      calls += 1;
      return DEFAULT_SETTINGS;
    });
    await Promise.all([load(), load(), load()]);
    assert.equal(calls, 1);
  });
});

// --- Admin resolvers ----------------------------------------------------------

const PRIORITY_LIST = [
  { id: '1', name: 'Highest' },
  { id: '2', name: 'High' },
  { id: '3', name: 'Medium' },
];

const adminJira = ({ admin = true, priorities = PRIORITY_LIST, adminStatus = 200 } = {}) => {
  const calls = [];
  const requestJira = async (path, init = {}) => {
    calls.push(`${init.method || 'GET'} ${path}`);
    if (path === ADMIN_PERMISSION_PATH) {
      return response(adminStatus, { permissions: { ADMINISTER: { havePermission: admin } } });
    }
    if (path === PRIORITIES_PATH) return priorities ? response(200, priorities) : response(500, null);
    return response(404, null);
  };
  return { calls, requestJira };
};

const adminRequest = (payload = {}) => ({ payload, context: { accountId: 'admin-1' } });

describe('admin resolvers', () => {
  test('isJiraAdmin: only a clear yes counts', async () => {
    assert.equal(await isJiraAdmin(adminJira().requestJira), true);
    assert.equal(await isJiraAdmin(adminJira({ admin: false }).requestJira), false);
    assert.equal(await isJiraAdmin(adminJira({ adminStatus: 500 }).requestJira), false);
    assert.equal(await isJiraAdmin(async () => { throw new Error('network'); }), false);
    const consent = Object.assign(new Error('auth'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    await assert.rejects(isJiraAdmin(async () => { throw consent; }), (e) => e === consent);
  });

  test('a user who is not an admin gets nothing, and storage is never touched', async () => {
    const kvs = fakeKvs({ [SETTINGS_KEY]: { ...DEFAULT_SETTINGS, revision: 1 } });
    const jira = adminJira({ admin: false });
    const { getSettings, saveSettings: save } = createSettingsResolvers({ requestJira: jira.requestJira, kvs, logger: quiet() });
    assert.deepEqual(await getSettings(adminRequest()), { ok: false, error: { code: 'not-admin' } });
    assert.deepEqual(await save(adminRequest({ settings: DEFAULT_SETTINGS, revision: 1 })), { ok: false, error: { code: 'not-admin' } });
    assert.deepEqual(kvs.calls, []);
    // No signed-in user: not even the permission check runs.
    const none = createSettingsResolvers({ requestJira: jira.requestJira, kvs, logger: quiet() });
    jira.calls.length = 0;
    assert.equal((await none.getSettings({ payload: {}, context: {} })).error.code, 'not-admin');
    assert.deepEqual(jira.calls, []);
  });

  test('getSettings: settings, log, presets and priorities, all as the user', async () => {
    const kvs = fakeKvs();
    const jira = adminJira();
    const { getSettings } = createSettingsResolvers({ requestJira: jira.requestJira, kvs, logger: quiet() });
    const result = await getSettings(adminRequest());
    assert.equal(result.ok, true);
    assert.deepEqual(result.settings, { ...DEFAULT_SETTINGS });
    assert.equal(result.revision, 0);
    assert.equal(result.source, 'default');
    assert.deepEqual(result.audit, []);
    assert.deepEqual(result.presets.map((p) => p.value), PRESET_KEYS);
    assert.deepEqual(result.priorities, [
      { id: '1', name: 'Highest' },
      { id: '2', name: 'High' },
      { id: '3', name: 'Medium' },
    ]);
    assert.ok(jira.calls.includes(`GET ${ADMIN_PERMISSION_PATH}`));
  });

  test('getSettings: priorities that cannot be read are null, the rest still works', async () => {
    const { getSettings } = createSettingsResolvers({ requestJira: adminJira({ priorities: null }).requestJira, kvs: fakeKvs(), logger: quiet() });
    const result = await getSettings(adminRequest());
    assert.equal(result.ok, true);
    assert.equal(result.priorities, null);
  });

  test('saveSettings: stores, logs the admin, and refuses a priority the site does not have', async () => {
    const kvs = fakeKvs();
    const { saveSettings: save } = createSettingsResolvers({ requestJira: adminJira().requestJira, kvs, logger: quiet(), now: NOW });
    const bad = await save(adminRequest({ settings: settingsWith({ targetPriority: { id: '9', name: 'Urgent' } }), revision: 0 }));
    assert.deepEqual(bad.error, { code: 'invalid', fields: ['targetPriority'] });
    const ok = await save(adminRequest({ settings: settingsWith({ addNote: false, targetPriority: { id: '1', name: 'Highest' } }), revision: 0 }));
    assert.equal(ok.ok, true);
    assert.equal(ok.revision, 1);
    assert.equal(ok.audit.length, 1);
    assert.equal(ok.audit[0].by, 'admin-1');
    assert.deepEqual(ok.audit[0].fields, ['targetPriority', 'addNote']);
    const conflict = await save(adminRequest({ settings: DEFAULT_SETTINGS, revision: 0 }));
    assert.equal(conflict.error.code, 'conflict');
    const invalid = await save(adminRequest({ settings: { preset: 'energy' }, revision: 1 }));
    assert.equal(invalid.error.code, 'invalid');
  });

  test('settings from a newer version: getSettings says so, saveSettings refuses with "newer-version"', async () => {
    const kvs = fakeKvs({ [SETTINGS_KEY]: { ...DEFAULT_SETTINGS, version: SETTINGS_VERSION + 1, revision: 2 } });
    const { getSettings: get, saveSettings: save } = createSettingsResolvers({ requestJira: adminJira().requestJira, kvs, logger: quiet() });
    const loaded = await get(adminRequest());
    assert.equal(loaded.ok, true);
    assert.equal(loaded.newer, true);
    const result = await save(adminRequest({ settings: settingsWith({ preset: 'water' }), revision: 2 }));
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'newer-version');
    assert.equal(settingsErrorText(result.error), NEWER_TEXT);
    assert.match(NEWER_TEXT, /newer version of CareSignal/);
    assert.equal(kvs.calls.some((c) => c[0] === 'transact'), false);
  });

  test('saveSettings: a log that cannot be read gives "unavailable" and writes nothing', async () => {
    const kvs = fakeKvs({}, { failKeys: [AUDIT_KEY] });
    const { saveSettings: save } = createSettingsResolvers({ requestJira: adminJira().requestJira, kvs, logger: quiet() });
    assert.deepEqual(await save(adminRequest({ settings: settingsWith({ preset: 'water' }), revision: 0 })), { ok: false, error: { code: 'unavailable' } });
    assert.equal(kvs.calls.some((c) => c[0] === 'transact'), false);
  });

  test('saveSettings: storage that cannot be read gives "unavailable"', async () => {
    const { saveSettings: save } = createSettingsResolvers({ requestJira: adminJira().requestJira, kvs: fakeKvs({}, { fail: true }), logger: quiet() });
    assert.deepEqual(await save(adminRequest({ settings: DEFAULT_SETTINGS, revision: 0 })), { ok: false, error: { code: 'unavailable' } });
  });
});

// --- Energy snapshot ------------------------------------------------------------

describe('energy preset is byte-identical to the behaviour before #37', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/energy-snapshot.json', import.meta.url), 'utf8'));
  const modules = { processIssue, processComment, buildView, buildGuidance };

  // The `outcome` field (issue #39): the outcome the signals give, with
  // `escalated` still "true" exactly for priority and crisis, and never
  // "support" (the snapshot runs the rules alone, PR #52 review item B1).
  const checkOutcomes = (snapshot) => {
    for (const entry of snapshot) {
      for (const property of [entry.issue.property, entry.comment.property]) {
        if (!property) continue;
        assert.equal(property.outcome, outcomeOf(property.signals), entry.id);
        assert.equal(property.escalated === 'true', ['priority', 'crisis'].includes(property.outcome), entry.id);
        assert.notEqual(property.outcome, 'support', entry.id);
      }
    }
  };

  test('no ticket changed since #37 (issue #39 adds only the `outcome` field)', () => {
    assert.equal(fixture.beforeIssue39, undefined);
  });

  // Issue #39: the new `outcome` field is left out of the byte comparison
  // and checked on its own below; see withoutOutcomeField.
  // Issue #71: `nextStepGroups` is display only. It must hold exactly the
  // flat `nextSteps`, each once, so it is left out of the byte comparison.
  const checkGroups = (snapshot) => {
    for (const entry of snapshot) {
      for (const view of [entry.view, entry.comment.view]) {
        if (!view || !Array.isArray(view.nextSteps)) continue;
        const grouped = view.nextStepGroups.flatMap((g) => g.steps);
        assert.deepEqual([...grouped].sort(), [...view.nextSteps].sort(), entry.id);
      }
    }
  };

  const check = (snapshot) => {
    checkOutcomes(snapshot);
    checkGroups(snapshot);
    const now = fixtureOf(withoutOutcomeField(snapshot));
    for (const [id, sample] of Object.entries(fixture.samples)) {
      assert.deepEqual(now.samples[id], sample, id);
    }
    const changed = Object.keys(fixture.hashes).filter((id) => now.hashes[id] !== fixture.hashes[id]);
    assert.deepEqual(changed, []);
    assert.equal(Object.keys(now.hashes).length, Object.keys(fixture.hashes).length);
  };

  test('with no settings passed (the default)', async () => {
    check(await buildSnapshot(modules));
  });

  test('with the default settings passed explicitly, and with the defaults read from empty storage', async () => {
    check(
      await buildSnapshot(modules, {
        processIssue: { settings: DEFAULT_SETTINGS },
        processComment: { settings: DEFAULT_SETTINGS },
        buildView: { settings: DEFAULT_SETTINGS },
        buildGuidance: { preset: 'energy' },
      })
    );
    const fromStorage = await loadSettings({ kvs: fakeKvs(), logger: quiet() });
    check(
      await buildSnapshot(modules, {
        processIssue: { settings: fromStorage },
        processComment: { settings: fromStorage },
        buildView: { settings: fromStorage },
      })
    );
  });

  test('the energy wording table is the original GUIDANCE', () => {
    assert.deepEqual(GUIDANCE_BY_PRESET.energy, Object.fromEntries(Object.entries(GUIDANCE).map(([k, v]) => [k, { nextSteps: v.nextSteps, reply: v.reply }])));
    assert.equal(presetWording('energy').psrReply, PSR_REPLY);
    assert.equal(psrNeedsFor('energy'), PSR_NEEDS);
    assert.equal(psrNeedsFor(undefined), PSR_NEEDS);
  });
});

// --- Preset wording ---------------------------------------------------------------

const signalsFor = (text) => detectSignals(text);

describe('preset wording', () => {
  const ALL_TEXT = (g) => [...g.nextSteps, g.reply].join('\n');

  test('every preset has guidance for every category', () => {
    for (const preset of PRESET_KEYS) {
      for (const category of Object.keys(GUIDANCE)) {
        const g = GUIDANCE_BY_PRESET[preset][category];
        assert.ok(g.nextSteps.length > 0 && g.reply, `${preset}/${category}`);
      }
    }
  });

  test('no preset puts a phone number or a label in a reply', () => {
    for (const preset of PRESET_KEYS) {
      for (const [category, g] of Object.entries(GUIDANCE_BY_PRESET[preset])) {
        assert.equal(/\d{3,}/.test(ALL_TEXT(g)), false, `${preset}/${category}`);
        assert.equal(/vulnerab|flagged/i.test(g.reply), false, `${preset}/${category}`);
      }
    }
  });

  test('medical: water talks about water, telecoms about the line, finance about the account', () => {
    const signals = [{ category: 'medical', confidence: 'high', evidence: ['on dialysis'] }];
    const energy = buildGuidance(signals, { preset: 'energy' });
    const water = buildGuidance(signals, { preset: 'water' });
    const telecoms = buildGuidance(signals, { preset: 'telecoms' });
    const finance = buildGuidance(signals, { preset: 'finance' });
    assert.match(ALL_TEXT(energy), /supply cannot be disconnected/);
    assert.doesNotMatch(ALL_TEXT(water), /disconnect|power/);
    assert.match(ALL_TEXT(water), /constant water supply/);
    assert.match(water.nextSteps[0], /Priority Services Register/);
    assert.doesNotMatch(ALL_TEXT(telecoms), /Priority Services Register|supply/);
    assert.match(ALL_TEXT(telecoms), /priority fault repair/);
    assert.doesNotMatch(ALL_TEXT(finance), /Priority Services Register|supply/);
    assert.match(ALL_TEXT(finance), /FCA FG21\/1/);
  });

  test('the PSR offer: energy and water only, each in its own words', () => {
    const signals = [{ category: 'medical', confidence: 'high', evidence: ['I am on dialysis'] }];
    const psr = [{ id: 'dialysis', need: 'x', why: 'I am on dialysis' }];
    assert.ok(buildGuidance(signals, { psr, preset: 'energy' }).reply.endsWith(PSR_REPLY));
    const water = buildGuidance(signals, { psr, preset: 'water' }).reply;
    assert.match(water, /bottled water if your supply is interrupted/);
    assert.doesNotMatch(water, /power cuts/);
    for (const preset of ['telecoms', 'finance']) {
      const g = buildGuidance(signals, { psr, preset });
      assert.doesNotMatch(g.reply, /Priority Services Register/, preset);
      assert.equal(g.nextSteps.some((s) => /Priority Services Register/.test(s)), false, preset);
    }
  });

  test('abuse, scams and crisis wording is the same in every preset', () => {
    for (const category of ['abuse', 'scams']) {
      for (const preset of PRESET_KEYS) {
        assert.deepEqual(GUIDANCE_BY_PRESET[preset][category], GUIDANCE_BY_PRESET.energy[category], `${preset}/${category}`);
      }
    }
    const crisis = [{ category: 'medical', confidence: 'high', crisis: true, evidence: ['end it all'] }];
    for (const preset of PRESET_KEYS) assert.ok(buildGuidance(crisis, { preset }).reply.endsWith(CRISIS_REPLY), preset);
  });

  test('an unknown preset gets the energy wording', () => {
    const signals = [{ category: 'financial', confidence: 'high', evidence: ['cannot pay'] }];
    assert.deepEqual(buildGuidance(signals, { preset: 'gas' }), buildGuidance(signals));
  });

  test('the note footer names the regulator, except for energy', () => {
    const signals = signalsFor(TEXT_ESCALATE);
    assert.ok(buildNoteText(signals).endsWith(NOTE_OUTRO));
    assert.equal(buildNoteText(signals, { preset: 'energy' }), buildNoteText(signals));
    assert.match(buildNoteText(signals, { preset: 'water' }), /Ofwat/);
    assert.match(buildNoteText(signals, { preset: 'telecoms' }), /Ofcom General Condition C5/);
    assert.match(buildNoteText(signals, { preset: 'finance' }), /FCA FG21\/1/);
    for (const preset of ['water', 'telecoms', 'finance']) {
      const lines = buildNoteText(signals, { preset }).split('\n');
      assert.equal(lines.at(-2), NOTE_OUTRO);
      assert.equal(lines.at(-1), PRESETS[preset].noteFooter);
    }
  });
});

describe('water PSR needs', () => {
  test('home dialysis is a water need; powered equipment and oxygen are not', () => {
    const signals = [
      { category: 'medical', confidence: 'high', evidence: ['my son is on home dialysis', 'I use an oxygen concentrator', 'he has a stair lift'] },
    ];
    const energy = suggestPsr(signals).map((p) => p.need);
    const water = suggestPsr(signals, { needs: WATER_PSR_NEEDS }).map((p) => p.need);
    assert.ok(energy.includes('Oxygen concentrator'));
    assert.ok(energy.includes('Dialysis, feeding pump and automated medication'));
    assert.deepEqual(water, ['Home dialysis (needs a constant water supply)']);
  });

  test('a feeding pump is not a water need', () => {
    const signals = [{ category: 'medical', confidence: 'high', evidence: ['she has a feeding pump'] }];
    assert.deepEqual(suggestPsr(signals, { needs: WATER_PSR_NEEDS }), []);
  });

  test('shared needs use the water wording', () => {
    const signals = [{ category: 'disability', confidence: 'high', evidence: ['I am registered blind', 'I am deaf'] }];
    assert.deepEqual(
      suggestPsr(signals, { needs: WATER_PSR_NEEDS }).map((p) => p.need),
      ['Blind or visually impaired', 'Deaf or hard of hearing']
    );
  });

  test('cleanPsr shows a suggestion stored under another preset in this preset\'s words', () => {
    const stored = [
      { id: 'blind', need: 'Blind', why: 'registered blind' },
      { id: 'partially-sighted', need: 'Partially sighted', why: 'glaucoma' },
      { id: 'oxygen-use', need: 'Oxygen use', why: 'oxygen' },
      { need: 'Call 0900 now', why: 'spam' },
    ];
    assert.deepEqual(cleanPsr(stored, WATER_PSR_NEEDS), [{ id: 'blind', need: 'Blind or visually impaired', why: 'registered blind' }]);
    // Energy keeps its own entries as before, and maps a water one back.
    assert.deepEqual(cleanPsr(stored).map((p) => p.need), ['Blind', 'Partially sighted', 'Oxygen use']);
    assert.deepEqual(cleanPsr([{ id: 'hearing', need: 'Deaf or hard of hearing', why: 'deaf' }]), [
      { id: 'hearing', need: 'Hearing impairment (including Deaf)', why: 'deaf' },
    ]);
  });

  test('no register for telecoms and finance', () => {
    assert.equal(psrNeedsFor('telecoms'), null);
    assert.equal(psrNeedsFor('finance'), null);
    assert.equal(psrNeedsFor('water'), WATER_PSR_NEEDS);
  });
});

// --- Panel view ---------------------------------------------------------------

const storedProperty = (text = TEXT_MEDICAL, extra = {}) => {
  const signals = signalsFor(text);
  return {
    version: 3,
    flagged: 'true',
    escalated: 'true',
    crisis: 'false',
    categories: signals.map((s) => s.category),
    signals,
    psr: suggestPsr(signals),
    status: 'pending',
    detectedAt: '2026-11-01T09:00:00.000Z',
    ...extra,
  };
};

describe('panel view by preset', () => {
  test('water: PSR in water words; telecoms: no PSR, no note; finance: the FCA note', () => {
    const property = storedProperty();
    const energy = buildView(property);
    assert.ok(energy.psr.length > 0);
    assert.equal('registerNote' in energy, false);

    const water = buildView(property, { settings: settingsWith({ preset: 'water' }) });
    assert.ok(water.psr.every((p) => WATER_PSR_NEEDS.some((n) => n.need === p.need)));
    assert.ok(water.psr.length > 0);
    assert.equal('registerNote' in water, false);

    const telecoms = buildView(property, { settings: settingsWith({ preset: 'telecoms' }) });
    assert.deepEqual(telecoms.psr, []);
    assert.equal(telecoms.psrSummary, '');
    assert.equal('registerNote' in telecoms, false);

    const finance = buildView(property, { settings: settingsWith({ preset: 'finance' }) });
    assert.deepEqual(finance.psr, []);
    assert.equal(finance.registerNote.text, FCA_REGISTER_TEXT);
    assert.match(FCA_REGISTER_TEXT, /record the customer's needs in line with FCA FG21\/1, with their consent or after the appropriate checks/i);
    // FG21/1 para 3.20: consent is not the only basis (PR #43 review, item 6).
    assert.doesNotMatch(FCA_REGISTER_TEXT, /Only record what they agree to/);
    assert.match(FCA_REGISTER_TEXT, /Explain how the information will be used\./);

    const dismissed = buildView({ ...property, status: 'dismissed' }, { settings: settingsWith({ preset: 'finance' }) });
    assert.equal('registerNote' in dismissed, false);
  });

  test('getPanel, decide and check read the settings once per call; check passes them to processIssue', async () => {
    let loads = 0;
    const loadSettings = async () => {
      loads += 1;
      return settingsWith({ preset: 'finance' });
    };
    let property = storedProperty();
    const requestJira = async (path, init = {}) => {
      if (path.endsWith('/properties/caresignal')) {
        if ((init.method || 'GET') === 'PUT') {
          property = JSON.parse(init.body);
          return response(200, {});
        }
        return property ? response(200, { value: property }) : response(404, null);
      }
      if (path.includes('mypermissions')) return response(200, { permissions: { EDIT_ISSUES: { havePermission: true } } });
      if (path.endsWith('?fields=project,created')) return response(200, { fields: { project: { projectTypeKey: 'service_desk' }, created: '2020-01-01T00:00:00Z' } });
      return response(404, null);
    };
    const seen = [];
    const resolvers = createPanelResolvers({
      requestJira,
      appRequestJira: requestJira,
      loadSettings,
      logger: quiet(),
      processIssue: async (id, options) => {
        seen.push(options.settings);
        return { outcome: 'stored', property: storedProperty(), errors: [] };
      },
    });
    const req = (payload = {}) => ({ payload, context: { accountId: 'agent', extension: { issue: { id: '10001' } } } });
    const panel = await resolvers.getPanel(req());
    assert.equal(loads, 1);
    assert.ok(panel.view.registerNote);
    const decided = await resolvers.decide(req({ decision: 'confirm', revision: panel.view.revision }));
    assert.equal(decided.ok, true);
    assert.equal(loads, 2);
    property = null;
    await resolvers.check(req());
    assert.equal(loads, 3);
    assert.equal(seen[0].preset, 'finance');
  });

  test('a settings loader that throws gives the default view', async () => {
    const property = storedProperty();
    const requestJira = async () => response(200, { value: property });
    const logger = quiet();
    const resolvers = createPanelResolvers({
      requestJira,
      appRequestJira: requestJira,
      logger,
      loadSettings: async () => {
        throw new Error('kvs down');
      },
    });
    const result = await resolvers.getPanel({ payload: {}, context: { extension: { issue: { id: '10001' } } } });
    assert.deepEqual(result.view, buildView(property));
    assert.ok(logger.lines.some((l) => /reading settings failed; using defaults/.test(l)));
  });
});

// --- processIssue -----------------------------------------------------------------

const runIssue = async (settings, { text = TEXT_ESCALATE, llm = false } = {}) => {
  const jira = snapshotJira({ summary: 'Help with my account', description: text });
  const result = await processIssue('10001', { requestJira: jira.requestJira, logger: quiet(), now: NOW, llm, settings });
  return { jira, result };
};

describe('processIssue respects each setting', () => {
  test('defaults: raises to High and adds the note', async () => {
    const { jira } = await runIssue(undefined);
    assert.equal(jira.state.priority.name, 'High');
    assert.equal(jira.state.notes.length, 1);
  });

  test('raisePriority off: no editmeta, no priority change; the note is still added', async () => {
    const { jira, result } = await runIssue(settingsWith({ raisePriority: false }));
    assert.equal(jira.state.calls.some((c) => c.includes('editmeta')), false);
    assert.equal(jira.state.calls.some((c) => c === 'PUT /rest/api/3/issue/10001'), false);
    assert.equal(jira.state.priority.name, 'Medium');
    assert.equal(jira.state.notes.length, 1);
    // Not recorded as checked, so turning it on again works on a later run.
    assert.equal(result.property.priorityChecked, false);
  });

  test('targetPriority: raised to the chosen priority, by id', async () => {
    const { jira } = await runIssue(settingsWith({ targetPriority: { id: '1', name: 'Highest' } }));
    assert.equal(jira.state.priority.name, 'Highest');
  });

  test('addNote off: no comment read or posted; the priority is still raised', async () => {
    const { jira, result } = await runIssue(settingsWith({ addNote: false }));
    assert.equal(jira.state.notes.length, 0);
    assert.equal(jira.state.calls.some((c) => c.includes('/comment')), false);
    assert.equal(jira.state.priority.name, 'High');
    assert.equal(result.property.noteCommentId, null);
  });

  test('both actions off: one property write, nothing else', async () => {
    const { jira, result } = await runIssue(settingsWith({ addNote: false, raisePriority: false }));
    assert.equal(result.outcome, 'stored');
    assert.equal(result.property.escalated, 'true');
    assert.deepEqual(
      jira.state.calls.filter((c) => !c.startsWith('GET')),
      ['PUT /rest/api/3/issue/10001/properties/caresignal']
    );
  });

  test('aiCheck off: the LLM is never called, even when the trigger asks for it', async () => {
    let calls = 0;
    const client = { chat: async () => { calls += 1; return { choices: [{ finish_reason: 'stop', message: { content: '{"signals":[]}' } }] }; } };
    const off = await runIssue(settingsWith({ aiCheck: false }), { llm: { client } });
    assert.equal(calls, 0);
    assert.equal(off.result.property.llmStatus, 'off');
    await runIssue(DEFAULT_SETTINGS, { llm: { client } });
    assert.equal(calls, 1);
  });

  test('presets: water stores water PSR needs, telecoms and finance store no psr; notes carry the regulator line', async () => {
    const water = await runIssue(settingsWith({ preset: 'water' }), { text: TEXT_MEDICAL });
    assert.ok(water.result.property.psr.length > 0);
    assert.ok(water.result.property.psr.every((p) => WATER_PSR_NEEDS.some((n) => n.need === p.need)));
    assert.match(water.jira.state.notes[0], /Ofwat/);
    for (const preset of ['telecoms', 'finance']) {
      const run = await runIssue(settingsWith({ preset }), { text: TEXT_MEDICAL });
      assert.equal('psr' in run.result.property, false, preset);
      assert.doesNotMatch(run.jira.state.notes[0], /Priority Services Register/, preset);
      assert.ok(run.jira.state.notes[0].endsWith(PRESETS[preset].noteFooter), preset);
    }
    // Detection is the same for every preset.
    const energy = await runIssue(DEFAULT_SETTINGS, { text: TEXT_MEDICAL });
    assert.deepEqual(water.result.property.signals, energy.result.property.signals);
  });
});

// --- processComment ---------------------------------------------------------------

const runComment = async (settings, { text = TEXT_ESCALATE } = {}) => {
  const jira = snapshotJira({ summary: 'Help with my account', description: 'Please can you check my bill.', comment: text });
  // The ticket itself is checked with the same settings first (with
  // comments off, the default ones, so it still gets its property).
  const issueSettings = settings && settings.monitorComments === false ? undefined : settings;
  await processIssue('10001', { requestJira: jira.requestJira, logger: quiet(), now: NOW, settings: issueSettings });
  jira.state.calls.length = 0;
  const result = await processComment('10001', '30001', {
    requestJira: jira.requestJira,
    logger: quiet(),
    now: NOW,
    clock: CLOCK,
    sleep: async () => {},
    token: 't',
    settings,
  });
  return { jira, result };
};

describe('processComment respects each setting', () => {
  test('defaults: the comment escalates, the priority is raised and a note is added', async () => {
    const { jira, result } = await runComment(undefined);
    assert.equal(result.escalated, true);
    assert.equal(jira.state.priority.name, 'High');
    assert.equal(jira.state.notes.length, 1);
  });

  test('monitorComments off: skipped after one property read, nothing detected or stored', async () => {
    // PR #52 review round 4 (S1): the property is read to see whether an
    // agent marked the ticket as a support need (a crisis comment still
    // re-opens it, see outcome.test.mjs). This ticket is not marked.
    const { jira, result } = await runComment(settingsWith({ monitorComments: false }));
    assert.deepEqual(result, { outcome: 'skipped', reason: 'comments-off', errors: [] });
    assert.deepEqual(jira.state.calls, ['GET /rest/api/3/issue/10001/properties/caresignal']);
  });

  test('addNote off: signals merged, priority raised, no note, and the record needs nothing more', async () => {
    const settings = settingsWith({ addNote: false });
    const { jira, result } = await runComment(settings);
    assert.equal(result.outcome, 'stored');
    assert.equal(jira.state.notes.length, 0);
    assert.equal(jira.state.priority.name, 'High');
    assert.equal(needsActions(jira.state.property, result.record, settings), false);
  });

  test('raisePriority off: no priority change, the note is added', async () => {
    const { jira } = await runComment(settingsWith({ raisePriority: false }));
    assert.equal(jira.state.priority.name, 'Medium');
    assert.equal(jira.state.notes.length, 1);
  });

  test('both actions off: nothing posted or changed, signals still stored', async () => {
    const { jira, result } = await runComment(settingsWith({ raisePriority: false, addNote: false }));
    assert.equal(result.outcome, 'stored');
    assert.ok(jira.state.property.comments.length === 1);
    assert.equal(jira.state.notes.length, 0);
    assert.equal(jira.state.calls.some((c) => c.includes('editmeta')), false);
  });

  test('presets: the comment note carries the regulator line, and finance stores no psr', async () => {
    const finance = await runComment(settingsWith({ preset: 'finance' }), { text: TEXT_MEDICAL });
    assert.ok(finance.jira.state.notes[0].endsWith(PRESETS.finance.noteFooter));
    assert.equal(finance.jira.state.property.psr, undefined);
    const water = await runComment(settingsWith({ preset: 'water' }), { text: TEXT_MEDICAL });
    assert.match(water.jira.state.notes[0], /Home dialysis \(needs a constant water supply\)/);
  });

  test('buildCommentNoteText without a preset is the energy note', () => {
    const property = storedProperty(TEXT_ESCALATE);
    const record = { id: '30001', escalate: true, changed: property.categories };
    assert.equal(buildCommentNoteText(property, record, null, ''), buildCommentNoteText(property, record, null, '', 'energy'));
    assert.ok(buildCommentNoteText(property, record, null, '').endsWith(NOTE_OUTRO));
  });
});

// --- The crisis override (PR #43 review, item 1) ------------------------------

const TEXT_CRISIS = 'I want to end my life. I cannot pay the bill.';
const ALL_OFF = settingsWith({ raisePriority: false, addNote: false });
const CRISIS_PRIORITIES = [
  { id: '1', name: 'Highest' },
  { id: '2', name: 'High' },
  { id: '3', name: 'Medium' },
  { id: '4', name: 'Low' },
];

describe('a crisis overrides the action settings', () => {
  test('crisisTarget: at least High, by name; never the first value just because it is first', () => {
    const name = (target, list = CRISIS_PRIORITIES) => (crisisTarget(target, list) || {}).name;
    assert.equal(name('High'), 'High');
    assert.equal(name({ id: '1', name: 'Highest' }), 'Highest');
    assert.equal(name('Medium'), 'High');
    assert.equal(name({ id: '4', name: 'Low' }), 'High');
    assert.equal(name('Not on this site'), 'High');
    // No "High": "Highest" is the floor.
    const noHigh = [{ id: '1', name: 'Highest' }, { id: '3', name: 'Medium' }, { id: '4', name: 'Low' }];
    assert.equal(name('Low', noHigh), 'Highest');
    assert.equal(name('Highest', noHigh), 'Highest');
    // Neither: the configured target as it is, or nothing.
    const custom = [{ id: '10', name: 'P1' }, { id: '11', name: 'P2' }, { id: '12', name: 'P3' }];
    assert.equal(name('P3', custom), 'P3');
    assert.equal(crisisTarget('High', custom), undefined);
    assert.equal(crisisTarget('High', null), undefined);
  });

  test('actionsFor and priorityOpen', () => {
    assert.deepEqual(actionsFor(ALL_OFF), { raisePriority: false, addNote: false, targetPriority: DEFAULT_SETTINGS.targetPriority, crisis: false });
    assert.deepEqual(actionsFor(ALL_OFF, { crisis: true }), { raisePriority: true, addNote: true, targetPriority: DEFAULT_SETTINGS.targetPriority, crisis: true });
    assert.equal(isCrisisLevel({ name: 'high' }), true);
    assert.equal(isCrisisLevel('Highest'), true);
    assert.equal(isCrisisLevel('Low'), false);
    // Default target: once per ticket, exactly as before.
    assert.equal(priorityOpen({ priorityChecked: true }, { crisis: true, targetPriority: 'High' }), false);
    assert.equal(priorityOpen({ priorityChecked: false }, { crisis: false, targetPriority: 'Low' }), true);
    // A low target was checked for a non-crisis: a crisis checks once more.
    assert.equal(priorityOpen({ priorityChecked: true }, { crisis: true, targetPriority: 'Low' }), true);
    assert.equal(priorityOpen({ priorityChecked: true, crisisPriorityChecked: true }, { crisis: true, targetPriority: 'Low' }), false);
    assert.equal(priorityOpen({ priorityChecked: true }, { crisis: false, targetPriority: 'Low' }), false);
  });

  test('processIssue: both actions off, a crisis still gets the note and High', async () => {
    const { jira, result } = await runIssue(ALL_OFF, { text: TEXT_CRISIS });
    assert.equal(result.property.crisis, 'true');
    assert.equal(jira.state.priority.name, 'High');
    assert.equal(jira.state.notes.length, 1);
    assert.match(jira.state.notes[0], /crisis procedure/);
    assert.equal(result.property.priorityChecked, true);
    assert.equal(result.property.priorityRaised, true);
    assert.ok(result.property.noteCommentId);
    // A non-crisis ticket with the same settings still gets nothing.
    const plain = await runIssue(ALL_OFF);
    assert.equal(plain.jira.state.priority.name, 'Medium');
    assert.equal(plain.jira.state.notes.length, 0);
  });

  test('processIssue: each toggle off on its own, a crisis still gets both', async () => {
    for (const settings of [settingsWith({ raisePriority: false }), settingsWith({ addNote: false })]) {
      const { jira } = await runIssue(settings, { text: TEXT_CRISIS });
      assert.equal(jira.state.priority.name, 'High');
      assert.equal(jira.state.notes.length, 1);
    }
  });

  test('processIssue: a target below High is raised to High for a crisis, but not for other tickets', async () => {
    for (const targetPriority of [{ id: '4', name: 'Low' }, { id: '3', name: 'Medium' }]) {
      const crisis = await runIssue(settingsWith({ targetPriority }), { text: TEXT_CRISIS });
      assert.equal(crisis.jira.state.priority.name, 'High', targetPriority.name);
      assert.equal(crisis.result.property.crisisPriorityChecked, true);
      const plain = await runIssue(settingsWith({ targetPriority }));
      assert.equal(plain.jira.state.priority.name, 'Medium', targetPriority.name);
      assert.equal('crisisPriorityChecked' in plain.result.property, false);
    }
    // A target above High is kept.
    const highest = await runIssue(settingsWith({ targetPriority: { id: '1', name: 'Highest' }, raisePriority: false }), { text: TEXT_CRISIS });
    assert.equal(highest.jira.state.priority.name, 'Highest');
  });

  test('processIssue: with the default settings a crisis is exactly as before', async () => {
    const before = await runIssue(undefined, { text: TEXT_CRISIS });
    const explicit = await runIssue(DEFAULT_SETTINGS, { text: TEXT_CRISIS });
    assert.deepEqual(explicit.jira.state.calls, before.jira.state.calls);
    assert.deepEqual(explicit.result.property, before.result.property);
    assert.equal('crisisPriorityChecked' in before.result.property, false);
    assert.equal(before.jira.state.priority.name, 'High');
  });

  test('processComment: both actions off, a crisis comment still gets the note and High', async () => {
    const { jira, result } = await runComment(ALL_OFF, { text: TEXT_CRISIS });
    assert.equal(result.outcome, 'stored');
    assert.equal(result.escalated, true);
    assert.equal(jira.state.priority.name, 'High');
    assert.equal(jira.state.notes.length, 1);
    assert.match(jira.state.notes[0], /crisis procedure/);
    const record = jira.state.property.comments[0];
    assert.ok(record.noteCommentId);
    assert.equal('claim' in record, false);
    assert.equal(needsActions(jira.state.property, record, ALL_OFF), false);
  });

  test('processComment: a crisis after a non-crisis check with a low target is raised to High', async () => {
    const settings = settingsWith({ targetPriority: { id: '4', name: 'Low' } });
    // The ticket escalates (not a crisis): its one check leaves Medium.
    const jira = snapshotJira({ summary: 'Help with my account', description: TEXT_ESCALATE, comment: TEXT_CRISIS });
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet(), now: NOW, settings });
    assert.equal(jira.state.property.priorityChecked, true);
    assert.equal(jira.state.priority.name, 'Medium');
    const result = await processComment('10001', '30001', {
      requestJira: jira.requestJira, logger: quiet(), now: NOW, clock: CLOCK, sleep: async () => {}, token: 't', settings,
    });
    assert.equal(result.outcome, 'stored');
    assert.equal(jira.state.priority.name, 'High');
    assert.equal(jira.state.property.crisisPriorityChecked, true);
  });

  test('processComment: with the default settings a crisis comment is exactly as before', async () => {
    const before = await runComment(undefined, { text: TEXT_CRISIS });
    const explicit = await runComment(DEFAULT_SETTINGS, { text: TEXT_CRISIS });
    assert.deepEqual(explicit.jira.state.calls, before.jira.state.calls);
    assert.deepEqual(explicit.jira.state.property, before.jira.state.property);
    assert.equal('crisisPriorityChecked' in before.jira.state.property, false);
    assert.equal(before.jira.state.priority.name, 'High');
  });

  test('a non-crisis comment with both actions off stores no claim (PR #43 review, item 11)', async () => {
    const { jira, result } = await runComment(ALL_OFF);
    assert.equal(result.outcome, 'stored');
    const record = jira.state.property.comments[0];
    assert.equal(record.escalate, true);
    assert.equal('claim' in record, false);
    assert.equal('claimAt' in record, false);
    // Only the priority on, and it was already checked: no claim either.
    const priorityOnly = await runComment(settingsWith({ addNote: false }));
    const again = priorityOnly.jira.state.property.comments[0];
    assert.equal('claim' in again, false);
  });

  test('the admin page warns that turning off comments or the AI check misses crises', () => {
    assert.match(FIELD_TEXT.monitorComments.help, /crisis .* will not be detected/);
    assert.match(FIELD_TEXT.aiCheck.help, /some crisis disclosures will not be detected/);
    assert.match(FIELD_TEXT.raisePriority.help, /risk to life is always raised/);
    assert.match(FIELD_TEXT.addNote.help, /risk to life always gets the note/);
    assert.match(FIELD_TEXT.targetPriority.help, /at least High/);
  });
});

// --- Triggers ------------------------------------------------------------------

describe('triggers read the settings once per event', () => {
  test('issue trigger: passes the settings, and aiCheck off turns the LLM off', async () => {
    const calls = [];
    let loads = 0;
    const handler = createHandler({
      processIssue: async (id, options) => {
        calls.push(options);
        return { outcome: 'skipped', errors: [] };
      },
      requestJira: async () => ({}),
      logger: quiet(),
      llm: true,
      loadSettings: async () => {
        loads += 1;
        return settingsWith({ aiCheck: false, preset: 'water' });
      },
    });
    await handler({ issue: { id: '1' } });
    assert.equal(loads, 1);
    assert.equal(calls[0].llm, false);
    assert.equal(calls[0].settings.preset, 'water');
  });

  test('issue trigger: a loader that throws gives the defaults and a log line', async () => {
    const calls = [];
    const logger = quiet();
    const handler = createHandler({
      processIssue: async (id, options) => {
        calls.push(options);
        return { outcome: 'skipped', errors: [] };
      },
      requestJira: async () => ({}),
      logger,
      llm: true,
      loadSettings: async () => {
        throw new Error('kvs down');
      },
    });
    await handler({ issue: { id: '1' } });
    // The safety defaults, but no LLM (PR #43 review, item 4).
    assert.equal(calls[0].settings, FALLBACK_SETTINGS);
    assert.equal(calls[0].settings.raisePriority, true);
    assert.equal(calls[0].settings.addNote, true);
    assert.equal(calls[0].llm, false);
    assert.ok(logger.lines.some((l) => /reading settings failed; using defaults, with the AI check off/.test(l)));
  });

  test('comment trigger: monitorComments off still calls processComment, with the settings (round 4, S1)', async () => {
    let called = 0;
    let seen = null;
    const logger = quiet();
    const handler = createCommentHandler({
      processComment: async (issueId, commentId, options) => {
        called += 1;
        seen = options.settings;
        return { outcome: 'skipped', reason: 'comments-off', errors: [] };
      },
      requestJira: async () => ({}),
      logger,
      llm: false,
      loadSettings: async () => settingsWith({ monitorComments: false }),
    });
    const value = await handler({ issue: { id: '10001' }, comment: { id: '20001', jsdPublic: true } });
    assert.equal(value, undefined);
    // processComment skips it ('comments-off') unless the ticket is marked
    // as a support need and the comment is a crisis.
    assert.equal(called, 1);
    assert.equal(seen.monitorComments, false);
  });

  test('comment trigger: our own events cost no settings read', async () => {
    let loads = 0;
    const handler = createCommentHandler({
      processComment: async () => ({ outcome: 'stored', errors: [] }),
      requestJira: async () => ({}),
      logger: quiet(),
      llm: false,
      loadSettings: async () => {
        loads += 1;
        return DEFAULT_SETTINGS;
      },
    });
    await handler({ issue: { id: '10001' }, comment: { id: '20001' }, selfGenerated: true });
    assert.equal(loads, 0);
  });
});

// --- History --------------------------------------------------------------------

describe('customer history setting', () => {
  test('showHistory off: an empty history and no Jira call', async () => {
    const calls = [];
    const resolver = createHistoryResolver({
      requestJira: async (path) => {
        calls.push(path);
        return response(500, null);
      },
      logger: quiet(),
      loadSettings: async () => settingsWith({ showHistory: false }),
    });
    const result = await resolver({ context: { extension: { issue: { id: '10001' } } } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.history.items, []);
    assert.equal(result.history.off, true);
    assert.deepEqual(calls, []);
  });

  test('a loader that throws counts as OFF, and is logged without values', async () => {
    const calls = [];
    const logger = quiet();
    const resolver = createHistoryResolver({
      requestJira: async (path) => {
        calls.push(path);
        return response(404, null);
      },
      logger,
      loadSettings: async () => {
        throw new Error('down: secret value');
      },
    });
    const result = await resolver({ context: { extension: { issue: { id: '10001' } } } });
    assert.equal(result.history.off, true);
    assert.equal(calls.length, 0);
    assert.deepEqual(logger.lines, ['CareSignal history: reading settings failed; customer history off']);
  });
});

// --- Admin page helpers ---------------------------------------------------------

describe('admin page helpers', () => {
  test('form defaults from the settings, and back', () => {
    const defaults = formDefaults(DEFAULT_SETTINGS, PRIORITY_LIST);
    assert.deepEqual(defaults.preset, { label: 'Energy (UK)', value: 'energy' });
    // The default "High" (no id) is matched to the site's High by name.
    assert.deepEqual(defaults.targetPriority, { label: 'High', value: 'id:2' });
    assert.equal(defaults.aiCheck, true);
    const back = settingsFromForm(defaults, DEFAULT_SETTINGS, PRIORITY_LIST);
    assert.deepEqual(back, { ...DEFAULT_SETTINGS, targetPriority: { id: '2', name: 'High' } });
    assert.equal(validateSettings(back).ok, true);
    const changed = settingsFromForm(
      { ...defaults, preset: { value: 'telecoms' }, targetPriority: { value: 'id:1' }, monitorComments: false },
      DEFAULT_SETTINGS,
      PRIORITY_LIST
    );
    assert.equal(changed.preset, 'telecoms');
    assert.deepEqual(changed.targetPriority, { id: '1', name: 'Highest' });
    assert.equal(changed.monitorComments, false);
  });

  test('priority options when the list could not be loaded', () => {
    assert.deepEqual(priorityOptions(null, { id: '7', name: 'P1' }), [
      { label: 'P1', value: 'id:7' },
      { label: 'High', value: 'name:High' },
    ]);
    const defaults = formDefaults(settingsWith({ targetPriority: { id: '7', name: 'P1' } }), null);
    assert.deepEqual(defaults.targetPriority, { label: 'P1', value: 'id:7' });
    assert.deepEqual(settingsFromForm(defaults, settingsWith({ targetPriority: { id: '7', name: 'P1' } }), null).targetPriority, { id: '7', name: 'P1' });
    assert.deepEqual(settingsFromForm({ targetPriority: { value: 'name:High' } }, DEFAULT_SETTINGS, null).targetPriority, { id: null, name: 'High' });
  });

  test('change log rows, newest first, no priority names', () => {
    const rows = auditRows([
      { at: '2026-11-01T08:00:00.000Z', by: 'a', fields: ['aiCheck'], changes: [{ field: 'aiCheck', from: true, to: false }] },
      { at: '2026-11-01T09:00:00.000Z', by: null, fields: ['preset', 'targetPriority'], changes: [{ field: 'preset', from: 'energy', to: 'water' }, { field: 'targetPriority' }] },
    ]);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].what, 'Industry preset: Energy (UK) → Water (UK); Target priority changed');
    assert.equal(rows[0].by, null);
    assert.equal(rows[1].what, 'AI check: on → off');
    assert.equal(changeText({ field: 'addNote' }), 'Internal note changed');
  });

  test('labels and error text', () => {
    assert.deepEqual(presetSelectOptions().map((o) => o.label), ['Energy (UK)', 'Water (UK)', 'Telecoms (UK)', 'Financial services (UK)']);
    assert.match(settingsErrorText({ code: 'not-admin' }), /Only Jira admins/);
    assert.match(settingsErrorText({ code: 'nope' }), /Something went wrong/);
    assert.deepEqual(settingsOf(undefined), { ...DEFAULT_SETTINGS });
  });
});
