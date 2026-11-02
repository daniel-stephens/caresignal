// Tests for the compliance report's Overview tab (issue #67): the headline
// tiles and the chart data (src/frontend/reportCharts.js). Run with
// `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { reportDisplay, baselineDisplay, summaryRows, countText, MISSING } from '../src/frontend/reportView.js';
import {
  overviewTiles,
  categoryChartData,
  responseChartData,
  reviewChartData,
  weeklyFlaggedData,
  TILE_LABELS,
  CATEGORY_PALETTE,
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

  // The display as it looks after PR #52: reportDisplay adds the support
  // tile itself once #52 is merged; before that, this adds it the same
  // way (after "Escalated", from identified.support), never twice.
  const displayWithSupport = (result) => {
    const display = reportDisplay(result);
    const tiles = display.identified.tiles;
    if (tiles.some((t) => t.label === TILE_LABELS.support)) return display;
    const at = tiles.findIndex((t) => t.label === 'Escalated');
    const support = { label: TILE_LABELS.support, value: countText(result.identified.support) };
    return { ...display, identified: { ...display.identified, tiles: [...tiles.slice(0, at + 1), support, ...tiles.slice(at + 1)] } };
  };
  const withoutSupport = (display) => ({
    ...display,
    identified: { ...display.identified, tiles: display.identified.tiles.filter((t) => t.label !== TILE_LABELS.support) },
  });

  test('tiles are read by label: the support tile (PR #52) shifts nothing, and is "of which"', () => {
    const base = makeResult();
    const result = makeResult({ identified: { ...base.identified, support: 2 } });
    const baseline = baselineDisplay(baselineResult);
    const after = overviewTiles(displayWithSupport(result), baseline, result);
    const before = overviewTiles(withoutSupport(reportDisplay(result)), baseline, result);
    assert.deepEqual(
      after.map((t) => t.value),
      before.map((t) => t.value)
    );
    assert.equal(tileBy(after, 'crisis').crisis, true);
    assert.equal(tileBy(after, 'escalated').value, '5');
    assert.equal(tileBy(after, 'escalated').compare, 'of 12 flagged · of which 2 marked as support need');
    assert.equal(tileBy(before, 'escalated').compare, 'of 12 flagged');
    // An unknown extra tile is ignored.
    const display = displayWithSupport(result);
    const extra = { ...display, identified: { ...display.identified, tiles: [{ label: 'Something new', value: '9' }, ...display.identified.tiles] } };
    assert.deepEqual(overviewTiles(extra, baseline, result), after);
  });

  test('a support count that could not be worked out (null) adds no "of which" line', () => {
    const base = makeResult();
    const result = makeResult({ identified: { ...base.identified, support: null } });
    const display = displayWithSupport(result);
    assert.equal(display.identified.tiles.find((t) => t.label === TILE_LABELS.support).value, MISSING);
    assert.equal(tileBy(overviewTiles(display, baselineDisplay(baselineResult), result), 'escalated').compare, 'of 12 flagged');
  });

  test('baseline loading, failed, or missing', () => {
    const result = makeResult();
    const display = reportDisplay(result);
    assert.equal(tileBy(overviewTiles(display, baselineDisplay(undefined), result), 'median').compare, 'baseline loading…');
    assert.equal(tileBy(overviewTiles(display, baselineDisplay(null), result), 'median').compare, "baseline couldn't load");
    assert.equal(tileBy(overviewTiles(display, baselineDisplay({ ok: false }), result), 'median').compare, "baseline couldn't load");
    // No baseline display at all never reads "loading" for ever.
    assert.equal(tileBy(overviewTiles(display, null, result), 'median').compare, "baseline couldn't load");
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
    // The palette names every series.
    assert.deepEqual(
      CATEGORY_PALETTE.map((c) => c.key),
      ['Flagged', 'Escalated', 'Crisis']
    );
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
    assert.deepEqual(responseChartData(result, baselineDisplay(baselineResult)), {
      rows: [
        { measure: 'Median', group: 'Escalated (flagged)', minutes: 190 },
        { measure: 'Median', group: 'Unflagged baseline', minutes: 95 },
        { measure: '90th percentile', group: 'Escalated (flagged)', minutes: 600 },
        { measure: '90th percentile', group: 'Unflagged baseline', minutes: 300 },
      ],
      left: [],
    });
    // Loading or failed baseline: escalated only.
    assert.equal(responseChartData(result, baselineDisplay(undefined)).rows.length, 2);
    assert.equal(responseChartData(result, baselineDisplay(null)).rows.length, 2);
    // No replies at all: null.
    const none = makeResult({ response: { ...result.response, all: figures(2, 0, null, null) } });
    assert.equal(responseChartData(none, baselineDisplay(null)), null);
    assert.equal(responseChartData(makeResult({ response: null }), baselineDisplay(undefined)), null);
  });

  test('response: 48 hours or more is named with the table words, not charted', () => {
    const base = makeResult();
    const long = 48 * 60 + 30; // the table shows "2 days 0 h"
    const result = makeResult({ response: { ...base.response, all: figures(5, 4, 2879, long) } });
    const data = responseChartData(result, baselineDisplay(null));
    assert.deepEqual(data.rows, [{ measure: 'Median', group: 'Escalated (flagged)', minutes: 2879 }]);
    const display = reportDisplay(result);
    const all = display.response.rows.find((r) => r.key === 'all');
    assert.equal(all.p90, '2 days 0 h');
    assert.deepEqual(data.left, [`Escalated (flagged), 90th percentile: ${all.p90}`]);
    // Below the limit the table shows exact minutes, so the chart agrees.
    assert.equal(all.median, '47 h 59 min');
    // All too long: no chart rows, only the note.
    const allLong = makeResult({ response: { ...base.response, all: figures(5, 4, long, long) } });
    assert.equal(responseChartData(allLong, baselineDisplay(null)).rows, null);
    assert.equal(responseChartData(allLong, baselineDisplay(null)).left.length, 2);
  });

  test('review: the three counts with the Review tab labels, or null', () => {
    assert.deepEqual(reviewChartData(makeResult()), [
      { label: 'Pending review', count: 6 },
      { label: 'Confirmed', count: 4 },
      { label: 'Dismissed', count: 2 },
    ]);
    const rv = makeResult().review;
    assert.equal(reviewChartData(makeResult({ review: { ...rv, pending: 0, confirmed: 0, dismissed: 0 } })), null);
    assert.equal(reviewChartData(makeResult({ review: { ...rv, dismissed: null } })), null);
  });

  test('per week: weeks from Monday in the report time zone, zeros and part weeks marked', () => {
    // 23:30 UTC on Sun 11 Oct is Mon 12 Oct in London (BST).
    assert.deepEqual(weeklyFlaggedData(makeResult()), {
      rows: [
        { week: 'w/c 28 Sep (part)', count: 0 },
        { week: 'w/c 5 Oct', count: 2 },
        { week: 'w/c 12 Oct', count: 1 },
        { week: 'w/c 19 Oct', count: 0 },
        { week: 'w/c 26 Oct (part)', count: 1 },
      ],
      shown: 4,
      total: 4,
    });
  });

  test('per week: rows at the edges of the period are never dropped (null time zone)', () => {
    const base = makeResult();
    // The period is 1 to 31 Oct in the viewer's zone; with no zone the
    // dates are read in UTC, so these fall on 30 Sep and 1 Nov.
    const rows = [row('ES-1', '2026-09-30T23:30:00.000Z'), row('ES-2', '2026-10-14T09:00:00.000Z'), row('ES-3', '2026-11-01T00:30:00.000Z')];
    const data = weeklyFlaggedData(makeResult({ scope: { ...base.scope, timeZone: null }, rows }));
    assert.equal(data.rows[0].count, 1);
    assert.equal(data.rows[data.rows.length - 1].count, 1);
    assert.equal(data.shown, 3);
  });

  test('per week: the weeks add up to the rows read', () => {
    for (const zone of ['Europe/London', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', null]) {
      const result = makeResult({ scope: { ...makeResult().scope, timeZone: zone } });
      const data = weeklyFlaggedData(result);
      assert.equal(
        data.rows.reduce((sum, w) => sum + w.count, 0),
        result.rows.length,
        String(zone)
      );
      assert.equal(data.shown, data.total);
    }
    // A row without a creation time is counted out, and the page says so.
    const data = weeklyFlaggedData(makeResult({ rows: [...makeResult().rows, { key: 'ES-9', created: null }] }));
    assert.deepEqual([data.shown, data.total], [4, 5]);
  });

  test('per week: null without rows, without dates, or when the period is within one Monday-to-Sunday week', () => {
    assert.equal(weeklyFlaggedData(makeResult({ rows: null })), null);
    assert.equal(weeklyFlaggedData(makeResult({ rows: [] })), null);
    assert.equal(weeklyFlaggedData(makeResult({ rows: [{ key: 'ES-1' }] })), null);
    const oneWeek = makeResult({ scope: { ...makeResult().scope, period: { from: '2026-10-05', to: '2026-10-11' } } });
    assert.equal(weeklyFlaggedData(oneWeek), null);
    // Two days across a Sunday/Monday boundary are two weeks: drawn.
    const twoDays = makeResult({ scope: { ...makeResult().scope, period: { from: '2026-10-11', to: '2026-10-12' } } });
    assert.equal(weeklyFlaggedData(twoDays).rows.length, 2);
  });

  test('tiles and chart data carry counts, durations and fixed words only', () => {
    const base = makeResult();
    // Fields the report never returns, planted to show nothing passes them through.
    const leaky = (r) => ({ ...r, reporter: 'Jane Customer', accountId: '5b10ac8d82e05b22cc7d4ef5', summary: 'SECRET text' });
    const result = makeResult({ rows: base.rows.map(leaky) });
    const all = JSON.stringify([
      overviewTiles(reportDisplay(result), baselineDisplay(baselineResult), result),
      categoryChartData(result),
      responseChartData(result, baselineDisplay(baselineResult)),
      reviewChartData(result),
      weeklyFlaggedData(result),
    ]);
    assert.ok(!/ES-\d/.test(all), 'ticket key');
    assert.ok(!/[0-9a-f]{24}|\d{6}:[0-9a-f-]{36}/i.test(all), 'account id');
    for (const secret of ['Jane', 'Customer', 'SECRET']) assert.ok(!all.includes(secret), secret);
  });
});
