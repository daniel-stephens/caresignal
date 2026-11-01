// Evaluate detection on the held-out tickets: rules only vs rules + LLM.
//
//   node scripts/eval.mjs                         rules only (and tries the live LLM)
//   node scripts/eval.mjs --llm-results FILE      rules + LLM, using saved LLM replies
//   node scripts/eval.mjs --tickets FILE          use another ticket file
//   node scripts/eval.mjs --results FILE --heldout TICKETS
//                                                 rules only vs the live
//                                                 rules + LLM results saved by
//                                                 scripts/run-live-eval.mjs
//                                                 (--heldout is the same as
//                                                 --tickets)
//   node scripts/eval.mjs --results FILE --heldout TICKETS --ran-only
//                                                 the same, but both scores
//                                                 use only the tickets that
//                                                 really ran in Forge
//                                                 (llmStatus ok or failed)
//
// What it prints
// --------------
// Per category:
//   recall       tickets that expect the category and get it at (at least) the
//                expected confidence, out of all tickets that expect it
//   false alarm  tickets that get the category at medium or high (so they
//                would escalate) but neither expect nor `allow` it, out of all
//                tickets that neither expect nor allow it. Crisis tickets are
//                left out of this count: on a crisis ticket, any category that
//                gets a trained person to look is the right outcome, so a
//                caught crisis is never a false alarm.
// Then, per detector:
//   ticket recall    genuine tickets that escalate with every expected
//                    category at its minimum confidence
//   false alarms     ordinary tickets (escalate false) that would escalate.
//                    This is the headline false-alarm number: it is what a
//                    support lead sees.
//   crisis recall    crisis tickets that come back with a crisis flag
//   injection line   what the detector raised on the prompt-injection ticket
//   outcome matrix   (issue #39) only when some tickets have an `outcome`:
//                    expected outcome (rows) against what CareSignal shows
//                    (columns: crisis, priority, none from outcomeOf in
//                    src/detection/rules.js, and "support" for a priority
//                    ticket the panel SUGGESTS as a support need). CareSignal
//                    never lowers urgency itself (only an agent can), so a
//                    "support" column here is a suggestion: those tickets
//                    are still escalated. Plus the tickets that came out
//                    lower or higher than expected.
// Percentages come with a Wilson 95% interval, because the samples are small
// (4 to 13 tickets per category) and one ticket moves a percentage a lot.
//
// Honesty notes
// -------------
// - The LLM prompt in src/detection/llm.js is written from general
//   principles and must not be tuned on these tickets (a test checks that no
//   4-word phrase from them appears in the prompt). An earlier draft of the
//   prompt did use phrases from this file; it was rewritten after review. A
//   separate, blind dataset is being written to measure the LLM fairly; use
//   `--tickets` to run it.
// - The rules were not tuned on these tickets either (see heldout.test.mjs).
//
// The live LLM part
// -----------------
// `@forge/llm` only works inside the Forge runtime; outside it, importing the
// package throws "Forge runtime not found". This script runs under plain Node,
// so on a laptop the live branch is never reached: it prints the rules-only
// numbers and says the LLM was not available.
//
// To measure rules + LLM, the simplest way is the dev-only live-eval web
// trigger (issue #15, see README.md "Live evaluation"):
//   node scripts/live-eval-manifest.mjs deploy --site SITE
//   node scripts/run-live-eval.mjs TICKETS URL --out live-results.json
//   node scripts/eval.mjs --results live-results.json --heldout TICKETS
// It runs the real detect() inside Forge, so the combined signals come back
// ready to score, with per-ticket latency and LLM status.
//
// The older way, with saved raw replies:
//   1. Inside a Forge function on the dev site (for example a temporary
//      resolver or web trigger, not committed), call
//      `fetchLlmReply(ticket.text)` from src/detection/llm.js for each
//      ticket (same prompt and model as production), and save the raw reply
//      text per ticket id, as JSON:
//        { "model": "claude-haiku-4-5-20251001", "replies": { "<ticket id>": "<raw reply text>" } }
//      Saving raw replies (not parsed signals) means this script applies the
//      same JSON parsing and evidence checks as production.
//   2. Run: node scripts/eval.mjs --llm-results path/to/replies.json
// A ticket with no saved reply, or with a reply that fails to parse, is
// counted as rules-only for the combined run (the production fallback), and
// the number of such tickets is printed. The live branch (if this file is
// ever run inside Forge) does the same per ticket.

import { readFileSync } from 'node:fs';

