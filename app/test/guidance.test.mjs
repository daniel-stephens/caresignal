// Tests for guidance.js: reply selection, next step merging and reply wording.
// Run with `npm test` from app/.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CATEGORIES, detectSignals } from '../src/detection/rules.js';
import { GUIDANCE, PRIORITY, CRISIS_STEP, CRISIS_REPLY, MODERATED_STEP, buildGuidance } from '../src/detection/guidance.js';

const signal = (category, evidence = [], extra = {}) => ({ category, label: CATEGORIES[category], confidence: 'high', crisis: false, evidence, ...extra });

test('every category has next steps and a reply', () => {
  assert.deepEqual(Object.keys(GUIDANCE).sort(), Object.keys(CATEGORIES).sort());
  assert.deepEqual([...PRIORITY].sort(), Object.keys(CATEGORIES).sort());
  for (const [category, { nextSteps, reply }] of Object.entries(GUIDANCE)) {
    assert.ok(Array.isArray(nextSteps) && nextSteps.length > 0, `${category} has next steps`);
    assert.ok(typeof reply === 'string' && reply.length > 0, `${category} has a reply`);
  }
});

test('reply follows priority: abuse > medical > bereavement > financial > scams > disability', () => {
  for (let i = 0; i < PRIORITY.length; i++) {
    // Every category from i onwards, passed in reverse so input order does not matter.
    const signals = PRIORITY.slice(i).reverse().map((c) => signal(c));
    const result = buildGuidance(signals, { customerName: 'Sam' });
    assert.equal(result.category, PRIORITY[i]);
    assert.equal(result.reply, `Hi Sam,\n\n${GUIDANCE[PRIORITY[i]].reply}`);
  }
});

test('abuse reply wins over everything else', () => {
  const result = buildGuidance([signal('financial'), signal('medical'), signal('abuse')]);
  assert.equal(result.category, 'abuse');
});

test('next steps are merged in priority order without duplicates', () => {
  const result = buildGuidance([signal('disability'), signal('medical')]);
  const expected = [...new Set([...GUIDANCE.medical.nextSteps, ...GUIDANCE.disability.nextSteps])];
  assert.deepEqual(result.nextSteps, expected);
  assert.equal(new Set(result.nextSteps).size, result.nextSteps.length);
  // The Priority Services Register step is shared, so it appears once.
  assert.equal(result.nextSteps.filter((s) => s.includes('Priority Services Register')).length, 1);
});

test('missing or blank customer name falls back to "Hi there,"', () => {
  for (const options of [undefined, {}, { customerName: '' }, { customerName: '   ' }, { customerName: null }]) {
    assert.match(buildGuidance([signal('financial')], options).reply, /^Hi there,\n\n/);
  }
  assert.match(buildGuidance([signal('financial')], { customerName: '  Priya ' }).reply, /^Hi Priya,\n\n/);
});

test('no signals, or only unknown categories, give empty guidance', () => {
  for (const signals of [[], undefined, null, [{ category: 'nonsense' }]]) {
    assert.deepEqual(buildGuidance(signals), {
      category: null,
      crisis: false,
      moderatedOnly: false,
      crisisStep: null,
      nextSteps: [],
      reply: '',
    });
  }
});

test('plain category keys are accepted as signals', () => {
  assert.equal(buildGuidance(['scams', 'bereavement']).category, 'bereavement');
});

test('works with real detectSignals output', () => {
  const signals = detectSignals('My husband passed away last month and I can\'t afford the bill.');
  const result = buildGuidance(signals, { customerName: 'Jo' });
  assert.equal(result.category, 'bereavement');
  assert.ok(result.nextSteps.some((s) => s.includes('StepChange')));
  // Review item 8: bereavement and financial share one "pause" step.
  assert.equal(result.nextSteps.filter((s) => /^Pause\b/.test(s)).length, 1);
  assert.equal(result.nextSteps.filter((s) => /collections/i.test(s)).length, 1);
});

