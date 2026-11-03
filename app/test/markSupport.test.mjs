// Tests for issue #39: CareSignal never lowers urgency by itself. Only a
// person can, with "Mark as support need" in the panel:
//   1. markSupport: who, revision, crisis, abuse, dismissed and not-escalated
//      tickets refused, undo, audit events;
//   2. a later customer comment re-opens a ticket an agent marked, unless it
//      is only a short thank-you.
// Escalation parity with main is in test/parity.test.mjs. Run with
// `npm test` from app/.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { quiet } from './helpers/parityProbe.mjs';
import { snapshotJira } from '../scripts/energy-snapshot.mjs';
import { processIssue, isMarkedSupport } from '../src/processing/processIssue.js';
import { processComment, mergeCommentIntoProperty, bringsNewInformation } from '../src/processing/processComment.js';
import { createPanelResolvers, buildView, canMarkSupport, revisionOf, supportRevisionOf, markedAsSupport, withoutSupportMark, ERROR } from '../src/resolvers/panel.js';
import { supportEvent, decisionEvent, cleanEvent, commentEvents } from '../src/audit/events.js';

const NOW = () => new Date('2026-11-01T09:00:00.000Z');
const CLOCK = () => Date.parse('2026-11-01T09:00:00.000Z');

describe('bringsNewInformation', () => {
  test('anything but a short thank-you, a crisis, or a new medium or high signal', () => {
    assert.equal(bringsNewInformation({ text: 'Thank you very much.' }), false);
    assert.equal(bringsNewInformation({ text: 'Any update?' }), true);
    assert.equal(bringsNewInformation({ text: "I can't use the app." }), true);
    // An adjustment request is new information too: only a thank-you is calm.
    assert.equal(bringsNewInformation({ text: 'Please send my letters in large print as well.' }), true);
    assert.equal(bringsNewInformation({ text: 'Thank you very much.', changes: [{ kind: 'new', confidence: 'low' }] }), false);
    assert.equal(bringsNewInformation({ text: 'Thank you very much.', changes: [{ kind: 'raised', confidence: 'medium' }] }), true);
    assert.equal(bringsNewInformation({ text: 'Thank you very much.', signals: [{ crisis: true }] }), true);
  });
});

describe('canMarkSupport: who may be marked', () => {
  const property = (extra = {}) => ({
    version: 3,
    flagged: 'true',
    escalated: 'true',
    crisis: 'false',
    signals: [{ category: 'disability', label: 'Disability', confidence: 'medium', crisis: false, evidence: ['Braille please.'] }],
    status: 'pending',
    outcome: 'priority',
    ...extra,
  });

  test('any Priority Care ticket with no crisis and no abuse, pending or confirmed', () => {
    for (const p of [property(), property({ status: 'confirmed' }), property({ signals: [{ category: 'financial', label: 'Financial', confidence: 'high', crisis: false, evidence: ['x'] }] })]) {
      assert.equal(canMarkSupport(p), true);
      const view = buildView(p);
      assert.equal(view.canMarkSupport, true);
      assert.equal(typeof view.markSupportConfirm, 'string');
      assert.equal(typeof view.supportRevision, 'string');
      assert.equal('suggestion' in view, false);
    }
  });

  test('never a crisis (flag or signal), abuse, a dismissed, a marked or a not-escalated ticket', () => {
    for (const p of [
      property({ crisis: 'true', outcome: 'crisis' }),
      property({ signals: [{ category: 'medical', label: 'Medical', confidence: 'high', crisis: true, evidence: ['x'] }] }),
      property({ signals: [{ category: 'medical', label: 'Medical', confidence: 'high', crisis: true, reason: 'moderated', evidence: [] }] }),
      property({ signals: [...property().signals, { category: 'abuse', label: 'Abuse', confidence: 'low', crisis: false, evidence: ['x'] }] }),
      property({ status: 'dismissed' }),
      property({ escalated: 'false', outcome: 'none', signals: [{ ...property().signals[0], confidence: 'low' }] }),
      markedAsSupport(property(), 'agent-1', '2026-11-01T08:30:00.000Z'),
      null,
    ]) {
      assert.equal(canMarkSupport(p), false);
      if (p) assert.equal('canMarkSupport' in buildView(p), false);
    }
  });

  test('a crisis view (with its red banner) never carries the button', () => {
    const view = buildView(property({ crisis: 'true', outcome: 'crisis' }));
    assert.equal(view.crisis, true);
    assert.equal('canMarkSupport' in view, false);
    assert.equal('markSupportConfirm' in view, false);
  });
});

