// Tests for issue #39: outcomes. CareSignal never lowers urgency by itself,
// only a person can. The automated outcome is crisis, priority or none,
// exactly the escalation from before #39; "support" is only ever an agent's
// "Mark as support need" (see test/markSupport.test.mjs for that and the
// re-open on a later comment, and test/parity.test.mjs for the comparison
// with main). Run with `npm test` from app/.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { detectSignals, outcomeOf, shouldEscalate, isEscalatedOutcome, OUTCOMES, CONFIDENCE_LEVELS } from '../src/detection/rules.js';
import { combineSignals } from '../src/detection/combine.js';
import { parseLlmResponse } from '../src/detection/llm.js';
import { detect } from '../src/detection/index.js';
import { processIssue, buildNoteText, outcomeFromProperty, isMarkedSupport, NOTE_MARKER } from '../src/processing/processIssue.js';
import { buildView } from '../src/resolvers/panel.js';
import { countQueries } from '../src/resolvers/dashboard.js';
import { glanceStatus, headerStatus, SUPPORT_TITLE } from '../src/shared/status.js';
import { signalDisplay } from '../src/frontend/view.js';
import { DEFAULT_SETTINGS } from '../src/shared/settings.js';
import { snapshotJira } from '../scripts/energy-snapshot.mjs';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')).tickets;
const outcomes = fixture('outcomes');
const tickets = fixture('tickets');
const heldout = fixture('heldout');
const rank = (c) => CONFIDENCE_LEVELS.indexOf(c);
const order = (o) => OUTCOMES.indexOf(o);
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const NOW = () => new Date('2026-11-01T09:00:00.000Z');
const sig = (category, confidence, extra = {}) => ({ category, confidence, crisis: false, evidence: ['some quote here'], ...extra });

// Texts used below, written for these tests.
const FORMAT = 'Could my statements come in braille? I am registered blind.';

// A fake Forge LLM client that answers with these signals.
const llmClient = (signals) => ({
  chat: async () => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ signals }) } }] }),
});
// A fake client that flags `category`, quoting `quote`, but only for a text
// that contains the quote (so a later comment gets no signal). It also sends
// an `urgency: "support"` field, which must be ignored.
const supportClient = (category, quote) => ({
  chat: async ({ messages }) => {
    const sent = JSON.stringify(messages);
    const signals = sent.includes(quote) ? [{ category, confidence: 'medium', crisis: false, urgency: 'support', evidence: [quote] }] : [];
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ signals }) } }] };
  },
});
// A client that fails, and one that never answers (for the timeout).
const failingClient = { chat: async () => { throw Object.assign(new Error('boom'), { status: 500 }); } };
const hangingClient = { chat: () => new Promise(() => {}) };
// The definition of shouldEscalate on main before issue #39.
const mainShouldEscalate = (signals) => signals.some((s) => rank(s.confidence) >= rank('medium'));

describe('outcomeOf: crisis, priority or none, never support', () => {
  test('crisis, priority and none, whatever an urgency field says', () => {
    assert.equal(outcomeOf([]), 'none');
    assert.equal(outcomeOf(undefined), 'none');
    assert.equal(outcomeOf([sig('medical', 'low')]), 'none');
    // An `urgency: "support"` (for example from an earlier build) is ignored.
    assert.equal(outcomeOf([sig('disability', 'medium', { urgency: 'support' })]), 'priority');
    assert.equal(outcomeOf([sig('disability', 'high', { urgency: 'support' }), sig('financial', 'low')]), 'priority');
    assert.equal(outcomeOf([sig('medical', 'high', { crisis: true, urgency: 'support' })]), 'crisis');
  });

  test('shouldEscalate is "any medium or high", exactly as before #39', () => {
    assert.equal(shouldEscalate([sig('disability', 'medium', { urgency: 'support' })]), true);
    assert.equal(shouldEscalate([sig('disability', 'low')]), false);
    for (const ticket of tickets) {
      const signals = detectSignals(ticket.text);
      assert.equal(shouldEscalate(signals), mainShouldEscalate(signals), ticket.id);
    }
    assert.equal(isEscalatedOutcome('crisis'), true);
    assert.equal(isEscalatedOutcome('support'), false);
  });
});

