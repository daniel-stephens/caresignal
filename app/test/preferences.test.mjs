// Tests for "My support preferences" (issue #38): the shared model
// (src/shared/preferences.js), the portal and agent resolvers
// (src/resolvers/preferences.js), their wiring (src/resolvers/index.js), the
// manifest entries, and the customer and agent wording
// (src/frontend/preferencesView.js). Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

import {
  KEY_PREFIX,
  LIMITS,
  PREFERENCES_VERSION,
  preferencesKey,
  cleanText,
  fieldsFromForm,
  formDefaults,
  readRecord,
  isEmpty,
  showRegisterOffer,
  CONTACT_OPTIONS,
  FORMAT_OPTIONS,
} from '../src/shared/preferences.js';
import {
  createPortalResolvers,
  createCustomerPreferencesResolver,
  PREFS_ERROR,
} from '../src/resolvers/preferences.js';
import { defineResolvers, definePortalResolvers } from '../src/resolvers/index.js';
import * as copy from '../src/frontend/preferencesView.js';
import { DEFAULT_SETTINGS } from '../src/shared/settings.js';

const CUSTOMER = '712020:3f2a1b4c-9d8e-4f00-a1b2-c3d4e5f60718';
const OTHER = '712020:99999999-9d8e-4f00-a1b2-c3d4e5f60718';
const NOW = new Date('2026-11-01T09:30:00.000Z');
const ISSUE_ID = '10001';

// A fake Forge KVS: a Map with the three calls we use, recording each one.
const fakeStore = (initial = {}) => {
  const data = new Map(Object.entries(initial));
  const calls = [];
  return {
    data,
    calls,
    get: async (key) => {
      calls.push(['get', key]);
      return data.has(key) ? structuredClone(data.get(key)) : undefined;
    },
    set: async (key, value) => {
      calls.push(['set', key]);
      data.set(key, structuredClone(value));
    },
    delete: async (key) => {
      calls.push(['delete', key]);
      data.delete(key);
    },
  };
};

const quietLogger = () => {
  const lines = [];
  return { lines, error: (line) => lines.push(line), warn: (line) => lines.push(line) };
};

const portalRequest = (payload = {}, accountId = CUSTOMER) => ({ payload, context: { accountId } });

const fullForm = (extra = {}) => ({
  ...formDefaults(null),
  contact_email: true,
  contact_letter: true,
  noPhone: true,
  'format_large-print': true,
  'format_easy-read': true,
  'format_other-language': true,
  language: 'Welsh',
  extraTime: true,
  hasHelper: true,
  helperName: 'Sam',
  helperRelationship: 'my son',
  psrInfo: true,
  notes: 'Mornings are best.\nI use a screen reader.',
  ...extra,
});

const savedRecord = (extra = {}) => ({
  version: 1,
  updatedAt: '2026-11-01T09:30:00.000Z',
  contact: ['email', 'letter'],
  noPhone: true,
  formats: ['large-print', 'easy-read', 'other-language'],
  language: 'Welsh',
  extraTime: true,
  helper: { name: 'Sam', relationship: 'my son' },
  psrInfo: true,
  notes: 'Mornings are best.\nI use a screen reader.',
  ...extra,
});

