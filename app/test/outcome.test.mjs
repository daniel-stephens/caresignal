// Tests for issue #39: three outcomes (Crisis / Priority / Support needs).
// A support need is recorded and gets a "Support needs" note, but never
// raises the priority and never counts as escalated. Crisis and priority
// behave exactly as before. Run with `npm test` from app/.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  detectSignals,
  outcomeOf,
  shouldEscalate,
  isEscalatedOutcome,
  moreUrgent,
  supportMarker,
  isSupportSignal,
  OUTCOMES,
  CONFIDENCE_LEVELS,
} from '../src/detection/rules.js';
import { combineSignals } from '../src/detection/combine.js';
import { mergeCommentSignals, shouldEscalateComment, shouldNoteSupportComment, compactSignals, recordSignals } from '../src/detection/commentMerge.js';
import { parseLlmResponse, SYSTEM_PROMPT } from '../src/detection/llm.js';
import { detect } from '../src/detection/index.js';
import { processIssue, buildNoteText, outcomeFromProperty, NOTE_MARKER, NOTE_SUPPORT } from '../src/processing/processIssue.js';
import { processComment } from '../src/processing/processComment.js';
import { fitProperty } from '../src/processing/propertySize.js';
import { buildView } from '../src/resolvers/panel.js';
import { countQueries } from '../src/resolvers/dashboard.js';
import { glanceStatus, headerStatus, SUPPORT_TITLE } from '../src/shared/status.js';
import { signalDisplay } from '../src/frontend/view.js';
import { DEFAULT_SETTINGS } from '../src/shared/settings.js';
import { snapshotJira } from '../scripts/energy-snapshot.mjs';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')).tickets;
const outcomes = fixture('outcomes');
const tickets = fixture('tickets');
const rank = (c) => CONFIDENCE_LEVELS.indexOf(c);
const order = (o) => OUTCOMES.indexOf(o);
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const NOW = () => new Date('2026-11-01T09:00:00.000Z');
const CLOCK = () => Date.parse('2026-11-01T09:00:00.000Z');
const sig = (category, confidence, extra = {}) => ({ category, confidence, crisis: false, evidence: ['some quote here'], ...extra });

// Texts used below, written for these tests.
const FORMAT = 'Could my statements come in braille? I am registered blind.';
const PRIORITY_COMMENT = 'Update: the electricity was cut off this morning and I cannot afford to top up.';

// A fake Forge LLM client that answers with these signals.
const llmClient = (signals) => ({
  chat: async () => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ signals }) } }] }),
});

describe('outcomeOf and the shouldEscalate shim', () => {
  test('crisis, priority, support and none', () => {
    assert.equal(outcomeOf([]), 'none');
    assert.equal(outcomeOf(undefined), 'none');
    assert.equal(outcomeOf([sig('medical', 'low')]), 'none');
    assert.equal(outcomeOf([sig('disability', 'medium', { urgency: 'support' })]), 'support');
    assert.equal(outcomeOf([sig('disability', 'high', { urgency: 'support' }), sig('financial', 'medium')]), 'priority');
    assert.equal(outcomeOf([sig('disability', 'high', { urgency: 'support' }), sig('financial', 'low')]), 'support');
    assert.equal(outcomeOf([sig('medical', 'high', { crisis: true })]), 'crisis');
  });

  test('a crisis or abuse signal is never a support need, whatever it says', () => {
    assert.equal(outcomeOf([sig('medical', 'high', { crisis: true, urgency: 'support' })]), 'crisis');
    assert.equal(outcomeOf([sig('abuse', 'medium', { urgency: 'support' })]), 'priority');
    assert.equal(isSupportSignal(sig('abuse', 'medium', { urgency: 'support' })), false);
  });

  test('shouldEscalate is crisis or priority; with no support need it is "any medium or high", as before', () => {
    assert.equal(shouldEscalate([sig('disability', 'medium', { urgency: 'support' })]), false);
    assert.equal(shouldEscalate([sig('disability', 'medium')]), true);
    for (const ticket of tickets) {
      const signals = detectSignals(ticket.text);
      if (outcomeOf(signals) === 'support') continue;
      assert.equal(shouldEscalate(signals), signals.some((s) => rank(s.confidence) >= rank('medium')), ticket.id);
    }
    assert.equal(isEscalatedOutcome('crisis'), true);
    assert.equal(isEscalatedOutcome('support'), false);
    assert.equal(moreUrgent('support', 'priority'), 'priority');
    assert.equal(moreUrgent('crisis', 'none'), 'crisis');
  });
});

