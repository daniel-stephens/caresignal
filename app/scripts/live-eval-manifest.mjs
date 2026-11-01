// Add or remove the dev-only live-eval web trigger in manifest.yml.
//
//   node scripts/live-eval-manifest.mjs deploy [--site <site>.atlassian.net]
//       The normal way. Adds the trigger, runs `forge deploy -e development`,
//       `forge install --upgrade` and `forge webtrigger create` (which needs
//       the trigger in the local manifest), then puts manifest.yml back
//       exactly as it was. It puts it back even if a step fails or you press
//       Ctrl-C. It refuses to run for any environment but development.
//   node scripts/live-eval-manifest.mjs check    exits 1 if the trigger is in
//       manifest.yml. `npm run lint` runs this, so a manifest with the
//       trigger fails lint.
//   node scripts/live-eval-manifest.mjs status
//   node scripts/live-eval-manifest.mjs add      by hand (prefer `deploy`)
//   node scripts/live-eval-manifest.mjs remove   by hand
//
// Why the web trigger is not in the committed manifest
// ----------------------------------------------------
// The trigger must return JSON built at run time, so it has to be a
// `dynamic` web trigger. Only `static` web triggers can be part of "Runs on
// Atlassian", and `forge lint` (CLI 14.2.0) reports that adding a dynamic
// one is a major version upgrade "due to RoA trust signal loss". CareSignal
// keeps ticket data inside Atlassian and relies on that badge, so the
// committed manifest.yml never has the trigger, and it must never be part
// of a production deploy.
//
// Forge has no hook to run our own check before `forge deploy` (its only
// pre-deployment checks are `forge lint` and approvals), so the guards are:
//   - `deploy` below only ever deploys to development, and only changes
//     manifest.yml while it runs;
//   - `check` (part of `npm run lint`) and a test (part of `npm test`) fail
//     if the committed manifest has the trigger;
//   - the handler (src/eval/webtrigger.js) answers 404 outside development.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const START = '# >>> live-eval (dev only, added by scripts/live-eval-manifest.mjs; remove before any production deploy)';
export const END = '# <<< live-eval';

export const WEBTRIGGER_KEY = 'caresignal-live-eval';
export const FUNCTION_KEY = 'live-eval';
export const HANDLER = 'index.liveEvalHandler';

/** The only environment the trigger may be deployed to. */
export const DEV_ENVIRONMENT = 'development';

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
  `      handler: ${HANDLER}`,
  `    ${END}`,
].join('\n');

// Work on "\n" line endings, and give back text with the file's own endings,
// so a file saved with Windows (CRLF) endings works too.
const withLf = (text, edit) => {
  const crlf = text.includes('\r\n');
  const result = edit(crlf ? text.replace(/\r\n/g, '\n') : text);
  return crlf ? result.replace(/\n/g, '\r\n') : result;
};

/**
 * Whether the manifest text has any part of the live-eval trigger: the
 * comment marker, the web trigger module key, or the handler. Checking the
 * keys too means it is still found if an editor dropped the comments.
 */
export const hasLiveEval = (text) =>
  text.includes(START) ||
  new RegExp(`key:\\s*['"]?${WEBTRIGGER_KEY}['"]?\\s*$`, 'm').test(text) ||
  new RegExp(`handler:\\s*['"]?${HANDLER.replace('.', '\\.')}['"]?\\s*$`, 'm').test(text);

/** Manifest text with the live-eval blocks added. Throws if already there. */
export const addLiveEval = (text) =>
  withLf(text, (lf) => {
    if (hasLiveEval(lf)) throw new Error('live-eval web trigger is already in manifest.yml');
    if (/^ {2}webtrigger:/m.test(lf)) throw new Error('manifest.yml already has a webtrigger module; add the live-eval entry by hand');
    const fnLine = /^ {2}function:\n/m;
    if (!fnLine.test(lf)) throw new Error('could not find "  function:" (2 spaces) under modules in manifest.yml');
    // Put the web trigger module just before `function:` and the function as
    // the first item of the `function:` list.
    return lf.replace(fnLine, `${webtriggerBlock}\n  function:\n${functionBlock}\n`);
  });

/**
 * Manifest text with the live-eval blocks removed. Throws if any part of the
 * trigger is still there afterwards (for example the comment markers were
 * lost), so it never says "removed" when it was not.
 */
export const removeLiveEval = (text) =>
  withLf(text, (lf) => {
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const block = new RegExp(`^[ ]*${escape(START)}\\n[\\s\\S]*?^[ ]*${escape(END)}\\n`, 'gm');
    const result = lf.replace(block, '');
    if (hasLiveEval(result)) {
      throw new Error(`manifest.yml still has the live-eval trigger (${WEBTRIGGER_KEY} or ${HANDLER}) but not the "# >>> live-eval" markers. Remove the webtrigger module and the ${FUNCTION_KEY} function by hand.`);
    }
    return result;
  });

