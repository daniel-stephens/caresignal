// Tests for checking later customer comments (issue #27): the author filter,
// the merge, escalate-only-on-change, re-opening a dismissed ticket,
// idempotency, concurrency and note escaping. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { InvocationErrorCode } from '@forge/events';

import { detectSignals } from '../src/detection/rules.js';
import {
  mergeCommentSignals,
  applyCommentRecords,
  compactSignals,
  shouldEscalateComment,
  shouldReopen,
  COMMENT_SOURCE,
} from '../src/detection/commentMerge.js';
import { suggestPsr, psrSummaryText } from '../src/detection/psr.js';
import {
  processComment,
  preFilterEvent,
  isCustomerSide,
  commentNoteMarker,
  buildCommentNoteText,
  mergeCommentIntoProperty,
  needsActions,
  MAX_COMMENTS,
  MAX_COMMENT_CHARS,
  MAX_QUIET_COMMENTS,
  CLAIM_TTL_MS,
  NOTE_FAILED,
  NOTE_DEADLINE_MS,
  commentReserveMs,
} from '../src/processing/processComment.js';
import {
  processIssue,
  buildNoteText,
  llmTimeBudget,
  NOTE_MARKER,
  COMMENT_NOTE_MARKER,
  PROPERTY_KEY,
  TIME_BUDGET_MS,
} from '../src/processing/processIssue.js';
import { fitProperty, propertyBytes, PROPERTY_SAFE_BYTES, PROPERTY_MAX_BYTES } from '../src/processing/propertySize.js';
import { createCommentHandler, NOT_CHECKED_RETRY_AFTER } from '../src/commentTrigger.js';
import { buildView, cleanSignals, revisionOf } from '../src/resolvers/panel.js';
import { glanceStatus } from '../src/shared/status.js';
import { signalDisplay, psrDisplay } from '../src/frontend/view.js';

// --- Fake Jira --------------------------------------------------------------

const PRIORITIES = [
  { id: '1', name: 'Highest' },
  { id: '2', name: 'High' },
  { id: '3', name: 'Medium' },
  { id: '4', name: 'Low' },
];

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => (body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
});

const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

const REPORTER = { accountId: 'reporter-1', accountType: 'customer' };
const AGENT = { accountId: 'agent-1', accountType: 'atlassian' };
const APP = { accountId: 'app-1', accountType: 'app' };

// The stored property after the ticket itself was checked.
const baseProperty = (overrides = {}) => {
  const signals = overrides.signals || [];
  return {
    version: 3,
    flagged: signals.length ? 'true' : 'false',
    escalated: signals.some((s) => s.confidence !== 'low') ? 'true' : 'false',
    crisis: 'false',
    categories: signals.map((s) => s.category),
    signals,
    psr: [],
    llmStatus: 'off',
    llmError: null,
    status: signals.length ? 'pending' : 'clear',
    detectedAt: '2026-11-01T09:00:00.000Z',
    priorityChecked: false,
    priorityRaised: false,
    noteCommentId: null,
    noteError: null,
    ...overrides,
  };
};

const signal = (category, confidence, evidence, extra = {}) => ({
  category,
  label: category,
  confidence,
  crisis: false,
  evidence: [evidence],
  source: 'rules',
  ...extra,
});

/**
 * In-memory Jira with one ticket (10001) and its comments.
 *   comments   { [id]: { body, author, jsdPublic } } readable by id
 *   onWrite    (n, state) => void, called after each property PUT
 */
const fakeJira = (options = {}) => {
  // `property: undefined` means "no property yet", so no default for it here.
  const property = 'property' in options ? options.property : baseProperty();
  return fakeJiraWith({ ...options, property });
};

const fakeJiraWith = ({
  property,
  projectTypeKey = 'service_desk',
  comments = {},
  priority = { id: '3', name: 'Medium' },
  commentPublic = false,
  fail = {},
  onWrite = null,
} = {}) => {
  const state = { property, priority, posted: [], calls: [], writes: 0, existing: [] };
  const requestJira = async (path, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push({ method, path, body });
    // Let other runs interleave, like real network calls.
    await new Promise((resolve) => setImmediate(resolve));

    if (method === 'GET' && /^\/rest\/api\/3\/issue\/10001\?fields=/.test(path)) {
      return response(200, {
        id: '10001',
        fields: {
          summary: 'Bill',
          description: adf('Please check my bill.'),
          priority: state.priority,
          project: { key: 'ES', projectTypeKey },
          reporter: REPORTER,
        },
      });
    }
    const one = method === 'GET' && path.match(/^\/rest\/api\/3\/issue\/10001\/comment\/(\d+)$/);
    if (one) {
      const c = comments[one[1]];
      if (!c) return response(404, 'not found');
      return response(200, { id: one[1], body: c.body, author: c.author, jsdPublic: c.jsdPublic });
    }
    if (path === `/rest/api/3/issue/10001/properties/${PROPERTY_KEY}`) {
      if (method === 'GET') {
        return state.property === undefined ? response(404, 'nope') : response(200, { value: structuredClone(state.property) });
      }
      if (fail.writeProperty) return response(fail.writeProperty, 'nope');
      state.property = body;
      state.writes += 1;
      if (onWrite) onWrite(state.writes, state);
      return response(200, {});
    }
    if (method === 'GET' && path === '/rest/api/3/issue/10001/editmeta') {
      return response(200, { fields: { priority: { allowedValues: PRIORITIES } } });
    }
    if (method === 'PUT' && path === '/rest/api/3/issue/10001') {
      state.priority = PRIORITIES.find((p) => p.id === body.fields.priority.id);
      return response(204, null);
    }
    if (method === 'GET' && path.startsWith('/rest/api/3/issue/10001/comment?')) {
      return response(200, { comments: state.existing });
    }
    if (method === 'POST' && path === '/rest/servicedeskapi/request/10001/comment') {
      if (fail.comment) {
        const status = fail.comment;
        delete fail.comment;
        return response(status, 'busy');
      }
      const id = String(30000 + state.posted.length);
      state.posted.push(body);
      state.existing.push({ id, jsdPublic: commentPublic, body: adf(body.body) });
      return response(201, { id, public: commentPublic });
    }
    if (method === 'DELETE') return response(204, null);
    return response(404, `unexpected ${method} ${path}`);
  };
  return { state, requestJira };
};

const quiet = () => ({ log() {}, info() {}, warn() {}, error() {} });
const noSleep = async () => {};
const fixedNow = (iso = '2026-11-01T10:00:00.000Z') => () => new Date(iso);

const run = (jira, commentId = '20001', opts = {}) =>
  processComment('10001', commentId, {
    requestJira: jira.requestJira,
    logger: quiet(),
    sleep: noSleep,
    now: fixedNow(),
    ...opts,
  });

const customerComment = (text, author = REPORTER, jsdPublic = true) => ({ body: adf(text), author, jsdPublic });

const BEREAVEMENT = 'Sorry, I should have said, my husband died last month.';
const FINANCIAL = 'I cannot afford to top up my meter and we have no heating.';
const CRISIS = 'I want to end my life, I cannot go on.';
const DIALYSIS = 'I use a home dialysis machine so I need the power on.';

// --- Event pre-filter and author filter ------------------------------------