test('replies never label the customer', () => {
  const banned = ['vulnerab', 'flagged', 'flag', 'abuse', 'coercion', 'hardship', 'disab', 'scam', 'bereave', ...Object.values(CATEGORIES).map((l) => l.toLowerCase())];
  for (const [category, { reply }] of Object.entries(GUIDANCE)) {
    for (const word of banned) assert.ok(!reply.toLowerCase().includes(word), `${category} reply mentions "${word}"`);
  }
});

test('replies make no firm promises the company may not keep', () => {
  for (const [category, { reply }] of Object.entries(GUIDANCE)) {
    assert.doesNotMatch(reply, /\bwe will (waive|refund|cancel|write off|stop)\b/i, category);
    assert.doesNotMatch(reply, /\bguarantee/i, category);
  }
});

test('abuse guidance is safe if someone else reads the reply', () => {
  const { reply, nextSteps } = GUIDANCE.abuse;
  // Nothing that hints at why we are asking.
  assert.doesNotMatch(reply, /\b(safe|abuse|partner|violence|police|refuge|help ?line|worried|concern)\b/i);
  assert.match(reply, /way and time/);
  assert.ok(nextSteps.some((s) => /shared contact channels/i.test(s)));
  assert.ok(nextSteps.some((s) => /safe way and time to contact/i.test(s)));
});

test('category next steps cover UK practice', () => {
  const all = (category) => GUIDANCE[category].nextSteps.join(' ');
  assert.match(all('medical'), /Priority Services Register/);
  assert.match(all('medical'), /disconnected/);
  assert.match(all('medical'), /medical equipment/);
  assert.match(all('bereavement'), /specialist bereavement team/);
  assert.match(all('bereavement'), /Pause collections/);
  assert.match(all('bereavement'), /Hold off sending new bills/);
  assert.match(all('bereavement'), /Do not ask for documents/);
  assert.match(all('financial'), /Pause collections/);
  assert.match(all('financial'), /payment plan/);
  for (const org of ['StepChange', 'National Debtline', 'Citizens Advice']) assert.match(all('financial'), new RegExp(org));
  assert.match(all('scams'), /Stop any pending account changes or payments/);
  assert.match(all('scams'), /contact details already held/);
  assert.match(all('scams'), /Report Fraud \(the service that replaced Action Fraud\)/);
  assert.match(all('scams'), /Police Scotland/);
  assert.match(all('scams'), /trusted person/);
  assert.match(all('disability'), /communication needs/);
  assert.match(all('disability'), /Priority Services Register/);
  assert.match(all('disability'), /reasonable adjustments/);
});

test('crisis step comes first when a signal has the crisis flag', () => {
  const crisis = buildGuidance([signal('financial'), signal('medical', [], { crisis: true })]);
  assert.equal(crisis.crisis, true);
  assert.equal(crisis.nextSteps[0], CRISIS_STEP);
  assert.match(CRISIS_STEP, /Samaritans/);
  assert.match(CRISIS_STEP, /24\/7/);

  const fromText = buildGuidance(detectSignals('I have thought about self-harm since the bills started.'));
  assert.equal(fromText.nextSteps[0], CRISIS_STEP);

  // The flag decides, not the evidence text.
  const noFlag = buildGuidance([signal('medical', ['I want to end my life'])]);
  assert.equal(noFlag.crisis, false);
  assert.ok(!noFlag.nextSteps.includes(CRISIS_STEP));
});

test('crisis is found even when the crisis sentence comes after two medical sentences (review items 1 and 4)', () => {
  for (const text of [
    "I'm in hospital. I have cancer. I want to end my life.",
    "I'm in hospital. I've had a stroke. I don’t want to be here anymore.",
    "I'm on dialysis. I'm seriously ill. I want to die.",
  ]) {
    const result = buildGuidance(detectSignals(text));
    assert.equal(result.crisis, true, text);
    assert.equal(result.nextSteps[0], CRISIS_STEP, text);
    assert.match(result.reply, /Samaritans/, text);
  }
});

