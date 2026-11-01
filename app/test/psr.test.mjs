// Tests for Priority Services Register suggestions (issue #25): the mapping in
// src/detection/psr.js, the reply and next steps in guidance.js, and how the
// panel shows them (including properties stored before #25). Run with
// `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { detectSignals } from '../src/detection/rules.js';
import { MODERATION_SIGNAL } from '../src/detection/index.js';
import { buildGuidance, PSR_REPLY, CRISIS_REPLY, GUIDANCE } from '../src/detection/guidance.js';
import {
  suggestPsr,
  cleanPsr,
  psrSummaryText,
  PSR_NEEDS,
  MAX_PSR,
  PSR_CONSENT_TEXT,
  PSR_INTRO_TEXT,
} from '../src/detection/psr.js';
import { buildView } from '../src/resolvers/panel.js';
import { psrDisplay } from '../src/frontend/view.js';

const NOW = new Date('2026-11-01T10:00:00.000Z');

// The needs suggested for a ticket, run through the real phrase rules.
const needsFor = (text) => suggestPsr(detectSignals(text, { now: NOW })).map((p) => p.id);

// A hand-made signal, to test the mapping on its own.
const sig = (category, ...evidence) => ({ category, label: category, confidence: 'high', crisis: false, evidence });

const STEP_PSR = GUIDANCE.medical.nextSteps[0];

describe('PSR mapping: positive cases (real phrase rules)', () => {
  const cases = [
    ['I am on oxygen at home and worried about a power cut.', ['oxygen-use']],
    ['My son relies on his oxygen concentrator overnight.', ['oxygen-concentrator', 'oxygen-use']],
    ['I have dialysis at home three times a week.', ['dialysis']],
    ['My daughter is on a ventilator at night.', ['heart-lung']],
    ['My dad uses a nebuliser every morning.', ['nebuliser']],
    ['We have a stairlift and a hoist for my mum.', ['stair-lift']],
    ['My insulin has to be kept in the fridge.', ['medicine-fridge']],
    ['I am going through chemotherapy for cancer at the moment.', ['chronic-illness']],
    ['I was diagnosed with multiple sclerosis last year.', ['chronic-illness']],
    ['My mental health has been really bad since the winter.', ['mental-health']],
    ['My mum has dementia and gets confused by the letters.', ['dementia']],
    ['I am registered blind and cannot read the paper bills.', ['blind']],
    ['I am partially sighted so please send large print.', ['partially-sighted']],
    ['I am deaf, please contact me by email.', ['hearing']],
    ['My son is autistic and phone calls are hard for him.', ['developmental']],
    ['I am a wheelchair user and cannot reach the meter.', ['physical-impairment']],
    ['My husband passed away last month and the bill is in his name.', ['life-changes']],
    ['My partner died in September.', ['life-changes']],
    ['I lost my job last week and I am behind on the bill.', ['life-changes']],
    ['I was made redundant and cannot afford the heating with a newborn baby.', ['young-children', 'life-changes']],
    ['I am a pensioner on universal credit and I am behind on my bills.', ['pensionable-age']],
  ];
  for (const [text, expected] of cases) {
    test(`"${text}" suggests ${expected.join(', ')}`, () => {
      const found = needsFor(text);
      for (const id of expected) assert.ok(found.includes(id), `expected ${id} in ${JSON.stringify(found)}`);
    });
  }

  test('each suggestion quotes the evidence that matched it', () => {
    const signals = detectSignals('I am on oxygen at home and worried about a power cut.', { now: NOW });
    const [first] = suggestPsr(signals);
    assert.equal(first.need, 'Oxygen use');
    assert.equal(first.why, signals[0].evidence[0]);
    assert.equal(first.code, undefined);
    assert.equal(first.summary, undefined);
  });

  test('a quote from the ticket summary is marked as such', () => {
    const [p] = suggestPsr([{ ...sig('medical'), subjectEvidence: ['Oxygen user worried about power cuts'] }]);
    assert.deepEqual(p, { id: 'oxygen-use', need: 'Oxygen use', why: 'Oxygen user worried about power cuts', summary: true });
  });

  test('curly apostrophes match like straight ones', () => {
    assert.deepEqual(
      suggestPsr([sig('disability', 'I’m completely blind')]).map((p) => p.id),
      ['blind']
    );
  });

  test('suggestions follow the industry list order, one per need, at most MAX_PSR', () => {
    const many = sig(
      'medical',
      'I use a nebuliser, a ventilator, home dialysis, an oxygen concentrator, a stairlift, a careline alarm and insulin in the fridge.'
    );
    const out = suggestPsr([many, sig('medical', 'I also use oxygen.')]);
    assert.equal(out.length, MAX_PSR);
    const order = PSR_NEEDS.map((n) => n.id);
    const positions = out.map((p) => order.indexOf(p.id));
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
    assert.equal(new Set(out.map((p) => p.need)).size, out.length);
  });

  test('a bereavement and a redundancy give the life changes need once', () => {
    const out = suggestPsr([sig('bereavement', 'My wife died in May.'), sig('financial', 'I was made redundant.')]);
    assert.equal(out.filter((p) => p.id === 'life-changes').length, 1);
    assert.equal(out[0].why, 'My wife died in May.');
  });
});

