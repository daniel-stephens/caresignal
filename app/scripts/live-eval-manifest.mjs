// Add or remove the dev-only live-eval web trigger in manifest.yml.
//
//   node scripts/live-eval-manifest.mjs add      before `forge deploy -e development`
//   node scripts/live-eval-manifest.mjs remove   when you are done
//   node scripts/live-eval-manifest.mjs status
//
// Why the web trigger is not in the committed manifest
// ----------------------------------------------------
// The trigger must return JSON built at run time, so it has to be a
// `dynamic` web trigger. `forge lint` (CLI 14.2.0) reports that adding one
// is a major version upgrade "due to RoA trust signal loss": the app would
// lose its "Runs on Atlassian" eligibility. CareSignal keeps ticket data
// inside Atlassian and relies on that badge, so the committed manifest.yml
// never has the trigger. You add it only for a development deploy, run the
// evaluation, then remove it and deploy development again.
//
// The handler (src/eval/webtrigger.js) has its own guards as well: it
// answers 404 unless CARESIGNAL_EVAL_KEY is set, and always 404 in
// production.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const START = '# >>> live-eval (dev only, added by scripts/live-eval-manifest.mjs; remove before any production deploy)';
export const END = '# <<< live-eval';

export const WEBTRIGGER_KEY = 'caresignal-live-eval';
export const FUNCTION_KEY = 'live-eval';

// The `webtrigger` module, indented as a top-level entry under `modules:`.
const webtriggerBlock = [
  `  ${START}`,
  '  webtrigger:',
  `    - key: ${WEBTRIGGER_KEY}`,
  `      function: ${FUNCTION_KEY}`,
  '      urlFormat: v2',
  '      response:',
  '        type: dynamic',
  `  ${END}`,
].join('\n');

// The function entry, indented as an item in the `function:` list.
const functionBlock = [
  `    ${START}`,
  `    - key: ${FUNCTION_KEY}`,
  '      handler: index.liveEvalHandler',
  `    ${END}`,
].join('\n');

/** Whether the manifest text has the live-eval blocks. */
export const hasLiveEval = (text) => text.includes(START);

/** Manifest text with the live-eval blocks added. Throws if already there. */
export const addLiveEval = (text) => {
  if (hasLiveEval(text)) throw new Error('live-eval web trigger is already in manifest.yml');
  if (/^ {2}webtrigger:/m.test(text)) throw new Error('manifest.yml already has a webtrigger module; add the live-eval entry by hand');
  const fnLine = /^ {2}function:\n/m;
  if (!fnLine.test(text)) throw new Error('could not find "  function:" under modules in manifest.yml');
  // Put the web trigger module just before `function:` and the function as
  // the first item of the `function:` list.
  return text.replace(fnLine, `${webtriggerBlock}\n  function:\n${functionBlock}\n`);
};

/** Manifest text with the live-eval blocks removed. */
export const removeLiveEval = (text) => {
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const block = new RegExp(`^[ ]*${escape(START)}\\n[\\s\\S]*?^[ ]*${escape(END)}\\n`, 'gm');
  return text.replace(block, '');
};

const main = () => {
  const path = new URL('../manifest.yml', import.meta.url);
  const text = readFileSync(path, 'utf8');
  const command = process.argv[2];
  if (command === 'add') {
    writeFileSync(path, addLiveEval(text));
    console.log('Added the live-eval web trigger to manifest.yml. Deploy to development only, and run "remove" when done.');
  } else if (command === 'remove') {
    if (!hasLiveEval(text)) return console.log('manifest.yml has no live-eval web trigger. Nothing to do.');
    writeFileSync(path, removeLiveEval(text));
    console.log('Removed the live-eval web trigger from manifest.yml. Deploy development again to take it off the site.');
  } else if (command === 'status') {
    console.log(hasLiveEval(text) ? 'live-eval web trigger is IN manifest.yml' : 'live-eval web trigger is not in manifest.yml');
  } else {
    console.error('Usage: node scripts/live-eval-manifest.mjs add|remove|status');
    process.exitCode = 2;
  }
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