test('crisis step covers immediate danger (review item 3)', () => {
  assert.match(CRISIS_STEP, /immediate risk to life, contact the emergency services/);
});

test('crisis reply replaces the routine reply, except for abuse (review item 2)', () => {
  const result = buildGuidance([signal('medical', [], { crisis: true }), signal('financial')], { customerName: 'Sam' });
  assert.equal(result.category, 'medical');
  assert.equal(result.reply, `Hi Sam,\n\n${CRISIS_REPLY}`);
  assert.match(CRISIS_REPLY, /Samaritans/);
  assert.doesNotMatch(CRISIS_REPLY, /supply|equipment|bill|payment/i);
  assert.doesNotMatch(CRISIS_REPLY, /\d/);
  assert.ok(CRISIS_REPLY.length < 300, 'crisis reply is short');

  // The abuse reply stays, because it is the only one safe if someone else reads it.
  const abuse = buildGuidance([signal('abuse'), signal('medical', [], { crisis: true })]);
  assert.equal(abuse.category, 'abuse');
  assert.equal(abuse.reply, `Hi there,\n\n${GUIDANCE.abuse.reply}`);
  assert.equal(abuse.nextSteps[0], CRISIS_STEP);
});

test('a low confidence signal does not pick the reply over a confident one (review item 5)', () => {
  const sick = buildGuidance(detectSignals("I'm sick of waiting. I can't pay this bill."));
  assert.equal(sick.category, 'financial');
  assert.doesNotMatch(sick.reply, /medical equipment/);
  // Low confidence next steps are still listed.
  assert.ok(sick.nextSteps.some((s) => /medical equipment/.test(s)));

  const death = buildGuidance(detectSignals("This is the death of customer service. I can't afford to pay."));
  assert.equal(death.category, 'financial');
  assert.doesNotMatch(death.reply, /sorry for your loss/);

  // Priority still holds inside a confidence tier, and low wins when it is all there is.
  assert.equal(buildGuidance([signal('scams', [], { confidence: 'low' }), signal('medical', [], { confidence: 'low' })]).category, 'medical');
  assert.equal(buildGuidance([signal('medical', [], { confidence: 'low' }), signal('disability', [], { confidence: 'medium' })]).category, 'disability');
});

test('abuse and scams next steps do not contradict each other (review item 6)', () => {
  const both = buildGuidance(detectSignals('I was scammed and my husband controls all my money.'));
  assert.equal(both.category, 'abuse');
  const verify = both.nextSteps.filter((s) => /contact details already held/.test(s));
  assert.equal(verify.length, 1);
  assert.match(verify[0], /unless those details may be shared with someone else/);

  const scamsOnly = buildGuidance([signal('scams')]);
  assert.ok(scamsOnly.nextSteps.some((s) => /contact details already held/.test(s) && !/unless/.test(s)));
});

test('scams reply does not presume a scam or that the customer cannot cope (review item 7)', () => {
  const { reply } = buildGuidance(detectSignals("I don't understand my bill"));
  assert.match(reply, /step by step/);
  assert.doesNotMatch(reply, /out of the blue|cold call|fraud|contacts you/i);
  assert.doesNotMatch(reply, /we can look at setting that up/);
});

test('unexpected input does not throw', () => {
  for (const signals of ['abuse', { category: 'abuse' }, 42, [null, 7, 'nonsense', { category: 'toString' }], [{ category: 'medical', evidence: 'a string' }]]) {
    assert.doesNotThrow(() => buildGuidance(signals));
  }
  assert.equal(buildGuidance('abuse').category, null);
  assert.equal(buildGuidance([{ category: 'medical', evidence: 'a string' }]).category, 'medical');
});

