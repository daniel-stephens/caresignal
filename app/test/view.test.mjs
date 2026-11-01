// Tests for the panel text helpers (src/frontend/view.js). Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FOOTER_TEXT,
  statusLozenge,
  confidenceLozenge,
  formatDateTime,
  errorText,
  decisionText,
  panelBody,
  noticeFor,
  NOT_CHECKED_TEXT,
  CHECKING_TEXT,
  CONFLICT_TEXT,
  ACTION_ERRORS_TEXT,
} from '../src/frontend/view.js';
import { ERROR, STATE } from '../src/resolvers/panel.js';

test('footer text matches the issue exactly', () => {
  assert.equal(
    FOOTER_TEXT,
    'CareSignal highlights signals for a trained person to review; it does not make decisions about customers.'
  );
});

test('status and confidence lozenges, with safe fallbacks', () => {
  assert.equal(statusLozenge('pending').text, 'Pending review');
  assert.equal(statusLozenge('confirmed').appearance, 'success');
  assert.equal(statusLozenge('dismissed').text, 'Dismissed');
  assert.equal(statusLozenge('nonsense').text, 'Pending review');
  assert.equal(confidenceLozenge('high').text, 'High confidence');
  assert.equal(confidenceLozenge('medium').text, 'Medium confidence');
  assert.equal(confidenceLozenge(undefined).text, 'Low confidence');
});

test('formatDateTime handles good, missing and bad values', () => {
  assert.match(formatDateTime('2026-10-31T09:00:00.000Z', 'en-GB'), /2026/);
  assert.equal(formatDateTime(null), '');
  assert.equal(formatDateTime('not a date'), '');
});

test('every resolver error code has its own text', () => {
  const generic = errorText({ code: 'unexpected' });
  for (const code of Object.values(ERROR)) {
    const text = errorText({ code });
    assert.ok(text.length > 0);
    if (code !== ERROR.UNEXPECTED) assert.notEqual(text, generic, code);
  }
  assert.equal(errorText(undefined), generic);
  assert.equal(errorText({ code: 'made-up' }), generic);
});

test('decisionText describes a decision and is empty while pending', () => {
  assert.equal(decisionText({ status: 'pending' }), '');
  assert.equal(decisionText(null), '');
  assert.equal(decisionText({ status: 'confirmed' }), 'Confirmed by');
  assert.match(decisionText({ status: 'dismissed', decidedAt: '2026-10-31T09:00:00.000Z' }, 'en-GB'), /^Dismissed on .*2026.* by$/);
});

test('red is kept for "Possible risk to life": confidence never uses it', () => {
  for (const level of ['high', 'medium', 'low']) assert.notEqual(confidenceLozenge(level).appearance, 'removed');
});

test('panelBody picks the body for each state', () => {
  assert.equal(panelBody({ loading: true, loadError: { code: 'x' }, view: null }), 'loading');
  assert.equal(panelBody({ loading: false, loadError: { code: 'x' }, view: null }), 'error');
  assert.equal(panelBody({ loading: false, view: null }), 'not-checked');
  assert.equal(panelBody({ loading: false, view: { state: STATE.NOT_CHECKED } }), 'not-checked');
  assert.equal(panelBody({ loading: false, view: { state: STATE.CHECKING } }), 'checking');
  assert.equal(panelBody({ loading: false, view: { state: STATE.NOT_SERVICE_DESK } }), 'not-service-desk');
  assert.equal(panelBody({ loading: false, view: { state: STATE.CLEAR } }), 'clear');
  assert.equal(panelBody({ loading: false, view: { state: STATE.SIGNALS } }), 'signals');
  assert.equal(panelBody({ loading: false, view: { state: 'from-the-future' } }), 'not-checked');
});

test('noticeFor gives the right notice after each action', () => {
  assert.equal(noticeFor('check', { ok: true, view: {} }), null);
  assert.deepEqual(noticeFor('check', { ok: true, actionErrors: 1 }), { appearance: 'warning', text: ACTION_ERRORS_TEXT });
  assert.deepEqual(noticeFor('confirm', { ok: true, conflict: true }), { appearance: 'warning', text: CONFLICT_TEXT });
  assert.equal(noticeFor('confirm', { ok: true }).text, 'Signals confirmed.');
  assert.equal(noticeFor('dismiss', { ok: true }).appearance, 'success');
  assert.deepEqual(noticeFor('check', { ok: false, error: { code: 'no-permission' } }), {
    appearance: 'error',
    text: errorText({ code: 'no-permission' }),
  });
  assert.equal(noticeFor('confirm', undefined).appearance, 'error');
});

test('the not-checked wording is neutral', () => {
  assert.doesNotMatch(NOT_CHECKED_TEXT.description, /installed/);
  assert.match(CHECKING_TEXT.header, /still checking/);
});
