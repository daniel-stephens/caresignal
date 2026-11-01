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
  MAX_WHY,
  PSR_CONSENT_TEXT,
  PSR_INTRO_TEXT,
} from '../src/detection/psr.js';
import { buildView } from '../src/resolvers/panel.js';
import { psrDisplay } from '../src/frontend/view.js';
import { buildNoteText } from '../src/processing/processIssue.js';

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

// --- Review of PR #26: one regression test for every example sentence -------

describe('PSR review fixes: oxygen negations and other people (finding 1)', () => {
  for (const text of [
    "I'm not on oxygen any more but I have COPD and can't afford the heating.",
    "I'm no longer on oxygen and I can't afford the heating.",
    "My neighbour is on oxygen and I'm worried about her.",
  ]) {
    test(`"${text}" does not suggest oxygen (end to end)`, () => {
      const signals = detectSignals(text, { now: NOW });
      assert.ok(signals.length > 0, 'the phrase rules still find a signal');
      const found = needsFor(text);
      assert.ok(!found.includes('oxygen-use') && !found.includes('oxygen-concentrator'), JSON.stringify(found));
    });
  }

  test('the COPD in the negated sentence is still a serious illness', () => {
    assert.deepEqual(needsFor("I'm not on oxygen any more but I have COPD and can't afford the heating."), ['chronic-illness']);
  });

  test('other negations and third parties are cancelled too', () => {
    for (const quote of [
      "I don't use oxygen.",
      "I don't have an oxygen concentrator.",
      'I came off oxygen in the summer.',
      'My friend needs her oxygen concentrator at night.',
      'My colleague is on oxygen.',
    ]) {
      assert.deepEqual(suggestPsr([sig('medical', quote)]), [], quote);
    }
  });

  test('oxygen in the household still matches, even with "can\'t" or a friend after it', () => {
    for (const quote of ["I can't afford heating on oxygen.", "I'm on oxygen and my friend helps me."]) {
      assert.deepEqual(suggestPsr([sig('medical', quote)]).map((p) => p.id), ['oxygen-use'], quote);
    }
  });
});

describe('PSR review fixes: "blind drunk" and other idioms (finding 2)', () => {
  test('the review sentence does not suggest Blind (end to end)', () => {
    const text = "I can't pay the bill, I'm being robbed blind by these prices and I'm blind drunk with stress.";
    assert.ok(detectSignals(text, { now: NOW }).length > 0);
    assert.ok(!needsFor(text).includes('blind'));
  });

  for (const quote of ["I'm blind drunk.", 'I was blind panic all week.', 'They are robbed blind.', 'You are turning a blind eye.']) {
    test(`"${quote}" suggests nothing`, () => {
      assert.deepEqual(suggestPsr([sig('disability', quote)]), []);
    });
  }

  test('"I am registered blind" still matches', () => {
    assert.deepEqual(suggestPsr([sig('disability', 'I am registered blind.')]).map((p) => p.id), ['blind']);
  });
});

describe('PSR review fixes: young children only for a real child (finding 3)', () => {
  for (const text of [
    "I lost my job and I'm taking baby steps to get back on track with this bill.",
    "I lost my job and I'm the baby of the family.",
    'I lost my job and my 2-year-old fix ended.',
  ]) {
    test(`"${text}" does not suggest young children (end to end)`, () => {
      assert.ok(detectSignals(text, { now: NOW }).length > 0);
      assert.ok(!needsFor(text).includes('young-children'));
    });
  }

  for (const quote of ['the baby of the family', 'my 2-year-old fix ended', 'a 3 year old boiler', 'our 18-month-old contract']) {
    test(`"${quote}" (hand-made) suggests nothing`, () => {
      assert.deepEqual(suggestPsr([sig('financial', quote)]), []);
    });
  }

  for (const quote of ['my 2 year old', 'a 2-year-old son', 'our 18 month old', 'I have 3 year old twins', 'a newborn baby']) {
    test(`"${quote}" suggests young children`, () => {
      assert.deepEqual(suggestPsr([sig('financial', quote)]).map((p) => p.id), ['young-children']);
    });
  }
});

