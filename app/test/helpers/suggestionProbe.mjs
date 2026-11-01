// Shared by test/suggestion.test.mjs and the one-off script that recorded
// main's results in test/fixtures/support-suggestion.json (issue #39, PR #52
// review round 3). It runs one text through detect() and processIssue() with
// a set of mocked LLM replies and returns a compact, comparable result.
//
// `root` is the app folder to load the code from (this app for the test,
// an export of main for the recording), so the same probe measures both.
import { createHash } from 'node:crypto';

// Every category the LLM can mark "support" (abuse never can).
export const ALL = ['medical', 'bereavement', 'financial', 'scams', 'disability'];

// The mocked replies. Each says "support", confidence high, for the listed
// categories and quotes the start of the text (like the reviewers' probes);
// `none` is a reply with no signals and `fail` an HTTP 500.
export const MOCKS = {
  disability: ['disability'],
  medical: ['medical'],
  all: ALL,
  none: [],
  fail: null,
};

export const quiet = { log() {}, info() {}, warn() {}, error() {} };

export const mockClient = (categories, text) =>
  categories === null
    ? {
        chat: async () => {
          throw Object.assign(new Error('boom'), { status: 500 });
        },
      }
    : {
        chat: async () => ({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  signals: categories.map((category) => ({
                    category,
                    current_impact: true,
                    confidence: 'high',
                    urgency: 'support',
                    crisis: false,
                    evidence: [text.slice(0, 100)],
                  })),
                }),
              },
            },
          ],
        }),
      };

export const short = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** The key a text is stored under in the fixture. */
export const keyOf = (text) => short(text);

/**
 * Probe one text. Returns { detect: { "<input>/<mock>": "EC:hash" }, issue: { "<mock>": [escalated, priority, notes] } }
 * where E is 1 when shouldEscalate, C is 1 for a crisis, and hash covers
 * the full signal list (so any change to a signal shows).
 */
export const probe = async (text, { detect, shouldEscalate, hasCrisis, processIssue, snapshotJira }) => {
  const out = { detect: {}, issue: {} };
  for (const [name, categories] of Object.entries(MOCKS)) {
    for (const [inputName, input] of [
      ['text', text],
      ['ticket', { summary: 'Account query', description: text }],
    ]) {
      const result = await detect(input, { llm: { client: mockClient(categories, text) }, log: quiet });
      out.detect[`${inputName}/${name}`] = `${shouldEscalate(result.signals) ? 1 : 0}${hasCrisis(result.signals) ? 1 : 0}:${short(result.signals)}`;
    }
  }
  for (const name of ['disability', 'all']) {
    const jira = snapshotJira({ summary: 'Account query', description: text });
    await processIssue('10001', {
      requestJira: jira.requestJira,
      logger: quiet,
      now: () => new Date('2026-11-01T09:00:00.000Z'),
      llm: { client: mockClient(MOCKS[name], text) },
    });
    out.issue[name] = [jira.state.property.escalated, jira.state.priority.name, jira.state.notes.length];
  }
  return out;
};

/** The modules probe() needs, loaded from `root` (an app folder URL). */
export const loadModules = async (root, snapshotJira) => {
  const rules = await import(new URL('src/detection/rules.js', root));
  const index = await import(new URL('src/detection/index.js', root));
  const processing = await import(new URL('src/processing/processIssue.js', root));
  return {
    detect: index.detect,
    shouldEscalate: rules.shouldEscalate,
    hasCrisis: rules.hasCrisis,
    processIssue: processing.processIssue,
    snapshotJira,
  };
};
