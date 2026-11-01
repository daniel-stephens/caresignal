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
} from '../src/frontend/view.js';
import { ERROR } from '../src/resolvers/panel.js';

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