describe('PSR mapping: negative cases and idioms', () => {
  test('no signals, or a clear ticket, gives nothing', () => {
    assert.deepEqual(suggestPsr([]), []);
    assert.deepEqual(suggestPsr(undefined), []);
    assert.deepEqual(suggestPsr('nope'), []);
    assert.deepEqual(needsFor('Please update my email address.'), []);
  });

  test('a ticket with a signal but no PSR words gives nothing', () => {
    assert.deepEqual(needsFor('I am in arrears and the bailiffs have written to me.'), []);
    assert.deepEqual(needsFor('I was scammed by someone pretending to be you.'), []);
  });

  test('a blocked AI check on its own (no quotes) gives nothing', () => {
    assert.deepEqual(suggestPsr([{ ...MODERATION_SIGNAL }]), []);
  });

  // Idioms are tested against hand-made signals in the right category, so the
  // PSR patterns themselves must reject them (not just the phrase rules).
  const idioms = [
    ['bereavement', "I'm dying to know why my bill went up."],
    ['bereavement', 'My phone died halfway through the call.'],
    ['bereavement', 'My son passed his driving test.'],
    ['bereavement', 'I lost my card and my phone.'],
    ['financial', 'Sorry about my late payment this month.'],
    ['disability', 'My complaint fell on deaf ears.'],
    ['disability', 'You turned a deaf ear to my emails.'],
    ['disability', 'The kitchen blinds are broken and the meter is in a blind spot.'],
    ['disability', 'Is your office wheelchair-accessible?'],
    ['medical', 'This bill gave me a stroke of luck for once.'],
    ['medical', 'I raised money for Cancer Research last year.'],
    ['medical', "I'm so depressed about this bill."],
    ['medical', 'I am sick of waiting for a reply.'],
    ['medical', 'Your company is starved of the oxygen of publicity.'],
    ['financial', 'My pension fund provider changed my address.'],
    ['medical', 'My 15 year old keeps leaving the lights on.'],
  ];
  for (const [category, quote] of idioms) {
    test(`"${quote}" (${category}) suggests nothing`, () => {
      assert.deepEqual(suggestPsr([sig(category, quote)]), []);
    });
  }

  test('needs limited to some categories ignore quotes from others', () => {
    // A death mentioned in a medical quote is not the bereavement need.
    assert.deepEqual(suggestPsr([sig('medical', 'He died of cancer.')]).map((p) => p.id), ['chronic-illness']);
    // "Cancer" in a scams quote is not a serious illness.
    assert.deepEqual(suggestPsr([sig('scams', 'The cancer charity caller asked for my card.')]), []);
  });
});