/**
 * Check the arguments for `deploy`. Returns { site } or throws. Any
 * environment other than development is refused, and so is anything else
 * we do not know, so the trigger can never be deployed somewhere else.
 */
export const parseDeployArgs = (args) => {
  let site;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const [name, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = () => {
      const v = inline ?? args[++i];
      if (!v) throw new Error(`${name} needs a value`);
      return v;
    };
    if (name === '-e' || name === '--environment') {
      const env = value();
      if (env !== DEV_ENVIRONMENT) throw new Error(`refusing to deploy the live-eval trigger to "${env}". It may only go to ${DEV_ENVIRONMENT}.`);
    } else if (name === '-s' || name === '--site') {
      site = value();
    } else {
      throw new Error(`unknown argument "${arg}". Only --environment development and --site <site> are allowed.`);
    }
  }
  return { site };
};

/** The Forge CLI commands `deploy` runs, in order. */
export const deploySteps = ({ site } = {}) => {
  const target = site ? ['--site', site, '--product', 'jira'] : [];
  return [
    { name: 'deploy', args: ['deploy', '--environment', DEV_ENVIRONMENT] },
    // Fails harmlessly if the install is already on the latest version.
    { name: 'upgrade install', args: ['install', '--upgrade', '--environment', DEV_ENVIRONMENT, ...target], optional: true },
    { name: 'web trigger URL', args: ['webtrigger', 'create', '--functionKey', WEBTRIGGER_KEY, '--environment', DEV_ENVIRONMENT, ...target] },
  ];
};

// Run a command with the terminal attached, so Forge can ask its questions
// (for example to approve the major version upgrade). Resolves to the exit
// code.
const runCommand = (command, args) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', (error) => {
      console.error(`could not run ${command}: ${error.message}`);
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });

/**
 * Add the trigger, run the Forge steps for development, and always put
 * manifest.yml back byte for byte, including on Ctrl-C (SIGINT), SIGTERM
 * and SIGHUP. Every dependency can be replaced so the tests can drive it.
 * Resolves to the exit code.
 */
export const deployWithLiveEval = async ({
  manifestPath,
  args = [],
  run = runCommand,
  signals = process,
  exit = (code) => process.exit(code),
  log = console,
} = {}) => {
  const { site } = parseDeployArgs(args);
  const original = readFileSync(manifestPath, 'utf8');
  if (hasLiveEval(original)) throw new Error('manifest.yml already has the live-eval trigger. Run "remove" first, so this command knows what to put back.');

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    writeFileSync(manifestPath, original);
    log.log('Put manifest.yml back as it was (no live-eval trigger).');
  };
  const onSignal = (signal) => {
    restore();
    log.error(`${signal}: stopped.`);
    exit(130);
  };
  const names = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const name of names) signals.on(name, onSignal);

  try {
    writeFileSync(manifestPath, addLiveEval(original));
    log.log('Added the live-eval web trigger to manifest.yml for this deploy only.');
    for (const step of deploySteps({ site })) {
      log.log(`\n> forge ${step.args.join(' ')}`);
      const code = await run('forge', step.args);
      if (code !== 0) {
        if (step.optional) {
          log.log(`(${step.name} exited with ${code}; carrying on)`);
          continue;
        }
        log.error(`forge ${step.name} failed with exit code ${code}.`);
        return code;
      }
    }
    log.log('\nDone. Copy the web trigger URL above for scripts/run-live-eval.mjs.');
    return 0;
  } finally {
    restore();
    for (const name of names) signals.off(name, onSignal);
  }
};

const main = async () => {
  const path = fileURLToPath(new URL('../manifest.yml', import.meta.url));
  const text = readFileSync(path, 'utf8');
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'deploy') {
    try {
      process.exitCode = await deployWithLiveEval({ manifestPath: path, args: rest });
    } catch (error) {
      console.error(error.message);
      process.exitCode = 2;
    }
  } else if (command === 'add') {
    writeFileSync(path, addLiveEval(text));
    console.log('Added the live-eval web trigger to manifest.yml. Deploy to development only, and run "remove" when done.');
  } else if (command === 'remove') {
    if (!hasLiveEval(text)) return console.log('manifest.yml has no live-eval web trigger. Nothing to do.');
    writeFileSync(path, removeLiveEval(text));
    console.log('Removed the live-eval web trigger from manifest.yml. Deploy development again to take it off the site.');
  } else if (command === 'status') {
    console.log(hasLiveEval(text) ? 'live-eval web trigger is IN manifest.yml' : 'live-eval web trigger is not in manifest.yml');
  } else if (command === 'check') {
    if (hasLiveEval(text)) {
      console.error('manifest.yml has the dev-only live-eval web trigger. Run "node scripts/live-eval-manifest.mjs remove" before committing or deploying.');
      process.exitCode = 1;
    }
  } else {
    console.error('Usage: node scripts/live-eval-manifest.mjs deploy [--site <site>] | check | status | add | remove');
    process.exitCode = 2;
  }
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
