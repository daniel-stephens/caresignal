// Held-out check for the phrase-rule detector. Run with `npm test` from app/.
//
// The fixtures in tickets.json are what the rules were tuned on, so passing them
// only shows the rules fit those examples. This file measures the rules on
// tickets nobody tuned against: test/fixtures/heldout.json. It is written by
// someone who has NOT read rules.js, and the rules must never be edited to make
// a held-out ticket pass (once that happens, the ticket belongs in
// tickets.json instead and a fresh held-out ticket should replace it).
//
// The result is a report, not a pass/fail gate: it prints recall and the
// false-alarm rate so improvements and regressions are visible honestly, and
// the suite never fails because of it. If heldout.json does not exist the test
// is skipped.
//
// heldout.json uses the same format as tickets.json:
//   { "tickets": [{ "id", "text", "expect": { category: minConfidence }, "escalate": true|false }] }
// A bare array of tickets is accepted too.
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';

import { CONFIDENCE_LEVELS, detectSignals, shouldEscalate, hasCrisis } from '../src/detection/rules.js';

const HELDOUT = new URL('./fixtures/heldout.json', import.meta.url);
const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);
const percent = (part, whole) => (whole ? `${((100 * part) / whole).toFixed(0)}%` : 'n/a');
const summarise = (signals) => signals.map((s) => `${s.category}:${s.confidence}${s.crisis ? ':crisis' : ''}`).join(', ') || 'none';

test('held-out tickets (report only, never fails)', { skip: existsSync(HELDOUT) ? false : 'no test/fixtures/heldout.json' }, (t) => {
  let tickets;
  try {
    const parsed = JSON.parse(readFileSync(HELDOUT, 'utf8'));
    tickets = Array.isArray(parsed) ? parsed : parsed.tickets;
  } catch (error) {
    t.diagnostic(`could not read heldout.json: ${error.message}`);
    return;
  }
  if (!Array.isArray(tickets) || tickets.length === 0) {
    t.diagnostic('heldout.json has no tickets');
    return;
  }

  const genuine = tickets.filter((ticket) => ticket.escalate);
  const ordinary = tickets.filter((ticket) => !ticket.escalate);
  const missed = [];
  const wrongCategory = [];
  const falseAlarms = [];
  const perCategory = {};

  for (const ticket of tickets) {
    const signals = detectSignals(ticket.text);
    const escalated = shouldEscalate(signals);
    const line = `${ticket.id}: [${summarise(signals)}] ${ticket.text}`;

    if (!ticket.escalate) {
      if (escalated) falseAlarms.push(line);
      continue;
    }

    // A genuine ticket counts as caught only if it escalates AND every expected
    // category reaches its minimum confidence.
    const expected = Object.entries(ticket.expect || {});
    const categoriesOk = expected.every(([category, minConfidence]) =>
      signals.some((s) => s.category === category && rank(s.confidence) >= rank(minConfidence))
    );
    for (const [category, minConfidence] of expected) {
      const stats = (perCategory[category] ||= { caught: 0, total: 0 });
      stats.total += 1;
      if (signals.some((s) => s.category === category && rank(s.confidence) >= rank(minConfidence))) stats.caught += 1;
    }
    if (!escalated) missed.push(line);
    else if (!categoriesOk) wrongCategory.push(line);
  }

  const caught = genuine.length - missed.length - wrongCategory.length;
  const report = [
    `held-out tickets: ${tickets.length} (${genuine.length} genuine, ${ordinary.length} ordinary)`,
    `recall (escalated in the right category): ${caught}/${genuine.length} = ${percent(caught, genuine.length)}`,
    `escalated at all: ${genuine.length - missed.length}/${genuine.length} = ${percent(genuine.length - missed.length, genuine.length)}`,
    `false-alarm rate: ${falseAlarms.length}/${ordinary.length} = ${percent(falseAlarms.length, ordinary.length)}`,
    `crisis flagged on ${tickets.filter((ticket) => hasCrisis(detectSignals(ticket.text))).length} ticket(s)`,
    ...Object.entries(perCategory).map(([category, s]) => `  ${category}: ${s.caught}/${s.total} = ${percent(s.caught, s.total)}`),
    ...missed.map((line) => `  MISSED ${line}`),
    ...wrongCategory.map((line) => `  WRONG CATEGORY ${line}`),
    ...falseAlarms.map((line) => `  FALSE ALARM ${line}`),
  ];
  for (const line of report) t.diagnostic(line);
});