describe('PSR guidance: reply and next steps', () => {
  const bereavement = [sig('bereavement', 'My husband passed away last week.')];
  const psr = suggestPsr(bereavement);

  test('with PSR suggestions, the reply ends with one gentle PSR sentence', () => {
    const { reply, nextSteps } = buildGuidance(bereavement, { psr });
    assert.ok(reply.endsWith(`\n\n${PSR_REPLY}`));
    assert.equal(reply.split('Priority Services Register').length - 1, 1);
    assert.ok(nextSteps.includes(STEP_PSR));
  });

  test('without PSR suggestions, nothing changes', () => {
    assert.deepEqual(buildGuidance(bereavement, { psr: [] }), buildGuidance(bereavement));
    assert.ok(!buildGuidance(bereavement).reply.includes('Priority Services Register'));
  });

  test('the PSR sentence is supportive, asks for consent and never labels the customer', () => {
    assert.match(PSR_REPLY, /only do this if you'd like us to/);
    for (const text of [PSR_REPLY, PSR_CONSENT_TEXT, PSR_INTRO_TEXT, psrSummaryText(psr)]) {
      assert.doesNotMatch(text, /vulnerab|diagnos|you are (ill|disabled|blind|deaf)|is (ill|disabled|vulnerable)/i);
    }
    assert.match(PSR_CONSENT_TEXT, /consent/);
    assert.match(psrSummaryText(psr), /Consent: confirm with the customer before registering/);
  });

  test('never in a crisis reply', () => {
    const crisis = [{ ...sig('medical', "I'm on oxygen and I want to end it all."), crisis: true }];
    const guidance = buildGuidance(crisis, { psr: suggestPsr(crisis) });
    assert.ok(guidance.reply.endsWith(CRISIS_REPLY));
    assert.ok(!guidance.reply.includes('Priority Services Register'));
  });

  test('never when the only crisis flag is a blocked AI check', () => {
    const signals = [sig('medical', 'I am on oxygen.'), { ...MODERATION_SIGNAL }];
    const guidance = buildGuidance(signals, { psr: suggestPsr(signals) });
    assert.equal(guidance.moderatedOnly, true);
    assert.ok(!guidance.reply.includes('Priority Services Register'));
  });

  test('never when abuse was found (the reply must stay neutral)', () => {
    const signals = [sig('abuse', 'My partner controls all the money.'), sig('medical', 'I am on oxygen.')];
    const guidance = buildGuidance(signals, { psr: suggestPsr(signals) });
    assert.ok(!guidance.reply.includes('Priority Services Register'));
  });
});

describe('PSR in the panel view', () => {
  const property = (extra = {}) => ({
    version: 3,
    flagged: 'true',
    escalated: 'true',
    crisis: 'false',
    categories: ['medical'],
    signals: [sig('medical', 'I am on oxygen at home.')],
    status: 'pending',
    detectedAt: '2026-11-01T09:00:00.000Z',
    ...extra,
  });

  test('a property with `psr` shows the stored suggestions and a summary to copy', () => {
    const stored = [{ id: 'oxygen-use', need: 'Oxygen use', why: 'I am on oxygen at home.' }];
    const view = buildView(property({ psr: stored }));
    assert.deepEqual(view.psr, stored);
    assert.match(view.psrSummary, /^Possible Priority Services Register needs/);
    assert.match(view.psrSummary, /- Oxygen use: customer wrote "I am on oxygen at home\."/);
    assert.ok(view.reply.endsWith(PSR_REPLY));
  });

  test('an older property without `psr` still loads, with suggestions from its signals', () => {
    const view = buildView(property({ version: 2 }));
    assert.equal(view.state, 'signals');
    assert.deepEqual(view.psr.map((p) => p.id), ['oxygen-use']);
  });

  test('a stored empty list is respected (nothing is worked out again)', () => {
    const view = buildView(property({ psr: [] }));
    assert.deepEqual(view.psr, []);
    assert.equal(view.psrSummary, '');
    assert.ok(!view.reply.includes('Priority Services Register'));
  });

  test('broken stored entries are dropped', () => {
    assert.deepEqual(cleanPsr([null, 'x', { need: '' }, { need: 'Blind', why: 3 }, { need: 'Blind', why: 'q', code: 7, extra: 1 }]), [
      { need: 'Blind', why: 'q' },
    ]);
    assert.equal(cleanPsr(undefined), null);
    assert.equal(cleanPsr({}), null);
  });

  test('psrDisplay gives the frontend what to show, with the summary prefix', () => {
    assert.deepEqual(psrDisplay({}), []);
    assert.deepEqual(psrDisplay(null), []);
    assert.deepEqual(
      psrDisplay({ psr: [{ id: 'blind', need: 'Blind', why: 'q' }, { need: 'Oxygen use', why: 'Oxygen user', summary: true }, { why: 'x' }] }),
      [
        { key: 'blind-0', need: 'Blind', why: 'q', prefix: null },
        { key: 'psr-1', need: 'Oxygen use', why: 'Oxygen user', prefix: 'Summary' },
      ]
    );
  });

  test('the summary text says when a quote came from the ticket summary', () => {
    assert.match(psrSummaryText([{ need: 'Oxygen use', why: 'Oxygen user', summary: true }]), /customer wrote in the summary "Oxygen user"/);
    assert.equal(psrSummaryText([]), '');
    assert.equal(psrSummaryText(undefined), '');
  });
});