describe('author filter', () => {
  test('preFilterEvent skips self-generated, internal and app comments from the payload', () => {
    const event = (comment, extra = {}) => ({ issue: { id: '10001' }, comment, ...extra });
    assert.equal(preFilterEvent(event({ id: '20001', jsdPublic: true })), null);
    assert.equal(preFilterEvent(event({ id: '20001' })), null, 'jsdPublic missing: checked through REST');
    assert.equal(preFilterEvent(event({ id: '20001' }, { selfGenerated: true })), 'self-generated');
    assert.equal(preFilterEvent(event({ id: '20001', jsdPublic: false })), 'internal');
    assert.equal(preFilterEvent(event({ id: '20001', author: APP })), 'app-author');
    assert.equal(preFilterEvent(event({ id: 'abc' })), 'no-comment');
    assert.equal(preFilterEvent({ comment: { id: '1' } }), 'no-issue');
    assert.equal(preFilterEvent(undefined), 'no-issue');
  });

  test('isCustomerSide: the reporter or a portal customer, never an agent or an app', () => {
    assert.equal(isCustomerSide(REPORTER, REPORTER), true);
    assert.equal(isCustomerSide({ accountId: 'x', accountType: 'atlassian' }, { accountId: 'x' }), true, 'licensed reporter');
    assert.equal(isCustomerSide({ accountId: 'relative', accountType: 'customer' }, REPORTER), true);
    assert.equal(isCustomerSide(AGENT, REPORTER), false);
    assert.equal(isCustomerSide({ ...APP }, { accountId: 'app-1' }), false, 'an app, even as reporter');
    assert.equal(isCustomerSide(null, REPORTER), false);
    assert.equal(isCustomerSide({ accountType: 'customer' }, REPORTER), false, 'no account id');
  });

  const skipped = async (comment, reason) => {
    const jira = fakeJira({ comments: { 20001: comment } });
    const result = await run(jira);
    assert.equal(result.outcome, 'skipped');
    assert.equal(result.reason, reason);
    assert.equal(jira.state.writes, 0);
    assert.equal(jira.state.posted.length, 0);
  };

  test('an agent public reply that repeats the situation is skipped', () =>
    skipped(customerComment(`I am so sorry. ${BEREAVEMENT}`, AGENT), 'not-customer'));
  // Issue #40: "Send reply" posts the reply as the agent (asUser), so the
  // comment event is not self-generated and `ignoreSelf` does not drop it.
  // It is an agent's public comment, never a customer one: skipped, so it
  // never adds a signal or re-opens a dismissed (or marked) ticket, even
  // when the reply repeats the customer's situation or a crisis word.
  test('a reply sent with "Send reply" (asUser) is agent-side: never checked, never re-opens', async () => {
    const event = { issue: { id: '10001' }, comment: { id: '20001', jsdPublic: true, author: AGENT }, selfGenerated: false };
    assert.equal(preFilterEvent(event), null, 'not our own event: it reaches processComment');
    for (const status of ['dismissed', 'confirmed', 'pending']) {
      const property = baseProperty({
        signals: [signal('bereavement', 'low', 'my husband died')],
        status,
        ...(status === 'pending' ? {} : { decidedBy: 'agent-2', decidedAt: '2026-11-01T09:30:00.000Z' }),
      });
      const before = structuredClone(property);
      const reply = `I am so sorry to hear that your husband died. ${FINANCIAL} If you feel you want to end your life, please call 999.`;
      const jira = fakeJira({ property, comments: { 20001: customerComment(reply, AGENT) } });
      const result = await run(jira);
      assert.equal(result.outcome, 'skipped');
      assert.equal(result.reason, 'not-customer');
      assert.equal(jira.state.writes, 0, `${status}: the property is not written`);
      assert.equal(jira.state.posted.length, 0, `${status}: no note`);
      assert.deepEqual(jira.state.property, before, `${status}: nothing changed`);
      assert.ok(!jira.state.calls.some((c) => c.method === 'PUT'), `${status}: no priority change`);
    }
  });
  test('an internal comment is skipped (jsdPublic false from REST)', () =>
    skipped(customerComment(BEREAVEMENT, REPORTER, false), 'internal'));
  test('a comment with no jsdPublic is not treated as public', () =>
    skipped({ body: adf(BEREAVEMENT), author: REPORTER }, 'internal'));
  test('an app comment is skipped', () => skipped(customerComment(BEREAVEMENT, APP), 'app-author'));
  test("CareSignal's own note text is skipped from an account that is not a portal customer", async () => {
    const licensedReporter = { accountId: REPORTER.accountId, accountType: 'atlassian' };
    await skipped(customerComment(`${NOTE_MARKER}: ${BEREAVEMENT}`, licensedReporter), 'own-note');
    await skipped(customerComment(`${commentNoteMarker('1')}: ${BEREAVEMENT}`, licensedReporter), 'own-note');
  });
  test('a portal customer who pastes our note text is still checked', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(`Forwarding this: ${NOTE_MARKER}. ${BEREAVEMENT}`) } });
    assert.equal((await run(jira)).outcome, 'stored');
    assert.deepEqual(jira.state.property.categories, ['bereavement']);
  });
  test('a deleted comment is skipped', async () => {
    const jira = fakeJira({ comments: {} });
    assert.equal((await run(jira)).reason, 'comment-not-found');
  });
  test('a non service desk ticket is skipped before the comment is read', async () => {
    const jira = fakeJira({ projectTypeKey: 'software', comments: { 20001: customerComment(BEREAVEMENT) } });
    assert.equal((await run(jira)).reason, 'not-service-desk');
    assert.equal(jira.state.calls.length, 1);
  });

  test('a portal customer who is not the reporter is checked', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT, { accountId: 'daughter', accountType: 'customer' }) } });
    assert.equal((await run(jira)).outcome, 'stored');
    assert.deepEqual(jira.state.property.categories, ['bereavement']);
  });
});

// --- Merge -------------------------------------------------------------------

describe('mergeCommentSignals', () => {
  const record = (id, text) => ({ id, signals: detectSignals(text) });

  test('adds a new category with the comment id on its evidence', () => {
    const { signals, changes } = mergeCommentSignals([signal('financial', 'medium', 'I cannot pay')], record('20001', BEREAVEMENT));
    const bereavement = signals.find((s) => s.category === 'bereavement');
    assert.equal(bereavement.confidence, 'high');
    assert.equal(bereavement.fromComment, true);
    assert.equal(bereavement.source, COMMENT_SOURCE);
    assert.deepEqual(bereavement.evidence, []);
    assert.deepEqual(bereavement.commentEvidence, [{ commentId: '20001', text: BEREAVEMENT }]);
    assert.deepEqual(changes, [{ category: 'bereavement', kind: 'new', confidence: 'high', crisis: false, newCrisis: false }]);
    assert.equal(signals[0].category, 'bereavement', 'sorted: high first');
  });

  test('keeps the higher confidence and leaves the ticket evidence alone', () => {
    const stored = [signal('financial', 'low', 'money is tight')];
    const { signals, changes } = mergeCommentSignals(stored, record('20001', FINANCIAL));
    assert.equal(signals[0].confidence, 'medium');
    assert.deepEqual(signals[0].evidence, ['money is tight']);
    assert.equal(signals[0].source, 'rules');
    assert.equal(signals[0].fromComment, undefined, 'the category was in the ticket');
    assert.equal(signals[0].raisedByComment, true, 'a comment only raised it');
    assert.equal(changes[0].kind, 'raised');
    assert.equal(stored[0].confidence, 'low', 'input not changed');

    const lower = mergeCommentSignals([signal('financial', 'high', 'bailiffs')], { id: '2', signals: [{ category: 'financial', confidence: 'low', evidence: ['debt'] }] });
    assert.equal(lower.signals[0].confidence, 'high');
    assert.equal(lower.signals[0].fromComment, undefined, 'a weaker repeat does not tag the signal');
    assert.deepEqual(lower.changes, []);
    assert.deepEqual(lower.signals[0].commentEvidence, [{ commentId: '2', text: 'debt' }], 'the source is still recorded');
  });

  test('crisis from any source wins', () => {
    const stored = [signal('medical', 'high', 'I am on dialysis')];
    const { signals, changes } = mergeCommentSignals(stored, record('20002', CRISIS));
    assert.equal(signals[0].crisis, true);
    assert.equal(changes[0].kind, 'crisis');
    assert.equal(changes[0].newCrisis, true);
    assert.equal(signals[0].commentEvidence[0].text, CRISIS);

    // A comment without the crisis flag never clears it.
    const kept = mergeCommentSignals([{ ...stored[0], crisis: true }], { id: '3', signals: [{ category: 'medical', confidence: 'high', crisis: false, evidence: ['x'] }] });
    assert.equal(kept.signals[0].crisis, true);
  });

  test('a blocked AI check keeps its reason only while it is the only crisis', () => {
    const moderated = { category: 'medical', label: 'medical', confidence: 'high', crisis: true, evidence: [], reason: 'moderated', source: 'llm' };
    const real = mergeCommentSignals([moderated], record('4', CRISIS));
    assert.equal(real.signals[0].reason, undefined, 'a real crisis in a comment replaces the block');
    const block = mergeCommentSignals([signal('medical', 'high', 'dialysis')], { id: '5', signals: [{ category: 'medical', confidence: 'high', crisis: true, evidence: [], reason: 'moderated' }] });
    assert.equal(block.signals[0].reason, 'moderated');
  });

  test('merging the same comment twice changes nothing more', () => {
    const once = mergeCommentSignals([], record('20001', BEREAVEMENT)).signals;
    const twice = mergeCommentSignals(once, record('20001', BEREAVEMENT));
    assert.deepEqual(twice.signals, once);
    assert.deepEqual(twice.changes, []);
  });

  test('at most two comment quotes, a changing quote first, no repeats of ticket quotes', () => {
    let signals = [signal('financial', 'low', 'money is tight')];
    signals = mergeCommentSignals(signals, { id: '1', signals: [{ category: 'financial', confidence: 'low', evidence: ['Money is tight'] }] }).signals;
    assert.equal(signals[0].commentEvidence, undefined, 'same words as the ticket quote');
    signals = mergeCommentSignals(signals, { id: '2', signals: [{ category: 'financial', confidence: 'low', evidence: ['payment plan please'] }] }).signals;
    signals = mergeCommentSignals(signals, { id: '3', signals: [{ category: 'financial', confidence: 'low', evidence: ['still in debt'] }] }).signals;
    signals = mergeCommentSignals(signals, { id: '4', signals: [{ category: 'financial', confidence: 'high', evidence: ['bailiffs came today'] }] }).signals;
    assert.deepEqual(signals[0].commentEvidence.map((e) => e.commentId), ['4', '2']);
  });

  test('applyCommentRecords returns the same list with no records', () => {
    const list = [signal('financial', 'medium', 'x')];
    assert.equal(applyCommentRecords(list, undefined), list);
    assert.equal(applyCommentRecords(list, []), list);
    const applied = applyCommentRecords(list, [{ id: '1', signals: compactSignals(detectSignals(BEREAVEMENT)) }]);
    assert.deepEqual(applied.map((s) => s.category), ['bereavement', 'financial']);
  });

  test('compactSignals keeps only known categories and confidences', () => {
    assert.deepEqual(compactSignals([{ category: 'nope', confidence: 'high' }, { category: 'scams', confidence: 'huge' }, null]), []);
    assert.deepEqual(compactSignals(undefined), []);
  });
});