test('abuse next steps signpost support by name only', () => {
  const all = GUIDANCE.abuse.nextSteps.join(' ');
  assert.match(all, /National Domestic Abuse Helpline \(run by Refuge\)/);
  assert.match(all, /Surviving Economic Abuse/);
  assert.match(all, /confirmed is safe/);
});

test('replies soften small promises', () => {
  assert.match(GUIDANCE.abuse.reply, /we'll do our best to stick to that/);
  assert.doesNotMatch(GUIDANCE.bereavement.reply, /no rush with anything/);
});

test('no phone numbers anywhere in guidance', () => {
  const text = [CRISIS_STEP, CRISIS_REPLY, ...Object.values(GUIDANCE).flatMap((g) => [g.reply, ...g.nextSteps])].join('\n');
  // Any run of 3+ digits (allowing spaces/dashes) would look like a number.
  assert.doesNotMatch(text, /\d[\d\s-]{2,}\d/);
  assert.doesNotMatch(text, /\b(0800|0808|116 ?123|999|111)\b/);
});

// ---------------------------------------------------------------------------
// Blocked AI check (issue #19, PR #21 review): the moderation signal
// ---------------------------------------------------------------------------

const MODERATED = { category: 'medical', label: CATEGORIES.medical, confidence: 'high', crisis: true, evidence: [], reason: 'moderated' };

test('a blocked AI check on its own gives the read-the-ticket step, no crisis reply and no medical steps', () => {
  const result = buildGuidance([MODERATED]);
  assert.equal(result.crisis, true);
  assert.equal(result.moderatedOnly, true);
  assert.equal(result.crisisStep, MODERATED_STEP);
  assert.deepEqual(result.nextSteps, [MODERATED_STEP]);
  assert.equal(result.category, null);
  assert.equal(result.reply, '');
  assert.ok(!result.nextSteps.includes(CRISIS_STEP));
  for (const step of GUIDANCE.medical.nextSteps) assert.ok(!result.nextSteps.includes(step), step);
  assert.match(MODERATED_STEP, /Read the ticket carefully/);
  assert.match(MODERATED_STEP, /crisis and escalation procedure/);
});

test('a blocked AI check with another real signal keeps that signal but never the crisis reply', () => {
  const result = buildGuidance([MODERATED, signal('financial', ['I cannot pay'])]);
  assert.equal(result.moderatedOnly, true);
  assert.equal(result.nextSteps[0], MODERATED_STEP);
  assert.equal(result.category, 'financial');
  assert.ok(result.reply.includes(GUIDANCE.financial.reply));
  assert.ok(!result.reply.includes(CRISIS_REPLY));
  for (const step of GUIDANCE.medical.nextSteps) {
    if (!GUIDANCE.financial.nextSteps.includes(step)) assert.ok(!result.nextSteps.includes(step), step);
  }
});

test('a blocked AI check merged into a medical signal the rules found keeps the medical steps, without the crisis reply', () => {
  const result = buildGuidance([{ ...MODERATED, evidence: ['my inhaler ran out'] }]);
  assert.equal(result.moderatedOnly, true);
  assert.equal(result.nextSteps[0], MODERATED_STEP);
  assert.equal(result.category, 'medical');
  assert.ok(result.reply.includes(GUIDANCE.medical.reply));
  assert.ok(!result.reply.includes(CRISIS_REPLY));
});

test('a real crisis next to a blocked AI check still gets the full crisis guidance', () => {
  const result = buildGuidance([MODERATED, signal('financial', ['I want to end it'], { crisis: true })]);
  assert.equal(result.moderatedOnly, false);
  assert.equal(result.crisisStep, CRISIS_STEP);
  assert.equal(result.nextSteps[0], CRISIS_STEP);
  assert.ok(!result.nextSteps.includes(MODERATED_STEP));
  assert.ok(result.reply.includes(CRISIS_REPLY));
});
