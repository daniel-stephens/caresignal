// Tests for guidance.js: reply selection, next step merging and reply wording.
// Run with `npm test` from app/.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CATEGORIES, detectSignals } from '../src/detection/rules.js';
import { GUIDANCE, PRIORITY, CRISIS_STEP, buildGuidance } from '../src/detection/guidance.js';

const signal = (category, evidence = []) => ({ category, label: CATEGORIES[category], confidence: 'high', evidence });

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
    assert.deepEqual(buildGuidance(signals), { category: null, nextSteps: [], reply: '' });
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
  assert.match(all('bereavement'), /Pause bills and collections/);
  assert.match(all('bereavement'), /Do not ask for documents/);
  assert.match(all('financial'), /Pause collections/);
  assert.match(all('financial'), /payment plan/);
  for (const org of ['StepChange', 'National Debtline', 'Citizens Advice']) assert.match(all('financial'), new RegExp(org));
  assert.match(all('scams'), /Stop any pending account changes or payments/);
  assert.match(all('scams'), /contact details already held/);
  assert.match(all('scams'), /Action Fraud/);
  assert.match(all('scams'), /trusted person/);
  assert.match(all('disability'), /communication needs/);
  assert.match(all('disability'), /Priority Services Register/);
  assert.match(all('disability'), /reasonable adjustments/);
});

test('crisis step comes first when medical evidence mentions suicide or self-harm', () => {
  const crisis = buildGuidance([signal('financial'), signal('medical', ['Some days I don\'t want to be here anymore.'])]);
  assert.equal(crisis.nextSteps[0], CRISIS_STEP);
  assert.match(CRISIS_STEP, /Samaritans/);
  assert.match(CRISIS_STEP, /24\/7/);

  const fromText = buildGuidance(detectSignals('I have thought about self-harm since the bills started.'));
  assert.equal(fromText.nextSteps[0], CRISIS_STEP);

  const noCrisis = buildGuidance([signal('medical', ['I am on dialysis at home.'])]);
  assert.ok(!noCrisis.nextSteps.includes(CRISIS_STEP));

  // Only medical evidence triggers it.
  const otherCategory = buildGuidance([signal('financial', ['I want to end my life'])]);
  assert.ok(!otherCategory.nextSteps.includes(CRISIS_STEP));
});

test('no phone numbers anywhere in guidance', () => {
  const text = [CRISIS_STEP, ...Object.values(GUIDANCE).flatMap((g) => [g.reply, ...g.nextSteps])].join('\n');
  // Any run of 3+ digits (allowing spaces/dashes) would look like a number.
  assert.doesNotMatch(text, /\d[\d\s-]{2,}\d/);
  assert.doesNotMatch(text, /\b(0800|0808|116 ?123|999|111)\b/);
});
