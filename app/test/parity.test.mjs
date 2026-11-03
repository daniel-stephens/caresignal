// Escalation parity for issue #39 (PR #52): CareSignal never lowers urgency
// by itself, so for the same rule and LLM signals every ticket must be
// escalated, flagged as a crisis, noted and prioritised exactly as on main.
// test/fixtures/escalation-parity.json records main's results (see
// test/helpers/parityProbe.mjs) for every ticket fixture and the PR #52
// review sentences; this branch must give the same, and its automated
// outcome must agree with that escalation. Run with `npm test` from app/.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

import { probe, loadModules, keyOf, mockClient, MOCKS, quiet, short, commentProbe, loadCommentModules } from './helpers/parityProbe.mjs';
import { snapshotJira } from '../scripts/energy-snapshot.mjs';
import { detect } from '../src/detection/index.js';
import { detectSignals, shouldEscalate, hasCrisis, outcomeOf, isEscalatedOutcome, CONFIDENCE_LEVELS } from '../src/detection/rules.js';
import { SYSTEM_PROMPT } from '../src/detection/llm.js';

const json = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const PARITY = json('escalation-parity');
const FIXTURES = {
  'tickets.json': json('tickets').tickets,
  'outcomes.json': json('outcomes').tickets,
  'heldout.json': json('heldout').tickets,
};
const modules = await loadModules(new URL('../', import.meta.url), snapshotJira);
const rank = (c) => CONFIDENCE_LEVELS.indexOf(c);
// The definitions on main before issue #39.
const mainShouldEscalate = (signals) => signals.some((s) => rank(s.confidence) >= rank('medium'));
const mainHasCrisis = (signals) => Array.isArray(signals) && signals.some((s) => s && s.crisis === true);

// The probe of `text` on this branch, with the first difference from main.
const differs = async (text) => JSON.stringify(await probe(text, modules)) !== JSON.stringify(PARITY.main[keyOf(text)]);

describe('escalation is identical to main (6b03ae9) with every mocked LLM reply', () => {
  test('the fixture covers every ticket fixture and the 279 review sentences', () => {
    assert.equal(PARITY.reviewed.length, 279);
    for (const text of PARITY.reviewed) assert.ok(PARITY.main[keyOf(text)], text);
    for (const [name, tickets] of Object.entries(FIXTURES)) {
      assert.ok(tickets.length > 0, name);
      for (const ticket of tickets) assert.ok(PARITY.main[keyOf(ticket.text)], `${name}: ${ticket.id}`);
    }
  });

  for (const [name, tickets] of Object.entries(FIXTURES)) {
    test(`${name}: the same signals, escalation, crisis, priority and notes as main`, async () => {
      const different = [];
      for (const ticket of tickets) if (await differs(ticket.text)) different.push(ticket.id);
      assert.deepEqual(different, []);
    });
  }

  test('the PR #52 review sentences: the same as main', async () => {
    const different = [];
    for (const text of PARITY.reviewed) if (await differs(text)) different.push(text);
    assert.deepEqual(different, []);
  });

  test('shouldEscalate and hasCrisis are main\'s definitions, and the outcome agrees with them', async () => {
    const texts = [...Object.values(FIXTURES).flat().map((t) => t.text), ...PARITY.reviewed];
    for (const text of texts) {
      const lists = [detectSignals(text)];
      for (const categories of Object.values(MOCKS)) {
        lists.push((await detect({ summary: 'Account query', description: text }, { llm: { client: mockClient(categories, text) }, log: quiet })).signals);
      }
      for (const signals of lists) {
        assert.equal(shouldEscalate(signals), mainShouldEscalate(signals), text);
        assert.equal(hasCrisis(signals), mainHasCrisis(signals), text);
        const outcome = outcomeOf(signals);
        assert.notEqual(outcome, 'support', text);
        assert.equal(isEscalatedOutcome(outcome), mainShouldEscalate(signals), text);
        assert.equal(outcome === 'crisis', mainHasCrisis(signals), text);
      }
    }
  });

  test('processIssue stores the outcome that matches its escalation', async () => {
    for (const ticket of FIXTURES['tickets.json']) {
      const jira = snapshotJira({ summary: 'Account query', description: ticket.text });
      await modules.processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: () => new Date('2026-11-01T09:00:00.000Z') });
      const p = jira.state.property;
      assert.equal(p.escalated, isEscalatedOutcome(p.outcome) ? 'true' : 'false', ticket.id);
      assert.equal(p.crisis === 'true', p.outcome === 'crisis', ticket.id);
      assert.notEqual(p.outcome, 'support', ticket.id);
      for (const field of ['suggestedOutcome', 'supportEligible', 'supportBlockedByComment']) assert.equal(field in p, false, field);
    }
  });

  test('the LLM prompt is main\'s, byte for byte, and asks for no urgency field', () => {
    // sha256 of SYSTEM_PROMPT on main 6b03ae9 (5205 characters).
    assert.equal(createHash('sha256').update(SYSTEM_PROMPT).digest('hex'), '4dc36e2d1fcb66473b6a7bcae242d126b4fdb68e8c5f9c5df4f8e7949e7b1640');
    assert.doesNotMatch(SYSTEM_PROMPT, /urgency/i);
  });
});

// PR #52 review round 6 (N1): later comments on tickets that are NOT marked
// as a support need are handled exactly as on main, for every comment text
// above, on an escalated, a clear, a dismissed, a confirmed and a clear
// ticket at the comment cap, rules only and with mocked LLM replies (see
// commentProbe). test/fixtures/comment-parity.json records main's results
// (scripts/record-comment-parity.mjs). The two known differences, both in
// the safe direction, have their own tests in test/supportRound4.test.mjs
// (B3 and S1): a crisis comment on an ESCALATED ticket at the cap is kept
// (main skips it), and with comment monitoring off a comment costs one
// property read before it is skipped.
const COMMENT_PARITY = json('comment-parity');
const commentModules = await loadCommentModules(new URL('../', import.meta.url), snapshotJira);

describe('later comments on tickets that are not marked are handled exactly as on main (6b03ae9)', () => {
  const texts = [...new Set([...PARITY.reviewed, ...FIXTURES['tickets.json'].map((t) => t.text), ...FIXTURES['outcomes.json'].map((t) => t.text)])];

  test('the fixture covers every comment text', () => {
    assert.equal(COMMENT_PARITY.mainCommit, '6b03ae9');
    assert.equal(Object.keys(COMMENT_PARITY.main).length, texts.length);
    for (const text of texts) assert.ok(COMMENT_PARITY.main[keyOf(text)], text);
  });

  test('every comment text: the same result, property, priority and notes as main', async () => {
    const differing = [];
    for (const text of texts) {
      if (short(await commentProbe(text, commentModules)) !== COMMENT_PARITY.main[keyOf(text)]) differing.push(text);
    }
    assert.deepEqual(differing, []);
  });
});