describe('when a comment escalates', () => {
  const sig = (category, confidence, crisis = false) => ({ category, confidence, crisis });
  test('crossing the threshold, a new category or a new crisis', () => {
    assert.equal(shouldEscalateComment([sig('financial', 'low')], [sig('financial', 'medium')], [{ kind: 'raised' }]), true);
    assert.equal(shouldEscalateComment([sig('financial', 'medium')], [sig('financial', 'medium'), sig('bereavement', 'high')], [{ kind: 'new' }]), true);
    assert.equal(shouldEscalateComment([sig('medical', 'high')], [sig('medical', 'high', true)], [{ kind: 'crisis', newCrisis: true }]), true);
  });
  test('not for a raise that was already escalated, a repeat, or low signals only', () => {
    assert.equal(shouldEscalateComment([sig('financial', 'medium')], [sig('financial', 'high')], [{ kind: 'raised' }]), false);
    assert.equal(shouldEscalateComment([sig('financial', 'medium')], [sig('financial', 'medium')], []), false);
    assert.equal(shouldEscalateComment([], [sig('financial', 'low')], [{ kind: 'new' }]), false);
  });
  test('shouldReopen needs medium or high, or a new crisis', () => {
    assert.equal(shouldReopen([{ confidence: 'low' }]), false);
    assert.equal(shouldReopen([{ confidence: 'medium' }]), true);
    assert.equal(shouldReopen([{ confidence: 'low', newCrisis: true }]), true);
    assert.equal(shouldReopen([]), false);
  });
});

// --- processComment end to end ----------------------------------------------

describe('processComment', () => {
  test('a new category from a comment: merged, priority raised once, one internal note that quotes it', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) } });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    assert.equal(result.escalated, true);
    const p = jira.state.property;
    assert.equal(p.flagged, 'true');
    assert.equal(p.escalated, 'true');
    assert.equal(p.status, 'pending');
    assert.deepEqual(p.categories, ['bereavement']);
    assert.equal(p.signals[0].commentEvidence[0].commentId, '20001');
    assert.equal(p.comments.length, 1);
    assert.equal(p.comments[0].noteCommentId, '30000');
    assert.equal(p.comments[0].claim, undefined, 'claim released when done');
    assert.equal(p.priorityChecked, true);
    assert.equal(p.priorityRaised, true);
    assert.equal(jira.state.priority.name, 'High');
    assert.equal(p.detectedAt, '2026-11-01T09:00:00.000Z', 'ticket detection time kept');

    assert.equal(jira.state.posted.length, 1);
    const note = jira.state.posted[0];
    assert.equal(note.public, false);
    assert.ok(note.body.startsWith(`${COMMENT_NOTE_MARKER} (comment 20001): `));
    assert.match(note.body, /later comment from the customer/);
    assert.match(note.body, /my husband died last month/);
    assert.ok(!note.body.includes(NOTE_MARKER), 'never mistaken for the first note');
    // Bereavement suggests a PSR need, recomputed after the merge.
    assert.ok(p.psr.length >= 1);
    assert.equal(p.psr[0].comment, true);
  });

  test('a comment that adds nothing new: no note, no priority change', async () => {
    const stored = baseProperty({
      signals: [signal('bereavement', 'high', 'My husband passed away')],
      priorityChecked: true,
      noteCommentId: '29999',
    });
    const jira = fakeJira({ property: stored, comments: { 20001: customerComment(BEREAVEMENT) } });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    assert.equal(result.escalated, false);
    assert.deepEqual(result.changes, []);
    assert.equal(jira.state.posted.length, 0);
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0);
    assert.equal(jira.state.property.comments[0].escalate, false);
    assert.deepEqual(jira.state.property.signals[0].commentEvidence, [{ commentId: '20001', text: BEREAVEMENT }]);
  });

  test('a comment that only raises medium to high on an escalated ticket does not add a note', async () => {
    const stored = baseProperty({ signals: [signal('medical', 'medium', 'I am unwell a lot')], priorityChecked: true, noteCommentId: '1' });
    const jira = fakeJira({ property: stored, comments: { 20001: customerComment(DIALYSIS) } });
    const result = await run(jira);
    assert.equal(result.changes[0].kind, 'raised');
    assert.equal(result.escalated, false);
    assert.equal(jira.state.posted.length, 0);
    assert.equal(jira.state.property.signals[0].confidence, 'high');
    assert.equal(jira.state.property.signals[0].raisedByComment, true);
    assert.equal(jira.state.property.signals[0].fromComment, undefined);
  });

  test('a new category on an already escalated ticket adds a note but leaves the priority decision alone', async () => {
    const stored = baseProperty({
      signals: [signal('financial', 'medium', 'I cannot pay')],
      priorityChecked: true,
      priorityRaised: false,
      noteCommentId: '1',
    });
    const jira = fakeJira({ property: stored, comments: { 20001: customerComment(BEREAVEMENT) } });
    await run(jira);
    assert.equal(jira.state.posted.length, 1);
    assert.match(jira.state.posted[0].body, /Bereavement|bereavement/);
    assert.ok(!/financial/i.test(jira.state.posted[0].body.split('\n').filter((l) => l.startsWith('* ')).join('\n')), 'only the new signal');
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0, 'priority checked once per ticket');
  });

  test('a crisis in a comment adds the crisis line', async () => {
    const stored = baseProperty({ signals: [signal('medical', 'high', 'dialysis')], priorityChecked: true, noteCommentId: '1' });
    const jira = fakeJira({ property: stored, comments: { 20001: customerComment(CRISIS) } });
    await run(jira);
    assert.equal(jira.state.property.crisis, 'true');
    assert.match(jira.state.posted[0].body, /crisis procedure/);
  });

  test('a dismissed ticket re-opens as pending for a new medium or high signal, keeping the history', async () => {
    const stored = baseProperty({
      signals: [signal('financial', 'medium', 'I cannot pay')],
      status: 'dismissed',
      decidedBy: 'agent-1',
      decidedAt: '2026-11-01T09:30:00.000Z',
      priorityChecked: true,
      noteCommentId: '1',
    });
    const jira = fakeJira({ property: stored, comments: { 20001: customerComment(BEREAVEMENT) } });
    const result = await run(jira);
    assert.equal(result.reopened, true);
    const p = jira.state.property;
    assert.equal(p.status, 'pending');
    assert.equal(p.decidedBy, undefined);
    assert.equal(p.decidedAt, undefined);
    assert.deepEqual(p.history, [
      { status: 'dismissed', decidedBy: 'agent-1', decidedAt: '2026-11-01T09:30:00.000Z', reopenedAt: '2026-11-01T10:00:00.000Z', commentId: '20001' },
    ]);
    assert.equal(p.comments[0].reopened, true);
    assert.equal(jira.state.posted.length, 1);
    assert.equal(buildView(p).status, 'pending');
  });

  test('a dismissed ticket stays dismissed for a new low signal, with no note', async () => {
    const stored = baseProperty({
      signals: [signal('bereavement', 'high', 'my wife died')],
      status: 'dismissed',
      decidedBy: 'agent-1',
      decidedAt: '2026-11-01T09:30:00.000Z',
    });
    const jira = fakeJira({ property: stored, comments: { 20001: customerComment('I feel unwell most days.') } });
    const result = await run(jira);
    assert.equal(result.reopened, false);
    assert.equal(result.escalated, false);
    assert.equal(jira.state.property.status, 'dismissed');
    assert.equal(jira.state.property.decidedBy, 'agent-1');
    assert.equal(jira.state.posted.length, 0);
  });

  test('a confirmed ticket stays confirmed and gets the new signals', async () => {
    const stored = baseProperty({
      signals: [signal('financial', 'medium', 'I cannot pay')],
      status: 'confirmed',
      decidedBy: 'agent-1',
      decidedAt: '2026-11-01T09:30:00.000Z',
      priorityChecked: true,
      noteCommentId: '1',
    });
    const jira = fakeJira({ property: stored, comments: { 20001: customerComment(BEREAVEMENT) } });
    await run(jira);
    assert.equal(jira.state.property.status, 'confirmed');
    assert.equal(jira.state.property.decidedBy, 'agent-1');
    assert.deepEqual(jira.state.property.categories, ['bereavement', 'financial']);
    assert.equal(jira.state.posted.length, 1);
  });

  test('a clear ticket becomes pending when a comment finds a signal', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment('I feel unwell most days.') } });
    const result = await run(jira);
    assert.equal(jira.state.property.status, 'pending');
    assert.equal(jira.state.property.flagged, 'true');
    assert.equal(jira.state.property.escalated, 'false');
    assert.equal(result.escalated, false);
    assert.equal(jira.state.posted.length, 0);
  });

  test('a comment with no signals only records its id, so it is not checked again', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment('Thanks, the meter reading is 12345.') } });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    assert.equal(result.reason, 'no-signals');
    assert.equal(jira.state.property.status, 'clear');
    assert.equal(jira.state.property.comments, undefined, 'no full record');
    assert.deepEqual(jira.state.property.quietComments, ['20001']);
    assert.equal(jira.state.writes, 1);
    assert.equal((await run(jira)).reason, 'already-checked');
    assert.equal(jira.state.writes, 1);
  });

  test('no property yet: deferred, nothing written', async () => {
    const jira = fakeJira({ property: undefined, comments: { 20001: customerComment(BEREAVEMENT) } });
    const result = await run(jira);
    assert.equal(result.outcome, 'deferred');
    assert.equal(jira.state.writes, 0);
  });

  test(`at most ${MAX_COMMENTS} comments per ticket`, async () => {
    const comments = Array.from({ length: MAX_COMMENTS }, (_, i) => ({ id: String(100 + i), signals: [], escalate: false }));
    const jira = fakeJira({ property: baseProperty({ comments }), comments: { 20001: customerComment(BEREAVEMENT) } });
    const result = await run(jira);
    assert.equal(result.reason, 'comment-cap');
    assert.equal(jira.state.writes, 0);
  });

  test(`only the first ${MAX_COMMENT_CHARS} characters of a comment are read`, async () => {
    const long = `${'Please check my bill. '.repeat(Math.ceil(MAX_COMMENT_CHARS / 22))} ${BEREAVEMENT}`;
    assert.ok(long.length > MAX_COMMENT_CHARS);
    const jira = fakeJira({ comments: { 20001: customerComment(long) } });
    await run(jira);
    assert.deepEqual(jira.state.property.categories, [], 'the part after the limit is not read');
  });
});

