// Tests for the compliance report's Overview tab (issue #67): the headline
// tiles and the chart data (src/frontend/reportCharts.js). Run with
// `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { reportDisplay, baselineDisplay, summaryRows, MISSING } from '../src/frontend/reportView.js';
import {
  overviewTiles,
  categoryChartData,
  responseChartData,
  reviewChartData,
  weeklyFlaggedData,
  localDate,
  TILE_LABELS,
} from '../src/frontend/reportCharts.js';

const figures = (tickets, responded, median, p90) => ({
  tickets,
  responded,
  noResponse: tickets - responded,
  notChecked: 0,
  medianMinutes: median,
  p90Minutes: p90,
});

const row = (key, created) => ({
  key,
  created,
  categories: ['Financial difficulty'],
  highestConfidence: 'high',
  crisis: false,
  status: 'pending',
  decidedAt: null,
  firstResponseMinutes: null,
  firstResponse: 'none',
  priorityRaised: false,
  noteAdded: false,
  psrNeeds: [],
});

// A getReport result, shaped like ../src/resolvers/report.js returns it.
const makeResult = (over = {}) => ({
  ok: true,
  scope: { projectKey: 'ES', period: { from: '2026-10-01', to: '2026-10-31' }, timeZone: 'Europe/London' },
  ranAt: '2026-11-01T09:00:00.000Z',
  settings: { preset: 'finance', presetLabel: 'Financial services', psrShown: false, raisePriority: true, addNote: true },
  identified: {
    total: 40,
    checked: 38,
    flagged: 12,
    escalated: 5,
    crisis: 1,
    flaggedShare: 30,
    categories: [
      { key: 'financial', label: 'Financial difficulty', flagged: 8, escalated: 3, crisis: 0 },
      { key: 'medical', label: 'Health', flagged: 4, escalated: 2, crisis: 1 },
      { key: 'bereavement', label: 'Bereavement', flagged: 0, escalated: 0, crisis: 0 },
    ],
  },
  sample: { read: 4, capped: false, cap: 200, timedOut: false },
  response: {
    all: figures(5, 4, 190, 600),
    categories: [{ key: 'financial', ...figures(3, 2, 100, 200) }],
    timedOut: 0,
    budgetSeconds: 20,
    span: { from: '2026-10-01', to: '2026-10-20' },
  },
  review: { pending: 6, confirmed: 4, dismissed: 2, dismissRate: 33, decidedRead: 6, medianMinutes: 60, fallback: 0, reopenedTickets: 0, reopenings: 0 },
  actions: { tickets: 4, priorityRaised: 3, noteTickets: 2, notes: 3, psrTickets: 0, psrNeeds: [] },
  rows: [
    // Mon 5 Oct and Sun 11 Oct are the same week; 23:30 UTC on 11 Oct is
    // Mon 12 Oct in London (BST).
    row('ES-1', '2026-10-05T09:00:00.000Z'),
    row('ES-2', '2026-10-11T12:00:00.000Z'),
    row('ES-3', '2026-10-11T23:30:00.000Z'),
    row('ES-4', '2026-10-30T09:00:00.000Z'),
  ],
  deadlineReached: false,
  deadlineSeconds: 20,
  ...over,
});

const baselineResult = {
  ok: true,
  scope: { projectKey: 'ES', period: { from: '2026-10-01', to: '2026-10-31' }, timeZone: 'Europe/London' },
  baseline: {
    ...figures(20, 18, 95, 300),
    timedOut: 0,
    budgetSeconds: 20,
    searched: { from: '2026-10-01', to: '2026-10-20' },
    matchesSample: true,
    span: { from: '2026-10-01', to: '2026-10-20' },
    capped: false,
    cap: 200,
  },
};

const tileBy = (tiles, key) => tiles.find((t) => t.key === key);

