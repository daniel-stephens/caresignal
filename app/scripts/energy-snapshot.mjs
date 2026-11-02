// Energy-preset snapshot (issue #37). Builds a record of what CareSignal
// writes and shows for every ticket in fixtures/tickets.json: the stored
// property, the internal note, every Jira call, the panel view and the
// guidance, for a new ticket and for the same text sent as a later customer
// comment.
//
// test/fixtures/energy-snapshot.json was made with this file from the code on
// main BEFORE issue #37 (the settings page), by importing that code from a
// copy of the repository. test/settings.test.mjs builds the same record from
// today's code with the default settings and checks that it is identical,
// byte for byte. So the defaults are exactly the behaviour before #37.
//
// It must only use exports that existed before #37, called the way they
// were called then: processIssue, processComment, buildView and
// buildGuidance with their old arguments.
//
// To make the file again (only ever from the pre-#37 code):
//   node scripts/energy-snapshot.mjs <path to an old copy of app/src> > test/fixtures/energy-snapshot.json

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => (body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
});

const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

const PRIORITIES = [
  { id: '1', name: 'Highest' },
  { id: '2', name: 'High' },
  { id: '3', name: 'Medium' },
  { id: '4', name: 'Low' },
];

/** A small in-memory Jira for one ticket (id 10001). Records every call. */
export const snapshotJira = ({ summary, description, property, comment } = {}) => {
  const state = { property, priority: { id: '3', name: 'Medium' }, comments: [], calls: [], notes: [] };
  const requestJira = async (p, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push(`${method} ${p}`);
    if (method === 'GET' && /^\/rest\/api\/3\/issue\/10001\?fields=/.test(p)) {
      return response(200, {
        id: '10001',
        fields: {
          summary,
          description: adf(description),
          priority: state.priority,
          project: { key: 'ES', projectTypeKey: 'service_desk' },
          reporter: { accountId: 'r1', accountType: 'customer' },
        },
      });
    }
    if (p === '/rest/api/3/issue/10001/properties/caresignal') {
      if (method === 'GET') return state.property === undefined ? response(404, null) : response(200, { value: state.property });
      state.property = body;
      return response(200, {});
    }
    if (p === '/rest/api/3/issue/10001/editmeta') return response(200, { fields: { priority: { allowedValues: PRIORITIES } } });
    if (method === 'PUT' && p === '/rest/api/3/issue/10001') {
      state.priority = PRIORITIES.find((x) => x.id === body.fields.priority.id);
      return response(204, null);
    }
    if (method === 'GET' && p.startsWith('/rest/api/3/issue/10001/comment?')) return response(200, { comments: state.comments });
    if (method === 'GET' && p === '/rest/api/3/issue/10001/comment/30001') {
      return response(200, { id: '30001', jsdPublic: true, author: { accountId: 'r1', accountType: 'customer' }, body: adf(comment) });
    }
    if (method === 'POST' && p === '/rest/servicedeskapi/request/10001/comment') {
      const id = String(20000 + state.comments.length);
      state.notes.push(body.body);
      state.comments.push({ id, jsdPublic: false, body: adf(body.body) });
      return response(201, { id, public: false });
    }
    return response(404, null);
  };
  return { state, requestJira };
};

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const fixedNow = () => new Date('2026-11-01T09:00:00.000Z');
// A fixed clock, so processComment's claim times never run out.
const fixedClock = () => Date.parse('2026-11-01T09:00:00.000Z');

// Property fields added AFTER #37 by changes that are not about settings.
// The code before #37 never wrote them, so they are left out of the record
// on both sides; everything else is still compared byte for byte.
//   firstDetectedAt      when the first signal was found, set once (issue
//                        #46, firstDetectedAtFor in
//                        src/processing/processIssue.js).
//   firstDetectedAtFrom  'detectedAt' when firstDetectedAt was copied from a
//                        pre-#46 detectedAt (same function).
export const LATER_PROPERTY_FIELDS = ['firstDetectedAt', 'firstDetectedAtFrom'];

const withoutLaterFields = (property) => {
  if (!property || typeof property !== 'object') return property ?? null;
  const out = { ...property };
  for (const field of LATER_PROPERTY_FIELDS) delete out[field];
  return out;
};

/**
 * Build the snapshot.
 *
 * @param {object} modules  { processIssue, processComment, buildView, buildGuidance }
 * @param {object} [extra]  Extra options passed to processIssue and
 *   processComment (today's code: the settings), and to buildView.
 */
export const buildSnapshot = async ({ processIssue, processComment, buildView, buildGuidance }, extra = {}) => {
  const { tickets } = JSON.parse(readFileSync(path.join(here, '..', 'test', 'fixtures', 'tickets.json'), 'utf8'));
  const out = [];
  for (const ticket of tickets) {
    // 1. A new ticket with this text.
    const issue = snapshotJira({ summary: 'Help with my account', description: ticket.text });
    const result = await processIssue('10001', {
      requestJira: issue.requestJira,
      logger: quiet,
      now: fixedNow,
      llm: false,
      ...(extra.processIssue || {}),
    });
    const property = issue.state.property ?? null;
    const view = buildView(property, extra.buildView || {});
    const guidance = property
      ? buildGuidance(property.signals, { customerName: 'Sam', psr: property.psr, crisis: property.crisis === 'true', ...(extra.buildGuidance || {}) })
      : null;

    // 2. The same text as a later customer comment on a clean ticket.
    const clean = snapshotJira({ summary: 'Help with my account', description: 'Please can you check my bill.', comment: ticket.text });
    await processIssue('10001', { requestJira: clean.requestJira, logger: quiet, now: fixedNow, llm: false, ...(extra.processIssue || {}) });
    const commentResult = await processComment('10001', '30001', {
      requestJira: clean.requestJira,
      logger: quiet,
      now: fixedNow,
      clock: fixedClock,
      sleep: async () => {},
      token: 'snapshot-token',
      llm: false,
      ...(extra.processComment || {}),
    });

    out.push({
      id: ticket.id,
      issue: {
        outcome: result.outcome,
        errors: (result.errors || []).length,
        property: withoutLaterFields(property),
        notes: issue.state.notes,
        calls: issue.state.calls,
        priority: issue.state.priority,
      },
      view,
      guidance,
      comment: {
        outcome: commentResult.outcome,
        errors: (commentResult.errors || []).length,
        property: withoutLaterFields(clean.state.property),
        notes: clean.state.notes,
        calls: clean.state.calls,
        priority: clean.state.priority,
        view: buildView(clean.state.property ?? null, extra.buildView || {}),
      },
    });
  }
  return out;
};

