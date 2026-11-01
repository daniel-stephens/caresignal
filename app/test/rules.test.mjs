// Tests for the phrase-rule detector. Run with `npm test` from app/.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CATEGORIES, CONFIDENCE_LEVELS, detectSignals, shouldEscalate } from '../src/detection/rules.js';

const { tickets } = JSON.parse(readFileSync(new URL('./fixtures/tickets.json', import.meta.url), 'utf8'));
const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);
const MAX_EVIDENCE = 140;

const summarise = (signals) => signals.map((s) => `${s.category}:${s.confidence}`).join(', ') || 'none';

describe('exported API', () => {
  test('exports the six categories and three confidence levels', () => {
    assert.deepEqual(Object.keys(CATEGORIES).sort(), ['abuse', 'bereavement', 'disability', 'financial', 'medical', 'scams']);
    assert.deepEqual(CONFIDENCE_LEVELS, ['low', 'medium', 'high']);
    assert.equal(typeof detectSignals, 'function');
    assert.equal(typeof shouldEscalate, 'function');
  });

  test('signals have the documented shape and are sorted most confident first', () => {
    const signals = detectSignals('My husband passed away. I have a payment plan. I use a wheelchair.');
    for (const s of signals) {
      assert.equal(s.label, CATEGORIES[s.category]);
      assert.ok(CONFIDENCE_LEVELS.includes(s.confidence));
      assert.ok(Array.isArray(s.evidence) && s.evidence.length >= 1 && s.evidence.length <= 2);
    }
    const ranks = signals.map((s) => rank(s.confidence));
    assert.deepEqual(ranks, [...ranks].sort((a, b) => b - a));
  });

  test('shouldEscalate is true only for medium or high', () => {
    assert.equal(shouldEscalate([]), false);
    assert.equal(shouldEscalate([{ confidence: 'low' }]), false);
    assert.equal(shouldEscalate([{ confidence: 'low' }, { confidence: 'medium' }]), true);
    assert.equal(shouldEscalate([{ confidence: 'high' }]), true);
  });
});

describe('fixture tickets', () => {
  test('fixture set is large and covers every category', () => {
    assert.ok(tickets.length >= 50, `only ${tickets.length} fixtures`);
    const covered = new Set(tickets.flatMap((t) => Object.keys(t.expect)));
    for (const category of Object.keys(CATEGORIES)) assert.ok(covered.has(category), `no fixture for ${category}`);
    assert.ok(tickets.filter((t) => !t.escalate).length >= 10, 'need at least 10 false-alarm fixtures');
    assert.equal(new Set(tickets.map((t) => t.id)).size, tickets.length, 'fixture ids must be unique');
  });

  for (const ticket of tickets) {
    test(`${ticket.id} (${ticket.sector})`, () => {
      const signals = detectSignals(ticket.text);
      const byCategory = Object.fromEntries(signals.map((s) => [s.category, s]));
      const got = summarise(signals);

      for (const [category, minConfidence] of Object.entries(ticket.expect)) {
        const signal = byCategory[category];
        assert.ok(signal, `expected ${category} >= ${minConfidence}, got ${got}`);
        assert.ok(rank(signal.confidence) >= rank(minConfidence), `expected ${category} >= ${minConfidence}, got ${got}`);
      }

      // Anything not expected may only show up weakly, for the agent to dismiss.
      for (const signal of signals) {
        if (signal.category in ticket.expect) continue;
        assert.equal(signal.confidence, 'low', `unexpected ${signal.category}:${signal.confidence} (got ${got})`);
      }

      assert.equal(shouldEscalate(signals), ticket.escalate, `escalate should be ${ticket.escalate}, got ${got}`);

      for (const signal of signals) {
        for (const snippet of signal.evidence) assert.ok(snippet.length <= MAX_EVIDENCE, `evidence too long: ${snippet}`);
      }
    });
  }
});

describe('evidence snippets', () => {
  const filler = 'and then I rang again and waited on hold for what felt like forever while the music played ';
  const longSentence = `${filler.repeat(6)}because my husband passed away in May ${filler.repeat(6)}`;

  test('long sentence gives a short snippet around the match, not the whole text', () => {
    const [signal] = detectSignals(longSentence);
    assert.equal(signal.category, 'bereavement');
    const [snippet] = signal.evidence;
    assert.ok(snippet.length <= MAX_EVIDENCE, `snippet is ${snippet.length} chars`);
    assert.ok(snippet.includes('passed away'));
    assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
  });

  test('a match near the end of a long sentence is still inside the snippet', () => {
    const text = `${filler.repeat(8)}and I have just been told it is terminal cancer`;
    const signal = detectSignals(text).find((s) => s.category === 'medical');
    assert.ok(signal.evidence[0].includes('cancer'));
    assert.ok(signal.evidence[0].length <= MAX_EVIDENCE);
  });

  test('a long multi-sentence ticket only stores the triggering sentences', () => {
    const text = `${'The router is fine. '.repeat(50)}I lost my job last week. ${'Thanks for your help. '.repeat(50)}`;
    const signal = detectSignals(text).find((s) => s.category === 'financial');
    assert.deepEqual(signal.evidence, ['I lost my job last week.']);
  });

  test('keeps at most two snippets per category', () => {
    const text = 'My mum passed away. The funeral is Friday. I am the executor of her estate. Probate is pending.';
    const signal = detectSignals(text).find((s) => s.category === 'bereavement');
    assert.equal(signal.evidence.length, 2);
  });
});

describe('robustness', () => {
  test('empty, null, undefined and non-string input return no signals', () => {
    for (const input of ['', '   ', '\n\n', null, undefined, 42, {}, []]) {
      assert.deepEqual(detectSignals(input), [], `input ${JSON.stringify(input)}`);
    }
  });

  test('very long text does not throw and finishes quickly', () => {
    const text = `${'Lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(20000)}. My dad died.`;
    const started = Date.now();
    const signals = detectSignals(text);
    assert.ok(Date.now() - started < 2000, 'took too long');
    assert.equal(signals[0].category, 'bereavement');
    for (const s of signals) for (const e of s.evidence) assert.ok(e.length <= MAX_EVIDENCE);
  });

  test('non-English and mixed-script text does not throw', () => {
    const samples = [
      'Bu farw fy ngŵr y mis diwethaf ac ni allaf dalu’r bil.',
      'Mój mąż zmarł w zeszłym miesiącu i nie mogę zapłacić rachunku.',
      '我丈夫上个月去世了，我付不起账单。',
      'زوجي توفي الشهر الماضي',
      '🙏🙏 please help 😢',
      'Line one\r\nLine two\r\n\r\n',
    ];
    for (const text of samples) assert.doesNotThrow(() => detectSignals(text));
  });

  test('curly apostrophes match the same as straight ones', () => {
    assert.deepEqual(
      detectSignals('I can’t afford the bill.').map((s) => s.confidence),
      detectSignals("I can't afford the bill.").map((s) => s.confidence)
    );
  });
});