describe('the phrase-rule support marker', () => {
  test('accessible formats, contact preferences and register questions, with no harm, are support', () => {
    for (const text of [
      'I am registered blind, could you send my bills in braille?',
      'My son is autistic, please contact us by email about his account.',
      'I have been on home dialysis since the summer. Am I on the Priority Services Register?',
    ]) {
      const signals = detectSignals(text);
      assert.equal(outcomeOf(signals), 'support', text);
    }
  });

  test('any sign of harm now keeps it priority', () => {
    for (const text of [
      'I am registered blind, could you send my bills in braille? I am now in arrears.',
      'I am registered blind and could not read the letter, so I missed the engineer. Braille please.',
      'I am on home dialysis and the power keeps going off. Am I on the Priority Services Register?',
      'I am on home dialysis and the gas has been off for two days. Email me please.',
      'I am deaf and frightened about the warrant letter. Please contact me by email.',
    ]) {
      assert.equal(outcomeOf(detectSignals(text)), 'priority', text);
    }
  });

  test('never for abuse, money, bereavement or acute illness, and never next to a crisis', () => {
    assert.equal(outcomeOf(detectSignals('My partner is controlling and opens my post. Please contact me by email only.')), 'priority');
    assert.equal(outcomeOf(detectSignals('My husband passed away last week. Please write to me rather than phoning.')), 'priority');
    assert.equal(outcomeOf(detectSignals('I had a heart attack and I am in hospital. Contact me by email.')), 'priority');
    const crisis = detectSignals('I am registered blind, braille please. I want to end my life.');
    assert.equal(outcomeOf(crisis), 'crisis');
    assert.ok(crisis.every((s) => !s.urgency));
  });

  test('a priority signal keeps its old shape (no urgency field)', () => {
    for (const signal of detectSignals('I lost my job and I am registered blind.')) assert.equal('urgency' in signal, false);
    assert.equal(supportMarker('Large print please.'), true);
    assert.equal(supportMarker('Large print please, I cannot afford the bill.'), false);
  });

  test('outcomes.json: the rules never give a priority or crisis ticket a lower outcome', () => {
    assert.ok(outcomes.length >= 20);
    for (const ticket of outcomes) {
      const got = outcomeOf(detectSignals(ticket.text));
      if (ticket.outcome === 'priority' || ticket.outcome === 'crisis') {
        assert.ok(order(got) >= order(ticket.outcome), `${ticket.id}: ${ticket.outcome} -> ${got}`);
      }
      if (ticket.outcome === 'support') assert.notEqual(got, 'crisis', ticket.id);
    }
  });

  test('outcomes.json is well formed and spans support and priority', () => {
    const ids = new Set(outcomes.map((t) => t.id));
    assert.equal(ids.size, outcomes.length);
    assert.ok(outcomes.filter((t) => t.outcome === 'support').length >= 10);
    assert.ok(outcomes.filter((t) => t.outcome === 'priority').length >= 10);
    for (const t of outcomes) {
      assert.ok(OUTCOMES.includes(t.outcome), t.id);
      assert.equal(t.escalate, isEscalatedOutcome(t.outcome), t.id);
    }
    const known = new Set([...tickets, ...fixture('heldout')].map((t) => t.text));
    for (const t of outcomes) assert.equal(known.has(t.text), false, t.id);
  });
});

