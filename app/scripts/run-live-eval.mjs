// Send test tickets to the dev-only live-eval web trigger and save the results.
//
//   CARESIGNAL_EVAL_KEY=<key> node scripts/run-live-eval.mjs <tickets.json> <web trigger url> [--out FILE] [--batch N]
//
// Then score them:
//   node scripts/eval.mjs --results FILE --heldout <tickets.json>
//
// - Only `id` and `text` are sent; labels (`expect`, `escalate`, `crisis`)
//   never leave this machine.
// - The key is read from the CARESIGNAL_EVAL_KEY environment variable, not
//   the command line, so it does not end up in shell history.
// - Tickets go in batches of at most 10 (the web trigger's limit). Network
//   errors, 429 and 5xx are retried with backoff, and tickets the trigger had
//   no time for are sent again.
// - The output file holds signals and evidence quotes from the tickets, so
//   treat it like the ticket file. It does not hold the URL or the key.
// See README.md, "Live evaluation", for the full steps.

import { readFileSync, writeFileSync } from 'node:fs';

import { MAX_BATCH, ticketsFrom, runLiveEval, summariseResults, formatSummary } from './live-eval-lib.mjs';

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
};
const out = option('--out') || 'live-results.json';
const batchSize = Number(option('--batch') || MAX_BATCH);
const [ticketsPath, url] = args;

if (!ticketsPath || !url) {
  console.error('Usage: CARESIGNAL_EVAL_KEY=<key> node scripts/run-live-eval.mjs <tickets.json> <web trigger url> [--out FILE] [--batch N]');
  process.exit(2);
}
const key = String(process.env.CARESIGNAL_EVAL_KEY || '').trim();
if (!key) {
  console.error('Set CARESIGNAL_EVAL_KEY in your shell to the same value as the Forge variable.');
  process.exit(2);
}
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH) {
  console.error(`--batch must be between 1 and ${MAX_BATCH}`);
  process.exit(2);
}

const tickets = ticketsFrom(JSON.parse(readFileSync(ticketsPath, 'utf8')));
console.log(`Sending ${tickets.length} tickets in batches of ${batchSize}...`);

const started = Date.now();
let results;
try {
  results = await runLiveEval(tickets, url, key, { batchSize, onProgress: (line) => console.log(`  ${line}`) });
} catch (error) {
  console.error(`Stopped: ${error.message}`);
  process.exit(1);
}

writeFileSync(out, `${JSON.stringify({ createdAt: new Date().toISOString(), tickets: tickets.length, results }, null, 2)}\n`);
console.log(`\nSaved ${results.length} results to ${out} in ${Math.round((Date.now() - started) / 1000)} s`);
console.log(formatSummary(summariseResults(results)));
console.log(`\nScore it with: node scripts/eval.mjs --results ${out} --heldout ${ticketsPath}`);