/** Import the four functions from a copy of app/src. */
export const loadModules = async (srcDir) => {
  const url = (p) => pathToFileURL(path.join(srcDir, p)).href;
  const [issue, comment, panel, guidance] = await Promise.all([
    import(url('processing/processIssue.js')),
    import(url('processing/processComment.js')),
    import(url('resolvers/panel.js')),
    import(url('detection/guidance.js')),
  ]);
  return {
    processIssue: issue.processIssue,
    processComment: comment.processComment,
    buildView: panel.buildView,
    buildGuidance: guidance.buildGuidance,
  };
};

// The tickets kept in full in the fixture, so a reviewer can read what the
// energy preset writes: one per category, a crisis, a PSR need and a clean
// ticket. Every other ticket is kept as a hash only, which keeps the file
// small but still catches a change of a single byte.
export const SAMPLE_IDS = [
  'demo-bereavement',
  'demo-dialysis',
  'demo-job-loss',
  'abuse-refuge',
  'scams-safe-account',
  'disability-registered-blind',
  'medical-suicidal-subtle',
  'demo-false-phone-died',
];

// Issue #39 added fields that no reader before #39 knows:
//   - on every stored property: `outcome` ("crisis", "priority" or "none"
//     from CareSignal; "support" only from an agent), indexed for JQL as
//     caresignalOutcome, and `supportEligible` (whether the ticket text is
//     on the support allowlist); on some, `supportBlockedByComment` and
//     `suggestedOutcome` (the panel's calm suggestion);
//   - on the panel view of a Priority Care ticket: `canMarkSupport` with the
//     text of its confirm (`markSupportConfirm`), the mark's own revision
//     (`supportRevision`, PR #52 review round 4), and `suggestion` when there
//     is one; on a marked ticket `outcome`, `supportNote`, `canUndoSupport`
//     and `canDecide: false`. (`lowerPriorityHint` was on the view before
//     round 4 and is still left out, so older snapshots compare.)
// The comparison leaves them out (see withoutOutcomeField), and
// test/settings.test.mjs checks the outcome on its own. Everything else in
// every record is still compared byte for byte, and no hash changed:
// CareSignal never lowers urgency automatically, so every ticket is
// escalated, noted and prioritised exactly as before #39.
const PROPERTY_FIELDS_39 = ['outcome', 'supportEligible', 'supportBlockedByComment', 'suggestedOutcome'];
const VIEW_FIELDS_39 = [
  'canMarkSupport',
  'markSupportConfirm',
  'lowerPriorityHint',
  'suggestion',
  'outcome',
  'supportNote',
  'canUndoSupport',
  'canDecide',
  'supportRevision',
];
// Issue #71 added `nextStepGroups` to the panel view: the same `nextSteps`,
// grouped by category for display. It is left out of the comparison too, and
// test/settings.test.mjs checks that it holds exactly the `nextSteps`.
const VIEW_FIELDS_71 = ['nextStepGroups'];
const drop = (object, fields) => {
  if (object && typeof object === 'object') for (const field of fields) delete object[field];
};
/** A copy of the snapshot without the issue #39 fields (see above). */
export const withoutOutcomeField = (snapshot) =>
  snapshot.map((entry) => {
    const copy = structuredClone(entry);
    drop(copy.issue.property, PROPERTY_FIELDS_39);
    drop(copy.comment.property, PROPERTY_FIELDS_39);
    drop(copy.view, [...VIEW_FIELDS_39, ...VIEW_FIELDS_71]);
    drop(copy.comment.view, [...VIEW_FIELDS_39, ...VIEW_FIELDS_71]);
    return copy;
  });

/** The sha256 of one ticket's record, as JSON. */
export const hashOf = (entry) => createHash('sha256').update(JSON.stringify(entry)).digest('hex');

/** The fixture for a snapshot: { hashes, samples }. */
export const fixtureOf = (snapshot) => ({
  _about:
    "Energy-preset snapshot made from the code before issue #37 (see scripts/energy-snapshot.mjs). Today's code with the default settings must give the same records.",
  hashes: Object.fromEntries(snapshot.map((e) => [e.id, hashOf(e)])),
  samples: Object.fromEntries(snapshot.filter((e) => SAMPLE_IDS.includes(e.id)).map((e) => [e.id, e])),
});

// Run as a script: print the fixture for the code in the given directory.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const srcDir = path.resolve(process.argv[2] || path.join(here, '..', 'src'));
  const snapshot = await buildSnapshot(await loadModules(srcDir));
  process.stdout.write(`${JSON.stringify(fixtureOf(snapshot), null, 1)}\n`);
}