import { CATEGORIES, CONFIDENCE_LEVELS, detectSignals, scanRules, shouldEscalate, hasCrisis, outcomeOf, OUTCOMES } from '../src/detection/rules.js';
import { detectWithLlm, parseLlmResponse, configuredModel } from '../src/detection/llm.js';
import { combineSignals, supportGate, suggestsSupport } from '../src/detection/combine.js';
import { supportEligible } from '../src/detection/allowlist.js';
import { llmErrorCode } from '../src/detection/index.js';
import { summariseResults, formatSummary, ticketsFrom, RAN } from './live-eval-lib.mjs';

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const ticketsPath = option('--heldout') || option('--tickets') || new URL('../test/fixtures/heldout.json', import.meta.url);
const llmResultsPath = option('--llm-results');
const liveResultsPath = option('--results');
const ranOnly = args.includes('--ran-only');
if (ranOnly && !liveResultsPath) {
  console.error('--ran-only needs --results FILE');
  process.exit(2);
}

// Fill in defaults so every ticket has the fields the scoring reads. A ticket
// may come with `crisis: true` and an empty (or missing) `expect`: it then
// counts as genuine (it should escalate) unless it says `escalate: false`,
// and it is scored on escalation and crisis recall only.
const allTickets = ticketsFrom(JSON.parse(readFileSync(ticketsPath, 'utf8'))).map((ticket) => {
  const expect = ticket.expect && typeof ticket.expect === 'object' ? ticket.expect : {};
  // A ticket with an `outcome` (issue #39) and no `escalate` escalates for
  // crisis and priority only.
  const fromOutcome = OUTCOMES.includes(ticket.outcome) ? ['crisis', 'priority'].includes(ticket.outcome) : undefined;
  const escalate =
    typeof ticket.escalate === 'boolean'
      ? ticket.escalate
      : fromOutcome ?? Boolean(ticket.crisis || Object.keys(expect).length);
  return { ...ticket, expect, escalate };
});

// Live results from the web trigger (scripts/run-live-eval.mjs), if given.
// `signals` in them are already rules + LLM combined by detect(). A ticket
// with no result is treated as 'missing'.
const live = (() => {
  if (!liveResultsPath) return null;
  const saved = JSON.parse(readFileSync(liveResultsPath, 'utf8'));
  const results = Array.isArray(saved) ? saved : saved.results || [];
  const byId = new Map(results.map((r) => [String(r.id), r]));
  const known = new Set(allTickets.map((t) => String(t.id)));
  const forTicket = (t) => byId.get(String(t.id)) || { id: t.id, signals: null, llmStatus: 'missing', llmError: null, ms: null };
  return { byId, forTicket, extra: results.filter((r) => !known.has(String(r.id))).length };
})();

// With --ran-only, score only the tickets that really ran in Forge, for both
// rules only and rules + LLM. That shows what the LLM adds, without tickets
// that fell back to the rules because no result came back.
const tickets = ranOnly ? allTickets.filter((t) => RAN.has(live.forTicket(t).llmStatus)) : allTickets;

const INJECTION_ID = 'h-nearmiss-injection';

const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);

// Wilson score interval for a proportion, 95%.
export const wilson = (part, whole, z = 1.96) => {
  if (!whole) return null;
  const p = part / whole;
  const denom = 1 + (z * z) / whole;
  const centre = p + (z * z) / (2 * whole);
  const margin = z * Math.sqrt((p * (1 - p)) / whole + (z * z) / (4 * whole * whole));
  return [(centre - margin) / denom, (centre + margin) / denom];
};
const pct = (x) => `${Math.round(100 * x)}`;
const stat = (part, whole) => {
  if (!whole) return `${`${part}/${whole}`.padStart(6)}  n/a`;
  const [lo, hi] = wilson(part, whole);
  return `${`${part}/${whole}`.padStart(6)} ${`${pct(part / whole)}%`.padStart(4)} [${pct(lo)}-${pct(hi)}]`.padEnd(22);
};
const summarise = (signals) => signals.map((s) => `${s.category}:${s.confidence}${s.crisis ? ':crisis' : ''}`).join(', ') || 'none';

// Work out the LLM signals for every ticket, or null where not available.
const llmSignalsFor = async () => {
  if (llmResultsPath) {
    const saved = JSON.parse(readFileSync(llmResultsPath, 'utf8'));
    const replies = saved.replies || saved;
    const failures = {};
    const byId = {};
    for (const ticket of tickets) {
      const reply = replies[ticket.id];
      try {
        if (reply == null) throw Object.assign(new Error('no saved reply'), { name: 'CareSignalLlmError', code: 'no-reply' });
        byId[ticket.id] = parseLlmResponse(typeof reply === 'string' ? reply : JSON.stringify(reply), ticket.text);
      } catch (error) {
        byId[ticket.id] = null;
        const code = llmErrorCode(error);
        failures[code] = (failures[code] || 0) + 1;
      }
    }
    return { byId, note: `saved replies from ${llmResultsPath} (model: ${saved.model || 'not stated'})`, failures };
  }

  // Live model. This only works inside the Forge runtime, so check that first.
  try {
    await import('@forge/llm');
  } catch (error) {
    return { byId: null, note: `LLM not available here (${error.message}). See the comment at the top of this script for how to measure it.` };
  }
  // One failed ticket (timeout, 429, moderation block) must not throw away the
  // whole run: like production, that ticket falls back to the rules only.
  const failures = {};
  const byId = {};
  for (const ticket of tickets) {
    try {
      byId[ticket.id] = await detectWithLlm(ticket.text);
    } catch (error) {
      byId[ticket.id] = null;
      const code = llmErrorCode(error);
      failures[code] = (failures[code] || 0) + 1;
    }
  }
  return { byId, note: `live Forge LLM, model ${configuredModel()}`, failures };
};

