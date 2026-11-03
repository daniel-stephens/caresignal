// Records test/fixtures/comment-parity.json (PR #52 review round 6, N1):
// what origin/main's processComment does with every comment text in the
// parity fixture, tickets.json and outcomes.json, on tickets that are not
// marked as a support need (see commentProbe in test/helpers/parityProbe.mjs).
// test/parity.test.mjs checks that this branch gives exactly the same.
//
// Usage, from app/ (MAIN_APP is an export of main's app folder, for example
// `git archive -o /tmp/main.tar origin/main app/src` unpacked somewhere):
//   node scripts/record-comment-parity.mjs <MAIN_APP> <main commit>
// Only main's src/ is needed: the probe uses this branch's snapshotJira.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

import { commentProbe, loadCommentModules, keyOf, short } from '../test/helpers/parityProbe.mjs';
import { snapshotJira } from './energy-snapshot.mjs';

const [mainApp, mainCommit] = process.argv.slice(2);
if (!mainApp || !mainCommit) {
  console.error('Usage: node scripts/record-comment-parity.mjs <MAIN_APP> <main commit>');
  process.exit(1);
}

const fixture = (name) => new URL(`../test/fixtures/${name}.json`, import.meta.url);
const json = (name) => JSON.parse(readFileSync(fixture(name), 'utf8'));
// The comment texts, in a fixed order with no repeats (heldout.json is left
// out on purpose: it stays a held-out set for detection).
const commentTexts = () => [
  ...new Set([...json('escalation-parity').reviewed, ...json('tickets').tickets.map((t) => t.text), ...json('outcomes').tickets.map((t) => t.text)]),
];

const modules = await loadCommentModules(pathToFileURL(path.resolve(mainApp) + path.sep), snapshotJira);
const main = {};
for (const text of commentTexts()) main[keyOf(text)] = short(await commentProbe(text, modules));

writeFileSync(
  fixture('comment-parity'),
  JSON.stringify(
    {
      _about:
        'Comment parity for issue #39 (PR #52 review round 6). "main" records what origin/main did with each comment text (the "reviewed" sentences of escalation-parity.json, tickets.json and outcomes.json) on tickets that are not marked as a support need, per ticket state and mocked LLM reply in test/helpers/parityProbe.mjs (COMMENT_STATES, COMMENT_MOCKS): one hash per text over every state and reply, each covering the result, the stored property without `outcome`, the priority and the notes. Keyed by keyOf(text). Recorded by scripts/record-comment-parity.mjs; test/parity.test.mjs checks that this branch gives exactly the same.',
      mainCommit,
      main,
    },
    null,
    2
  ) + '\n'
);
console.log(`Recorded ${Object.keys(main).length} comment texts from ${mainCommit}.`);