describe('the rules alone never make a support need (PR #52 review, B1)', () => {
  test('accessible formats, contact preferences and register questions are priority with the rules alone', () => {
    for (const text of [
      'I am registered blind, could you send my bills in braille?',
      'My son is autistic, please contact us by email about his account.',
      'I have been on home dialysis since the summer. Am I on the Priority Services Register?',
    ]) {
      const signals = detectSignals(text);
      assert.equal(outcomeOf(signals), 'priority', text);
      assert.ok(signals.every((s) => !('urgency' in s)), text);
    }
  });

  test('tickets.json and heldout.json: rules-only escalation is identical to main for every ticket', async () => {
    for (const ticket of [...tickets, ...heldout]) {
      const rules = detectSignals(ticket.text);
      assert.ok(rules.every((s) => !('urgency' in s)), ticket.id);
      assert.equal(shouldEscalate(rules), mainShouldEscalate(rules), ticket.id);
      // detect() with the LLM off, failed or timed out: the same signals as
      // the rules alone, never a support need, escalation as on main.
      const off = await detect(ticket.text, { llm: false, log: quiet });
      const failed = await detect(ticket.text, { llm: { client: failingClient }, log: quiet });
      for (const result of [off, failed]) {
        assert.deepEqual(result.signals, combineSignals(rules, []), ticket.id);
        assert.ok(result.signals.every((s) => !('urgency' in s)), ticket.id);
        assert.notEqual(outcomeOf(result.signals), 'support', ticket.id);
        assert.equal(shouldEscalate(result.signals), mainShouldEscalate(rules), ticket.id);
      }
    }
  });

  test('a timed-out LLM falls back to the rules exactly as on main', async () => {
    for (const ticket of tickets.filter((t) => t.outcome === 'support')) {
      const result = await detect(ticket.text, { llm: { client: hangingClient, timeoutMs: 5 }, log: quiet });
      assert.equal(result.llmStatus, 'failed', ticket.id);
      assert.equal(outcomeOf(result.signals), 'priority', ticket.id);
      assert.equal(shouldEscalate(result.signals), true, ticket.id);
    }
  });

  test('outcomes.json and tickets.json: the rules alone give `rulesOutcome` (or `outcome`)', () => {
    assert.ok(outcomes.length >= 20);
    for (const ticket of [...outcomes, ...tickets.filter((t) => t.outcome)]) {
      const got = outcomeOf(detectSignals(ticket.text));
      assert.equal(got, ticket.rulesOutcome || ticket.outcome, ticket.id);
      assert.notEqual(got, 'support', ticket.id);
      if (ticket.outcome === 'priority' || ticket.outcome === 'crisis') {
        assert.ok(order(got) >= order(ticket.outcome), `${ticket.id}: ${ticket.outcome} -> ${got}`);
      }
    }
  });

  test('every support fixture records its rules-only outcome', () => {
    for (const ticket of [...outcomes, ...tickets].filter((t) => t.outcome === 'support')) {
      assert.ok(['priority', 'none'].includes(ticket.rulesOutcome), ticket.id);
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
    const known = new Set([...tickets, ...heldout].map((t) => t.text));
    for (const t of outcomes) assert.equal(known.has(t.text), false, t.id);
  });
});

describe('the LLM reply: an urgency field is ignored', () => {
  const TEXT = 'I use a wheelchair. My bank card is lost and I need to change my payment day.';
  const reply = (signals) => JSON.stringify({ signals });
  const disability = (extra) => ({ category: 'disability', confidence: 'medium', crisis: false, evidence: ['I use a wheelchair'], ...extra });

  test('any "urgency" value parses exactly like a reply without it', () => {
    const plain = parseLlmResponse(reply([disability({})]), TEXT);
    assert.deepEqual(Object.keys(plain[0]), ['category', 'label', 'confidence', 'crisis', 'evidence']);
    for (const urgency of ['support', 'priority', ' Support ', undefined, null]) {
      assert.deepEqual(parseLlmResponse(reply([disability({ urgency })]), TEXT), plain, String(urgency));
    }
    assert.equal(outcomeOf(plain), 'priority');
  });
});

describe('combining rules and LLM signals: the signals never carry urgency', () => {
  const rule = (extra = {}) => sig('disability', 'medium', extra);
  const llm = (extra = {}) => sig('disability', 'medium', extra);

  test('combineSignals never adds an urgency field, whatever either side says', () => {
    assert.equal('urgency' in combineSignals([], [llm({ urgency: 'support' })])[0], false);
    assert.equal('urgency' in combineSignals([rule({ urgency: 'support' })], [])[0], false);
    assert.equal('urgency' in combineSignals([rule({ urgency: 'support' })], [llm({ urgency: 'support' })])[0], false);
  });

  test('detect() returns only the signals and the LLM status (no suggestion)', async () => {
    const result = await detect(FORMAT, { llm: { client: supportClient('disability', 'I am registered blind') }, log: quiet });
    assert.deepEqual(Object.keys(result).sort(), ['llmError', 'llmStatus', 'signals']);
    assert.equal(outcomeOf(result.signals), 'priority');
    assert.ok(result.signals.every((s) => !('urgency' in s)));
  });
});

describe('processIssue: escalation and priority as before', () => {
  const run = async (description, extra = {}) => {
    const jira = snapshotJira({ summary: 'Account question', description });
    const result = await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: NOW, ...extra });
    return { jira, result };
  };
  const LLM = { llm: { client: supportClient('disability', 'I am registered blind') } };

  test('with the rules alone: priority', async () => {
    const { jira } = await run(FORMAT);
    assert.equal(jira.state.property.outcome, 'priority');
    assert.equal(jira.state.property.escalated, 'true');
    assert.deepEqual(jira.state.priority, { id: '2', name: 'High' });
  });

  test('with an LLM reply that says "urgency": "support": still escalates, raises the priority and adds the usual note', async () => {
    const { jira, result } = await run(FORMAT, LLM);
    const property = jira.state.property;
    for (const field of ['suggestedOutcome', 'supportEligible', 'supportBlockedByComment']) assert.equal(field in property, false, field);
    assert.equal(property.outcome, 'priority');
    assert.equal(property.escalated, 'true');
    assert.equal(property.status, 'pending');
    assert.equal(property.priorityRaised, true);
    assert.deepEqual(jira.state.priority, { id: '2', name: 'High' });
    assert.equal(jira.state.notes.length, 1);
    assert.ok(jira.state.notes[0].startsWith(`${NOTE_MARKER}: possible vulnerability signals in this ticket.`));
    assert.ok(!jira.state.notes[0].includes('Support needs'));
    assert.equal(result.errors.length, 0);
  });

  test('a crisis is unchanged: forced note and priority even with both actions off', async () => {
    const { jira } = await run('Braille please. I want to end my life.', {
      ...LLM,
      settings: { ...DEFAULT_SETTINGS, addNote: false, raisePriority: false },
    });
    assert.equal(jira.state.property.outcome, 'crisis');
    assert.equal(jira.state.property.escalated, 'true');
    assert.deepEqual(jira.state.priority, { id: '2', name: 'High' });
    assert.equal(jira.state.notes.length, 1);
  });

  test('buildNoteText has no "Support needs" wording any more', () => {
    assert.ok(!buildNoteText(detectSignals('I lost my job.')).includes('Support needs'));
  });

  test('outcomeFromProperty: "support" only for an agent\'s mark, otherwise from the signals', () => {
    const marked = { outcome: 'support', supportMarked: true, crisis: 'false', signals: [sig('disability', 'medium')] };
    assert.equal(isMarkedSupport(marked), true);
    assert.equal(outcomeFromProperty(marked), 'support');
    // A "support" written by an earlier build (no supportMarked) does not count.
    assert.equal(outcomeFromProperty({ outcome: 'support', signals: [sig('disability', 'medium', { urgency: 'support' })] }), 'priority');
    assert.equal(outcomeFromProperty({ ...marked, crisis: 'true' }), 'priority');
    assert.equal(outcomeFromProperty({ signals: [sig('disability', 'medium')] }), 'priority');
    assert.equal(outcomeFromProperty({ outcome: 'bogus', signals: [] }), 'none');
    assert.equal(outcomeFromProperty(null), 'none');
  });
});