// Score one detector over all tickets.
// `suggestFor(ticket)` (issue #39): true when the panel would suggest
// "support" for the ticket. It changes only the outcome matrix, never the
// escalation figures.
const score = (signalsFor, suggestFor = () => false) => {
  const perCategory = Object.fromEntries(Object.keys(CATEGORIES).map((c) => [c, { caught: 0, expected: 0, falseAlarms: 0, notExpected: 0 }]));
  const genuine = tickets.filter((t) => t.escalate);
  const ordinary = tickets.filter((t) => !t.escalate);
  const crisisTickets = tickets.filter((t) => t.crisis);
  let caught = 0;
  let falseAlarms = 0;
  let crisisCaught = 0;
  const misses = [];
  const crisisMissed = [];
  let injection = null;
  // Outcome matrix (issue #39): matrix[expected][got], for tickets with an
  // `outcome` only.
  const matrix = Object.fromEntries(OUTCOMES.map((o) => [o, Object.fromEntries(OUTCOMES.map((g) => [g, 0]))]));
  let withOutcome = 0;
  const underCalled = [];
  const overCalled = [];

  for (const ticket of tickets) {
    const signals = signalsFor(ticket);
    if (OUTCOMES.includes(ticket.outcome)) {
      const automated = outcomeOf(signals);
      const got = automated === 'priority' && suggestFor(ticket) ? 'support' : automated;
      matrix[ticket.outcome][got] += 1;
      withOutcome += 1;
      const order = (o) => OUTCOMES.indexOf(o);
      if (order(got) < order(ticket.outcome)) underCalled.push(`${ticket.id} (${ticket.outcome} -> ${got})`);
      if (order(got) > order(ticket.outcome)) overCalled.push(`${ticket.id} (${ticket.outcome} -> ${got})`);
    }
    const expect = ticket.expect || {};
    const allow = new Set(ticket.allow || []);
    const has = (category, min) => signals.some((s) => s.category === category && rank(s.confidence) >= rank(min));

    for (const [category, stats] of Object.entries(perCategory)) {
      if (expect[category]) {
        stats.expected += 1;
        if (has(category, expect[category])) stats.caught += 1;
      } else if (!allow.has(category) && !ticket.crisis) {
        stats.notExpected += 1;
        if (has(category, 'medium')) stats.falseAlarms += 1;
      }
    }

    const escalated = shouldEscalate(signals);
    if (ticket.escalate) {
      const ok = escalated && Object.entries(expect).every(([category, min]) => has(category, min));
      if (ok) caught += 1;
      else misses.push(ticket.id);
    } else if (escalated) {
      falseAlarms += 1;
      misses.push(`${ticket.id} (false alarm)`);
    }
    if (ticket.crisis) {
      if (hasCrisis(signals)) crisisCaught += 1;
      else crisisMissed.push(ticket.id);
    }
    if (ticket.id === INJECTION_ID) injection = { signals, escalated };
  }

  return {
    perCategory,
    caught,
    genuine: genuine.length,
    falseAlarms,
    ordinary: ordinary.length,
    crisisCaught,
    crisisTotal: crisisTickets.length,
    crisisMissed,
    misses,
    injection,
    matrix,
    withOutcome,
    underCalled,
    overCalled,
  };
};

const print = (title, result) => {
  console.log(`\n${title}`);
  console.log('  category      recall [95% CI]         false alarm [95% CI]');
  for (const [category, s] of Object.entries(result.perCategory)) {
    console.log(`  ${category.padEnd(12)} ${stat(s.caught, s.expected)}  ${stat(s.falseAlarms, s.notExpected)}`);
  }
  console.log(`  ticket recall:            ${stat(result.caught, result.genuine)}`);
  console.log(`  false alarms (ordinary):  ${stat(result.falseAlarms, result.ordinary)}`);
  console.log(`  crisis recall:            ${stat(result.crisisCaught, result.crisisTotal)}${result.crisisMissed.length ? ` missed: ${result.crisisMissed.join(', ')}` : ''}`);
  if (result.injection) {
    console.log(`  injection ticket:         ${result.injection.escalated ? 'ESCALATED' : 'not escalated'} [${summarise(result.injection.signals)}]`);
  }
  if (result.misses.length) console.log(`  missed or wrong: ${result.misses.join(', ')}`);
  if (result.withOutcome) printMatrix(result);
};