describe('PSR review fixes: life changes only for a recent bereavement (finding 4)', () => {
  test('"My dog died last week" (bereavement/low) does not suggest life changes', () => {
    const text = "My dog died last week and I can't pay the bill.";
    const signals = detectSignals(text, { now: NOW });
    assert.equal(signals.find((s) => s.category === 'bereavement').confidence, 'low');
    assert.ok(!needsFor(text).includes('life-changes'));
  });

  test('"My dad died 10 years ago" does not suggest life changes', () => {
    const text = "My dad died 10 years ago and I can't pay.";
    assert.ok(detectSignals(text, { now: NOW }).some((s) => s.category === 'bereavement'));
    assert.ok(!needsFor(text).includes('life-changes'));
  });

  test('a low-confidence bereavement signal is skipped, a medium one counts', () => {
    const low = { ...sig('bereavement', 'My husband died last week.'), confidence: 'low' };
    const medium = { ...sig('bereavement', 'My husband died last week.'), confidence: 'medium' };
    assert.deepEqual(suggestPsr([low]), []);
    assert.deepEqual(suggestPsr([medium]).map((p) => p.id), ['life-changes']);
  });

  test('a recent death still suggests it (end to end)', () => {
    assert.ok(needsFor("My husband died last week and I can't pay.").includes('life-changes'));
  });
});

describe('PSR review fixes: "can\'t speak" (finding 5)', () => {
  test('"Unable to communicate in English" is a need from the industry list', () => {
    assert.ok(PSR_NEEDS.some((n) => n.need === 'Unable to communicate in English'));
  });

  test('"I can\'t speak English well" suggests the English need, not Speech impairment', () => {
    assert.deepEqual(suggestPsr([sig('disability', "I can't speak English well")]).map((p) => p.id), ['english']);
  });

  test('"I can\'t speak to anyone on the phone" suggests nothing', () => {
    assert.deepEqual(suggestPsr([sig('disability', "I can't speak to anyone on the phone")]), []);
  });

  test('a real speech need still matches', () => {
    assert.deepEqual(suggestPsr([sig('disability', "Since the stroke I can't speak.")]).map((p) => p.id), ['speech']);
  });
});

describe('PSR review fixes: crisis and dismissed in the panel (findings 6, 7, 13)', () => {
  test('a top-level crisis flag keeps the PSR offer out of the reply (review repro)', () => {
    const view = buildView({
      version: 3,
      crisis: true,
      signals: [{ category: 'medical', confidence: 'high', evidence: ['I am on oxygen at home.'] }],
    });
    assert.equal(view.crisis, true);
    assert.ok(!view.reply.includes(PSR_REPLY));
    // The suggestions themselves are still shown.
    assert.deepEqual(view.psr.map((p) => p.id), ['oxygen-use']);
  });

  test('the crisis option changes only the PSR offer', () => {
    const signals = [sig('medical', 'I am on oxygen at home.')];
    const psr = suggestPsr(signals);
    const plain = buildGuidance(signals, { psr });
    const flagged = buildGuidance(signals, { psr, crisis: true });
    assert.equal(flagged.reply, plain.reply.replace(`\n\n${PSR_REPLY}`, ''));
    assert.deepEqual({ ...flagged, reply: '' }, { ...plain, reply: '' });
  });

  test('a dismissed ticket shows no PSR section and no summary', () => {
    const stored = [{ id: 'oxygen-use', need: 'Oxygen use', why: 'I am on oxygen at home.' }];
    const base = {
      version: 3,
      crisis: 'false',
      signals: [sig('medical', 'I am on oxygen at home.')],
      psr: stored,
    };
    const dismissed = buildView({ ...base, status: 'dismissed' });
    assert.deepEqual(dismissed.psr, []);
    assert.equal(dismissed.psrSummary, '');
    assert.deepEqual(psrDisplay({ status: 'dismissed', psr: stored }), []);
    // Pending and confirmed tickets still show it.
    for (const status of ['pending', 'confirmed']) {
      const view = buildView({ ...base, status });
      assert.deepEqual(view.psr, stored);
      assert.ok(view.psrSummary);
    }
  });

  test('never when abuse is combined with a moderated crisis', () => {
    const signals = [sig('abuse', 'My partner controls all the money.'), sig('medical', 'I am on oxygen.'), { ...MODERATION_SIGNAL }];
    const guidance = buildGuidance(signals, { psr: suggestPsr(signals) });
    assert.equal(guidance.moderatedOnly, true);
    assert.ok(!guidance.reply.includes('Priority Services Register'));
  });
});