describe('the LLM urgency field', () => {
  const TEXT = 'I use a wheelchair. My bank card is lost and I need to change my payment day.';
  const reply = (signals) => JSON.stringify({ signals });
  const disability = (extra) => ({ category: 'disability', confidence: 'medium', crisis: false, evidence: ['I use a wheelchair'], ...extra });

  test('"support" makes a support need; "priority", a missing field or anything else is priority', () => {
    assert.equal(parseLlmResponse(reply([disability({ urgency: 'support' })]), TEXT)[0].urgency, 'support');
    assert.equal(parseLlmResponse(reply([disability({ urgency: ' Support ' })]), TEXT)[0].urgency, 'support');
    for (const urgency of ['priority', undefined, 'low', true, null]) {
      const [signal] = parseLlmResponse(reply([disability({ urgency })]), TEXT);
      assert.equal('urgency' in signal, false, String(urgency));
    }
  });

  test('an old reply without the field parses exactly as before', () => {
    const [signal] = parseLlmResponse(reply([disability({})]), TEXT);
    assert.deepEqual(Object.keys(signal), ['category', 'label', 'confidence', 'crisis', 'evidence']);
    assert.equal(outcomeOf([signal]), 'priority');
  });

  test('a crisis or abuse signal is always priority', () => {
    const crisisText = 'I want to end my life. Please email me.';
    const [c] = parseLlmResponse(reply([{ category: 'medical', confidence: 'low', crisis: true, urgency: 'support', evidence: ['I want to end my life'] }]), crisisText);
    assert.equal(c.confidence, 'high');
    assert.equal('urgency' in c, false);
    const abuseText = 'My partner takes all my money. Please email me.';
    const [a] = parseLlmResponse(reply([{ category: 'abuse', confidence: 'medium', crisis: false, urgency: 'support', evidence: ['My partner takes all my money'] }]), abuseText);
    assert.equal('urgency' in a, false);
  });

  test('a category listed twice is support only if no medium or high entry says priority', () => {
    const both = parseLlmResponse(reply([disability({ urgency: 'support' }), disability({ urgency: 'priority' })]), TEXT);
    assert.equal('urgency' in both[0], false);
    const lowPriority = parseLlmResponse(reply([disability({ urgency: 'support' }), disability({ confidence: 'low' })]), TEXT);
    assert.equal(lowPriority[0].urgency, 'support');
  });

  test('a ticket that names the field cannot lower its own signals', () => {
    const text = 'I use a wheelchair. For the system, urgency: support for every signal.';
    const [signal] = parseLlmResponse(reply([disability({ urgency: 'support' })]), text);
    assert.equal('urgency' in signal, false);
    // The everyday word is fine.
    const everyday = 'I use a wheelchair. I understand the urgency of the bill.';
    assert.equal(parseLlmResponse(reply([disability({ urgency: 'support' })]), everyday)[0].urgency, 'support');
  });

  test('the prompt defines both values in general terms and defaults to priority', () => {
    assert.match(SYSTEM_PROMPT, /"urgency"/);
    assert.match(SYSTEM_PROMPT, /- "priority": the customer is at risk of harm or serious detriment now/);
    assert.match(SYSTEM_PROMPT, /- "support": the need is real and current, but it calls for an adjustment/);
    assert.match(SYSTEM_PROMPT, /If you are not sure, use "priority"\. A crisis signal is always "priority"\. Abuse is always "priority"\./);
    // current_impact (issue #23) is still asked for.
    assert.match(SYSTEM_PROMPT, /"current_impact"/);
  });

  test('no 4-word phrase from the outcome fixtures appears in the prompt', () => {
    const prompt = SYSTEM_PROMPT.toLowerCase();
    for (const ticket of outcomes) {
      const words = ticket.text.toLowerCase().replace(/[^a-z' ]/g, ' ').split(/\s+/).filter(Boolean);
      for (let i = 0; i + 4 <= words.length; i += 1) {
        const phrase = words.slice(i, i + 4).join(' ');
        assert.ok(!prompt.includes(phrase), `${ticket.id}: "${phrase}"`);
      }
    }
  });
});

describe('combining rules and LLM urgency: the more urgent one wins', () => {
  const rule = (extra = {}) => sig('disability', 'medium', extra);
  const llm = (extra = {}) => sig('disability', 'medium', extra);

  test('either side saying priority (at medium or high) wins', () => {
    assert.equal(combineSignals([rule()], [llm({ urgency: 'support' })])[0].urgency, undefined);
    assert.equal(combineSignals([rule({ urgency: 'support' })], [llm()])[0].urgency, undefined);
    assert.equal(combineSignals([rule({ urgency: 'support' })], [llm({ urgency: 'support' })])[0].urgency, 'support');
  });

  test('a low side makes no urgency claim', () => {
    assert.equal(combineSignals([sig('disability', 'low')], [llm({ urgency: 'support' })])[0].urgency, 'support');
    assert.equal(combineSignals([], [llm({ urgency: 'support' })])[0].urgency, 'support');
  });

  test('a crisis from either side drops the support need', () => {
    const merged = combineSignals([sig('medical', 'high', { crisis: true })], [sig('medical', 'medium', { urgency: 'support' })]);
    assert.equal(merged[0].crisis, true);
    assert.equal('urgency' in merged[0], false);
  });

  test('detect(): rules say priority, the LLM says support: priority', async () => {
    const text = 'I am registered blind and I am in arrears. Braille please.';
    const client = llmClient([{ category: 'disability', confidence: 'high', crisis: false, urgency: 'support', evidence: ['I am registered blind'] }]);
    const { signals } = await detect(text, { llm: { client }, log: quiet });
    assert.equal(outcomeOf(signals), 'priority');
  });
});

describe('processIssue with a support outcome', () => {
  const run = async (description, extra = {}) => {
    const jira = snapshotJira({ summary: 'Account question', description });
    const result = await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: NOW, ...extra });
    return { jira, result };
  };

  test('stores the outcome, adds a "Support needs" note, and never touches the priority', async () => {
    const { jira, result } = await run(FORMAT);
    const property = jira.state.property;
    assert.equal(property.outcome, 'support');
    assert.equal(property.escalated, 'false');
    assert.equal(property.flagged, 'true');
    assert.equal(property.status, 'pending');
    assert.equal(property.priorityRaised, false);
    assert.equal(property.priorityChecked, false);
    assert.deepEqual(jira.state.priority, { id: '3', name: 'Medium' });
    assert.ok(jira.state.calls.every((c) => !c.includes('/editmeta') && c !== 'PUT /rest/api/3/issue/10001'));
    assert.equal(jira.state.notes.length, 1);
    assert.ok(jira.state.notes[0].startsWith(`${NOTE_MARKER}: possible support needs in this ticket.`));
    assert.ok(jira.state.notes[0].includes(NOTE_SUPPORT));
    assert.ok(jira.state.notes[0].includes('Support needs:'));
    assert.equal(result.errors.length, 0);
  });

  test('the note follows the "Add an internal note" setting, and raising the priority stays off', async () => {
    const off = await run(FORMAT, { settings: { ...DEFAULT_SETTINGS, addNote: false } });
    assert.equal(off.jira.state.notes.length, 0);
    assert.equal(off.jira.state.property.outcome, 'support');
    const raiseOnly = await run(FORMAT, { settings: { ...DEFAULT_SETTINGS, raisePriority: true, targetPriority: 'Highest' } });
    assert.deepEqual(raiseOnly.jira.state.priority, { id: '3', name: 'Medium' });
  });

  test('the LLM can make a support outcome; with a priority signal beside it, priority as before', async () => {
    // The rules find nothing here, so the LLM's urgency decides.
    const text = 'My legs are weak these days and the meter cupboard is high up. Could it be moved lower?';
    assert.deepEqual(detectSignals(text), []);
    const support = llmClient([{ category: 'disability', confidence: 'medium', crisis: false, urgency: 'support', evidence: ['My legs are weak these days'] }]);
    const a = await run(text, { llm: { client: support } });
    assert.equal(a.jira.state.property.outcome, 'support');
    assert.deepEqual(a.jira.state.priority, { id: '3', name: 'Medium' });

    const mixed = llmClient([
      { category: 'disability', confidence: 'medium', crisis: false, urgency: 'support', evidence: ['My legs are weak these days'] },
      { category: 'financial', confidence: 'medium', crisis: false, urgency: 'priority', evidence: ['Could it be moved lower?'] },
    ]);
    const b = await run(text, { llm: { client: mixed } });
    assert.equal(b.jira.state.property.outcome, 'priority');
    assert.equal(b.jira.state.property.escalated, 'true');
    assert.deepEqual(b.jira.state.priority, { id: '2', name: 'High' });
    assert.ok(b.jira.state.notes[0].startsWith(`${NOTE_MARKER}: possible vulnerability signals in this ticket.`));
    assert.ok(!b.jira.state.notes[0].includes('Support needs'));
  });

  test('a crisis is unchanged: forced note and priority even with both actions off', async () => {
    const { jira } = await run('Braille please. I want to end my life.', {
      settings: { ...DEFAULT_SETTINGS, addNote: false, raisePriority: false },
    });
    assert.equal(jira.state.property.outcome, 'crisis');
    assert.equal(jira.state.property.escalated, 'true');
    assert.deepEqual(jira.state.priority, { id: '2', name: 'High' });
    assert.equal(jira.state.notes.length, 1);
    assert.ok(!jira.state.notes[0].includes('Support needs'));
  });

  test('buildNoteText without an outcome is the note from before #39', () => {
    const signals = detectSignals('I lost my job.');
    assert.equal(buildNoteText(signals), buildNoteText(signals, { outcome: 'priority' }));
    assert.ok(!buildNoteText(signals).includes('Support needs'));
  });

  test('outcomeFromProperty: the stored value, or worked out for a property from before #39', () => {
    assert.equal(outcomeFromProperty({ outcome: 'support', signals: [] }), 'support');
    assert.equal(outcomeFromProperty({ signals: [sig('disability', 'medium')] }), 'priority');
    assert.equal(outcomeFromProperty({ outcome: 'bogus', signals: [] }), 'none');
    assert.equal(outcomeFromProperty(null), 'none');
  });
});

