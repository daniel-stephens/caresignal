// Tests for the settings page tabs (issue #71): the tab list, and which tab
// the page opens on (defaultSettingsTab in src/frontend/settingsView.js).
// Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SETTINGS_TABS, settingsTabIndex, defaultSettingsTab, AUDIT_TITLE } from '../src/frontend/settingsView.js';
import { healthRows } from '../src/frontend/getStartedView.js';
import { HEALTH } from '../src/shared/getStarted.js';

const pass = { status: HEALTH.PASS };
const allWorking = { llm: pass, index: { status: HEALTH.PASS, count: 3 }, lastChecked: { status: HEALTH.PASS, at: '2026-11-01T10:00:00Z' } };
const result = (health, backfill = null) => ({ ok: true, health, backfill, projects: [] });

test('three tabs, in order', () => {
  assert.deepEqual(
    SETTINGS_TABS.map((t) => t.label),
    ['Get started', 'Settings', AUDIT_TITLE]
  );
  assert.equal(AUDIT_TITLE, 'Recent changes');
  assert.equal(settingsTabIndex('start'), 0);
  assert.equal(settingsTabIndex('settings'), 1);
  assert.equal(settingsTabIndex('changes'), 2);
  assert.equal(settingsTabIndex('nonsense'), 0);
});

test('opens on Settings when every health check shows Working', () => {
  assert.equal(defaultSettingsTab(result(allWorking)), 'settings');
  // "Working" is the lozenge the page shows for each of them.
  assert.deepEqual(
    healthRows(allWorking).map((r) => r.lozenge.text),
    ['Working', 'Working', 'Working']
  );
});

test('opens on Get started when any check is not Working', () => {
  for (const [key, status] of [
    ['llm', HEALTH.OFF],
    ['llm', HEALTH.FAIL],
    ['llm', HEALTH.UNKNOWN],
    ['index', HEALTH.FAIL],
    ['index', HEALTH.UNKNOWN],
    // No ticket checked yet.
    ['lastChecked', HEALTH.NONE],
    ['lastChecked', HEALTH.UNKNOWN],
  ]) {
    assert.equal(defaultSettingsTab(result({ ...allWorking, [key]: { status } })), 'start', `${key} ${status}`);
  }
  assert.equal(defaultSettingsTab(result({ llm: pass, index: pass })), 'start');
  assert.equal(defaultSettingsTab(result(undefined)), 'start');
});

test('opens on Get started while a run is going, so its progress is in view', () => {
  assert.equal(defaultSettingsTab(result(allWorking, { status: 'running', checked: 3 })), 'start');
  assert.equal(defaultSettingsTab(result(allWorking, { status: 'stopping', checked: 3 })), 'start');
  // A run that stopped reporting is not "going"; finished runs do not count.
  assert.equal(defaultSettingsTab(result(allWorking, { status: 'running', stale: true })), 'settings');
  for (const status of ['done', 'stopped', 'failed']) {
    assert.equal(defaultSettingsTab(result(allWorking, { status })), 'settings', status);
  }
});

test('opens on Get started when the checks could not be read', () => {
  for (const value of [null, undefined, { ok: false, error: { code: 'not-admin' } }, {}]) {
    assert.equal(defaultSettingsTab(value), 'start');
  }
});