const callsTo = (jira, method, re) => jira.state.calls.filter((c) => c.method === method && re.test(c.path));

// --- Idempotency ---------------------------------------------------------------

describe('idempotency', () => {
  test('the same comment event delivered twice: one record, one note, one priority change', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) } });
    await run(jira);
    const second = await run(jira);
    assert.equal(second.outcome, 'skipped');
    assert.equal(second.reason, 'already-checked');
    assert.equal(jira.state.property.comments.length, 1);
    assert.equal(jira.state.posted.length, 1);
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 1);
  });

  test('the same event delivered twice at the same moment: one record, one note', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) } });
    const results = await Promise.all([run(jira, '20001', { token: 'a' }), run(jira, '20001', { token: 'b' })]);
    assert.equal(jira.state.property.comments.length, 1);
    assert.equal(jira.state.posted.length, 1, 'only the claim owner posts');
    assert.ok(results.some((r) => r.outcome === 'stored'));
  });

  test('a note that hit a rate limit is posted on the retry, once', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) }, fail: { comment: 429 } });
    const first = await run(jira, '20001', { token: 'a' });
    assert.ok(first.errors.some((e) => e.action === 'comment' && e.transient));
    assert.equal(jira.state.posted.length, 0);
    assert.equal(needsActions(jira.state.property, jira.state.property.comments[0]), true);

    const retry = await run(jira, '20001', { token: 'b' });
    assert.equal(retry.outcome, 'stored');
    assert.equal(jira.state.posted.length, 1);
    assert.equal(jira.state.property.comments[0].noteCommentId, '30000');
    assert.equal(jira.state.property.comments.length, 1, 'not merged twice');

    assert.equal((await run(jira, '20001', { token: 'c' })).reason, 'already-checked');
    assert.equal(jira.state.posted.length, 1);
  });

  test('a retry finds a note that was posted but not saved, and does not post again', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) } });
    await run(jira);
    // Lose the saved note id, as if the run stopped after posting.
    jira.state.property.comments[0].noteCommentId = null;
    await run(jira, '20001', { token: 'retry' });
    assert.equal(jira.state.posted.length, 1);
    assert.equal(jira.state.property.comments[0].noteCommentId, '30000');
  });

  test('another run holding a fresh claim makes this delivery wait; an old claim is taken over', async () => {
    const at = '2026-11-01T10:00:00.000Z';
    const record = { id: '20001', at, signals: [], changed: ['bereavement'], escalate: true, noteCommentId: null, claim: 'other', claimAt: at };
    const stored = baseProperty({ signals: [signal('bereavement', 'high', 'x')], comments: [record] });
    const jira = fakeJira({ property: stored, comments: { 20001: customerComment(BEREAVEMENT) } });
    const busy = await run(jira, '20001', { token: 'mine' });
    assert.equal(busy.outcome, 'busy');
    assert.equal(jira.state.posted.length, 0);

    const later = new Date(Date.parse(at) + CLAIM_TTL_MS + 1000).toISOString();
    const taken = await run(jira, '20001', { token: 'mine', now: fixedNow(later) });
    assert.equal(taken.outcome, 'stored');
    assert.equal(jira.state.posted.length, 1);
  });
});

// --- Concurrency --------------------------------------------------------------

describe('concurrency', () => {
  test('two comments at the same moment: neither merge is lost', async () => {
    const jira = fakeJira({
      comments: { 20001: customerComment(BEREAVEMENT), 20002: customerComment(FINANCIAL) },
    });
    await Promise.all([run(jira, '20001', { token: 'a' }), run(jira, '20002', { token: 'b' })]);
    const p = jira.state.property;
    assert.deepEqual(p.comments.map((c) => c.id).sort(), ['20001', '20002']);
    assert.deepEqual([...p.categories].sort(), ['bereavement', 'financial']);
    assert.equal(p.flagged, 'true');
  });

  test('a write replaced by another writer is merged again on the newer value', async () => {
    let replaced = false;
    const jira = fakeJira({
      comments: { 20001: customerComment(BEREAVEMENT) },
      onWrite: (n, state) => {
        // Right after our first write, another writer (that read the old
        // value) stores its own comment record and loses ours.
        if (n === 1 && !replaced) {
          replaced = true;
          state.property = mergeCommentIntoProperty(baseProperty(), { commentId: '19999', signals: detectSignals(FINANCIAL), at: 'x', token: 't' }).property;
        }
      },
    });
    await run(jira);
    const p = jira.state.property;
    assert.deepEqual(p.comments.map((c) => c.id), ['19999', '20001']);
    assert.deepEqual([...p.categories].sort(), ['bereavement', 'financial']);
  });

  test('a merge that keeps being replaced asks for a retry', async () => {
    const jira = fakeJira({
      comments: { 20001: customerComment(BEREAVEMENT) },
      onWrite: (_n, state) => {
        state.property = baseProperty();
      },
    });
    const result = await run(jira);
    assert.equal(result.outcome, 'conflict');
    assert.ok(result.errors[0].transient);
  });

  test('processIssue keeps a comment stored while it was raising the priority', async () => {
    // processIssue's final write must not wipe a comment merged after its
    // first write.
    const jira = fakeJira({ property: undefined });
    const base = jira.requestJira;
    let injected = false;
    const requestJira = async (path, init = {}) => {
      if (!injected && (init.method || 'GET') === 'GET' && path.endsWith('/editmeta')) {
        injected = true;
        jira.state.property = mergeCommentIntoProperty(jira.state.property, { commentId: '20001', signals: detectSignals(BEREAVEMENT), at: 'x', token: 't' }).property;
      }
      return base(path, init);
    };
    // Make the ticket escalate on its own.
    const issueJira = async (path, init) => {
      if (/\?fields=/.test(path)) {
        return response(200, { id: '10001', fields: { summary: 'Bill', description: adf(FINANCIAL), priority: { id: '3', name: 'Medium' }, project: { projectTypeKey: 'service_desk' }, reporter: REPORTER } });
      }
      return requestJira(path, init);
    };
    await processIssue('10001', { requestJira: issueJira, logger: quiet() });
    const p = jira.state.property;
    assert.equal(p.comments.length, 1);
    assert.ok(p.categories.includes('bereavement'));
    assert.equal(p.noteCommentId, '30000');
  });

  test('processIssue run again keeps the signals found in comments', async () => {
    const withComment = mergeCommentIntoProperty(baseProperty(), { commentId: '20001', signals: detectSignals(BEREAVEMENT), at: 'x', token: 't' }).property;
    const jira = fakeJira({ property: withComment });
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet() });
    const p = jira.state.property;
    assert.deepEqual(p.categories, ['bereavement']);
    assert.equal(p.comments.length, 1);
    assert.equal(p.signals[0].commentEvidence[0].commentId, '20001');
  });
});

// --- Note escaping -------------------------------------------------------------