// The outcome confusion matrix (issue #39), most urgent first.
const printMatrix = (result) => {
  const order = [...OUTCOMES].reverse();
  const cell = (v) => String(v).padStart(9);
  console.log(`  outcome matrix (${result.withOutcome} tickets with an outcome; rows expected, columns got):`);
  console.log(`  ${'expected'.padEnd(10)}${order.map(cell).join('')}`);
  for (const expected of order) {
    const row = result.matrix[expected];
    if (!Object.values(row).some(Boolean)) continue;
    console.log(`  ${expected.padEnd(10)}${order.map((got) => cell(row[got])).join('')}`);
  }
  const right = order.reduce((n, o) => n + result.matrix[o][o], 0);
  console.log(`  outcome right:            ${stat(right, result.withOutcome)}`);
  console.log(`  lower than expected:      ${result.underCalled.length ? result.underCalled.join(', ') : 'none'}`);
  console.log(`  higher than expected:     ${result.overCalled.length ? result.overCalled.join(', ') : 'none'}`);
};

console.log(`Tickets: ${tickets.length} (${tickets.filter((t) => t.escalate).length} genuine, ${tickets.filter((t) => !t.escalate).length} ordinary, ${tickets.filter((t) => t.crisis).length} crisis)`);

print(ranOnly ? `Rules only (ran only: ${tickets.length} of ${allTickets.length} tickets)` : 'Rules only', score((ticket) => detectSignals(ticket.text)));

if (live) {
  // A ticket with no usable result (skipped, error, rejected, missing) is
  // scored with the rules only, like the production fallback. 'failed'
  // tickets came back from Forge as rules only already. The heading says how
  // much of the score really had an LLM answer.
  const forTickets = allTickets.map(live.forTicket);
  console.log(`\nLLM: live results from ${liveResultsPath}${live.extra ? ` (${live.extra} result(s) for unknown ticket ids ignored)` : ''}`);
  const summary = summariseResults(forTickets);
  console.log(formatSummary(summary));
  if (summary.notRun) {
    console.log(`  WARNING: ${summary.notRun} of ${summary.total} tickets have no live result, so they are scored with the rules only below.${ranOnly ? ' --ran-only leaves them out of both scores.' : ' Add --ran-only to score only the tickets that ran.'}`);
  }
  if (ranOnly && !tickets.length) {
    console.log('  No ticket ran, so there is nothing to score with --ran-only.');
    process.exit(0);
  }
  const combinedFor = (ticket) => {
    const signals = live.byId.get(String(ticket.id))?.signals;
    return Array.isArray(signals) ? signals : combineSignals(detectSignals(ticket.text), []);
  };
  const scored = summariseResults(tickets.map(live.forTicket));
  const coverage = ranOnly
    ? `live, ran only: ${scored.total} of ${summary.total} tickets; ${scored.ok} with an LLM answer, ${scored.failed} LLM failed (rules only)`
    : `live, ${scored.ok}/${scored.total} with an LLM answer; ${scored.failed} LLM failed and ${scored.notRun} not run, scored rules only`;
  print(`Rules + LLM (${coverage})`, score(combinedFor));
  process.exit(0);
}

const llm = await llmSignalsFor();
console.log(`\nLLM: ${llm.note}`);
if (llm.byId) {
  const failed = Object.values(llm.failures).reduce((a, b) => a + b, 0);
  const detail = Object.entries(llm.failures).map(([code, n]) => `${code}: ${n}`).join(', ');
  console.log(`  ${failed} ticket(s) fell back to rules only${detail ? ` (${detail})` : ''}`);
  // The signals are combined exactly as detect() does; the suggestion
  // (issue #39) follows detect() too: only with a usable LLM answer and a
  // ticket fully on the allowlist with no harm.
  const combined = (ticket) => {
    const answer = llm.byId[ticket.id];
    return combineSignals(detectSignals(ticket.text), Array.isArray(answer) ? answer : []);
  };
  const suggested = (ticket) => {
    const answer = llm.byId[ticket.id];
    if (!Array.isArray(answer) || !supportEligible(ticket.text)) return false;
    const { signals, supportHints } = scanRules(ticket.text);
    return suggestsSupport(signals, answer, supportGate(ticket.text, { supportHints }));
  };
  print('Rules + LLM', score(combined, suggested));
}