describe('overview tiles', () => {
  test('every tile value is a value in the summary CSV', () => {
    const result = makeResult();
    const display = reportDisplay(result);
    const baseline = baselineDisplay(baselineResult);
    const tiles = overviewTiles(display, baseline, result);
    const csv = summaryRows(display, baseline, result);
    const csvValue = (figure) => csv.find((r) => r[1] === figure)[2];
    assert.equal(tileBy(tiles, 'flagged').value, csvValue('Flagged (share of created)'));
    assert.equal(tileBy(tiles, 'flagged').value, '12 (30%)');
    assert.equal(tileBy(tiles, 'escalated').value, csvValue('Escalated'));
    assert.equal(tileBy(tiles, 'crisis').value, csvValue('Crisis'));
    assert.equal(tileBy(tiles, 'median').value, csvValue('All escalated tickets: median time to first response'));
    assert.equal(tileBy(tiles, 'review').value, csvValue('Pending review'));
    assert.equal(tileBy(tiles, 'actions').value, csvValue('Priority raised'));
    // The comparison lines use CSV values too.
    assert.equal(
      tileBy(tiles, 'median').compare,
      `unflagged baseline ${csvValue('Unflagged tickets (baseline): median time to first response')}`
    );
    assert.equal(tileBy(tiles, 'median').compare, 'unflagged baseline 1 h 35 min');
    assert.equal(tileBy(tiles, 'flagged').compare, `of ${csvValue('Tickets created')} tickets created`);
    assert.equal(tileBy(tiles, 'review').compare, `confirmed ${csvValue('Confirmed')} · dismissed ${csvValue('Dismissed')}`);
    assert.equal(tileBy(tiles, 'actions').compare, `internal notes ${csvValue('Internal notes added')}`);
  });

  test('only a crisis count above 0 is red', () => {
    const result = makeResult();
    const red = overviewTiles(reportDisplay(result), baselineDisplay(baselineResult), result);
    assert.deepEqual(red.filter((t) => t.crisis).map((t) => t.key), ['crisis']);
    const calm = makeResult({ identified: { ...result.identified, crisis: 0 } });
    assert.ok(overviewTiles(reportDisplay(calm), baselineDisplay(baselineResult), calm).every((t) => !t.crisis));
  });

  test('tiles are read by label: an extra tile (PR #52) shifts nothing, and support is "of which"', () => {
    const result = makeResult();
    const display = reportDisplay(result);
    const tiles = display.identified.tiles;
    const at = tiles.findIndex((t) => t.label === 'Escalated');
    const withSupport = {
      ...display,
      identified: {
        ...display.identified,
        tiles: [...tiles.slice(0, at + 1), { label: TILE_LABELS.support, value: '2' }, ...tiles.slice(at + 1), { label: 'Something new', value: '9' }],
      },
    };
    const before = overviewTiles(display, baselineDisplay(baselineResult), result);
    const after = overviewTiles(withSupport, baselineDisplay(baselineResult), result);
    assert.deepEqual(
      after.map((t) => t.value),
      before.map((t) => t.value)
    );
    assert.equal(tileBy(after, 'crisis').crisis, true);
    assert.equal(tileBy(after, 'escalated').value, '5');
    assert.equal(tileBy(after, 'escalated').compare, 'of 12 flagged · of which 2 marked as support need');
    assert.equal(tileBy(before, 'escalated').compare, 'of 12 flagged');
    assert.ok(after.every((t) => t.value !== '9'));
  });

  test('baseline loading and failed', () => {
    const result = makeResult();
    const display = reportDisplay(result);
    assert.equal(tileBy(overviewTiles(display, baselineDisplay(undefined), result), 'median').compare, 'baseline loading…');
    assert.equal(tileBy(overviewTiles(display, baselineDisplay(null), result), 'median').compare, `unflagged baseline ${MISSING}`);
  });

  test('flagged tickets not read: sample tiles show —', () => {
    const result = makeResult({ sample: null, response: null, actions: null, rows: null });
    const tiles = overviewTiles(reportDisplay(result), baselineDisplay(null), result);
    assert.equal(tileBy(tiles, 'median').value, MISSING);
    assert.equal(tileBy(tiles, 'actions').value, MISSING);
    assert.equal(tileBy(tiles, 'flagged').value, '12 (30%)');
  });
});

