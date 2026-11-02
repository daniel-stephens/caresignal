// Tests for the agent panel layout helpers of issue #71: the summary header,
// each quote once, grouped next steps, PSR needs grouped by quote, and which
// tabs are shown. Also groupNextSteps in src/detection/guidance.js, which
// groups the flat next steps for display without changing their wording.
// Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  headerStatusLozenge,
  signalGlance,
  checkedLine,
  evidenceDisplay,
  nextStepsDisplay,
  psrGroups,
  panelTabs,
  STEPS_FIRST_TITLE,
  STEPS_OTHER_TITLE,
  TAB_REPLY,
  TAB_STEPS,
  PSR_TITLE,
  NO_EVIDENCE_TEXT,
  MODERATED_TEXT,
  CRISIS_TITLE,
  formatDateTime,
} from '../src/frontend/view.js';
import { GUIDANCE, CRISIS_STEP, MODERATED_STEP, buildGuidance, groupNextSteps } from '../src/detection/guidance.js';
import { CATEGORIES, detectSignals } from '../src/detection/rules.js';
import { buildView } from '../src/resolvers/panel.js';

const signal = (category, evidence = [], extra = {}) => ({ category, label: CATEGORIES[category], confidence: 'high', crisis: false, evidence, ...extra });
const flatOf = (groups) => groups.flatMap((g) => g.steps);
const MODERATION = { category: 'medical', label: CATEGORIES.medical, confidence: 'high', crisis: true, evidence: [], reason: 'moderated' };

describe('groupNextSteps', () => {
  test('every step once, wording unchanged, grouped in signal order', () => {
    const signals = [signal('financial'), signal('bereavement', [], { confidence: 'medium' }), signal('medical', [], { confidence: 'low' })];
    const { nextSteps } = buildGuidance(signals);
    const groups = groupNextSteps(signals, nextSteps);
    assert.deepEqual([...flatOf(groups)].sort(), [...nextSteps].sort());
    assert.equal(new Set(flatOf(groups)).size, flatOf(groups).length);
    assert.deepEqual(
      groups.map((g) => g.key),
      ['financial', 'bereavement', 'medical']
    );
    // The shared "Pause collections" step is shown once, under financial.
    const pauses = (g) => g.steps.filter((s) => /^Pause\b/.test(s)).length;
    assert.equal(pauses(groups[0]), 1);
    assert.equal(pauses(groups[1]), 0);
    // Each group keeps its category's own order.
    for (const g of groups) {
      assert.deepEqual(
        g.steps,
        GUIDANCE[g.category].nextSteps.filter((s) => g.steps.includes(s))
      );
    }
  });

  test('crisis step first, abuse before scams, the register step last', () => {
    const signals = [signal('scams'), signal('abuse', [], { confidence: 'medium' }), signal('financial', [], { crisis: true })];
    const { nextSteps } = buildGuidance(signals, { psr: [{ id: 'x', need: 'Oxygen use' }] });
    const groups = groupNextSteps(signals, nextSteps);
    assert.deepEqual(groups[0], { key: 'first', category: null, steps: [CRISIS_STEP] });
    assert.deepEqual(
      groups.slice(1).map((g) => g.key),
      ['abuse', 'scams', 'financial', 'other']
    );
    // The abuse version of the verify step sits under scams, below the abuse steps.
    assert.ok(groups[2].steps.some((s) => s.includes('see the abuse steps above')));
    assert.deepEqual([...flatOf(groups)].sort(), [...nextSteps].sort());
  });

  test('a step no category owns goes to "other"; a blocked AI check alone is "first"', () => {
    const groups = groupNextSteps([signal('financial')], [...GUIDANCE.financial.nextSteps, 'Something else.']);
    assert.deepEqual(groups.at(-1), { key: 'other', category: null, steps: ['Something else.'] });
    const { nextSteps } = buildGuidance([MODERATION]);
    assert.deepEqual(groupNextSteps([MODERATION], nextSteps), [{ key: 'first', category: null, steps: [MODERATED_STEP] }]);
  });

  test('bad input gives no groups', () => {
    for (const [signals, steps] of [
      [undefined, undefined],
      [null, []],
      [[], ['', 3, null]],
    ]) {
      assert.deepEqual(groupNextSteps(signals, steps), []);
    }
  });

  test('preset wording is grouped too, and every step is kept', () => {
    for (const preset of ['energy', 'water', 'telecoms', 'finance']) {
      const signals = detectSignals('My husband died, I lost my job, I am on oxygen at home and someone called saying they were the bank.');
      const { nextSteps } = buildGuidance(signals, { preset });
      const groups = groupNextSteps(signals, nextSteps, { preset });
      assert.deepEqual([...flatOf(groups)].sort(), [...nextSteps].sort(), preset);
      assert.equal(new Set(flatOf(groups)).size, nextSteps.length, preset);
    }
  });

  test('buildView sends the groups next to the flat list', () => {
    const property = { signals: [signal('bereavement', ['My husband died.']), signal('financial', ['I can not pay.'])], status: 'pending' };
    const view = buildView(property);
    assert.ok(Array.isArray(view.nextSteps) && view.nextSteps.length > 0);
    assert.deepEqual([...flatOf(view.nextStepGroups)].sort(), [...view.nextSteps].sort());
    // Signal order; the register step for a PSR suggestion may follow as "other".
    assert.deepEqual(
      view.nextStepGroups.map((g) => g.key).filter((k) => k !== 'other'),
      ['bereavement', 'financial']
    );
  });
});