describe('comment note', () => {
  test('customer text in the note is escaped', async () => {
    const text = 'My husband died {color:red}*last month*{color} [click|http://x] -strike- ??cite??';
    const jira = fakeJira({ comments: { 20001: customerComment(text) } });
    await run(jira);
    const bullet = jira.state.posted[0].body.split('\n').find((l) => l.startsWith('* '));
    assert.ok(bullet, 'one bullet line');
    assert.ok(bullet.includes('\\{color:red\\}\\*last month\\*\\{color\\}'), bullet);
    assert.ok(bullet.includes('\\[click\\|http://x\\]'));
    assert.ok(bullet.includes('\\-strike\\-'));
    assert.ok(bullet.includes('\\?\\?cite\\?\\?'));
  });

  test('a quote with line breaks cannot start a heading or bullet line in the note', () => {
    const record = { id: '9', changed: ['bereavement'], signals: [{ category: 'bereavement', confidence: 'high', crisis: false, evidence: ['my wife died\nh1. Fake heading\n* fake bullet'] }] };
    const text = buildCommentNoteText({ signals: [] }, record);
    const lines = text.split('\n');
    assert.ok(!lines.some((l) => l.startsWith('h1.')));
    assert.equal(lines.filter((l) => l.startsWith('* ')).length, 1);
    assert.ok(text.includes('my wife died h1. Fake heading \\* fake bullet'));
  });

  test('buildCommentNoteText lists only changed categories with this comment’s quotes', () => {
    const property = { signals: [signal('bereavement', 'high', 'ticket quote', { commentEvidence: [{ commentId: '7', text: 'old' }] }), signal('financial', 'medium', 'I cannot pay')] };
    const record = { id: '8', changed: ['bereavement'], signals: [{ category: 'bereavement', confidence: 'high', crisis: false, evidence: ['my wife died'] }] };
    const text = buildCommentNoteText(property, record);
    assert.ok(text.startsWith('CareSignal comment note (comment 8): '));
    assert.match(text, /\* bereavement \(high confidence\): "my wife died"/);
    assert.ok(!text.includes('ticket quote'));
    assert.ok(!text.includes('I cannot pay'));
  });

  test('the first note shows comment quotes as From a comment', () => {
    const text = buildNoteText([signal('bereavement', 'high', 'ticket quote', { commentEvidence: [{ commentId: '7', text: 'my *wife* died' }] })]);
    assert.match(text, /"ticket quote"; From a comment: "my \\\*wife\\\* died"/);
  });
});

// --- Panel, status, PSR --------------------------------------------------------

describe('panel and status show "from a comment"', () => {
  const merged = () =>
    mergeCommentIntoProperty(baseProperty({ signals: [signal('financial', 'medium', 'I cannot pay')] }), {
      commentId: '20001',
      signals: detectSignals(BEREAVEMENT),
      at: 'x',
      token: 't',
    }).property;

  test('cleanSignals keeps comment quotes and the tag', () => {
    const [bereavement] = cleanSignals(merged().signals);
    assert.deepEqual(bereavement.commentEvidence, [{ text: BEREAVEMENT, commentId: '20001' }]);
    assert.equal(bereavement.fromComment, true);
    const [dirty] = cleanSignals([{ category: 'financial', commentEvidence: [{ text: 5 }, 'x', null, { text: 'ok', commentId: 3 }] }]);
    assert.deepEqual(dirty.commentEvidence, [{ text: 'ok' }]);
  });

  test('signalDisplay and the status lozenge say from a comment', () => {
    const view = buildView(merged());
    const shown = signalDisplay(view.signals[0]);
    assert.equal(shown.fromComment, true);
    assert.deepEqual(shown.commentEvidence, [BEREAVEMENT]);
    assert.equal(shown.commentPrefix, 'From a comment');
    assert.equal(shown.emptyText, null);
    assert.equal(glanceStatus(view).label, '2 signals · 1 from a comment · Pending review');
  });

  test('a crisis from a comment says so on the lozenge', () => {
    const p = mergeCommentIntoProperty(baseProperty(), { commentId: '1', signals: detectSignals(CRISIS), at: 'x', token: 't' }).property;
    assert.equal(glanceStatus(buildView(p)).label, 'Crisis · from a comment');
  });

  test('a ticket without comments keeps its old lozenge and revision', () => {
    const p = baseProperty({ signals: [signal('financial', 'medium', 'I cannot pay')] });
    assert.equal(glanceStatus(buildView(p)).label, '1 signal · Pending review');
    assert.equal(revisionOf(p), JSON.stringify([p.detectedAt, 'pending', null, null]));
    assert.notEqual(revisionOf(merged()), revisionOf(p), 'a checked comment changes the revision');
  });

  test('PSR suggestions from a comment are marked and worded as such', () => {
    const psr = suggestPsr(merged().signals);
    const fromComment = psr.find((p) => p.comment === true);
    assert.ok(fromComment);
    assert.match(psrSummaryText(psr), /customer wrote in a later comment "/);
    const shown = psrDisplay({ psr, status: 'pending' }).find((p) => p.prefix === 'From a comment');
    assert.ok(shown);
  });
});

// --- Issue #28: PSR needs in a later comment's text ---------------------------

describe('PSR needs named in a later comment (issue #28)', () => {
  const OXYGEN = 'I am on oxygen at home.';
  const CHILD = 'Also, I forgot to say. My 3 year old son lives with me.';
  const YOUNG = 'Families with young children (5 or under)';
  const withOxygen = () =>
    baseProperty({
      signals: [signal('medical', 'high', OXYGEN)],
      psr: [{ id: 'oxygen-use', need: 'Oxygen use', why: OXYGEN }],
    });

  test('a comment with no signals of its own adds the need on a ticket that has signals', async () => {
    const jira = fakeJira({ property: withOxygen(), comments: { 20001: customerComment(CHILD) } });
    const result = await run(jira);
    assert.equal(result.reason, 'no-signals');
    const p = jira.state.property;
    assert.deepEqual(p.psr, [
      { id: 'oxygen-use', need: 'Oxygen use', why: OXYGEN },
      { id: 'young-children', need: YOUNG, why: 'My 3 year old son lives with me.', comment: true },
    ]);
    // Detection is unchanged: still one signal, no new record, no note.
    assert.equal(p.signals.length, 1);
    assert.equal(p.comments, undefined);
    assert.deepEqual(p.quietComments, ['20001']);
    assert.equal(jira.state.posted.length, 0);
    // The panel shows it as from a comment.
    const shown = psrDisplay(buildView(p)).find((x) => x.need === YOUNG);
    assert.equal(shown.prefix, 'From a comment');
  });

  test('a comment with signals adds the need from its text and keeps the earlier suggestions', async () => {
    const jira = fakeJira({
      property: withOxygen(),
      comments: { 20001: customerComment(`${BEREAVEMENT} ${CHILD}`) },
    });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    const p = jira.state.property;
    const young = p.psr.find((x) => x.need === YOUNG);
    assert.deepEqual(young, { id: 'young-children', need: YOUNG, why: 'My 3 year old son lives with me.', comment: true });
    assert.ok(p.psr.some((x) => x.need === 'Oxygen use'));
    // Only the sentence is stored, never the whole comment.
    assert.ok(!JSON.stringify(p).includes(CHILD));
  });

  test('a comment on a ticket with no signals adds nothing', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(CHILD) } });
    await run(jira);
    assert.deepEqual(jira.state.property.psr, []);
    assert.equal(jira.state.property.flagged, 'false');
  });

  test('a later merge keeps a suggestion that came from an earlier comment', () => {
    const first = mergeCommentIntoProperty(withOxygen(), { commentId: '1', signals: [], at: 'x', token: 't', text: CHILD }).property;
    const second = mergeCommentIntoProperty(first, {
      commentId: '2',
      signals: detectSignals(FINANCIAL),
      at: 'y',
      token: 't',
      text: FINANCIAL,
    }).property;
    assert.ok(second.psr.some((x) => x.need === YOUNG && x.comment === true));
  });

  test('without the text (older callers) the merge behaves as before', () => {
    const p = mergeCommentIntoProperty(withOxygen(), { commentId: '1', signals: [], at: 'x', token: 't' }).property;
    assert.deepEqual(p.psr, withOxygen().psr);
  });

  test('the property stays within the size guard', async () => {
    const jira = fakeJira({ property: withOxygen(), comments: { 20001: customerComment(`${CHILD} ${'x'.repeat(5000)}`) } });
    await run(jira);
    assert.ok(propertyBytes(jira.state.property) <= PROPERTY_SAFE_BYTES);
    for (const x of jira.state.property.psr) assert.ok(x.why.length <= 140);
  });
});

// --- Issue #28 review fixes (PR #30) ---------------------------------------------