describe('chart data', () => {
  test('categories: counts as the table shows them, empty categories left out', () => {
    const data = categoryChartData(makeResult());
    assert.deepEqual(data, [
      { category: 'Financial difficulty', series: 'Flagged', count: 8 },
      { category: 'Financial difficulty', series: 'Escalated', count: 3 },
      { category: 'Financial difficulty', series: 'Crisis', count: 0 },
      { category: 'Health', series: 'Flagged', count: 4 },
      { category: 'Health', series: 'Escalated', count: 2 },
      { category: 'Health', series: 'Crisis', count: 1 },
    ]);
  });

  test('categories: zero tickets or failed counts give null', () => {
    const result = makeResult();
    const zero = result.identified.categories.map((c) => ({ ...c, flagged: 0, escalated: 0, crisis: 0 }));
    assert.equal(categoryChartData(makeResult({ identified: { ...result.identified, categories: zero } })), null);
    const failed = result.identified.categories.map((c) => ({ ...c, flagged: null, escalated: null, crisis: null }));
    assert.equal(categoryChartData(makeResult({ identified: { ...result.identified, categories: failed } })), null);
    // A failed count is left out, never drawn as 0.
    const partial = [{ key: 'x', label: 'X', flagged: 3, escalated: null, crisis: 0 }];
    assert.deepEqual(
      categoryChartData(makeResult({ identified: { ...result.identified, categories: partial } })).map((r) => r.series),
      ['Flagged', 'Crisis']
    );
  });

  test('response: the same whole minutes as the table, baseline when ready', () => {
    const result = makeResult();
    assert.deepEqual(responseChartData(result, baselineDisplay(baselineResult)), [
      { measure: 'Median', group: 'Escalated (flagged)', minutes: 190 },
      { measure: 'Median', group: 'Unflagged baseline', minutes: 95 },
      { measure: '90th percentile', group: 'Escalated (flagged)', minutes: 600 },
      { measure: '90th percentile', group: 'Unflagged baseline', minutes: 300 },
    ]);
    // Loading or failed baseline: escalated only.
    assert.equal(responseChartData(result, baselineDisplay(undefined)).length, 2);
    assert.equal(responseChartData(result, baselineDisplay(null)).length, 2);
    // No replies at all: null.
    const none = makeResult({ response: { ...result.response, all: figures(2, 0, null, null) } });
    assert.equal(responseChartData(none, baselineDisplay(null)), null);
    assert.equal(responseChartData(makeResult({ response: null }), baselineDisplay(undefined)), null);
  });

  test('review: the three counts, or null', () => {
    assert.deepEqual(reviewChartData(makeResult()), [
      { label: 'Pending', count: 6 },
      { label: 'Confirmed', count: 4 },
      { label: 'Dismissed', count: 2 },
    ]);
    const rv = makeResult().review;
    assert.equal(reviewChartData(makeResult({ review: { ...rv, pending: 0, confirmed: 0, dismissed: 0 } })), null);
    assert.equal(reviewChartData(makeResult({ review: { ...rv, dismissed: null } })), null);
  });

  test('per week: weeks from Monday in the report time zone, zeros included', () => {
    assert.equal(localDate('2026-10-11T23:30:00.000Z', 'Europe/London'), '2026-10-12');
    assert.equal(localDate('2026-10-11T23:30:00.000Z', 'Not/AZone'), '2026-10-11');
    assert.deepEqual(weeklyFlaggedData(makeResult()), [
      { week: 'w/c 28 Sep', count: 0 },
      { week: 'w/c 5 Oct', count: 2 },
      { week: 'w/c 12 Oct', count: 1 },
      { week: 'w/c 19 Oct', count: 0 },
      { week: 'w/c 26 Oct', count: 1 },
    ]);
  });

  test('per week: null without rows, without dates, or for a single week', () => {
    assert.equal(weeklyFlaggedData(makeResult({ rows: null })), null);
    assert.equal(weeklyFlaggedData(makeResult({ rows: [] })), null);
    assert.equal(weeklyFlaggedData(makeResult({ rows: [{ key: 'ES-1' }] })), null);
    const oneWeek = makeResult({ scope: { ...makeResult().scope, period: { from: '2026-10-05', to: '2026-10-11' } } });
    assert.equal(weeklyFlaggedData(oneWeek), null);
  });

  test('chart data carries counts, durations and fixed words only', () => {
    const result = makeResult();
    const all = JSON.stringify([
      categoryChartData(result),
      responseChartData(result, baselineDisplay(baselineResult)),
      reviewChartData(result),
      weeklyFlaggedData(result),
    ]);
    assert.ok(!/ES-\d/.test(all));
  });
});
