// Send test tickets to the dev-only live-eval web trigger and save the results.
//
//   CARESIGNAL_EVAL_KEY=<key> node scripts/run-live-eval.mjs <tickets.json> <web trigger url>
//       [--out live-results.json] [--batch N] [--resume]
//
// Then score them:
//   node scripts/eval.mjs --results live-results.json --heldout <tickets.json>
//
// - Only `id` and `text` are sent; labels (`expect`, `escalate`, `crisis`)
//   never leave this machine.
// - The key is read from the CARESIGNAL_EVAL_KEY environment variable, not
//   the command line, so it does not end up in shell history.
// - Tickets are checked here first (id, duplicate ids compared as strings,
//   text length, body size). Tickets that fail are not sent and are listed
//   by id only; the rest of the run goes ahead.
// - Tickets go in batches of at most 10 (the web trigger's limit). Network
//   errors, timeouts, 429 and 5xx are retried with backoff, and tickets the
//   trigger had no time for are sent again. Each ticket is in at most 4
//   POSTs in total.
// - The results are saved after every batch, and on Ctrl-C. If the run
//   stops, run the same command with --resume: tickets that already ran are
//   kept and not sent again.
// - The output file holds signals and evidence quotes from the tickets, so
//   treat it like the ticket file. Its name must match live-results*.json,
//   which .gitignore ignores. It does not hold the URL or the key.
// See README.md, "Live evaluation", for the full steps.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

import { MAX_BATCH, LiveEvalStopped, ticketsFrom, runLiveEval, summariseResults, formatSummary } from './live-eval-lib.mjs';

const usage = 'Usage: CARESIGNAL_EVAL_KEY=<key> node scripts/run-live-eval.mjs <tickets.json> <web trigger url> [--out live-results.json] [--batch N] [--resume]';
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
};
const flag = (name) => {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
};
const fail = (message) => {
  console.error(message);
  process.exit(2);
};

const out = option('--out') || 'live-results.json';
const batchSize = Number(option('--batch') || MAX_BATCH);
const resume = flag('--resume');
const [ticketsPath, url, ...rest] = args;

if (!ticketsPath || !url || rest.length) fail(usage);
const key = String(process.env.CARESIGNAL_EVAL_KEY || '').trim();
if (!key) fail('Set CARESIGNAL_EVAL_KEY in your shell to the same value as the Forge variable.');
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH) fail(`--batch must be a whole number from 1 to ${MAX_BATCH}`);
// The results quote the tickets, so keep them in a file .gitignore covers.
if (!/^live-results.*\.json$/.test(basename(out))) fail(`--out must be named live-results*.json (got ${basename(out)}), so git ignores it`);
if (existsSync(out) && !resume) fail(`${out} already exists. Add --resume to carry on from it, or pick another --out.`);

const tickets = ticketsFrom(JSON.parse(readFileSync(ticketsPath, 'utf8')));

let previous = [];
if (resume && existsSync(out)) {
  const saved = JSON.parse(readFileSync(out, 'utf8'));
  previous = Array.isArray(saved) ? saved : saved.results || [];
}

// Save to a temp file, then rename, so a crash mid-write never leaves a
// broken results file.
const started = Date.now();
let latest = null;
const save = (results, complete) => {
  const tmp = `${out}.tmp`;
  const body = { createdAt: new Date(started).toISOString(), savedAt: new Date().toISOString(), complete, tickets: tickets.length, results };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
  renameSync(tmp, out);
};

// Ctrl-C (or a kill) saves what is done so far, then exits.
const onSignal = (signal) => {
  if (latest) save(latest, false);
  console.error(`\n${signal}: saved ${latest ? latest.length : 0} results to ${out}. Run the same command with --resume to carry on.`);
  process.exit(130);
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

console.log(`Sending ${tickets.length} tickets in batches of up to ${batchSize}${resume ? ` (resuming from ${out})` : ''}...`);

let results;
try {
  results = await runLiveEval(tickets, url, key, {
    batchSize,
    previous,
    onProgress: (line) => console.log(`  ${line}`),
    onBatch: (snapshot) => {
      latest = snapshot;
      save(snapshot, false);
    },
  });
} catch (error) {
  if (error instanceof LiveEvalStopped) {
    save(error.results, false);
    console.error(`Stopped: ${error.message}`);
    console.error(`Saved the results so far to ${out}. Fix the problem, then run the same command with --resume.`);
  } else {
    if (latest) save(latest, false);
    console.error(`Stopped: ${error.message}`);
  }
  process.exit(1);
}

save(results, true);
console.log(`\nSaved ${results.length} results to ${out} in ${Math.round((Date.now() - started) / 1000)} s`);
console.log(formatSummary(summariseResults(results)));
console.log(`\nScore it with: node scripts/eval.mjs --results ${out} --heldout ${ticketsPath}`);