describe('PSR needs in comments: review fixes (PR #30)', () => {
  const CHILD = 'Also, I forgot to say. My 2 year old lives with me. Thanks for looking at the bill.';
  const OXYGEN_COMMENT = "I'm on oxygen at home overnight.";
  const YOUNG = 'Families with young children (5 or under)';
  const needs = (p) => (p.psr || []).map((x) => x.need);

  // Item 5: the order of the comments does not matter.
  test('a quiet comment before the first signal waits in pendingPsr, then is applied', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(CHILD), 20002: customerComment(OXYGEN_COMMENT) } });
    await run(jira, '20001');
    let p = jira.state.property;
    assert.deepEqual(p.psr, []);
    assert.deepEqual(p.pendingPsr, [{ id: 'young-children', need: YOUNG, why: 'My 2 year old lives with me.', comment: true }]);
    // Only the sentence, never the comment.
    assert.ok(!JSON.stringify(p).includes('Thanks for looking'));
    // The panel shows no PSR on a ticket without signals.
    assert.equal(buildView(p).psr, undefined);

    await run(jira, '20002');
    p = jira.state.property;
    assert.deepEqual(needs(p), ['Oxygen use', YOUNG]);
    assert.equal(p.psr[1].comment, true);
    assert.equal(p.pendingPsr, undefined);
  });

  test('the reverse order gives the same suggestions', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(OXYGEN_COMMENT), 20002: customerComment(CHILD) } });
    await run(jira, '20001');
    await run(jira, '20002');
    assert.deepEqual(needs(jira.state.property), ['Oxygen use', YOUNG]);
    assert.equal(jira.state.property.pendingPsr, undefined);
  });

  test('processIssue applies pending quotes once it finds a signal, and keeps them otherwise', async () => {
    const pendingPsr = [{ id: 'young-children', need: YOUNG, why: 'My 2 year old lives with me.', comment: true }];
    const jira = fakeJira({ property: baseProperty({ pendingPsr }) });
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet(), now: fixedNow() });
    // The fake ticket ("Please check my bill.") has no signal: still pending.
    assert.deepEqual(jira.state.property.pendingPsr, pendingPsr);
    assert.deepEqual(jira.state.property.psr, []);
    // With a signal, the pending quote becomes a suggestion and is cleared.
    const merged = mergeCommentIntoProperty(baseProperty({ pendingPsr }), {
      commentId: '1',
      signals: detectSignals(OXYGEN_COMMENT),
      at: 'x',
      token: 't',
      text: OXYGEN_COMMENT,
    }).property;
    assert.deepEqual(needs(merged), ['Oxygen use', YOUNG]);
    assert.equal('pendingPsr' in merged, false);
  });

  test('pendingPsr stays small: one capped sentence per need, within the size guard', async () => {
    const long = `My 2 year old lives with me and ${'the bill went up again '.repeat(20)}.`;
    const text = `${long} I am 80. I need an interpreter. ${'x'.repeat(5000)}`;
    const jira = fakeJira({ comments: { 20001: customerComment(text) } });
    await run(jira);
    const p = jira.state.property;
    assert.deepEqual(
      p.pendingPsr.map((x) => x.id),
      ['english', 'pensionable-age', 'young-children']
    );
    for (const x of p.pendingPsr) assert.ok(x.why.length <= 140);
    assert.ok(propertyBytes(p) <= PROPERTY_SAFE_BYTES);
  });

  // Item 8: a ticket with only a low signal does not scan the comment text.
  test('a quiet comment on a ticket with only a low signal waits in pendingPsr', async () => {
    const low = baseProperty({ signals: [signal('bereavement', 'low', 'My dog died years ago.')] });
    const jira = fakeJira({ property: low, comments: { 20001: customerComment(CHILD) } });
    await run(jira);
    assert.deepEqual(jira.state.property.psr, []);
    assert.equal(jira.state.property.pendingPsr[0].need, YOUNG);
  });

  // Item 6: the comment's note names the full-text needs too.
  test("the comment's note names a full-text need from the comment", async () => {
    const jira = fakeJira({ comments: { 20001: customerComment("I'm on oxygen, and my baby is 1.") } });
    const result = await run(jira);
    assert.equal(result.escalated, true);
    const note = jira.state.posted[0].body;
    assert.match(note, /Oxygen use/);
    assert.match(note, /Families with young children \(5 or under\)/);
    assert.deepEqual(needs(jira.state.property), ['Oxygen use', YOUNG]);
    // The PSR line names needs only: a sentence that is evidence for no
    // signal never appears in the note.
    const jira2 = fakeJira({ comments: { 20001: customerComment("I'm on oxygen at home. My baby is 1.") } });
    await run(jira2);
    const note2 = jira2.state.posted[0].body;
    assert.match(note2, /Families with young children/);
    assert.ok(!note2.includes('My baby is 1.'));
  });

  // Item 7: the quiet write that adds a PSR need is checked and merged again.
  test('a quiet write that adds a PSR need is merged again when another writer replaced it', async () => {
    const withOxygen = () =>
      baseProperty({
        signals: [signal('medical', 'high', 'I am on oxygen at home.')],
        psr: [{ id: 'oxygen-use', need: 'Oxygen use', why: 'I am on oxygen at home.' }],
      });
    let replaced = false;
    const jira = fakeJira({
      property: withOxygen(),
      comments: { 20001: customerComment(CHILD) },
      onWrite: (n, state) => {
        // Another writer that read the old value lands straight after ours.
        if (n === 1 && !replaced) {
          replaced = true;
          state.property = withOxygen();
        }
      },
    });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    assert.equal(jira.state.writes, 2);
    assert.deepEqual(needs(jira.state.property), ['Oxygen use', YOUNG]);
    assert.deepEqual(jira.state.property.quietComments, ['20001']);
  });

  test('a quiet write that keeps being replaced asks for a retry', async () => {
    const jira = fakeJira({
      comments: { 20001: customerComment(CHILD) },
      onWrite: (_n, state) => {
        state.property = baseProperty();
      },
    });
    const result = await run(jira);
    assert.equal(result.outcome, 'conflict');
    assert.ok(result.errors[0].transient);
  });

  test('a quiet "thanks" that changes no PSR field is still one write with no read-back', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment('Thanks, any update?') } });
    const result = await run(jira);
    assert.equal(result.reason, 'no-signals');
    const propertyCalls = jira.state.calls.filter((c) => c.path.includes('/properties/'));
    assert.deepEqual(
      propertyCalls.map((c) => c.method),
      ['GET', 'GET', 'PUT']
    );
    assert.equal(jira.state.property.pendingPsr, undefined);
  });
});

// --- Trigger handler ------------------------------------------------------------

describe('comment trigger handler', () => {
  const isRetry = (value) => Boolean(value && value._retry === true);
  const setup = (impl) => {
    const calls = [];
    const lines = [];
    const logger = { log: (m) => lines.push(m), info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) };
    const handler = createCommentHandler({
      processComment: async (issueId, commentId) => {
        calls.push({ issueId, commentId });
        return impl();
      },
      requestJira: async () => ({}),
      logger,
      llm: false,
    });
    return { handler, calls, lines };
  };
  const event = (extra = {}) => ({ eventType: 'avi:jira:commented:issue', issue: { id: '10001' }, comment: { id: '20001', jsdPublic: true }, ...extra });

  test('passes the issue and comment ids; logs no text', async () => {
    const { handler, calls, lines } = setup(() => ({ outcome: 'stored', changes: [{}], escalated: true, errors: [] }));
    assert.equal(await handler(event()), undefined);
    assert.deepEqual(calls, [{ issueId: '10001', commentId: '20001' }]);
    assert.match(lines[0], /stored changes=1 escalated=true reopened=false/);
  });

  test('skips self-generated and internal events without calling processComment', async () => {
    const { handler, calls } = setup(() => ({ outcome: 'stored', errors: [] }));
    await handler(event({ selfGenerated: true }));
    await handler(event({ comment: { id: '20001', jsdPublic: false } }));
    await handler({});
    assert.equal(calls.length, 0);
  });

  test('retries a ticket that has no property yet, a few times', async () => {
    const { handler } = setup(() => ({ outcome: 'deferred', reason: 'not-checked', errors: [] }));
    const value = await handler(event());
    assert.ok(isRetry(value));
    assert.equal(value.retryOptions.retryAfter, NOT_CHECKED_RETRY_AFTER);
    assert.equal(value.retryOptions.retryReason, InvocationErrorCode.FUNCTION_RETRY_REQUEST);
    assert.equal(await handler(event({ retryContext: { retryCount: 3 } })), undefined);
  });

  test('retries on busy, a merge conflict, a transient action error, or HTTP 429', async () => {
    assert.ok(isRetry(await setup(() => ({ outcome: 'busy', retryAfter: 30, errors: [] })).handler(event())));
    assert.ok(isRetry(await setup(() => ({ outcome: 'conflict', errors: [{ transient: true }] })).handler(event())));
    assert.ok(isRetry(await setup(() => ({ outcome: 'stored', errors: [{ transient: true, retryAfter: 5 }] })).handler(event())));
    const { handler } = setup(() => {
      throw Object.assign(new Error('x'), { status: 429 });
    });
    assert.ok(isRetry(await handler(event())));
    const forbidden = setup(() => {
      throw Object.assign(new Error('x'), { status: 403 });
    });
    assert.equal(await forbidden.handler(event()), undefined);
  });
});

// --- Review fixes for #29 ------------------------------------------------------

// A Jira whose ticket text is `description` (so processIssue finds signals),
// with every other call going to `jira`.
const ticketJira = (jira, description) => async (path, init) => {
  if (/^\/rest\/api\/3\/issue\/10001\?fields=/.test(path)) {
    return response(200, {
      id: '10001',
      fields: { summary: 'Bill', description: adf(description), priority: jira.state.priority, project: { projectTypeKey: 'service_desk' }, reporter: REPORTER },
    });
  }
  return jira.requestJira(path, init);
};

// An LLM client that runs `during()` while it "thinks", then finds nothing.
const slowLlm = (during) => ({
  chat: async () => {
    during();
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ signals: [] }) } }] };
  },
});

const propertyPuts = (jira) => callsTo(jira, 'PUT', new RegExp(`/properties/${PROPERTY_KEY}$`));

