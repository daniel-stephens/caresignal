// Shared by test/parity.test.mjs and the one-off script that recorded main's
// results in test/fixtures/escalation-parity.json (issue #39, PR #52). It
// runs one text through detect() and processIssue() with a set of mocked LLM
// replies and returns a compact, comparable result.
//
// `root` is the app folder to load the code from (this app for the test,
// an export of main for the recording), so the same probe measures both.
import { createHash } from 'node:crypto';

// The categories the mocked replies flag (every one but abuse).
export const ALL = ['medical', 'bereavement', 'financial', 'scams', 'disability'];

// The mocked replies. Each flags the listed categories at confidence high
// and quotes the start of the text (like the reviewers' probes);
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

// Comment parity (PR #52 review round 6, N1). The ticket states a later
// comment can land on, none of them marked as a support need. Each is built
// by processIssue from `description`, then changed by `change`.
const BRAILLE = 'Please send my bills in braille. I am registered blind.';
const PLAIN = 'Please can you check my bill.';
const decided = (status) => (p) => ({ ...p, status, decidedBy: 'agent-1', decidedAt: '2026-11-01T08:30:00.000Z' });
// Twenty comment records, so the ticket is at the comment cap.
const atCap = (p) => ({
  ...p,
  comments: Array.from({ length: 20 }, (_, i) => ({ id: String(40000 + i), at: '2026-11-01T08:00:00.000Z', signals: [], changed: [], escalate: false, noteCommentId: null })),
});
export const COMMENT_STATES = {
  escalated: { description: BRAILLE, change: (p) => p },
  clear: { description: PLAIN, change: (p) => p },
  dismissed: { description: BRAILLE, change: decided('dismissed') },
  confirmed: { description: BRAILLE, change: decided('confirmed') },
  // Not escalated and at the cap: skipped on both. (An ESCALATED ticket at
  // the cap is a known, safe difference: a crisis comment is kept, see
  // capExempt in src/processing/processComment.js.)
  'clear-cap': { description: PLAIN, change: atCap },
};
// The LLM replies used for comments: rules only, no signals, and every
// category but abuse.
export const COMMENT_MOCKS = { rules: false, none: [], all: ALL };

// The property without the field this branch adds (`outcome`, issue #39).
const withoutOutcome = (property) => {
  if (!property) return property;
  const out = { ...property };
  delete out.outcome;
  return out;
};

/**
 * Probe one comment text on every COMMENT_STATES ticket with every
 * COMMENT_MOCKS reply. Returns { "<state>/<mock>": hash } where the hash
 * covers processComment's outcome, reason, escalated and reopened flags, the
 * whole stored property (without `outcome`), the priority and every note.
 */
export const commentProbe = async (text, { processIssue, processComment, snapshotJira }) => {
  const out = {};
  const now = () => new Date('2026-11-01T09:00:00.000Z');
  for (const [stateName, state] of Object.entries(COMMENT_STATES)) {
    for (const [mockName, categories] of Object.entries(COMMENT_MOCKS)) {
      const jira = snapshotJira({ summary: 'Account query', description: state.description, comment: text });
      await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now });
      jira.state.property = state.change(jira.state.property);
      const result = await processComment('10001', '30001', {
        requestJira: jira.requestJira,
        logger: quiet,
        now,
        clock: () => Date.parse('2026-11-01T09:00:00.000Z'),
        sleep: async () => {},
        token: 't1',
        llm: categories === false ? false : { client: mockClient(categories, text) },
      });
      out[`${stateName}/${mockName}`] = short([
        result.outcome,
        result.reason ?? null,
        result.escalated ?? null,
        result.reopened ?? null,
        withoutOutcome(jira.state.property),
        jira.state.priority.name,
        jira.state.notes,
      ]);
    }
  }
  return out;
};

/** The modules commentProbe() needs, loaded from `root` (an app folder URL). */
export const loadCommentModules = async (root, snapshotJira) => {
  const processing = await import(new URL('src/processing/processIssue.js', root));
  const comments = await import(new URL('src/processing/processComment.js', root));
  return { processIssue: processing.processIssue, processComment: comments.processComment, snapshotJira };
};