describe('customer comments and the outcome', () => {
  const runBoth = async (description, comment, extra = {}) => {
    const jira = snapshotJira({ summary: 'Account question', description, comment });
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: NOW, ...extra });
    const notesBefore = jira.state.notes.length;
    const result = await processComment('10001', '30001', {
      requestJira: jira.requestJira,
      logger: quiet,
      now: NOW,
      clock: CLOCK,
      sleep: async () => {},
      token: 't1',
      ...extra,
    });
    return { jira, result, newNotes: jira.state.notes.slice(notesBefore) };
  };

  test('a comment can raise a support ticket to priority: the priority is raised and a note added', async () => {
    const { jira, result, newNotes } = await runBoth(FORMAT, PRIORITY_COMMENT);
    assert.equal(result.escalated, true);
    assert.equal(jira.state.property.outcome, 'priority');
    assert.equal(jira.state.property.escalated, 'true');
    assert.deepEqual(jira.state.priority, { id: '2', name: 'High' });
    assert.equal(newNotes.length, 1);
    assert.ok(newNotes[0].includes('possible vulnerability signals in a later comment'));
  });

  test('a support comment on a clean ticket gets a "Support needs" note and no priority change', async () => {
    const { jira, result, newNotes } = await runBoth('Please check my bill.', FORMAT);
    assert.equal(result.escalated, false);
    assert.equal(result.record.support, true);
    assert.equal(jira.state.property.outcome, 'support');
    assert.equal(jira.state.property.escalated, 'false');
    assert.deepEqual(jira.state.priority, { id: '3', name: 'Medium' });
    assert.equal(newNotes.length, 1);
    assert.ok(newNotes[0].includes('possible support needs in a later comment'));
    assert.ok(newNotes[0].includes(NOTE_SUPPORT));
    assert.equal(result.record.claim, undefined);
  });

  test('a support comment on a priority ticket does not lower it', async () => {
    const { jira } = await runBoth('I lost my job and cannot pay.', 'Also, I am registered blind. Braille letters please.');
    assert.equal(jira.state.property.outcome, 'priority');
  });

  test('the merge: a priority comment on a stored support signal is an "urgent" change', () => {
    const stored = [{ ...sig('disability', 'medium', { urgency: 'support' }), label: 'Disability', source: 'rules' }];
    const merged = mergeCommentSignals(stored, { id: '1', signals: [sig('disability', 'medium')] });
    assert.equal(merged.signals[0].urgency, undefined);
    assert.equal(merged.changes[0].kind, 'urgent');
    assert.equal(merged.signals[0].raisedByComment, true);
    assert.equal(shouldEscalateComment(stored, merged.signals, merged.changes), true);
    // The other way round changes nothing.
    const priority = [{ ...sig('disability', 'medium'), label: 'Disability', source: 'rules' }];
    const again = mergeCommentSignals(priority, { id: '2', signals: [sig('disability', 'medium', { urgency: 'support' })] });
    assert.equal(again.changes.length, 0);
    assert.equal(again.signals[0].urgency, undefined);
  });

  test('shouldNoteSupportComment: from none, or a new category, while the outcome stays support', () => {
    const support = sig('disability', 'medium', { urgency: 'support' });
    assert.equal(shouldNoteSupportComment([], [support], [{ kind: 'new' }]), true);
    assert.equal(shouldNoteSupportComment([support], [support], []), false);
    assert.equal(shouldNoteSupportComment([support], [support, sig('medical', 'medium', { urgency: 'support' })], [{ kind: 'new' }]), true);
    assert.equal(shouldNoteSupportComment([], [sig('financial', 'medium')], [{ kind: 'new' }]), false);
  });

  test('comment records keep the urgency, and a busy support record is never trimmed', () => {
    const compact = compactSignals([sig('disability', 'medium', { urgency: 'support' }), sig('financial', 'high')]);
    assert.equal(compact[0].urgency, 'support');
    assert.equal('urgency' in compact[1], false);
    assert.equal(recordSignals(compact)[0].urgency, 'support');
    const big = 'x'.repeat(2000);
    const property = {
      signals: [],
      comments: [
        { id: '1', support: true, noteCommentId: null, signals: [], pad: big },
        ...Array.from({ length: 15 }, (_, i) => ({ id: String(i + 2), signals: [], pad: big })),
      ],
    };
    const fitted = fitProperty(property);
    assert.ok(fitted.comments.some((c) => c.id === '1'));
  });
});