describe('review #29, item 1: processIssue merges onto a fresh copy', () => {
  // The first run stored the ticket but its note hit a 429, so Forge retries.
  const afterFirstRun = () =>
    baseProperty({ signals: [signal('financial', 'medium', 'I cannot afford to top up my meter')], priorityChecked: true, priorityRaised: true });

  test('a retry keeps a comment merged while its LLM call ran', async () => {
    const jira = fakeJira({ property: afterFirstRun() });
    const client = slowLlm(() => {
      jira.state.property = mergeCommentIntoProperty(jira.state.property, {
        commentId: '20001',
        signals: detectSignals(BEREAVEMENT),
        at: '2026-11-01T10:00:00.000Z',
        token: 't',
      }).property;
    });
    const result = await processIssue('10001', { requestJira: ticketJira(jira, FINANCIAL), logger: quiet(), llm: { client } });
    assert.equal(result.outcome, 'stored');
    const p = jira.state.property;
    assert.deepEqual(p.comments.map((c) => c.id), ['20001'], 'the comment record survives');
    assert.ok(p.categories.includes('bereavement'), 'and its signal');
    const bereavement = p.signals.find((s) => s.category === 'bereavement');
    assert.deepEqual(bereavement.commentEvidence, [{ commentId: '20001', text: BEREAVEMENT }], 'and its quote');
    // Every write after the comment keeps it.
    for (const put of propertyPuts(jira)) assert.ok(put.body.comments && put.body.comments.length === 1);
  });

  test('a retry never overwrites a decision made while its LLM call ran', async () => {
    const jira = fakeJira({ property: afterFirstRun() });
    const decided = { status: 'confirmed', decidedBy: 'agent-2', decidedAt: '2026-11-01T10:00:01.000Z' };
    const client = slowLlm(() => {
      jira.state.property = { ...jira.state.property, ...decided };
    });
    const result = await processIssue('10001', { requestJira: ticketJira(jira, FINANCIAL), logger: quiet(), llm: { client } });
    assert.equal(result.outcome, 'skipped');
    assert.equal(result.reason, 'already-decided');
    assert.equal(jira.state.writes, 0, 'nothing written');
    assert.equal(jira.state.property.status, 'confirmed');
    assert.equal(jira.state.property.decidedBy, 'agent-2');
    assert.equal(jira.state.posted.length, 0);
  });

  test('a retry that interleaves with a real processComment run keeps both', async () => {
    const jira = fakeJira({ property: afterFirstRun(), comments: { 20001: customerComment(BEREAVEMENT) } });
    let commentRun = null;
    const client = slowLlm(() => {
      commentRun = run(jira, '20001', { token: 'c' });
    });
    await processIssue('10001', { requestJira: ticketJira(jira, FINANCIAL), logger: quiet(), llm: { client } });
    await commentRun;
    const p = jira.state.property;
    assert.deepEqual(p.comments.map((c) => c.id), ['20001']);
    assert.deepEqual([...p.categories].sort(), ['bereavement', 'financial']);
    assert.ok(p.noteCommentId, 'the ticket note was posted');
    assert.ok(p.comments[0].noteCommentId, 'and the comment note, which the panel can still back up');
  });
});

describe('review #29, item 2: a record lost after the note is put back', () => {
  // Replace the property with `replacement()` straight after the note POST.
  const loseAfterNote = (jira, replacement) => {
    const base = jira.requestJira;
    let done = false;
    return async (path, init = {}) => {
      const res = await base(path, init);
      if (!done && init.method === 'POST' && path.startsWith('/rest/servicedeskapi/')) {
        done = true;
        jira.state.property = replacement();
      }
      return res;
    };
  };

  test('the run that detected merges the comment again, with the note id', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) } });
    const result = await processComment('10001', '20001', {
      requestJira: loseAfterNote(jira, () => baseProperty()),
      logger: quiet(),
      sleep: noSleep,
      now: fixedNow(),
    });
    assert.deepEqual(result.errors, []);
    const p = jira.state.property;
    assert.deepEqual(p.categories, ['bereavement']);
    assert.equal(p.comments[0].noteCommentId, '30000');
    assert.equal(p.comments[0].escalate, true);
    assert.equal(p.comments[0].claim, undefined);
    assert.equal(jira.state.posted.length, 1);
  });

  test('a retry run with nothing detected asks for a retry, which restores the record', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) }, fail: { comment: 429 } });
    await run(jira, '20001', { token: 'a' });
    assert.equal(jira.state.posted.length, 0);

    const second = await processComment('10001', '20001', {
      requestJira: loseAfterNote(jira, () => baseProperty()),
      logger: quiet(),
      sleep: noSleep,
      now: fixedNow(),
      token: 'b',
    });
    assert.equal(second.outcome, 'stored');
    assert.ok(second.errors.some((e) => e.code === 'merge-conflict' && e.transient), 'retryable');
    assert.equal(jira.state.property.comments, undefined, 'the record is gone for now');

    const third = await run(jira, '20001', { token: 'c' });
    assert.deepEqual(third.errors, []);
    assert.equal(jira.state.property.comments[0].noteCommentId, '30000', 'the posted note is found by its marker');
    assert.deepEqual(jira.state.property.categories, ['bereavement']);
    assert.equal(jira.state.posted.length, 1, 'never posted twice');
  });
});

describe('review #29, item 3: comments with no signals', () => {
  test('they do not count toward the cap', async () => {
    const quietIds = Array.from({ length: MAX_COMMENTS + 5 }, (_, i) => String(100 + i));
    const jira = fakeJira({ property: baseProperty({ quietComments: quietIds }), comments: { 20001: customerComment(BEREAVEMENT) } });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    assert.deepEqual(jira.state.property.categories, ['bereavement']);
  });

  test('they do not change the revision, and are not read back', async () => {
    const stored = baseProperty({ signals: [signal('financial', 'medium', 'I cannot pay')] });
    const before = revisionOf(stored);
    const jira = fakeJira({ property: stored, comments: { 20001: customerComment('Thanks, any update?') } });
    let sleeps = 0;
    await run(jira, '20001', { sleep: async () => { sleeps += 1; } });
    assert.equal(revisionOf(jira.state.property), before, 'an open panel can still Confirm');
    assert.equal(sleeps, 0, 'no settle wait');
    assert.equal(callsTo(jira, 'GET', new RegExp(`/properties/${PROPERTY_KEY}$`)).length, 2, 'early read and one read to merge');
  });

  test(`at most ${MAX_QUIET_COMMENTS} quiet ids are kept, the oldest dropped`, async () => {
    const quietIds = Array.from({ length: MAX_QUIET_COMMENTS }, (_, i) => String(100 + i));
    const jira = fakeJira({ property: baseProperty({ quietComments: quietIds }), comments: { 20001: customerComment('Thanks!') } });
    await run(jira);
    const kept = jira.state.property.quietComments;
    assert.equal(kept.length, MAX_QUIET_COMMENTS);
    assert.equal(kept[0], '101');
    assert.equal(kept.at(-1), '20001');
  });
});

describe('review #29, item 4: time budget', () => {
  test('the LLM keeps back time for the settle waits', () => {
    assert.equal(commentReserveMs(1000), 8000 + 3 * 2 * 1000);
    assert.equal(llmTimeBudget(0, 0, 8000, commentReserveMs(1000)), TIME_BUDGET_MS - commentReserveMs(1000));
    assert.equal(llmTimeBudget(0, 5000, 8000, commentReserveMs(1000)), 0, 'too little left: rules only');
    assert.equal(llmTimeBudget(0, 0, 8000), 8000, 'processIssue unchanged');
  });

  test('a slow start skips the LLM for a comment', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) } });
    let calls = 0;
    const client = { chat: async () => { calls += 1; return { choices: [{ finish_reason: 'stop', message: { content: '{"signals":[]}' } }] }; } };
    let t = 0;
    const clock = () => { const now = t; t += 5000; return now; };
    await run(jira, '20001', { llm: { client }, clock });
    assert.equal(calls, 0);
    assert.deepEqual(jira.state.property.categories, ['bereavement'], 'the rules still run');
  });

  test('past the note deadline the note waits for a retry, and the claim is released', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) } });
    let t = 0;
    const clock = () => { const now = t; t += NOTE_DEADLINE_MS + 1; return now; };
    const late = await run(jira, '20001', { clock, token: 'a' });
    assert.equal(jira.state.posted.length, 0);
    assert.ok(late.errors.some((e) => e.code === 'out-of-time' && e.transient));
    assert.equal(jira.state.property.comments[0].claim, undefined, 'a retry need not wait for the claim');
    await run(jira, '20001', { token: 'b' });
    assert.equal(jira.state.posted.length, 1);
  });
});

