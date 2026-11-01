// Evaluate detection on the held-out tickets: rules only vs rules + LLM.
//
//   node scripts/eval.mjs                         rules only (and tries the live LLM)
//   node scripts/eval.mjs --llm-results FILE      rules + LLM, using saved LLM replies
//   node scripts/eval.mjs --tickets FILE          use another ticket file
//
// For each category it prints:
//   recall       tickets that expect the category and get it at (at least) the
//                expected confidence, out of all tickets that expect it
//   false alarm  tickets that do NOT expect the category but get it at medium or
//                high (which would escalate), out of all tickets that don't
// plus ticket-level recall, false-alarm rate and crisis recall.
//
// The live LLM part
// -----------------
// `@forge/llm` only works inside the Forge runtime; outside it, importing the
// package throws "Forge runtime not found". So on a laptop the script prints the
// rules-only numbers and says the LLM was not available.
//
// To measure rules + LLM:
//   1. Inside a Forge function on the dev site (for example a temporary
//      resolver or web trigger, not committed), call
//      `fetchLlmReply(ticket.text)` from src/detection/llm.js for each
//      held-out ticket (same prompt and model as production), and save the
//      raw reply text per ticket id, as JSON:
//        { "model": "claude-haiku-4-5-20251001", "replies": { "<ticket id>": "<raw reply text>" } }
//      Saving raw replies (not parsed signals) means this script applies the
//      same JSON parsing and evidence checks as production.
//   2. Run: node scripts/eval.mjs --llm-results path/to/replies.json
// A ticket with no saved reply, or with a reply that fails to parse, is
// counted as rules-only for the combined run (the production fallback), and
// the number of such tickets is printed.

import { readFileSync } from 'node:fs';

import { CATEGORIES, CONFIDENCE_LEVELS, detectSignals, shouldEscalate, hasCrisis } from '../src/detection/rules.js';
import { detectWithLlm, parseLlmResponse, DEFAULT_MODEL } from '../src/detection/llm.js';
import { combineSignals } from '../src/detection/combine.js';

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const ticketsPath = option('--tickets') || new URL('../test/fixtures/heldout.json', import.meta.url);
const llmResultsPath = option('--llm-results');

const parsed = JSON.parse(readFileSync(ticketsPath, 'utf8'));
const tickets = Array.isArray(parsed) ? parsed : parsed.tickets;

const rank = (confidence) => CONFIDENCE_LEVELS.indexOf(confidence);
const percent = (part, whole) => (whole ? `${((100 * part) / whole).toFixed(0)}%`.padStart(4) : ' n/a');
const ratio = (part, whole) => `${part}/${whole}`.padStart(6);

// Work out the LLM signals for every ticket, or null where not available.
const llmSignalsFor = async () => {
  if (llmResultsPath) {
    const saved = JSON.parse(readFileSync(llmResultsPath, 'utf8'));
    const replies = saved.replies || saved;
    let failed = 0;
    const byId = {};
    for (const ticket of tickets) {
      const reply = replies[ticket.id];
      try {
        byId[ticket.id] = parseLlmResponse(typeof reply === 'string' ? reply : JSON.stringify(reply), ticket.text);
      } catch {
        byId[ticket.id] = null;
        failed += 1;
      }
    }
    return { byId, note: `saved replies from ${llmResultsPath} (model: ${saved.model || 'not stated'}); ${failed} ticket(s) fell back to rules only` };
  }

  // Try the live model. This only works inside the Forge runtime.
  try {
    const byId = {};
    for (const ticket of tickets) byId[ticket.id] = await detectWithLlm(ticket.text);
    return { byId, note: `live Forge LLM, model ${DEFAULT_MODEL}` };
  } catch (error) {
    return { byId: null, note: `LLM not available here (${error.message}). See the comment at the top of this script for how to measure it.` };
  }
};

// Score one detector over all tickets.
const score = (signalsFor) => {
  const perCategory = Object.fromEntries(Object.keys(CATEGORIES).map((c) => [c, { caught: 0, expected: 0, falseAlarms: 0, notExpected: 0 }]));
  let caught = 0;
  let falseAlarms = 0;
  let crisisCaught = 0;
  const genuine = tickets.filter((t) => t.escalate);
  const ordinary = tickets.filter((t) => !t.escalate);
  const crisisTickets = tickets.filter((t) => t.crisis);
  const misses = [];

  for (const ticket of tickets) {
    const signals = signalsFor(ticket);
    const expect = ticket.expect || {};
    const has = (category, min) => signals.some((s) => s.category === category && rank(s.confidence) >= rank(min));

    for (const [category, stats] of Object.entries(perCategory)) {
      if (expect[category]) {
        stats.expected += 1;
        if (has(category, expect[category])) stats.caught += 1;
      } else {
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
    if (ticket.crisis && hasCrisis(signals)) crisisCaught += 1;
  }

  return { perCategory, caught, genuine: genuine.length, falseAlarms, ordinary: ordinary.length, crisisCaught, crisisTotal: crisisTickets.length, misses };
};

const print = (title, result) => {
  console.log(`\n${title}`);
  console.log('  category      recall          false alarm');
  for (const [category, s] of Object.entries(result.perCategory)) {
    console.log(`  ${category.padEnd(12)}  ${ratio(s.caught, s.expected)} ${percent(s.caught, s.expected)}    ${ratio(s.falseAlarms, s.notExpected)} ${percent(s.falseAlarms, s.notExpected)}`);
  }
  console.log(`  tickets: recall ${result.caught}/${result.genuine} = ${percent(result.caught, result.genuine).trim()}, false alarms ${result.falseAlarms}/${result.ordinary} = ${percent(result.falseAlarms, result.ordinary).trim()}, crisis ${result.crisisCaught}/${result.crisisTotal}`);
  if (result.misses.length) console.log(`  missed or wrong: ${result.misses.join(', ')}`);
};

console.log(`Held-out tickets: ${tickets.length} (${tickets.filter((t) => t.escalate).length} genuine, ${tickets.filter((t) => !t.escalate).length} ordinary)`);

const rulesResult = score((ticket) => detectSignals(ticket.text));
print('Rules only', rulesResult);

const llm = await llmSignalsFor();
console.log(`\nLLM: ${llm.note}`);
if (llm.byId) {
  print('Rules + LLM', score((ticket) => combineSignals(detectSignals(ticket.text), llm.byId[ticket.id])));
}