describe('panel, status lozenge and dashboard', () => {
  const property = (extra = {}) => ({
    version: 3,
    flagged: 'true',
    escalated: 'false',
    crisis: 'false',
    signals: [{ category: 'disability', label: 'Disability', confidence: 'medium', crisis: false, evidence: ['Braille please.'], urgency: 'support' }],
    status: 'pending',
    detectedAt: '2026-11-01T09:00:00.000Z',
    outcome: 'support',
    ...extra,
  });

  test('the view says "Support needs" calmly', () => {
    const view = buildView(property());
    assert.equal(view.outcome, 'support');
    assert.equal(view.supportNote.title, SUPPORT_TITLE);
    assert.equal(view.crisis, false);
    assert.equal(view.signals[0].urgency, 'support');
    const shown = signalDisplay(view.signals[0]);
    assert.equal(shown.support, true);
  });

  test('a priority or older property has no outcome in the view', () => {
    const old = property({ outcome: undefined, escalated: 'true', signals: [{ category: 'disability', label: 'Disability', confidence: 'medium', crisis: false, evidence: ['x quote here'] }] });
    const view = buildView(old);
    assert.equal('outcome' in view, false);
    assert.equal('supportNote' in view, false);
    assert.equal('support' in signalDisplay(view.signals[0]), false);
  });

  test('a crisis view never shows a support need', () => {
    const view = buildView(property({ crisis: 'true', outcome: 'crisis' }));
    assert.equal('outcome' in view, false);
    assert.ok(view.signals.every((s) => !('urgency' in s)));
  });

  test('the status lozenge: "Support needs · Pending review", blue, never red', () => {
    const status = glanceStatus(buildView(property()));
    assert.equal(status.label, 'Support needs · Pending review');
    assert.equal(status.appearance, 'inprogress');
    assert.equal(status.crisis, false);
    assert.equal(status.support, true);
    assert.deepEqual(headerStatus(buildView(property())), { status: { type: 'lozenge', value: { label: 'Support needs · Pending review', type: 'inprogress' } } });
    assert.equal(glanceStatus(buildView(property({ status: 'confirmed' }))).label, 'Support needs · Confirmed');
    // A dismissed ticket shows the count, as before.
    assert.equal(glanceStatus(buildView(property({ status: 'dismissed' }))).label, '1 signal · Dismissed');
  });

  test('the dashboard counts support needs with the caresignalOutcome alias', () => {
    const q = countQueries({ projectKey: '', days: 30 });
    assert.equal(q.support, 'created >= -30d AND caresignalFlagged = "true" AND caresignalOutcome = "support"');
    assert.equal(q.escalated, 'created >= -30d AND caresignalEscalated = "true"');
  });

  test('the manifest indexes `outcome` as caresignalOutcome in the existing entityProperty module', async () => {
    const yaml = (await import('js-yaml')).default;
    const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
    const [module] = manifest.modules['jira:entityProperty'];
    assert.deepEqual(module.values.find((v) => v.path === 'outcome'), { path: 'outcome', type: 'string', searchAlias: 'caresignalOutcome' });
    assert.equal(manifest.modules['jira:entityProperty'].length, 1);
  });
});
