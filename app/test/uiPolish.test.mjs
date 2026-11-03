// Tests for the small helpers added by the UI polish round (issue #75).
// Layout itself is not tested here; these check that the helpers keep the
// existing words and pick the right state. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { periodTypeOf, FIELDS, formDefaults, MISSING, FAILED_REASON } from '../src/frontend/reportView.js';
import { medianNote, overviewTiles, NO_REPLY_TIMES_TEXT } from '../src/frontend/reportCharts.js';
import { BACKFILL_INTRO, BACKFILL_LEAD, BACKFILL_POINTS } from '../src/frontend/getStartedView.js';

describe('report form: period type', () => {
  test('the default form value is a calendar month', () => {
    assert.equal(periodTypeOf(formDefaults('ES', '2026-11-03')[FIELDS.periodType]), 'month');
  });

  test('a string, an option or a RadioGroup change event', () => {
    assert.equal(periodTypeOf('range'), 'range');
    assert.equal(periodTypeOf({ value: 'range' }), 'range');
    assert.equal(periodTypeOf({ target: { value: 'range' } }), 'range');
    assert.equal(periodTypeOf({ target: { value: 'month' } }), 'month');
  });

  test('anything else is a calendar month, as requestFromForm reads it', () => {
    assert.equal(periodTypeOf(undefined), 'month');
    assert.equal(periodTypeOf(''), 'month');
    assert.equal(periodTypeOf({}), 'month');
  });
});

describe('report: an empty median tile says why', () => {
  test('a real median has no note', () => {
    assert.equal(medianNote({ median: '45 min', responded: '3' }), null);
  });

  test('no ticket with a reply: no reply times to compare', () => {
    assert.equal(medianNote({ median: MISSING, responded: '0' }), NO_REPLY_TIMES_TEXT);
    assert.equal(NO_REPLY_TIMES_TEXT, 'No reply times to compare');
  });

  test('a figure that could not be worked out: the usual reason', () => {
    assert.equal(medianNote({ median: MISSING, responded: MISSING }), FAILED_REASON);
  });

  test('no response row at all (the flagged tickets could not be read): the usual reason', () => {
    assert.equal(medianNote(null), FAILED_REASON);
    assert.equal(medianNote(undefined), FAILED_REASON);
    const display = { identified: { tiles: [] }, response: { rows: [] }, review: { items: [] }, actions: { items: [] } };
    const median = overviewTiles(display, null, null).find((t) => t.key === 'median');
    assert.equal(median.value, MISSING);
    assert.equal(median.note, FAILED_REASON);
  });

  test('every tile has a note field; only the median tile can set it', () => {
    const display = {
      identified: { tiles: [] },
      response: { rows: [{ key: 'all', median: MISSING, responded: '0' }] },
      review: { items: [] },
      actions: { items: [] },
    };
    const baseline = { state: 'ready', row: { median: MISSING, responded: '0' } };
    const tiles = overviewTiles(display, baseline, { identified: { flagged: 0 } });
    assert.ok(tiles.every((t) => 'note' in t));
    assert.deepEqual(
      tiles.filter((t) => t.note).map((t) => t.key),
      ['median']
    );
    const median = tiles.find((t) => t.key === 'median');
    assert.equal(median.note, NO_REPLY_TIMES_TEXT);
    assert.equal(median.compare, 'unflagged baseline: no reply times to compare');
  });
});

describe('Get started step 3: lead and list', () => {
  test('the same words as the paragraph, split into a lead and points', () => {
    assert.equal([BACKFILL_LEAD, ...BACKFILL_POINTS].join(' '), BACKFILL_INTRO);
    assert.ok(BACKFILL_LEAD.startsWith('Tickets created before CareSignal was installed'));
    assert.equal(BACKFILL_POINTS.length, 5);
    assert.equal(BACKFILL_POINTS[BACKFILL_POINTS.length - 1], 'You confirm before anything starts.');
  });
});