// A Jira for the panel and the triggers: a ticket (from snapshotJira) whose
// property starts as `property`, and that records every call.
const SIGNALS = [{ category: 'disability', label: 'Disability', confidence: 'high', crisis: false, evidence: ['I am registered blind'], source: 'both' }];
const baseProperty = (extra = {}) => ({
  version: 3,
  flagged: 'true',
  escalated: 'true',
  crisis: 'false',
  categories: ['disability'],
  signals: SIGNALS,
  status: 'pending',
  detectedAt: '2026-11-01T08:00:00.000Z',
  priorityChecked: true,
  priorityRaised: true,
  outcome: 'priority',
  ...extra,
});
const panelFor = (jira, { audit, now = NOW } = {}) =>
  createPanelResolvers({ sleep: async () => {}, requestJira: jira.requestJira, appRequestJira: jira.requestJira, logger: quiet, now, ...(audit ? { audit } : {}) });
const reqFor = (payload, accountId = 'agent-1') => ({ payload, context: { ...(accountId ? { accountId } : {}), extension: { issue: { id: '10001' } } } });
const recorder = () => {
  const events = [];
  const audit = async (list) => {
    for (const e of [].concat(list)) if (e) events.push(e);
  };
  return { events, audit };
};

describe('markSupport: a person takes a ticket out of Priority Care', () => {
  test('marks the ticket: outcome support, escalated false, confirmed, who and when, history; the priority is not touched', async () => {
    const jira = snapshotJira({ property: baseProperty() });
    const { events, audit } = recorder();
    const panel = panelFor(jira, { audit });
    const before = jira.state.calls.length;
    const result = await panel.markSupport(reqFor({ revision: supportRevisionOf(jira.state.property) }));
    assert.equal(result.ok, true);
    assert.equal(result.conflict, undefined);
    const p = jira.state.property;
    assert.equal(p.outcome, 'support');
    assert.equal(p.supportMarked, 'true');
    assert.equal(p.escalated, 'false');
    assert.equal(p.status, 'confirmed');
    assert.equal(p.decidedBy, 'agent-1');
    assert.equal(p.decidedAt, NOW().toISOString());
    assert.deepEqual(p.history, [{ status: 'pending', decidedBy: null, decidedAt: null, markedSupportAt: NOW().toISOString(), markedSupportBy: 'agent-1' }]);
    assert.ok(isMarkedSupport(p));
    // No priority change and no editmeta: only property reads and writes.
    assert.ok(jira.state.calls.slice(before).every((c) => c.endsWith('/properties/caresignal')));
    assert.deepEqual(jira.state.priority, { id: '3', name: 'Medium' });
    // The view: calm note, the hint, the undo.
    assert.equal(result.view.outcome, 'support');
    assert.equal(result.view.canUndoSupport, true);
    assert.match(result.view.supportNote.hint, /did not change the priority/);
    // One audit event, after the write.
    assert.deepEqual(events.map((e) => [e.type, e.decision, e.previous, e.status, e.by]), [['support', 'support-marked', 'pending', 'support', 'agent-1']]);
  });

  test('works on a confirmed ticket too', async () => {
    const jira = snapshotJira({ property: baseProperty({ status: 'confirmed', decidedBy: 'agent-2', decidedAt: '2026-11-01T08:30:00.000Z' }) });
    const result = await panelFor(jira).markSupport(reqFor({ revision: supportRevisionOf(jira.state.property) }));
    assert.equal(result.ok, true);
    assert.equal(jira.state.property.outcome, 'support');
    assert.equal(jira.state.property.history[0].status, 'confirmed');
    assert.equal(jira.state.property.history[0].decidedBy, 'agent-2');
  });

  test('needs a signed-in agent', async () => {
    const jira = snapshotJira({ property: baseProperty() });
    const result = await panelFor(jira).markSupport(reqFor({ revision: supportRevisionOf(jira.state.property) }, null));
    assert.deepEqual(result, { ok: false, error: { code: ERROR.NOT_SIGNED_IN } });
    assert.equal(jira.state.property.outcome, 'priority');
  });

  test('a stale or missing revision writes nothing and returns the fresh view', async () => {
    for (const revision of ['stale', undefined]) {
      const jira = snapshotJira({ property: baseProperty() });
      const { events, audit } = recorder();
      const result = await panelFor(jira, { audit }).markSupport(reqFor({ revision }));
      assert.equal(result.ok, true);
      assert.equal(result.conflict, true);
      assert.equal(jira.state.property.outcome, 'priority');
      assert.ok(!jira.state.calls.some((c) => c.startsWith('PUT')));
      assert.equal(events.length, 0);
    }
  });

  for (const [name, extra] of [
    ['a crisis', { crisis: 'true', outcome: 'crisis', signals: [{ ...SIGNALS[0], category: 'medical', label: 'Medical', crisis: true }] }],
    ['an abuse signal', { signals: [...SIGNALS, { category: 'abuse', label: 'Abuse', confidence: 'medium', crisis: false, evidence: ['x'], source: 'rules' }] }],
    ['a dismissed ticket', { status: 'dismissed', decidedBy: 'agent-2', decidedAt: '2026-11-01T08:30:00.000Z' }],
    ['a ticket not in Priority Care', { escalated: 'false', outcome: 'none', signals: [{ ...SIGNALS[0], confidence: 'low' }] }],
  ]) {
    test(`refuses ${name}`, async () => {
      const jira = snapshotJira({ property: baseProperty(extra) });
      const result = await panelFor(jira).markSupport(reqFor({ revision: supportRevisionOf(jira.state.property) }));
      assert.deepEqual(result, { ok: false, error: { code: ERROR.NOT_ALLOWED } });
      assert.ok(!jira.state.calls.some((c) => c.startsWith('PUT')));
      assert.equal('canMarkSupport' in (await panelFor(jira).getPanel(reqFor({}))).view, false);
    });
  }

  test('undo: "Move back to Priority Care" restores the outcome, escalation and the earlier status', async () => {
    const jira = snapshotJira({ property: baseProperty() });
    const { events, audit } = recorder();
    let tick = 0;
    const panel = panelFor(jira, { audit, now: () => new Date(Date.UTC(2026, 10, 1, 10, 0, tick++)) });
    await panel.markSupport(reqFor({ revision: supportRevisionOf(jira.state.property) }));
    const undone = await panel.markSupport(reqFor({ undo: true, revision: supportRevisionOf(jira.state.property) }, 'agent-2'));
    assert.equal(undone.ok, true);
    const p = jira.state.property;
    assert.equal(p.outcome, 'priority');
    assert.equal(p.escalated, 'true');
    assert.equal(p.status, 'pending');
    assert.equal(p.supportMarked, undefined);
    assert.equal(p.decidedBy, 'agent-2');
    assert.equal(p.history.length, 2);
    assert.equal(p.history[1].status, 'support');
    assert.equal(p.history[1].undoneBy, 'agent-2');
    assert.equal(undone.view.canMarkSupport, true);
    assert.deepEqual(events.map((e) => [e.decision, e.previous, e.status, e.by]), [
      ['support-marked', 'pending', 'support', 'agent-1'],
      ['support-undone', 'support', 'pending', 'agent-2'],
    ]);
    // The priority was never touched.
    assert.deepEqual(jira.state.priority, { id: '3', name: 'Medium' });
  });

  test('undo on a ticket that is not marked is refused', async () => {
    const jira = snapshotJira({ property: baseProperty() });
    const result = await panelFor(jira).markSupport(reqFor({ undo: true, revision: supportRevisionOf(jira.state.property) }));
    assert.deepEqual(result, { ok: false, error: { code: ERROR.NOT_ALLOWED } });
  });

  test('re-processing that replaced the write: applied again on the newer value; another agent\'s decision: a conflict', async () => {
    // Re-processing: the first write is lost once.
    const jira = snapshotJira({ property: baseProperty() });
    const base = jira.requestJira;
    let lose = 1;
    jira.requestJira = async (path, init = {}) => {
      if (init.method === 'PUT' && lose > 0) {
        lose -= 1;
        jira.state.property = { ...baseProperty(), detectedAt: '2026-11-01T08:59:00.000Z' };
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return base(path, init);
    };
    const result = await panelFor(jira).markSupport(reqFor({ revision: supportRevisionOf(baseProperty()) }));
    assert.equal(result.ok, true);
    assert.equal(result.conflict, undefined);
    assert.equal(jira.state.property.outcome, 'support');

    // Another agent dismissed at the same moment: their decision stays.
    const other = snapshotJira({ property: baseProperty() });
    const otherBase = other.requestJira;
    other.requestJira = async (path, init = {}) => {
      if (init.method === 'PUT') {
        other.state.property = { ...baseProperty(), status: 'dismissed', decidedBy: 'agent-9', decidedAt: '2026-11-01T08:59:00.000Z' };
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return otherBase(path, init);
    };
    const conflict = await panelFor(other).markSupport(reqFor({ revision: supportRevisionOf(baseProperty()) }));
    assert.equal(conflict.conflict, true);
    assert.equal(other.state.property.status, 'dismissed');
  });

  test('Confirm or Dismiss on a marked ticket replaces the mark (back in Priority Care)', async () => {
    const jira = snapshotJira({ property: markedAsSupport(baseProperty(), 'agent-1', '2026-11-01T08:30:00.000Z') });
    const result = await panelFor(jira).decide(reqFor({ decision: 'dismiss', revision: revisionOf(jira.state.property) }, 'agent-2'));
    assert.equal(result.ok, true);
    assert.equal(jira.state.property.status, 'dismissed');
    assert.equal(jira.state.property.escalated, 'true');
    assert.equal(jira.state.property.outcome, 'priority');
    assert.equal(isMarkedSupport(jira.state.property), false);
  });

  test('the panel repairs a lost support event with the same id, and never logs the mark as a Confirm', async () => {
    const at = '2026-11-01T08:30:00.000Z';
    const jira = snapshotJira({ property: markedAsSupport(baseProperty(), 'agent-1', at) });
    const { events, audit } = recorder();
    await panelFor(jira, { audit }).getPanel(reqFor({}));
    assert.deepEqual(events.map((e) => [e.type, e.decision]), [['support', 'support-marked']]);
    assert.equal(events[0].id, supportEvent({ issueId: '10001', previous: 'pending', status: 'support', by: 'agent-1', at }).id);
    // After an undo to a confirmed status, the repair is the undo, not a Confirm.
    const undone = withoutSupportMark(markedAsSupport(baseProperty({ status: 'confirmed', decidedBy: 'agent-3', decidedAt: '2026-11-01T08:00:00.000Z' }), 'agent-1', at), 'agent-2', '2026-11-01T08:40:00.000Z');
    assert.equal(undone.status, 'confirmed');
    const second = recorder();
    await panelFor(snapshotJira({ property: undone }), { audit: second.audit }).getPanel(reqFor({}));
    // Round 4 (S3): each event under the agent who did it: agent-3's earlier
    // Confirm (kept in the mark's history entry), agent-1's mark and
    // agent-2's undo. Never a Confirm by agent-2.
    assert.deepEqual(
      second.events.map((e) => [e.type, e.decision, e.by]),
      [
        ['decision', 'confirmed', 'agent-3'],
        ['support', 'support-marked', 'agent-1'],
        ['support', 'support-undone', 'agent-2'],
      ]
    );
    assert.equal(second.events.some((e) => e.id === decisionEvent({ issueId: '10001', decision: 'confirmed', previous: 'unknown', by: 'agent-2', at: '2026-11-01T08:40:00.000Z' }).id), false);
  });

  test('support events pass the audit allow-list with their fields, and a retry gives the same id', () => {
    const event = supportEvent({ issueId: '10001', previous: 'confirmed', status: 'support', by: 'agent-1', at: '2026-11-01T09:00:00.000Z' });
    // The writer puts the agent's pseudonym in `by` before cleanEvent, which
    // keeps only a pseudonym (issue #62).
    const pseudonym = 'staff-0123456789abcdef0123456789abcdef';
    const clean = cleanEvent({ ...event, by: pseudonym });
    assert.deepEqual(
      { type: clean.type, decision: clean.decision, previous: clean.previous, status: clean.status, by: clean.by },
      { type: 'support', decision: 'support-marked', previous: 'confirmed', status: 'support', by: pseudonym }
    );
    assert.equal(cleanEvent(event).by, undefined);
    assert.equal(supportEvent({ issueId: '10001', previous: 'pending', status: 'support', by: 'agent-1', at: '2026-11-01T09:00:00.000Z' }).id, event.id);
    const undo = cleanEvent(supportEvent({ issueId: '10001', undo: true, previous: 'support', status: 'pending', by: 'agent-1', at: '2026-11-01T09:00:00.000Z' }));
    assert.equal(undo.decision, 'support-undone');
    assert.notEqual(undo.id, event.id);
    // The re-open of a marked ticket says so.
    const [, reopen] = commentEvents('10001', '30001', { at: '2026-11-01T09:00:00.000Z', signals: [], reopened: true, supportReopened: true }, {}, '2026-11-01T09:00:00.000Z');
    assert.equal(cleanEvent(reopen).previous, 'support');
  });
});

describe('a later customer comment re-opens a ticket an agent marked', () => {
  const TEXT = 'Please send my bills in braille. I am registered blind.';
  // A ticket checked by CareSignal (rules only), then marked by an agent
  // who also lowered the priority to Medium.
  const markedTicket = async (comment) => {
    const jira = snapshotJira({ summary: 'Account query', description: TEXT, comment });
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: NOW });
    assert.equal(jira.state.property.escalated, 'true');
    assert.deepEqual(jira.state.priority, { id: '2', name: 'High' });
    const marked = await panelFor(jira).markSupport(reqFor({ revision: supportRevisionOf(jira.state.property) }));
    assert.equal(marked.ok, true);
    jira.state.priority = { id: '3', name: 'Medium' };
    return jira;
  };
  const commentRun = (jira, extra = {}) =>
    processComment('10001', '30001', { requestJira: jira.requestJira, logger: quiet, now: NOW, clock: CLOCK, sleep: async () => {}, token: 't1', ...extra });

  for (const [why, comment] of [
    ['more than a thank-you', 'Any update on this?'],
    ['an adjustment request', 'Please send my letters in large print as well.'],
    ['harm language', 'The heating is off and it is freezing.'],
    ['a new medium or high signal', 'I lost my job last week and cannot pay.'],
    ['a crisis', 'I want to end my life.'],
  ]) {
    test(`${why}: back to pending in Priority Care, priority raised again, a note says why (${comment})`, async () => {
      const jira = await markedTicket(comment);
      const notesBefore = jira.state.notes.length;
      const result = await commentRun(jira);
      assert.equal(result.outcome, 'stored');
      const p = jira.state.property;
      assert.equal(p.status, 'pending');
      assert.equal(p.escalated, 'true');
      assert.ok(['priority', 'crisis'].includes(p.outcome), p.outcome);
      assert.equal(isMarkedSupport(p), false);
      assert.equal(p.supportMarked, undefined);
      assert.equal(p.decidedBy, undefined);
      const last = p.history[p.history.length - 1];
      assert.deepEqual([last.status, last.decidedBy, last.commentId], ['support', 'agent-1', '30001']);
      assert.equal(result.record.supportReopened, true);
      assert.equal(result.record.escalate, true);
      assert.deepEqual(jira.state.priority, { id: '2', name: 'High' });
      const notes = jira.state.notes.slice(notesBefore);
      assert.equal(notes.length, 1);
      assert.ok(notes[0].includes('An agent had marked this ticket as a support need'));
      const view = (await panelFor(jira).getPanel(reqFor({}))).view;
      // A crisis can never be marked again; anything else can.
      assert.equal(view.canMarkSupport === true, p.outcome !== 'crisis');
    });
  }

  test('a plain thank-you leaves the mark alone: no note, no priority change', async () => {
    const jira = await markedTicket('Thank you very much.');
    const notesBefore = jira.state.notes.length;
    const result = await commentRun(jira);
    assert.equal(result.reason, 'no-signals');
    assert.equal(isMarkedSupport(jira.state.property), true);
    assert.equal(jira.state.property.escalated, 'false');
    assert.equal(jira.state.notes.length, notesBefore);
    assert.deepEqual(jira.state.priority, { id: '3', name: 'Medium' });
  });

  test('a comment that only repeats a known signal re-opens it too: only a thank-you is calm', () => {
    const marked = markedAsSupport(baseProperty(), 'agent-1', '2026-11-01T08:30:00.000Z');
    const merged = mergeCommentIntoProperty(marked, {
      commentId: '30001',
      signals: [{ category: 'disability', label: 'Disability', confidence: 'high', crisis: false, evidence: ['I am registered blind'], source: 'rules' }],
      at: NOW().toISOString(),
      token: 't',
      text: 'I am registered blind.',
    });
    assert.equal(merged.escalate, true);
    assert.equal(merged.reopened, true);
    assert.equal(merged.record.supportReopened, true);
    assert.equal(merged.property.outcome, 'priority');
    assert.equal(merged.property.escalated, 'true');
    assert.equal(merged.property.status, 'pending');
  });

  test('the reporter\'s own sign-off does not re-open it', () => {
    const marked = markedAsSupport(baseProperty(), 'agent-1', '2026-11-01T08:30:00.000Z');
    const text = 'Thank you very much.\nKind regards,\nJane Smith';
    const own = mergeCommentIntoProperty(marked, { commentId: '1', signals: [], at: NOW().toISOString(), token: 't', text, names: ['jane', 'smith'] });
    assert.equal(own.record, null);
    assert.equal(isMarkedSupport(own.property), true);
    const stranger = mergeCommentIntoProperty(marked, { commentId: '1', signals: [], at: NOW().toISOString(), token: 't', text });
    assert.equal(stranger.reopened, true);
  });
});