describe('summary header', () => {
  test('status: a support need is calm blue, never green, never resolved', () => {
    assert.deepEqual(headerStatusLozenge({ status: 'pending' }), { text: 'Pending review', appearance: 'inprogress' });
    assert.deepEqual(headerStatusLozenge({ status: 'confirmed' }), { text: 'Confirmed', appearance: 'success' });
    const support = headerStatusLozenge({ status: 'confirmed', outcome: 'support' });
    assert.deepEqual(support, { text: 'Support needs', appearance: 'inprogress' });
    assert.notEqual(support.appearance, 'success');
    assert.deepEqual(headerStatusLozenge({ status: 'dismissed', outcome: 'support' }), { text: 'Dismissed', appearance: 'default' });
    assert.deepEqual(headerStatusLozenge(null), { text: 'Pending review', appearance: 'inprogress' });
  });

  test('categories at a glance keep the confidence, crisis and comment tags', () => {
    const glance = signalGlance({
      signals: [
        signal('medical', ['x'], { crisis: true }),
        signal('financial', ['y'], { confidence: 'medium', fromComment: true }),
        signal('bereavement', ['z'], { confidence: 'low', raisedByComment: true }),
        MODERATION,
      ],
    });
    assert.equal(glance.length, 4);
    assert.equal(glance[0].title, `${CRISIS_TITLE} (${CATEGORIES.medical})`);
    assert.equal(glance[0].confidence.text, 'High confidence');
    assert.equal(glance[1].fromComment, true);
    assert.equal(glance[1].confidence.text, 'Medium confidence');
    assert.equal(glance[2].raisedByComment, true);
    // A blocked AI check is never shown as a medical finding.
    assert.equal(glance[3].title, 'AI check blocked');
    assert.equal(glance[3].confidence, null);
    assert.equal(new Set(glance.map((g) => g.key)).size, 4);
    assert.deepEqual(signalGlance(null), []);
  });

  test('the checked line', () => {
    const at = '2026-10-31T14:05:00Z';
    const when = formatDateTime(at);
    assert.equal(checkedLine({ detectedAt: at }), `Checked ${when}`);
    assert.equal(checkedLine({ detectedAt: at, priorityRaised: true, noteAdded: true }), `Checked ${when} · priority raised · internal note added`);
    assert.equal(checkedLine({ detectedAt: null }), '');
    assert.equal(checkedLine(null), '');
  });
});

describe('evidence: each quote once', () => {
  test('two categories with the same quote share one line', () => {
    const quote = 'My husband died and I cannot pay the bill.';
    const lines = evidenceDisplay({
      signals: [signal('bereavement', [quote]), signal('financial', [quote, 'I lost my job.'])],
    });
    assert.deepEqual(
      lines.map((l) => [l.labels, l.quote]),
      [
        [[CATEGORIES.bereavement, CATEGORIES.financial], quote],
        [[CATEGORIES.financial], 'I lost my job.'],
      ]
    );
  });

  test('summary and comment quotes keep their prefix and are not merged with the description', () => {
    const quote = 'I am struggling.';
    const lines = evidenceDisplay({
      signals: [
        signal('financial', [quote], { subjectEvidence: [quote], commentEvidence: [{ text: quote }] }),
        signal('medical', [], { commentEvidence: [{ text: quote }] }),
      ],
    });
    assert.deepEqual(
      lines.map((l) => [l.prefix, l.labels.length]),
      [
        [null, 1],
        ['Summary', 1],
        ['From a comment', 2],
      ]
    );
  });

  test('a blocked AI check and a signal with no quotes get a note line', () => {
    const lines = evidenceDisplay({ signals: [MODERATION, signal('scams')] });
    assert.deepEqual(
      lines.map((l) => [l.labels, l.quote, l.note, l.subtle]),
      [
        [['AI check blocked'], null, MODERATED_TEXT, false],
        [[CATEGORIES.scams], null, NO_EVIDENCE_TEXT, true],
      ]
    );
    // A blocked check merged into a real signal: the quote, then the note.
    const merged = evidenceDisplay({ signals: [signal('medical', ['I feel unwell.'], { reason: 'moderated' })] });
    assert.deepEqual(
      merged.map((l) => [l.quote, l.note]),
      [
        ['I feel unwell.', null],
        [null, MODERATED_TEXT],
      ]
    );
    assert.deepEqual(evidenceDisplay(undefined), []);
  });
});