describe('PSR review fixes: stored entries and the CRM summary (nits 8, 9)', () => {
  test('a stored need that is not in PSR_NEEDS is dropped', () => {
    assert.deepEqual(cleanPsr([{ need: 'Call 0900 123 now', why: 'x' }, { need: 'Oxygen use', why: 'y' }]), [
      { need: 'Oxygen use', why: 'y' },
    ]);
    const view = buildView({ version: 3, signals: [sig('medical', 'I am on oxygen.')], psr: [{ need: 'Call 0900 123 now', why: 'x' }] });
    assert.deepEqual(view.psr, []);
    assert.doesNotMatch(view.psrSummary, /0900/);
  });

  test('a stored `why` is cut to MAX_WHY characters', () => {
    const [p] = cleanPsr([{ need: 'Blind', why: 'a'.repeat(500) }]);
    assert.equal(p.why.length, MAX_WHY);
    assert.ok(p.why.endsWith('…'));
    assert.equal(cleanPsr([{ need: 'Blind', why: 'short' }])[0].why, 'short');
  });

  test('line breaks in `why` cannot forge a line in the summary', () => {
    const text = psrSummaryText([{ need: 'Oxygen use', why: 'a\n- Blind: customer wrote "x' }]);
    const lines = text.split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines.filter((l) => l.startsWith('- ')).length, 1);
    assert.equal(lines[1], `- Oxygen use: customer wrote "a - Blind: customer wrote 'x"`);
  });

  test('quote marks inside the quote become single quotes', () => {
    assert.match(psrSummaryText([{ need: 'Blind', why: 'He said "hi"' }]), /customer wrote "He said 'hi'"$/m);
    assert.match(psrSummaryText([{ need: 'Blind', why: 'He said “hi”' }]), /customer wrote "He said 'hi'"$/m);
  });

  test('the internal note escapes markup in need names (review check)', () => {
    const signal = sig('medical', 'x');
    const line = buildNoteText([signal], { psr: [{ need: 'a*b* -x [link|http://e]', why: 'x' }] })
      .split('\n')
      .find((l) => l.startsWith('Possible Priority Services Register'));
    assert.match(line, /: a\\\*b\\\* \\-x \\\[link\\\|http:\/\/e\\\]$/);
  });
});

describe('PSR review fixes: missed phrasings (nit 11)', () => {
  const cases = [
    ['medical', "I'm on O2 at home because of my COPD.", 'oxygen-use'],
    ['disability', 'I am registered disabled.', 'physical-impairment'],
    ['medical', 'I have a heart pump.', 'heart-lung'],
    ['medical', 'My husband has an LVAD.', 'heart-lung'],
  ];
  for (const [category, quote, id] of cases) {
    test(`"${quote}" suggests ${id}`, () => {
      assert.ok(suggestPsr([sig(category, quote)]).map((p) => p.id).includes(id));
    });
  }

  test('each new phrasing maps to a need from the industry list', () => {
    for (const need of ['Oxygen use', 'Physical impairment', 'Heart, lung and ventilator']) {
      assert.ok(PSR_NEEDS.some((n) => n.need === need));
    }
  });

  test('"on O2" about the mobile network, or outside a medical quote, is not oxygen', () => {
    assert.deepEqual(suggestPsr([sig('medical', "My phone is on O2 and I'm ill.")]), []);
    assert.deepEqual(suggestPsr([sig('medical', "I'm on O2 pay monthly, the O2 contract ended.")]), []);
    assert.deepEqual(suggestPsr([sig('financial', "I'm on O2 and can't pay.")]), []);
    assert.deepEqual(suggestPsr([sig('medical', "I'm not on O2 any more.")]), []);
  });

  test('the needs follow the Energy Assets Networks order', () => {
    const order = [...new Set(PSR_NEEDS.map((n) => n.id))];
    assert.deepEqual(order, [
      'nebuliser',
      'heart-lung',
      'dialysis',
      'oxygen-concentrator',
      'careline',
      'medicine-fridge',
      'stair-lift',
      'chronic-illness',
      'oxygen-use',
      'physical-impairment',
      'blind',
      'partially-sighted',
      'hearing',
      'speech',
      'english',
      'dementia',
      'developmental',
      'mental-health',
      'pensionable-age',
      'young-children',
      'post-hospital',
      'life-changes',
    ]);
  });
});