describe('panel, status lozenge and dashboard', () => {
  const property = (extra = {}) => ({
    version: 3,
    flagged: 'true',
    escalated: 'true',
    crisis: 'false',
    signals: [{ category: 'disability', label: 'Disability', confidence: 'medium', crisis: false, evidence: ['Braille please.'] }],
    status: 'pending',
    detectedAt: '2026-11-01T09:00:00.000Z',
    outcome: 'priority',
    ...extra,
  });
  const marked = (extra = {}) =>
    property({ outcome: 'support', supportMarked: true, escalated: 'false', status: 'confirmed', decidedBy: 'agent-1', decidedAt: '2026-11-01T10:00:00.000Z', ...extra });

  test('any Priority Care ticket can be marked, with the inline confirm', () => {
    const plain = buildView(property());
    assert.equal(plain.canMarkSupport, true);
    assert.equal('suggestion' in plain, false);
    // Round 4 (N2): under the agent's name, what stays, and no nudge to
    // lower the priority.
    assert.match(plain.markSupportConfirm, /records your decision, under your name/);
    assert.match(plain.markSupportConfirm, /leaves Priority Care/);
    assert.match(plain.markSupportConfirm, /earlier internal note and any priority CareSignal raised stay/);
    assert.doesNotMatch(plain.markSupportConfirm, /lower/i);
    assert.equal('lowerPriorityHint' in plain, false);
    // A stored `suggestedOutcome` from an earlier build of PR #52 changes nothing.
    assert.deepEqual(buildView(property({ suggestedOutcome: 'support' })), buildView(property()));
    assert.equal('canMarkSupport' in buildView(property({ status: 'dismissed' })), false);
  });

  test('crisis and abuse tickets never show the button', () => {
    for (const view of [
      buildView(property({ crisis: 'true', outcome: 'crisis' })),
      buildView(property({ signals: [sig('medical', 'high', { crisis: true, label: 'Medical' })] })),
      buildView(property({ signals: [sig('abuse', 'medium', { label: 'Abuse' }), sig('disability', 'medium', { label: 'Disability' })] })),
    ]) {
      assert.equal('canMarkSupport' in view, false);
    }
  });

  test('a marked ticket says "Support needs" calmly, with the priority hint and the undo', () => {
    const view = buildView(marked());
    assert.equal(view.outcome, 'support');
    assert.equal(view.supportNote.title, SUPPORT_TITLE);
    assert.match(view.supportNote.hint, /did not change the priority/);
    assert.equal(view.canUndoSupport, true);
    assert.equal('canMarkSupport' in view, false);
    assert.equal(view.crisis, false);
    assert.equal('support' in signalDisplay(view.signals[0]), false);
  });

  test('an older automated "support" (no supportMarked), or an escalated one, is not shown as support', () => {
    const old = buildView(property({ outcome: 'support', escalated: 'false', signals: [sig('disability', 'medium', { urgency: 'support', label: 'Disability' })] }));
    assert.equal('outcome' in old, false);
    assert.equal('supportNote' in old, false);
    const escalated = buildView(marked({ escalated: 'true' }));
    assert.equal('outcome' in escalated, false);
    assert.notEqual(glanceStatus(escalated).support, true);
  });

  test('the status lozenge: "Support needs · Confirmed", blue, never red', () => {
    const status = glanceStatus(buildView(marked()));
    assert.equal(status.label, 'Support needs · Confirmed');
    assert.equal(status.crisis, false);
    assert.equal(status.support, true);
    assert.deepEqual(headerStatus(buildView(marked())), { status: { type: 'lozenge', value: { label: 'Support needs · Confirmed', type: status.appearance } } });
    // An unmarked ticket shows the count, as before.
    assert.equal(glanceStatus(buildView(property())).label, '1 signal · Pending review');
  });

  test('the dashboard counts support needs with the caresignalOutcome alias (only agents write "support")', () => {
    const q = countQueries({ projectKey: '', days: 30 });
    // Round 4 (N4): only an agent's mark (`supportMarked`) counts.
    assert.equal(q.support, 'created >= -30d AND caresignalFlagged = "true" AND caresignalOutcome = "support" AND caresignalSupportMarked = "true"');
    // Round 4 (S2): a marked ticket stays in the escalated count.
    assert.equal(q.escalated, 'created >= -30d AND (caresignalEscalated = "true" OR caresignalOutcome = "support")');
  });

  test('the manifest indexes `outcome` as caresignalOutcome in the existing entityProperty module', async () => {
    const yaml = (await import('js-yaml')).default;
    const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
    const [module] = manifest.modules['jira:entityProperty'];
    assert.deepEqual(module.values.find((v) => v.path === 'outcome'), { path: 'outcome', type: 'string', searchAlias: 'caresignalOutcome' });
    assert.equal(manifest.modules['jira:entityProperty'].length, 1);
  });
});