describe('review #29, item 5: property size', () => {
  const EURO = '€'.repeat(138);
  const bigQuote = (n) => `${n}${EURO}`.slice(0, 140);
  const fullSignal = (category, n) => ({
    category,
    label: category,
    confidence: 'high',
    crisis: true,
    evidence: [bigQuote(`e${n}a`), bigQuote(`e${n}b`)],
    subjectEvidence: [bigQuote(`s${n}a`), bigQuote(`s${n}b`)],
    commentEvidence: [{ commentId: '1', text: bigQuote(`c${n}a`) }, { commentId: '2', text: bigQuote(`c${n}b`) }],
    source: 'both',
  });
  const CATS = ['abuse', 'medical', 'bereavement', 'financial', 'scams', 'disability'];
  // Old-style records that still carry their quotes, the worst case.
  const fullRecord = (i) => ({
    id: String(1000 + i),
    at: '2026-11-01T10:00:00.000Z',
    signals: CATS.map((category, n) => ({ category, confidence: 'high', crisis: true, evidence: [bigQuote(`r${i}${n}a`), bigQuote(`r${i}${n}b`)] })),
    changed: CATS,
    escalate: true,
    noteCommentId: String(5000 + i),
  });
  const worstCase = () =>
    baseProperty({
      // Every category but bereavement, so the new comment adds one and escalates.
      signals: CATS.filter((c) => c !== 'bereavement').map(fullSignal),
      psr: Array.from({ length: 6 }, (_, i) => ({ id: `n${i}`, need: 'Need', why: bigQuote(`p${i}`) })),
      comments: Array.from({ length: MAX_COMMENTS - 1 }, (_, i) => fullRecord(i)),
      quietComments: Array.from({ length: MAX_QUIET_COMMENTS }, (_, i) => String(90000000 + i)),
      history: Array.from({ length: 10 }, (_, i) => ({ status: 'dismissed', decidedBy: `agent-${i}`, decidedAt: 'x', reopenedAt: 'y', commentId: String(i) })),
    });

  test('a small property is written as it is', () => {
    const p = baseProperty({ signals: [signal('financial', 'medium', 'I cannot pay')] });
    assert.equal(fitProperty(p), p);
  });

  test('comment records no longer hold a copy of the quotes', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) } });
    await run(jira);
    const [record] = jira.state.property.comments;
    assert.ok(record.signals.length > 0);
    for (const s of record.signals) assert.equal(s.evidence, undefined);
    assert.equal(jira.state.property.signals[0].commentEvidence[0].text, BEREAVEMENT, 'the quote is stored once');
  });

  test('a worst-case property is trimmed under the limit before every write, keeping our record', async () => {
    const big = worstCase();
    assert.ok(propertyBytes(big) > PROPERTY_MAX_BYTES, `the test property is over 32 KB (${propertyBytes(big)})`);
    const jira = fakeJira({ property: big, comments: { 20001: customerComment(BEREAVEMENT) } });
    const result = await run(jira);
    assert.equal(result.outcome, 'stored');
    const puts = propertyPuts(jira);
    assert.ok(puts.length >= 2);
    for (const put of puts) assert.ok(propertyBytes(put.body) <= PROPERTY_SAFE_BYTES, `write is ${propertyBytes(put.body)} bytes`);
    const p = jira.state.property;
    assert.equal(p.comments.at(-1).id, '20001', 'our record is kept');
    assert.equal(p.comments.at(-1).noteCommentId, '30000');
    assert.equal(p.signals.length, 6, 'no signal is dropped');
    assert.deepEqual(p.signals.filter((s) => s.category !== 'bereavement').map((s) => s.evidence.length), [2, 2, 2, 2, 2], 'ticket quotes are never trimmed');
  });

  test('a busy record is never trimmed', () => {
    const big = worstCase();
    big.comments[0] = { ...big.comments[0], noteCommentId: null, claim: 'x', claimAt: 'y' };
    const fitted = fitProperty(big);
    assert.ok(propertyBytes(fitted) <= PROPERTY_SAFE_BYTES);
    assert.equal(fitted.comments[0].id, big.comments[0].id);
    assert.equal(fitted.comments.at(-1).id, big.comments.at(-1).id, 'the newest record is kept');
    assert.equal(big.comments.length, MAX_COMMENTS - 1, 'the input is not changed');
  });
});

describe('review #29, item 6: "from a comment" only when a comment added it', () => {
  const crisisMedical = (confidence, crisis) => ({ category: 'medical', confidence, crisis, evidence: ['I cannot breathe without my oxygen'] });

  test('a comment that only raises a crisis already in the ticket', () => {
    const stored = baseProperty({ signals: [signal('medical', 'medium', 'my oxygen', { crisis: true })] });
    const p = mergeCommentIntoProperty(stored, { commentId: '1', signals: [crisisMedical('high', true)], at: 'x', token: 't' }).property;
    const view = buildView(p);
    assert.equal(glanceStatus(view).label, 'Crisis', 'the risk was in the ticket');
    const shown = signalDisplay(view.signals[0]);
    assert.equal(shown.fromComment, false);
    assert.equal(shown.raisedByComment, true);
  });

  test('a comment that adds the crisis flag to a ticket signal', () => {
    const stored = baseProperty({ signals: [signal('medical', 'high', 'my oxygen')] });
    const p = mergeCommentIntoProperty(stored, { commentId: '1', signals: [crisisMedical('high', true)], at: 'x', token: 't' }).property;
    assert.equal(p.signals[0].crisisFromComment, true);
    const view = buildView(p);
    assert.equal(glanceStatus(view).label, 'Crisis · from a comment');
    assert.equal(signalDisplay(view.signals[0]).fromComment, true);
  });

  test('a crisis in the ticket and another from a comment is not labelled as from a comment', () => {
    const stored = baseProperty({ signals: [signal('abuse', 'high', 'he threatens me', { crisis: true })] });
    const p = mergeCommentIntoProperty(stored, { commentId: '1', signals: [crisisMedical('high', true)], at: 'x', token: 't' }).property;
    assert.equal(glanceStatus(buildView(p)).label, 'Crisis');
  });

  test('a raised signal is not counted as from a comment on the lozenge', () => {
    const stored = baseProperty({ signals: [signal('medical', 'low', 'I am unwell')] });
    const p = mergeCommentIntoProperty(stored, { commentId: '1', signals: [crisisMedical('medium', false)], at: 'x', token: 't' }).property;
    assert.equal(glanceStatus(buildView(p)).label, '1 signal · Pending review');
  });
});

describe('review #29, item 7: a note that cannot be posted is not retried on every edit', () => {
  for (const status of [400, 403]) {
    test(`HTTP ${status}`, async () => {
      const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) }, fail: { comment: status } });
      const first = await run(jira, '20001', { token: 'a' });
      assert.ok(first.errors.some((e) => e.action === 'comment' && e.transient === false));
      const p = jira.state.property;
      assert.equal(p.comments[0].noteError, NOTE_FAILED);
      assert.equal(p.noteError, null, 'the ticket note is not blocked');
      assert.equal(needsActions(p, p.comments[0]), false);
      const writes = jira.state.writes;
      // The comment is edited: the event fires again.
      assert.equal((await run(jira, '20001', { token: 'b' })).reason, 'already-checked');
      assert.equal(jira.state.writes, writes, 'no claim, no writes');
      assert.equal(jira.state.posted.length, 0);
    });
  }

  test('a 429 is still retried', async () => {
    const jira = fakeJira({ comments: { 20001: customerComment(BEREAVEMENT) }, fail: { comment: 429 } });
    await run(jira);
    assert.equal(jira.state.property.comments[0].noteError, undefined);
  });
});

describe('review #29, item 8: a re-opened ticket gets a note', () => {
  const dismissed = () =>
    baseProperty({
      signals: [signal('financial', 'medium', 'I cannot pay'), signal('medical', 'low', 'I am unwell')],
      status: 'dismissed',
      decidedBy: 'agent-1',
      decidedAt: '2026-11-01T09:30:00.000Z',
      priorityChecked: true,
      noteCommentId: '1',
    });
  const RAISE = 'I use a home dialysis machine [link|http://x] so I need the power on.';

  test('raising a signal on a dismissed, escalated ticket re-opens it with a short escaped note', async () => {
    const jira = fakeJira({ property: dismissed(), comments: { 20001: customerComment(RAISE) } });
    const result = await run(jira);
    assert.equal(result.reopened, true);
    assert.equal(result.escalated, false, 'no new category or crisis');
    assert.equal(jira.state.property.status, 'pending');
    assert.equal(callsTo(jira, 'PUT', /^\/rest\/api\/3\/issue\/10001$/).length, 0, 'priority left alone');
    assert.equal(jira.state.posted.length, 1);
    const note = jira.state.posted[0];
    assert.equal(note.public, false);
    assert.ok(note.body.startsWith(`${commentNoteMarker('20001')}: this ticket was re-opened by a later comment`));
    assert.match(note.body, /re-opened for review/);
    const bullet = note.body.split('\n').find((l) => l.startsWith('* '));
    assert.ok(bullet.includes('dialysis machine \\[link\\|http://x\\]'), bullet);
    assert.equal(jira.state.property.comments[0].noteCommentId, '30000');
  });

  test('the re-open note is posted once', async () => {
    const jira = fakeJira({ property: dismissed(), comments: { 20001: customerComment(RAISE) } });
    await run(jira, '20001', { token: 'a' });
    assert.equal((await run(jira, '20001', { token: 'b' })).reason, 'already-checked');
    // Lose the note id, as if the run stopped after posting.
    jira.state.property.comments[0].noteCommentId = null;
    await run(jira, '20001', { token: 'c' });
    assert.equal(jira.state.posted.length, 1);
    assert.equal(jira.state.property.comments[0].noteCommentId, '30000');
  });

  test('a re-open that also escalates says both in one note', async () => {
    const jira = fakeJira({ property: dismissed(), comments: { 20001: customerComment(BEREAVEMENT) } });
    await run(jira);
    assert.equal(jira.state.posted.length, 1);
    assert.match(jira.state.posted[0].body, /possible vulnerability signals in a later comment/);
    assert.match(jira.state.posted[0].body, /re-opened for review/);
  });
});