describe('next steps tab', () => {
  test('groups get the category name, "Do this first" and "Other steps"', () => {
    const view = {
      signals: [signal('financial', [], { label: 'Financial hardship' })],
      nextSteps: ['a', 'b', 'c'],
      nextStepGroups: [
        { key: 'first', category: null, steps: ['a'] },
        { key: 'financial', category: 'financial', steps: ['b'] },
        { key: 'other', category: null, steps: ['c'] },
        { key: 'empty', category: 'scams', steps: [] },
      ],
    };
    assert.deepEqual(nextStepsDisplay(view), [
      { key: 'first', title: STEPS_FIRST_TITLE, steps: ['a'] },
      { key: 'financial', title: 'Financial hardship', steps: ['b'] },
      { key: 'other', title: STEPS_OTHER_TITLE, steps: ['c'] },
    ]);
  });

  test('a view without groups shows the flat list, so nothing is lost', () => {
    assert.deepEqual(nextStepsDisplay({ nextSteps: ['a', 'b'] }), [{ key: 'all', title: null, steps: ['a', 'b'] }]);
    assert.deepEqual(nextStepsDisplay({ nextSteps: [] }), []);
    assert.deepEqual(nextStepsDisplay(null), []);
  });

  test('from a real view: every step, each once', () => {
    const view = buildView({
      signals: [signal('financial', ['x']), signal('bereavement', ['y'], { confidence: 'medium' }), signal('medical', ['I use oxygen at home.'])],
      status: 'pending',
    });
    const shown = nextStepsDisplay(view).flatMap((g) => g.steps);
    assert.deepEqual([...shown].sort(), [...view.nextSteps].sort());
    assert.equal(new Set(shown).size, shown.length);
  });
});

describe('PSR tab', () => {
  test('needs from the same quote share one line', () => {
    const why = 'I also use a home oxygen machine.';
    const groups = psrGroups({
      status: 'pending',
      psr: [
        { id: 'oxygen-concentrator', need: 'Oxygen concentrator', why },
        { id: 'oxygen-use', need: 'Oxygen use', why },
        { id: 'oxygen-use', need: 'Oxygen use', why, summary: true },
        { id: 'careline', need: 'Careline/telecare system', why: 'I have a careline alarm.' },
      ],
    });
    assert.deepEqual(
      groups.map((g) => [g.needs, g.why, g.prefix]),
      [
        [['Oxygen concentrator', 'Oxygen use'], why, null],
        [['Oxygen use'], why, 'Summary'],
        [['Careline/telecare system'], 'I have a careline alarm.', null],
      ]
    );
  });

  test('none once dismissed', () => {
    assert.deepEqual(psrGroups({ status: 'dismissed', psr: [{ need: 'Oxygen use', why: 'x' }] }), []);
    assert.deepEqual(psrGroups(null), []);
  });
});

describe('tabs', () => {
  const psr = [{ id: 'oxygen-use', need: 'Oxygen use', why: 'x' }];
  test('Reply first (the default), PSR only with suggestions', () => {
    const view = { status: 'pending', reply: 'Hi', nextSteps: ['a'], psr };
    assert.deepEqual(
      panelTabs(view).map((t) => t.label),
      [TAB_REPLY, TAB_STEPS, PSR_TITLE]
    );
    assert.deepEqual(
      panelTabs({ ...view, psr: [] }).map((t) => t.key),
      ['reply', 'steps']
    );
    // Dismissed: the PSR tab goes.
    assert.deepEqual(
      panelTabs({ ...view, status: 'dismissed' }).map((t) => t.key),
      ['reply', 'steps']
    );
  });

  test('no reply (a blocked AI check alone): no Reply tab; the FCA note keeps the Next steps tab', () => {
    assert.deepEqual(
      panelTabs({ status: 'pending', reply: '', nextSteps: ['a'] }).map((t) => t.key),
      ['steps']
    );
    assert.deepEqual(
      panelTabs({ status: 'pending', reply: '', nextSteps: [], registerNote: { title: 't', text: 'x' } }).map((t) => t.key),
      ['steps']
    );
    assert.deepEqual(panelTabs({ status: 'pending' }), []);
    assert.deepEqual(panelTabs(null), []);
  });
});