describe('preferencesKey', () => {
  test('one key per accountId', () => {
    assert.equal(preferencesKey(CUSTOMER), `${KEY_PREFIX}${CUSTOMER}`);
    assert.notEqual(preferencesKey(CUSTOMER), preferencesKey(OTHER));
  });

  test('no key for anonymous, missing or unusual accountIds', () => {
    // "unknown": the Forge user privacy guidelines say not to store it (#44).
    for (const bad of [undefined, null, '', 'unidentified', 'unknown', 'a b', 'a"b', 'a/b', 'a'.repeat(129), 42, {}]) {
      assert.equal(preferencesKey(bad), null, String(bad));
    }
  });

  test('every key fits the Forge KVS key rules', () => {
    const key = preferencesKey('a'.repeat(128));
    assert.ok(key.length <= 500);
    assert.match(key, /^(?!\s+$)[a-zA-Z0-9:._\s\-#]+$/);
  });
});

describe('the form model', () => {
  test('a new form starts with nothing ticked and nothing typed', () => {
    const values = formDefaults(null);
    for (const [name, value] of Object.entries(values)) {
      assert.ok(value === false || value === '', `${name} should start empty`);
    }
    // One checkbox per option, plus the single ones.
    for (const option of CONTACT_OPTIONS) assert.equal(values[`contact_${option.value}`], false);
    for (const option of FORMAT_OPTIONS) assert.equal(values[`format_${option.value}`], false);
  });

  test('a saved record fills the form back in exactly', () => {
    const values = formDefaults(savedRecord());
    assert.equal(values.contact_email, true);
    assert.equal(values.contact_phone, false);
    assert.equal(values.noPhone, true);
    assert.equal(values['format_other-language'], true);
    assert.equal(values.format_braille, false);
    assert.equal(values.language, 'Welsh');
    assert.equal(values.hasHelper, true);
    assert.equal(values.helperName, 'Sam');
    assert.equal(values.notes, 'Mornings are best.\nI use a screen reader.');
    // And saving it again gives the same fields.
    const { fields } = fieldsFromForm(values);
    const { version, updatedAt, ...stored } = savedRecord();
    assert.deepEqual(fields, stored);
    assert.equal(version, PREFERENCES_VERSION);
    assert.ok(updatedAt);
  });

  test('only `true` ticks a box, and unknown fields are dropped', () => {
    const { fields } = fieldsFromForm({
      contact_email: 'true',
      contact_text: 1,
      contact_letter: true,
      contact_pigeon: true,
      psrInfo: 'yes',
      isAdmin: true,
      accountId: OTHER,
    });
    assert.deepEqual(fields.contact, ['letter']);
    assert.equal(fields.psrInfo, false);
    assert.equal('isAdmin' in fields, false);
    assert.equal('accountId' in fields, false);
  });

  test('phone and "Please do not phone me" together ask the customer to choose', () => {
    const result = fieldsFromForm({ contact_phone: true, noPhone: true });
    assert.deepEqual(result.error, { code: 'phone-conflict', field: 'noPhone' });
    assert.ok(fieldsFromForm({ noPhone: true }).fields.noPhone);
  });

  test('every free-text field has a length cap', () => {
    // The language and helper text only count with their box ticked.
    const ticks = { 'format_other-language': true, hasHelper: true };
    for (const [field, limit] of Object.entries(LIMITS)) {
      assert.ok(fieldsFromForm({ ...ticks, [field]: 'x'.repeat(limit) }).fields, `${field} at the limit is fine`);
      assert.deepEqual(fieldsFromForm({ ...ticks, [field]: 'x'.repeat(limit + 1) }).error, { code: 'too-long', field, limit });
    }
    assert.equal(LIMITS.notes, 500);
  });

  test('text next to an unticked box is dropped, so it is never checked for length', () => {
    const { fields } = fieldsFromForm({ language: 'x'.repeat(LIMITS.language + 1), helperName: 'y'.repeat(LIMITS.helperName + 1) });
    assert.equal(fields.language, '');
    assert.equal(fields.helper, null);
  });

  test('the cap counts the cleaned text, so spaces around it do not count', () => {
    assert.ok(fieldsFromForm({ notes: `  ${'x'.repeat(500)}  ` }).fields);
  });

  test('free text is cleaned: control characters removed, single lines kept on one line', () => {
    assert.equal(cleanText('Sam\u0000\u0007 Smith'), 'Sam Smith');
    assert.equal(cleanText('my\nson'), 'my son');
    assert.equal(cleanText('line one\r\nline two', { multiline: true }), 'line one\nline two');
    assert.equal(cleanText(42), '');
  });

  test('markup is stored as plain text, never interpreted', () => {
    const { fields } = fieldsFromForm({ notes: '<b>hi</b> <script>alert(1)</script>' });
    assert.equal(fields.notes, '<b>hi</b> <script>alert(1)</script>');
  });

  // The checkbox is the source of truth (review of PR #41, finding 1).
  describe('the checkbox is the source of truth', () => {
    test('language: kept with "Use another language with me" ticked', () => {
      const { fields } = fieldsFromForm({ 'format_other-language': true, language: 'Polish' });
      assert.deepEqual(fields.formats, ['other-language']);
      assert.equal(fields.language, 'Polish');
    });

    test('language: typing it does not tick the box, and unticked it is dropped', () => {
      const { fields } = fieldsFromForm({ 'format_other-language': false, language: 'Polish' });
      assert.deepEqual(fields.formats, []);
      assert.equal(fields.language, '');
      assert.equal(isEmpty(fields), true);
    });

    test('language: ticking alone is fine, with no language typed', () => {
      const { fields } = fieldsFromForm({ 'format_other-language': true });
      assert.deepEqual(fields.formats, ['other-language']);
      assert.equal(fields.language, '');
    });

    test('helper: kept with "Someone helps me manage my account" ticked', () => {
      assert.deepEqual(fieldsFromForm({ hasHelper: true, helperName: 'Jo', helperRelationship: 'my sister' }).fields.helper, {
        name: 'Jo',
        relationship: 'my sister',
      });
      assert.deepEqual(fieldsFromForm({ hasHelper: true }).fields.helper, { name: '', relationship: '' });
    });

    test('helper: typing a name or relationship does not tick the box, and unticked it is dropped', () => {
      assert.equal(fieldsFromForm({ helperName: 'Jo' }).fields.helper, null);
      assert.equal(fieldsFromForm({ helperRelationship: 'my sister' }).fields.helper, null);
      assert.equal(fieldsFromForm({ hasHelper: false, helperName: 'Jo', helperRelationship: 'my sister' }).fields.helper, null);
      assert.equal(fieldsFromForm({}).fields.helper, null);
    });

    test('Change: unticking on a saved record withdraws the helper and the language', () => {
      // The form opens with what was saved, then the customer unticks both.
      const values = { ...formDefaults(savedRecord()), hasHelper: false, 'format_other-language': false };
      assert.equal(values.helperName, 'Sam');
      assert.equal(values.language, 'Welsh');
      const { fields } = fieldsFromForm(values);
      assert.equal(fields.helper, null);
      assert.equal(fields.language, '');
      assert.deepEqual(fields.formats, ['large-print', 'easy-read']);
      // Nothing of the helper or the language survives in what is stored.
      assert.doesNotMatch(JSON.stringify(fields), /Sam|my son|Welsh/);
    });

    test('Change: the resolver stores the untick, dropping the third party\'s details', async () => {
      const store = fakeStore({ [preferencesKey(CUSTOMER)]: savedRecord() });
      const { saveMyPreferences } = createPortalResolvers({ kvs: store, now: () => NOW, logger: quietLogger() });
      const values = { ...formDefaults(savedRecord()), hasHelper: false, 'format_other-language': false };
      const result = await saveMyPreferences(portalRequest({ preferences: values }));
      assert.equal(result.ok, true);
      const stored = store.data.get(preferencesKey(CUSTOMER));
      assert.equal(stored.helper, null);
      assert.equal(stored.language, '');
      assert.doesNotMatch(JSON.stringify(stored), /Sam|my son|Welsh/);
    });
  });

  test('the register offer follows the industry preset (issue #37)', () => {
    assert.equal(showRegisterOffer({ preset: 'energy' }), true);
    assert.equal(showRegisterOffer({ preset: 'water' }), true);
    assert.equal(showRegisterOffer({ preset: 'telecoms' }), false);
    assert.equal(showRegisterOffer({ preset: 'finance' }), false);
    assert.equal(showRegisterOffer(DEFAULT_SETTINGS), true);
    // Settings that are missing or not understood: show the offer.
    for (const unknown of [undefined, null, {}, 'energy', { preset: 'gas' }, { preset: 'toString' }]) {
      assert.equal(showRegisterOffer(unknown), true, JSON.stringify(unknown));
    }
    assert.equal(fieldsFromForm({ psrInfo: true }).fields.psrInfo, true);
    // When the offer is off, a stray tick is never kept.
    assert.equal(fieldsFromForm({ psrInfo: true }, { registerOffer: false }).fields.psrInfo, false);
  });

  test('a form with nothing chosen is empty', () => {
    assert.equal(isEmpty(fieldsFromForm(formDefaults(null)).fields), true);
    assert.equal(isEmpty(fieldsFromForm({ notes: '   ' }).fields), true);
    assert.equal(isEmpty(fieldsFromForm({ extraTime: true }).fields), false);
  });

  test('a bad payload is refused', () => {
    for (const bad of [null, undefined, 'x', [], 42]) {
      assert.deepEqual(fieldsFromForm(bad).error, { code: 'bad-input' });
    }
  });

  test('readRecord drops anything unexpected and caps old text', () => {
    const record = readRecord({
      contact: ['email', 'pigeon', 'email'],
      formats: 'braille',
      notes: 'y'.repeat(900),
      helper: 'Sam',
      extraTime: 'true',
      updatedAt: 'not a date',
    });
    assert.deepEqual(record.contact, ['email']);
    assert.deepEqual(record.formats, []);
    assert.equal(record.notes.length, LIMITS.notes);
    assert.equal(record.helper, null);
    assert.equal(record.extraTime, false);
    assert.equal(record.updatedAt, null);
    assert.equal(readRecord(null), null);
    assert.equal(readRecord({}), null);
    assert.equal(readRecord([]), null);
  });
});

describe('portal resolvers: a customer only ever reaches their own record', () => {
  const setup = (initial) => {
    const store = fakeStore(initial);
    const logger = quietLogger();
    const resolvers = createPortalResolvers({ kvs: store, now: () => NOW, logger });
    return { store, logger, ...resolvers };
  };

  test('getMyPreferences reads the record of the accountId in the Forge context', async () => {
    const { store, getMyPreferences } = setup({
      [preferencesKey(CUSTOMER)]: savedRecord(),
      [preferencesKey(OTHER)]: savedRecord({ notes: 'someone else' }),
    });
    const result = await getMyPreferences(portalRequest());
    assert.equal(result.ok, true);
    assert.equal(result.preferences.notes, 'Mornings are best.\nI use a screen reader.');
    assert.deepEqual(store.calls, [['get', preferencesKey(CUSTOMER)]]);
  });

  test('an accountId in the payload is ignored when reading', async () => {
    const { store, getMyPreferences } = setup({ [preferencesKey(OTHER)]: savedRecord({ notes: 'someone else' }) });
    const result = await getMyPreferences(portalRequest({ accountId: OTHER }));
    assert.deepEqual(result, { ok: true, preferences: null, registerOffer: true });
    assert.deepEqual(store.calls, [['get', preferencesKey(CUSTOMER)]]);
  });

  test('an accountId in the payload is ignored when saving', async () => {
    const { store, saveMyPreferences } = setup();
    const result = await saveMyPreferences(
      portalRequest({ accountId: OTHER, preferences: { contact_email: true, accountId: OTHER } })
    );
    assert.equal(result.ok, true);
    assert.deepEqual([...store.data.keys()], [preferencesKey(CUSTOMER)]);
  });

  test('an accountId in the payload is ignored when removing', async () => {
    const { store, removeMyPreferences } = setup({
      [preferencesKey(CUSTOMER)]: savedRecord(),
      [preferencesKey(OTHER)]: savedRecord(),
    });
    await removeMyPreferences(portalRequest({ accountId: OTHER }));
    assert.deepEqual([...store.data.keys()], [preferencesKey(OTHER)]);
  });

  test('anonymous visitors and missing contexts cannot read or write anything', async () => {
    const { store, getMyPreferences, saveMyPreferences, removeMyPreferences } = setup();
    for (const req of [portalRequest({}, 'unidentified'), { payload: {}, context: {} }, {}, undefined]) {
      assert.deepEqual(await getMyPreferences(req), { ok: false, error: { code: PREFS_ERROR.NOT_SIGNED_IN } });
      assert.equal((await saveMyPreferences({ ...req, payload: { preferences: { contact_email: true } } })).ok, false);
      assert.equal((await removeMyPreferences(req)).ok, false);
    }
    assert.deepEqual(store.calls, []);
  });

  test('saving stores the version, updatedAt and the cleaned fields', async () => {
    const { store, saveMyPreferences } = setup();
    const result = await saveMyPreferences(portalRequest({ preferences: fullForm() }));
    assert.equal(result.ok, true);
    const stored = store.data.get(preferencesKey(CUSTOMER));
    assert.equal(stored.version, PREFERENCES_VERSION);
    assert.equal(stored.updatedAt, NOW.toISOString());
    assert.deepEqual(stored.contact, ['email', 'letter']);
    assert.deepEqual(stored.formats, ['large-print', 'easy-read', 'other-language']);
    assert.deepEqual(stored.helper, { name: 'Sam', relationship: 'my son' });
    assert.deepEqual(result.preferences, readRecord(stored));
  });

  test('a validation error stores nothing', async () => {
    const { store, saveMyPreferences } = setup();
    const tooLong = await saveMyPreferences(portalRequest({ preferences: { notes: 'x'.repeat(501) } }));
    assert.deepEqual(tooLong, { ok: false, error: { code: 'too-long', field: 'notes', limit: 500 } });
    const conflict = await saveMyPreferences(portalRequest({ preferences: { contact_phone: true, noPhone: true } }));
    assert.equal(conflict.error.code, 'phone-conflict');
    const missing = await saveMyPreferences(portalRequest({}));
    assert.equal(missing.error.code, 'bad-input');
    assert.equal(store.calls.filter(([op]) => op === 'set').length, 0);
  });

  test('saving an empty form removes the old record instead of storing an empty one', async () => {
    const { store, saveMyPreferences } = setup({ [preferencesKey(CUSTOMER)]: savedRecord() });
    const result = await saveMyPreferences(portalRequest({ preferences: formDefaults(null) }));
    assert.deepEqual(result, { ok: true, preferences: null, cleared: true, registerOffer: true });
    assert.equal(store.data.has(preferencesKey(CUSTOMER)), false);
    assert.equal(store.calls.filter(([op]) => op === 'set').length, 0);
  });

  test('removing deletes the whole record, leaving nothing behind', async () => {
    const { store, removeMyPreferences, getMyPreferences } = setup({ [preferencesKey(CUSTOMER)]: savedRecord() });
    assert.deepEqual(await removeMyPreferences(portalRequest()), { ok: true, preferences: null });
    assert.equal(store.data.size, 0);
    assert.deepEqual(await getMyPreferences(portalRequest()), { ok: true, preferences: null, registerOffer: true });
  });

  test('removing when nothing is saved is fine', async () => {
    const { removeMyPreferences } = setup();
    assert.deepEqual(await removeMyPreferences(portalRequest()), { ok: true, preferences: null });
  });

  test('a storage failure says "try again" and logs nothing the customer wrote', async () => {
    const store = fakeStore();
    store.set = async () => {
      throw Object.assign(new Error('could not store Mornings are best'), { name: 'StorageError' });
    };
    const logger = quietLogger();
    const { saveMyPreferences } = createPortalResolvers({ kvs: store, logger });
    const result = await saveMyPreferences(portalRequest({ preferences: fullForm() }));
    assert.deepEqual(result, { ok: false, error: { code: PREFS_ERROR.TRY_AGAIN } });
    assert.equal(logger.lines.length, 1);
    const line = logger.lines[0];
    for (const secret of ['Mornings', 'Sam', 'Welsh', 'screen reader', CUSTOMER]) assert.equal(line.includes(secret), false, secret);
  });

  test('needs kvs', () => {
    assert.throws(() => createPortalResolvers({}), TypeError);
  });
});

describe('portal resolvers: the register offer follows the admin preset (issue #37)', () => {
  const setup = (loadSettings, initial) => {
    const store = fakeStore(initial);
    const logger = quietLogger();
    return { store, logger, ...createPortalResolvers({ kvs: store, loadSettings, now: () => NOW, logger }) };
  };
  const ticked = { psrInfo: true, extraTime: true };

  for (const [preset, offer] of [['energy', true], ['water', true], ['telecoms', false], ['finance', false]]) {
    test(`${preset}: registerOffer is ${offer}, and a save keeps psrInfo only when offered`, async () => {
      let loads = 0;
      const { store, getMyPreferences, saveMyPreferences } = setup(async () => {
        loads += 1;
        return { ...DEFAULT_SETTINGS, preset };
      });
      assert.equal((await getMyPreferences(portalRequest())).registerOffer, offer);
      const saved = await saveMyPreferences(portalRequest({ preferences: ticked }));
      assert.equal(saved.ok, true);
      assert.equal(saved.registerOffer, offer);
      assert.equal(store.data.get(preferencesKey(CUSTOMER)).psrInfo, offer);
      // Once per call, never cached between calls.
      assert.equal(loads, 2);
    });
  }

  test('settings that fail to load show the offer, and log no values', async () => {
    const { logger, getMyPreferences, saveMyPreferences } = setup(async () => {
      throw Object.assign(new Error('kvs down for Mornings are best'), { name: 'KvsError' });
    });
    const read = await getMyPreferences(portalRequest());
    assert.equal(read.ok, true);
    assert.equal(read.registerOffer, true);
    const saved = await saveMyPreferences(portalRequest({ preferences: ticked }));
    assert.equal(saved.preferences.psrInfo, true);
    assert.equal(logger.lines.length, 2);
    assert.doesNotMatch(logger.lines.join(' '), /Mornings/);
  });

  test('the wired portal function reads the stored preset', async () => {
    const store = fakeStore({ 'caresignal-settings': { ...DEFAULT_SETTINGS, preset: 'finance', revision: 1 } });
    const defs = {};
    definePortalResolvers({ define: (name, fn) => (defs[name] = fn) }, { kvs: store, logger: quietLogger() });
    assert.equal((await defs.getMyPreferences(portalRequest())).registerOffer, false);
  });

  test('the customer summary leaves out the register when it is not offered', () => {
    const titles = (options) => copy.customerSummary(savedRecord(), 'en-GB', options).groups.map((g) => g.key);
    assert.ok(titles().includes('psr'));
    assert.ok(titles({ registerOffer: true }).includes('psr'));
    assert.ok(!titles({ registerOffer: false }).includes('psr'));
  });
});

describe('agent side: getCustomerPreferences', () => {
  const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const agentRequest = (payload = {}) => ({ payload, context: { accountId: 'agent-1', extension: { issue: { id: ISSUE_ID } } } });
  const fakeJira = (reporter = { accountId: CUSTOMER, accountType: 'customer' }, status = 200) => {
    const calls = [];
    const requestJira = async (path, init) => {
      calls.push({ path, init });
      return response(status, { id: ISSUE_ID, fields: { reporter } });
    };
    return { calls, requestJira };
  };

  test("reads the reporter (as the agent) and returns the reporter's own record", async () => {
    const store = fakeStore({ [preferencesKey(CUSTOMER)]: savedRecord(), [preferencesKey('agent-1')]: savedRecord({ notes: 'agent' }) });
    const jira = fakeJira();
    const resolve = createCustomerPreferencesResolver({ requestJira: jira.requestJira, kvs: store });
    const result = await resolve(agentRequest());
    assert.equal(result.ok, true);
    assert.equal(result.preferences.notes, 'Mornings are best.\nI use a screen reader.');
    assert.deepEqual(jira.calls.map((c) => c.path), [`/rest/api/3/issue/${ISSUE_ID}?fields=reporter`]);
    assert.deepEqual(store.calls, [['get', preferencesKey(CUSTOMER)]]);
  });

  test('a reporter who is not a portal customer (for example an agent) gives nothing', async () => {
    const store = fakeStore({ [preferencesKey(CUSTOMER)]: savedRecord() });
    for (const accountType of ['atlassian', 'app', undefined]) {
      const resolve = createCustomerPreferencesResolver({
        requestJira: fakeJira({ accountId: CUSTOMER, accountType }).requestJira,
        kvs: store,
      });
      assert.deepEqual(await resolve(agentRequest()), { ok: true, preferences: null }, String(accountType));
    }
    assert.deepEqual(store.calls, []);
  });

  test('agents can only read: no set or delete, and the payload is ignored', async () => {
    const store = fakeStore({ [preferencesKey(OTHER)]: savedRecord() });
    const resolve = createCustomerPreferencesResolver({ requestJira: fakeJira().requestJira, kvs: store });
    const result = await resolve(agentRequest({ accountId: OTHER, preferences: { contact_email: true } }));
    assert.deepEqual(result, { ok: true, preferences: null });
    assert.deepEqual(store.calls.map(([op]) => op), ['get']);
  });

  test('nothing when the agent cannot see the ticket, there is no reporter, or no issue', async () => {
    const store = fakeStore({ [preferencesKey(CUSTOMER)]: savedRecord() });
    const hidden = createCustomerPreferencesResolver({ requestJira: fakeJira(undefined, 404).requestJira, kvs: store });
    assert.deepEqual(await hidden(agentRequest()), { ok: true, preferences: null });
    const noReporter = createCustomerPreferencesResolver({ requestJira: fakeJira(null).requestJira, kvs: store });
    assert.deepEqual(await noReporter(agentRequest()), { ok: true, preferences: null });
    const noIssue = createCustomerPreferencesResolver({ requestJira: fakeJira().requestJira, kvs: store });
    assert.deepEqual(await noIssue({ context: {} }), { ok: true, preferences: null });
    assert.deepEqual(store.calls, []);
  });

  test('a failure gives nothing, and the consent error reaches Forge', async () => {
    const store = fakeStore();
    store.get = async () => {
      throw new Error('boom');
    };
    const logger = quietLogger();
    const failing = createCustomerPreferencesResolver({ requestJira: fakeJira().requestJira, kvs: store, logger });
    assert.deepEqual(await failing(agentRequest()), { ok: true, preferences: null });
    assert.equal(logger.lines.length, 1);

    const consent = Object.assign(new Error('allow access'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    const needsConsent = createCustomerPreferencesResolver({
      requestJira: async () => {
        throw consent;
      },
      kvs: fakeStore(),
    });
    await assert.rejects(() => needsConsent(agentRequest()), consent);
  });
});

describe('wiring and manifest', () => {
  const fakeResolver = () => {
    const defs = {};
    return { defs, define: (name, fn) => (defs[name] = fn), getDefinitions: () => defs };
  };

  test('the portal function defines only the three customer resolvers', () => {
    const resolver = fakeResolver();
    definePortalResolvers(resolver, { kvs: fakeStore() });
    assert.deepEqual(Object.keys(resolver.defs).sort(), ['getMyPreferences', 'removeMyPreferences', 'saveMyPreferences']);
  });

  test('the agent function gets getCustomerPreferences and none of the customer writes', () => {
    const resolver = fakeResolver();
    defineResolvers(resolver, { requestJira: async () => ({}), appRequestJira: async () => ({}), kvs: fakeStore() });
    assert.ok(resolver.defs.getCustomerPreferences);
    assert.equal(resolver.defs.saveMyPreferences, undefined);
    assert.equal(resolver.defs.removeMyPreferences, undefined);
  });

  test('the wired portal resolvers use the store they are given', async () => {
    const resolver = fakeResolver();
    const store = fakeStore();
    definePortalResolvers(resolver, { kvs: store, now: () => NOW });
    await resolver.defs.saveMyPreferences(portalRequest({ preferences: { extraTime: true } }));
    assert.equal(store.data.get(preferencesKey(CUSTOMER)).updatedAt, NOW.toISOString());
  });

  const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  const portalModules = [
    ...manifest.modules['jiraServiceManagement:portalProfilePanel'],
    ...manifest.modules['jiraServiceManagement:portalRequestDetailPanel'],
  ];

  test('both portal modules are UI Kit, on the portal function, open to customers only', () => {
    assert.equal(portalModules.length, 2);
    for (const mod of portalModules) {
      assert.equal(mod.render, 'native');
      assert.deepEqual(mod.resolver, { function: 'portal-resolver' });
      assert.deepEqual(mod.unlicensedAccess, ['customer']);
    }
    assert.equal(manifest.modules['jiraServiceManagement:portalProfilePanel'][0].title, 'My support preferences');
    const fn = manifest.modules.function.find((f) => f.key === 'portal-resolver');
    assert.equal(fn.handler, 'index.portalHandler');
  });

  test('no agent module is opened to portal customers', () => {
    for (const [type, list] of Object.entries(manifest.modules)) {
      if (type.startsWith('jiraServiceManagement:portal')) continue;
      for (const mod of list) assert.equal(mod.unlicensedAccess, undefined, `${type} ${mod.key}`);
    }
  });

  test('storage:app is the only new scope, and there is no egress or remote', () => {
    assert.ok(manifest.permissions.scopes.includes('storage:app'));
    assert.equal(manifest.permissions.external, undefined);
    assert.equal(manifest.remotes, undefined);
  });
});

// ---------------------------------------------------------------------------
// Wording

// Every string the module exports, plus the option labels: all the copy.
const allCopy = () => {
  const strings = [];
  const collect = (value) => {
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
  };
  for (const value of Object.values(copy)) collect(value);
  for (const option of [...CONTACT_OPTIONS, ...FORMAT_OPTIONS]) strings.push(option.form, option.customer, option.agent);
  strings.push(copy.tooLongText(500));
  strings.push(...copy.customerSummary(savedRecord()).groups.flatMap((g) => [g.title, ...g.lines]));
  strings.push(copy.customerSummary(savedRecord()).savedLine);
  const agent = copy.agentPreferencesDisplay({ ok: true, preferences: savedRecord() });
  strings.push(agent.sharedLine, ...agent.items.flatMap((i) => [i.label, i.text]));
  for (const code of ['phone-conflict', 'too-long', 'not-signed-in', 'try-again']) {
    const shown = copy.saveErrorFor({ ok: false, error: { code, field: 'notes' } });
    strings.push(shown.text, shown.title || '');
    if (shown.summary) strings.push(shown.summary.title, shown.summary.text);
  }
  for (const had of [true, false]) {
    const notice = copy.clearedNoticeFor(had);
    strings.push(notice.title, notice.text);
  }
  return strings.filter(Boolean);
};

describe('wording', () => {
  test('never uses labelling words', () => {
    const banned = /\b(flag|flagged|flags|vulnerab\w*|detect\w*|risk\w*|at-risk|signal\w*|case)\b/i;
    for (const text of allCopy()) assert.doesNotMatch(text, banned, text);
  });

  // The agent copy's possessives ("Customer's own") are not contractions, so
  // the whole copy is checked.
  test('no contractions in the copy (GOV.UK style)', () => {
    const contraction = /\b\w+n['\u2019]t\b|\b(I|you|we|they|it|that|there)['\u2019](d|ll|m|re|ve|s)\b/i;
    const texts = allCopy();
    assert.ok(texts.length > 40);
    for (const text of texts) assert.doesNotMatch(text, contraction, text);
  });

  test('every checkbox label makes sense on its own (no fieldset in UI Kit)', () => {
    for (const option of CONTACT_OPTIONS) assert.match(option.form, /^Contact me by /);
    for (const option of FORMAT_OPTIONS) assert.match(option.form, /^(Send me things|Use another language)/);
  });

  test('honest about who can see it', () => {
    assert.equal(copy.PRIVATE_TEXT, 'Only the people who answer your requests can see this.');
    for (const text of allCopy()) assert.doesNotMatch(text, /only our support team/i, text);
  });

  test('no emojis', () => {
    for (const text of allCopy()) assert.doesNotMatch(text, /\p{Extended_Pictographic}/u, text);
  });

  test('says why we ask, and that it is optional and changeable', () => {
    assert.match(copy.CONTACT_WHY, /^So we can contact you in the way that works for you\./);
    for (const why of [copy.CONTACT_WHY, copy.FORMAT_WHY, copy.TIME_WHY, copy.HELPER_WHY]) assert.match(why, /^So /);
    assert.match(copy.INTRO_TEXT.join(' '), /optional/);
    assert.match(copy.INTRO_TEXT.join(' '), /change it or remove it at any time/);
    assert.match(copy.HELPER_PERMISSION_TEXT, /permission/);
    assert.equal(
      copy.NOTES_HELP,
      'Only tell us what you are happy to share. Only the people who answer your requests can see this. Up to 500 characters.'
    );
    assert.equal(copy.HELPER_CONSENT_TEXT, 'Only add someone if they are happy for you to tell us about them.');
    assert.match(copy.LANGUAGE_HELP, /only keep this if you tick "Use another language with me"/);
    assert.match(copy.HELPER_KEEP_TEXT, /only keep their details if you tick "Someone helps me manage my account"/);
    assert.equal(copy.FORM_DESCRIPTION, 'Everything is optional. Skip anything that does not apply to you.');
    assert.equal('FORM_TITLE' in copy, false);
  });

  test('short sentences: none of the customer copy has a sentence over 25 words', () => {
    const customer = [
      ...copy.INTRO_TEXT,
      copy.PRIVATE_TEXT,
      copy.FORM_DESCRIPTION,
      copy.CONTACT_WHY,
      copy.FORMAT_WHY,
      copy.TIME_WHY,
      copy.HELPER_WHY,
      copy.HELPER_PERMISSION_TEXT,
      copy.HELPER_CONSENT_TEXT,
      copy.HELPER_KEEP_TEXT,
      copy.LANGUAGE_HELP,
      copy.PSR_WHY,
      copy.NOTES_HELP,
      copy.SAVED_TEXT,
      copy.CONFIRM_TEXT,
      copy.REMOVED_TEXT,
      copy.CLEARED_TEXT,
      copy.CLEARED_HAD_TEXT,
      copy.PHONE_CONFLICT_SUMMARY,
      copy.TOO_LONG_SUMMARY,
      copy.LOAD_ERROR_TEXT,
      copy.SAVE_ERROR_TEXT,
      copy.REMOVE_ERROR_TEXT,
      copy.NUDGE_TEXT,
    ];
    for (const text of customer) {
      for (const sentence of text.split(/[.?!]\s+/)) {
        assert.ok(sentence.split(/\s+/).length <= 25, sentence);
      }
    }
  });

  test('the request panel wording', () => {
    assert.equal(copy.NUDGE_TEXT, 'You can tell us how you would like us to support you.');
    assert.equal(copy.NUDGE_LINK, 'Tell us your support preferences');
    assert.equal(copy.NUDGE_SAVED_TEXT, 'Your support preferences are saved.');
    assert.equal(copy.NUDGE_SAVED_LINK, 'Change them');
    assert.equal(copy.PROFILE_PATH, '/servicedesk/customer/user/profile');
  });

  test('the remove step asks inline, with a clear way out', () => {
    assert.equal(copy.CONFIRM_TITLE, 'Remove your preferences?');
    assert.equal(copy.CONFIRM_YES, 'Yes, remove them');
    assert.equal(copy.CONFIRM_NO, 'Keep them');
    assert.match(copy.CONFIRM_TEXT, /deletes everything/);
  });

  test('form errors point at the right field, with a summary above the buttons', () => {
    assert.deepEqual(copy.saveErrorFor({ ok: false, error: { code: 'phone-conflict', field: 'noPhone' } }), {
      field: 'noPhone',
      text: 'You ticked "Contact me by phone call" and "Please do not phone me". Please untick one of them.',
      summary: {
        title: 'Please check one answer',
        text: 'You ticked "Contact me by phone call" and "Please do not phone me". Untick one of them, then save again.',
      },
    });
    assert.deepEqual(copy.saveErrorFor({ ok: false, error: { code: 'too-long', field: 'helperName', limit: 80 } }), {
      field: 'helperName',
      text: 'Please keep this to 80 characters or fewer.',
      summary: { title: 'Please check one answer', text: 'One of your answers is too long. Shorten it, then save again.' },
    });
    assert.equal(copy.saveErrorFor({ ok: false, error: { code: 'try-again' } }).field, null);
    assert.equal(copy.saveErrorFor(undefined).text, copy.SAVE_ERROR_TEXT);
  });

  test('an empty save says whether it deleted something', () => {
    assert.deepEqual(copy.clearedNoticeFor(true), {
      appearance: 'information',
      title: 'Your preferences have been removed',
      text: 'You unticked everything, so we deleted what you told us before. You can add your preferences again at any time.',
    });
    assert.deepEqual(copy.clearedNoticeFor(false), {
      appearance: 'information',
      title: 'Nothing saved',
      text: 'You did not choose anything. That is fine. You can come back at any time.',
    });
    assert.equal(copy.REMOVED_TEXT, 'We have deleted what you told us on this page. You can add your preferences again whenever you like.');
  });

  test('form copy snapshot', () => {
    assert.deepEqual(
      CONTACT_OPTIONS.map((o) => o.form),
      ['Contact me by email', 'Contact me by text message', 'Contact me by phone call', 'Contact me by letter']
    );
    assert.deepEqual(
      FORMAT_OPTIONS.map((o) => o.form),
      [
        'Send me things in large print',
        'Send me things in braille',
        'Send me things as audio',
        'Send me things in easy read',
        'Use another language with me',
      ]
    );
    assert.equal(copy.NO_PHONE_LABEL, 'Please do not phone me');
    assert.equal(copy.PSR_LABEL, 'I would like to hear about the Priority Services Register');
    assert.equal(
      copy.PSR_WHY,
      'Energy and water companies keep a free list of people who may need extra help, for example during a power cut. It is called the Priority Services Register.'
    );
    assert.equal(copy.NOTES_LABEL, 'Anything else you would like us to know');
  });

  test('customer summary snapshot', () => {
    assert.deepEqual(copy.customerSummary(savedRecord(), 'en-GB'), {
      savedLine: 'Saved on 1 November 2026. Only the people who answer your requests can see this.',
      groups: [
        { key: 'contact', title: 'How to contact me', lines: ['Email, Letter', 'Please do not phone me'] },
        { key: 'formats', title: 'Formats that help me', lines: ['Large print, Easy read, Another language: Welsh'] },
        {
          key: 'time',
          title: 'Time to talk things through',
          lines: ['I may need extra time, or for things to be explained more than once'],
        },
        { key: 'helper', title: 'Someone who helps me', lines: ['Sam (my son)'] },
        { key: 'psr', title: 'Free extra support', lines: ['I would like to hear about the Priority Services Register'] },
        { key: 'notes', title: 'Anything else', lines: ['Mornings are best.\nI use a screen reader.'] },
      ],
    });
  });

  test('customer summary leaves out what was not chosen', () => {
    const summary = copy.customerSummary({ extraTime: true, helper: { name: '', relationship: '' } }, 'en-GB');
    assert.deepEqual(
      summary.groups.map((g) => g.lines[0]),
      ['I may need extra time, or for things to be explained more than once', 'Someone helps me manage my account']
    );
    assert.equal(summary.savedLine, 'Only the people who answer your requests can see this.');
    assert.equal(copy.customerSummary(null), null);
  });

  test('agent section snapshot', () => {
    assert.deepEqual(copy.agentPreferencesDisplay({ ok: true, preferences: savedRecord() }, 'en-GB'), {
      sharedLine: 'Shared by the customer on 1 November 2026.',
      items: [
        { key: 'contact', label: 'Contact by', text: 'Email, Letter' },
        { key: 'no-phone', label: 'Do not phone', text: 'The customer asked us not to phone them.' },
        { key: 'formats', label: 'Formats', text: 'Large print, Easy read, Another language (Welsh)' },
        { key: 'time', label: 'Time', text: 'May need extra time, or for things to be explained more than once.' },
        {
          key: 'helper',
          label: 'Someone helps them manage their account',
          text: "Sam (my son). Check you have the customer's permission before you discuss the account with them.",
        },
        { key: 'psr', label: 'Priority Services Register', text: 'Would like to hear about it.' },
        { key: 'notes', label: 'In their own words', text: 'Mornings are best.\nI use a screen reader.', quote: true },
      ],
    });
    assert.equal(copy.AGENT_TITLE, "Customer's own support preferences");
  });

  test('agent section is hidden when nothing is saved or the call failed', () => {
    assert.equal(copy.agentPreferencesDisplay({ ok: true, preferences: null }), null);
    assert.equal(copy.agentPreferencesDisplay({ ok: false }), null);
    assert.equal(copy.agentPreferencesDisplay(undefined), null);
  });
});
