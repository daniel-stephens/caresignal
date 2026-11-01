// Tests for issue #39 after PR #52 review round 4 (the human-only "Mark as
// support need" design):
//   B1  the allowlist is linear: long text and long tokens are refused
//       first, the email pattern is anchored and bounded, and a 32 KB
//       description with one long token costs no more than twice main's
//       rules-only work;
//   B2  the mark has its own revision, with every comment id (quiet ones
//       too) and the suggestion block;
//   B3  the comment cap never stops a re-open or a crisis on a marked or
//       escalated ticket;
//   S1  with comment monitoring off, only a crisis re-opens a marked ticket,
//       and the texts say so;
//   S2  marked tickets stay in the escalated figures;
//   S3  the audit trail of a Confirm or Dismiss on a marked ticket, repairs
//       under the right agent, with the same ids;
//   S4  a quiet comment's write never leaves a mark that did not stay;
//   N1  thank-you comments do not re-open a marked ticket;
//   N3  a marked ticket hides Confirm and Dismiss;
//   and the #62 rule: no audit event id is built from `by`.
// Run with `npm test` from app/.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { mockClient, quiet } from './helpers/suggestionProbe.mjs';
import { snapshotJira } from '../scripts/energy-snapshot.mjs';
import { detect } from '../src/detection/index.js';
import { scanRules } from '../src/detection/rules.js';
import { ticketText, rulesText, splitSubjectEvidence } from '../src/detection/subject.js';
import { combineSignals } from '../src/detection/combine.js';
import {
  supportEligible,
  checkAllowlist,
  splitPieces,
  thanksOnly,
  calmComment,
  withinLimits,
  MAX_ELIGIBLE_CHARS,
  MAX_TOKEN_CHARS,
} from '../src/detection/allowlist.js';
import { processIssue, isMarkedSupport } from '../src/processing/processIssue.js';
import { processComment, MAX_COMMENTS, capExempt } from '../src/processing/processComment.js';
import { createPanelResolvers, buildView, revisionOf, supportRevisionOf, markedAsSupport, withoutSupportMark } from '../src/resolvers/panel.js';
import { supportEvent, decisionEvent, cleanEvent } from '../src/audit/events.js';
import { ticketFacts as factsOf, escalatedResponseFigures } from '../src/report/figures.js';
import { reportCountQueries } from '../src/report/source.js';
import { decisionText } from '../src/frontend/view.js';
import { reportDisplay, SUPPORT_MARKED_LABEL } from '../src/frontend/reportView.js';
import { DEFAULT_SETTINGS, settingsOf } from '../src/shared/settings.js';
import { SUPPORT_TEXT_COMMENTS_OFF, MARK_SUPPORT_CONFIRM_TEXT_COMMENTS_OFF } from '../src/shared/status.js';

const NOW = () => new Date('2026-11-01T09:00:00.000Z');
const CLOCK = () => Date.parse('2026-11-01T09:00:00.000Z');
const TEXT = 'Please send my bills in braille. I am registered blind.';
const COMMENTS_OFF = settingsOf({ ...DEFAULT_SETTINGS, monitorComments: false });

const reqFor = (payload, accountId = 'agent-1') => ({ payload, context: { accountId, extension: { issue: { id: '10001' } } } });
const recorder = () => {
  const events = [];
  return {
    events,
    audit: async (list) => {
      for (const e of [].concat(list)) if (e) events.push(e);
    },
  };
};
const panelFor = (jira, { audit, sleep = async () => {}, settings, now = NOW } = {}) =>
  createPanelResolvers({
    requestJira: jira.requestJira,
    appRequestJira: jira.requestJira,
    logger: quiet,
    now,
    sleep,
    ...(audit ? { audit } : {}),
    ...(settings ? { loadSettings: async () => settings } : {}),
  });
const runComment = (jira, options = {}) =>
  processComment('10001', '30001', { requestJira: jira.requestJira, logger: quiet, now: NOW, clock: CLOCK, sleep: async () => {}, token: 't1', ...options });

// A ticket checked by processIssue (with the LLM saying support, so it has
// the suggestion), with `comment` as the later customer comment.
const checkedTicket = async (comment, { suggested = true } = {}) => {
  const jira = snapshotJira({ summary: 'Account query', description: TEXT, comment });
  await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: NOW, llm: suggested ? { client: mockClient(['disability'], TEXT) } : false });
  return jira;
};
// The same ticket, marked as a support need by agent-1 through the panel.
const markedTicket = async (comment, options) => {
  const jira = await checkedTicket(comment, options);
  const view = (await panelFor(jira).getPanel(reqFor({}))).view;
  const marked = await panelFor(jira).markSupport(reqFor({ revision: view.supportRevision }));
  assert.equal(marked.ok, true);
  assert.equal(marked.conflict, undefined);
  assert.equal(isMarkedSupport(jira.state.property), true);
  return jira;
};
const records = (n) =>
  Array.from({ length: n }, (_, i) => ({ id: String(40000 + i), at: NOW().toISOString(), signals: [], changed: [], escalate: false, noteCommentId: null }));

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const timeOf = async (fn, runs = 7) => {
  const times = [];
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now();
    await fn();
    times.push(performance.now() - started);
  }
  return median(times);
};

describe('B1: the allowlist is linear on any input', () => {
  // Each 32 KB description starts with "I am deaf. ", as in the review.
  const LONG = {
    letters: 'a'.repeat(32000),
    dots: '.'.repeat(32000),
    digits: '1234567890'.repeat(3200),
    url: `https://example.com/${'x'.repeat(32000)}`,
    base64: 'QUJD'.repeat(8000),
    email: `${'a'.repeat(16000)}@${'b'.repeat(16000)}.com`,
  };

  for (const [name, token] of Object.entries(LONG)) {
    test(`a 32 KB description with one long token (${name}): detect stays within 2x of main's rules-only work`, async () => {
      const ticket = { summary: 'Help', description: `I am deaf. ${token}` };
      // What main's detect does without the LLM: the rules, the merge and
      // the subject split. The PR adds the allowlist on top.
      const main = () => {
        ticketText(ticket);
        splitSubjectEvidence(combineSignals(scanRules(rulesText(ticket)).signals, []), ticket);
      };
      const ours = () => detect(ticket, { llm: false, log: quiet });
      await ours();
      main();
      // Measured in turns, so both see the same load (test files run in
      // parallel), and compared by the fastest run, which is the least
      // noisy measure of the work itself.
      let baseline = Infinity;
      let pr = Infinity;
      for (let i = 0; i < 9; i += 1) {
        baseline = Math.min(baseline, await timeOf(main, 1));
        pr = Math.min(pr, await timeOf(ours, 1));
      }
      // 5 ms of slack for timer noise on a fast baseline.
      assert.ok(pr <= 2 * baseline + 5, `detect ${pr.toFixed(1)} ms, main ${baseline.toFixed(1)} ms`);
      assert.equal((await ours()).supportEligible, false);
    });
  }

  test('the allowlist itself returns at once for long text and long tokens', async () => {
    for (const token of Object.values(LONG)) {
      const text = `I am deaf. ${token}`;
      assert.ok((await timeOf(() => supportEligible(text))) < 5);
      assert.equal(checkAllowlist(text).allowed, false);
    }
  });

  test('worst cases under the limits are fast too', async () => {
    const tokens = (unit) => `I am deaf. ${Array.from({ length: 19 }, () => unit.repeat(Math.floor(MAX_TOKEN_CHARS / unit.length))).join(' ')}`;
    for (const text of [tokens('a'), tokens('.'), tokens('1'), tokens('a@'), tokens('a.'), tokens('-'), tokens('please '), 'please '.repeat(570)]) {
      assert.ok(text.length <= MAX_ELIGIBLE_CHARS + 10);
      assert.ok((await timeOf(() => supportEligible(text), 3)) < 50, text.slice(0, 30));
    }
  });

  test('withinLimits: the length and the longest token', () => {
    assert.equal(withinLimits('I am deaf. Please email me.'), true);
    assert.equal(withinLimits('a'.repeat(MAX_TOKEN_CHARS)), true);
    assert.equal(withinLimits('a'.repeat(MAX_TOKEN_CHARS + 1)), false);
    assert.equal(withinLimits('word '.repeat(MAX_ELIGIBLE_CHARS / 5)), true);
    assert.equal(withinLimits(`${'word '.repeat(MAX_ELIGIBLE_CHARS / 5)}x`), false);
    for (const value of [null, undefined, 42, {}, ['x']]) assert.equal(withinLimits(value), false);
  });

  test('the anchored email pattern still masks an address, and still checks its words', () => {
    const pieces = splitPieces('Please email me at jane.smith@gmail.com thanks');
    assert.ok(pieces[0].clean.includes('emailaddress'));
    assert.equal(supportEligible('I am deaf. Please email me at jane.smith@gmail.com', { names: ['jane', 'smith'] }), true);
    assert.equal(supportEligible('I am deaf. Please email me at sos.no.heating@example.com'), false);
  });

  test('the suggestion gate reads the allowlist once per check', async () => {
    // detect hands its own result to supportGate (`eligible`): a text that
    // is refused is not read a second time.
    const ticket = { summary: 'Help', description: `I am deaf. ${LONG.base64}` };
    const result = await detect(ticket, { llm: { client: mockClient(['disability'], ticket.description) }, log: quiet });
    assert.equal(result.suggestedOutcome, null);
    assert.equal(result.supportEligible, false);
  });
});

describe('B2: "Mark as support need" checks every comment the agent has not seen', () => {
  // The review's three examples: urgent, and with no signal of their own,
  // so they are stored as quiet comments.
  const EXAMPLES = ['Please hurry, nobody has rung me back.', 'Is anyone there? My mum is 90 and on her own.', 'It is freezing in here.'];

  for (const suggested of [true, false]) {
    for (const comment of EXAMPLES) {
      test(`${suggested ? 'suggested ticket' : 'no suggestion'}: a mark from the panel opened before "${comment}" is a conflict`, async () => {
        const jira = await checkedTicket(comment, { suggested });
        const seen = (await panelFor(jira).getPanel(reqFor({}))).view;
        assert.equal(seen.canMarkSupport, true);
        const commented = await runComment(jira);
        assert.equal(commented.outcome, 'stored');
        // The comment did not change revisionOf (Confirm and Dismiss still
        // work), but it did change the mark's own revision.
        assert.equal(revisionOf(jira.state.property), seen.revision);
        assert.notEqual(supportRevisionOf(jira.state.property), seen.supportRevision);
        const { events, audit } = recorder();
        const result = await panelFor(jira, { audit }).markSupport(reqFor({ revision: seen.supportRevision }));
        assert.equal(result.ok, true);
        assert.equal(result.conflict, true);
        // The panel reloads with the fresh view, and nothing changed.
        assert.equal(result.view.supportRevision, supportRevisionOf(jira.state.property));
        assert.equal(isMarkedSupport(jira.state.property), false);
        assert.equal(jira.state.property.escalated, 'true');
        assert.deepEqual(events.filter((e) => e.type === 'support'), []);
        // Marking again from the fresh view works: the agent has now seen it.
        const again = await panelFor(jira).markSupport(reqFor({ revision: result.view.supportRevision }));
        assert.equal(again.conflict, undefined);
        assert.equal(isMarkedSupport(jira.state.property), true);
      });
    }
  }

  test('the old revision (revisionOf) no longer marks; the support revision covers quiet ids and the suggestion block', () => {
    const property = { status: 'pending', detectedAt: '2026-11-01T08:00:00.000Z', escalated: 'true', signals: [] };
    const base = supportRevisionOf(property);
    assert.notEqual(supportRevisionOf({ ...property, quietComments: ['30009'] }), base);
    assert.notEqual(supportRevisionOf({ ...property, supportBlockedByComment: true }), base);
    assert.notEqual(supportRevisionOf({ ...property, comments: [{ id: '30010' }] }), base);
    assert.equal(supportRevisionOf(null), null);
  });

  test('a mark sent with revisionOf (an old panel) gets a conflict and the fresh view', async () => {
    const jira = await checkedTicket('Thanks.');
    const result = await panelFor(jira).markSupport(reqFor({ revision: revisionOf(jira.state.property) }));
    assert.equal(result.conflict, true);
    assert.equal(isMarkedSupport(jira.state.property), false);
  });
});

describe('B3: the comment cap never stops a re-open or a crisis', () => {
  test('a crisis comment re-opens a marked ticket that already holds MAX_COMMENTS records, and escalates it', async () => {
    const jira = await markedTicket('I want to end my life.');
    jira.state.property = { ...jira.state.property, comments: records(MAX_COMMENTS) };
    jira.state.priority = { id: '3', name: 'Medium' };
    const notes = jira.state.notes.length;
    const result = await runComment(jira);
    assert.equal(result.outcome, 'stored');
    assert.equal(result.reopened, true);
    const p = jira.state.property;
    assert.equal(isMarkedSupport(p), false);
    assert.equal(p.escalated, 'true');
    assert.equal(p.crisis, 'true');
    assert.equal(p.outcome, 'crisis');
    assert.equal(p.status, 'pending');
    assert.equal(p.comments.length, MAX_COMMENTS + 1);
    assert.equal(jira.state.priority.name, 'High');
    assert.equal(jira.state.notes.length, notes + 1);
  });

  test('a non-crisis comment with new information still re-opens a marked ticket at the cap', async () => {
    const jira = await markedTicket('Any update on this?');
    jira.state.property = { ...jira.state.property, comments: records(MAX_COMMENTS) };
    const result = await runComment(jira);
    assert.equal(result.reopened, true);
    assert.equal(isMarkedSupport(jira.state.property), false);
    assert.equal(jira.state.property.escalated, 'true');
  });

  test('a calm comment on a marked ticket at the cap is skipped as before, and the mark stays', async () => {
    const jira = await markedTicket('Thank you very much.');
    jira.state.property = { ...jira.state.property, comments: records(MAX_COMMENTS) };
    const before = JSON.stringify(jira.state.property);
    const result = await runComment(jira);
    assert.deepEqual([result.outcome, result.reason], ['skipped', 'comment-cap']);
    assert.equal(JSON.stringify(jira.state.property), before);
  });

  test('a crisis comment on an escalated ticket at the cap still sets the crisis and forces its actions', async () => {
    const jira = await checkedTicket('I want to end my life.', { suggested: false });
    jira.state.property = { ...jira.state.property, comments: records(MAX_COMMENTS), priorityChecked: false };
    const notes = jira.state.notes.length;
    const result = await runComment(jira);
    assert.equal(result.outcome, 'stored');
    assert.equal(jira.state.property.crisis, 'true');
    assert.equal(jira.state.notes.length, notes + 1);
  });

  test('a ticket that is neither marked nor escalated stops at the cap before any detection, as on main', async () => {
    const jira = await checkedTicket('I want to end my life.', { suggested: false });
    jira.state.property = { ...jira.state.property, escalated: 'false', comments: records(MAX_COMMENTS) };
    assert.equal(capExempt(jira.state.property), false);
    let llmCalls = 0;
    const llm = { client: { chat: async () => (llmCalls += 1) && { choices: [] } } };
    const result = await runComment(jira, { llm });
    assert.deepEqual([result.outcome, result.reason], ['skipped', 'comment-cap']);
    assert.equal(llmCalls, 0);
  });
});

describe('S1: with "Check later customer comments" off', () => {
  test('a crisis comment still re-opens a marked ticket, with the note and the priority', async () => {
    const jira = await markedTicket('I want to end my life.');
    const notes = jira.state.notes.length;
    const result = await runComment(jira, { settings: COMMENTS_OFF });
    assert.equal(result.outcome, 'stored');
    assert.equal(result.reopened, true);
    assert.equal(jira.state.property.escalated, 'true');
    assert.equal(jira.state.property.crisis, 'true');
    assert.equal(jira.state.notes.length, notes + 1);
    assert.equal(jira.state.priority.name, 'High');
  });

  test('any other comment on a marked ticket is skipped and the mark stays', async () => {
    for (const comment of ['Any update on this?', 'It is freezing in here.']) {
      const jira = await markedTicket(comment);
      const before = JSON.stringify(jira.state.property);
      const result = await runComment(jira, { settings: COMMENTS_OFF });
      assert.deepEqual([result.outcome, result.reason], ['skipped', 'comments-off'], comment);
      assert.equal(JSON.stringify(jira.state.property), before);
    }
  });

  for (const failWhat of ['note', 'priority']) {
    test(`round 5: a crisis ${failWhat} that fails once is retried and posted (the ticket is no longer marked, but holds the record)`, async () => {
      const jira = await markedTicket('I want to end my life.');
      jira.state.priority = { id: '4', name: 'Low' };
      const notes = jira.state.notes.length;
      let fail = true;
      const flaky = async (path, opts = {}) => {
        const method = opts.method || 'GET';
        const hit = failWhat === 'note' ? method === 'POST' && path.includes('/comment') : method === 'PUT' && /\/issue\/10001(\?|$)/.test(path);
        if (fail && hit) {
          fail = false;
          return { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}), text: async () => '' };
        }
        return jira.requestJira(path, opts);
      };
      await runComment({ requestJira: flaky }, { settings: COMMENTS_OFF }).catch(() => null);
      assert.equal(fail, false);
      assert.equal(isMarkedSupport(jira.state.property), false);
      const before = [jira.state.notes.length, jira.state.priority.name];
      assert.notDeepEqual(before, [notes + 1, 'High']);
      const retry = await runComment(jira, { settings: COMMENTS_OFF, token: 't2' });
      assert.notEqual(retry.reason, 'comments-off');
      assert.equal(jira.state.notes.length, notes + 1);
      assert.equal(jira.state.priority.name, 'High');
      // Done: a further delivery changes nothing.
      const again = await runComment(jira, { settings: COMMENTS_OFF, token: 't3' });
      assert.equal(again.outcome, 'skipped');
      assert.equal(jira.state.notes.length, notes + 1);
    });
  }

  test('a ticket that is not marked: one property read, nothing else', async () => {
    const jira = await checkedTicket('I want to end my life.');
    jira.state.calls.length = 0;
    const result = await runComment(jira, { settings: COMMENTS_OFF });
    assert.deepEqual(result, { outcome: 'skipped', reason: 'comments-off', errors: [] });
    assert.deepEqual(jira.state.calls, ['GET /rest/api/3/issue/10001/properties/caresignal']);
  });

  test('the panel and the confirm say a later comment will not put it back, unless it suggests a possible risk to life', () => {
    const property = { version: 3, flagged: 'true', escalated: 'true', crisis: 'false', signals: [{ category: 'disability', label: 'Disability', confidence: 'high', crisis: false, evidence: [] }], status: 'pending', outcome: 'priority' };
    const markable = buildView(property, { settings: COMMENTS_OFF });
    assert.equal(markable.markSupportConfirm, MARK_SUPPORT_CONFIRM_TEXT_COMMENTS_OFF);
    assert.match(markable.markSupportConfirm, /will not put it back in Priority Care unless it suggests a possible risk to life/);
    const marked = buildView(markedAsSupport(property, 'agent-1', NOW().toISOString()), { settings: COMMENTS_OFF });
    assert.equal(marked.supportNote.text, SUPPORT_TEXT_COMMENTS_OFF);
    // With the default settings the texts promise the re-open.
    assert.match(buildView(property).markSupportConfirm, /puts it back in Priority Care/);
  });
});

describe('S2: marked tickets stay in the escalated figures', () => {
  const issue = (key, property) => ({ key, fields: { created: '2026-10-05T10:00:00.000Z' }, properties: { caresignal: property } });
  const signals = [{ category: 'disability', confidence: 'high', crisis: false }];
  const escalated = { flagged: 'true', escalated: 'true', crisis: 'false', categories: ['disability'], signals, status: 'pending', outcome: 'priority' };

  test('a marked ticket is still escalated in the facts, and its slow reply still counts', () => {
    const marked = markedAsSupport(escalated, 'agent-1', '2026-10-06T10:00:00.000Z');
    const facts = [factsOf(issue('ES-1', escalated)), factsOf(issue('ES-2', marked))];
    assert.deepEqual(facts.map((f) => [f.escalated, f.supportMarked]), [[true, false], [true, true]]);
    const responses = new Map([
      ['ES-1', { state: 'responded', ms: 60 * 60 * 1000 }],
      ['ES-2', { state: 'responded', ms: 48 * 60 * 60 * 1000 }],
    ]);
    const before = escalatedResponseFigures([factsOf(issue('ES-1', escalated)), factsOf(issue('ES-2', escalated))], responses);
    const after = escalatedResponseFigures(facts, responses);
    // Marking does not improve the response-time figures.
    assert.deepEqual(after.all, before.all);
    assert.equal(after.all.tickets, 2);
  });

  test('the report counts escalated tickets with the marked ones, and shows the marks on their own', () => {
    const q = reportCountQueries('project = "ES"');
    assert.match(q.escalated, /caresignalOutcome = "support"/);
    assert.match(q.support, /caresignalSupportMarked = "true"/);
  });

  test('the report page has a "Marked as support need by an agent" figure', () => {
    const display = reportDisplay({
      ok: true,
      scope: { projectKey: 'ES', period: { from: '2026-10-01', to: '2026-10-31' }, timeZone: 'Europe/London' },
      identified: { total: 10, checked: 10, flagged: 4, escalated: 3, support: 1, crisis: 0, flaggedShare: 40, categories: [] },
      review: {},
      settings: {},
    });
    const tile = display.identified.tiles.find((t) => t.label === SUPPORT_MARKED_LABEL);
    assert.equal(SUPPORT_MARKED_LABEL, 'Marked as support need by an agent');
    assert.equal(tile.value, '1');
    assert.equal(display.identified.tiles.find((t) => t.label === 'Escalated').value, '3');
    assert.match(display.identified.covers, /Escalated includes tickets an agent later marked as a support need/);
  });
});

describe('S3: the audit trail of a mark, its undo, and a decision on a marked ticket', () => {
  const ids = (events) => events.map((e) => e.id);

  for (const decision of ['dismiss', 'confirm']) {
    test(`${decision} on a marked ticket logs support-undone and a decision whose previous state is "support"`, async () => {
      const jira = await markedTicket('Thanks.');
      const { events, audit } = recorder();
      const at = '2026-11-01T09:30:00.000Z';
      const result = await panelFor(jira, { audit, now: () => new Date(at) }).decide(reqFor({ decision, revision: revisionOf(jira.state.property) }, 'agent-2'));
      assert.equal(result.ok, true);
      const status = decision === 'dismiss' ? 'dismissed' : 'confirmed';
      // The mark was made with no audit writer, so `decide` first repairs
      // it, under agent-1 who marked; then the two events of this decision.
      assert.deepEqual(
        events.map((e) => [e.type, e.decision, e.previous, e.status, e.by]),
        [
          ['support', 'support-marked', 'pending', 'support', 'agent-1'],
          ['support', 'support-undone', 'support', status, 'agent-2'],
          ['decision', status, 'support', undefined, 'agent-2'],
        ]
      );
      const undone = jira.state.property.history.at(-1);
      assert.deepEqual([undone.undoneBy, undone.undoneWith, undone.undoneTo], ['agent-2', status, status]);

      // Lost events: the panel rebuilds exactly these ids, each under the
      // agent who acted, and nothing for anyone else.
      const repaired = recorder();
      await panelFor(jira, { audit: repaired.audit }).getPanel(reqFor({}));
      for (const id of ids(events)) assert.ok(ids(repaired.events).includes(id), id);
      assert.deepEqual(
        repaired.events.map((e) => [e.type, e.decision, e.by]),
        [
          ['support', 'support-marked', 'agent-1'],
          ['support', 'support-undone', 'agent-2'],
          ['decision', status, 'agent-2'],
        ]
      );
      // Idempotent: a second repair gives the same ids again.
      const again = recorder();
      await panelFor(jira, { audit: again.audit }).getPanel(reqFor({}));
      assert.deepEqual(ids(again.events), ids(repaired.events));
    });
  }

  test('an undo back to pending that lost its event is repaired, with the same id, under the agent who undid it', async () => {
    const jira = await markedTicket('Thanks.');
    const at = '2026-11-01T09:40:00.000Z';
    const live = recorder();
    const undo = await panelFor(jira, { audit: live.audit, now: () => new Date(at) }).markSupport(
      reqFor({ undo: true, revision: supportRevisionOf(jira.state.property) }, 'agent-2')
    );
    assert.equal(undo.ok, true);
    assert.equal(jira.state.property.status, 'pending');
    const [undoEvent] = live.events;
    assert.deepEqual([undoEvent.decision, undoEvent.by, undoEvent.status], ['support-undone', 'agent-2', 'pending']);
    const repaired = recorder();
    await panelFor(jira, { audit: repaired.audit }).getPanel(reqFor({}));
    const rebuilt = repaired.events.find((e) => e.decision === 'support-undone');
    assert.equal(rebuilt.id, undoEvent.id);
    assert.equal(rebuilt.by, 'agent-2');
    assert.equal(rebuilt.status, 'pending');
    // No Confirm or Dismiss is invented for the pending ticket.
    assert.deepEqual(repaired.events.filter((e) => e.type === 'decision'), []);
  });

  test('a re-opened mark is repaired under the agent who marked it, never the re-open', async () => {
    const jira = await markedTicket('Any update on this?');
    await runComment(jira);
    assert.equal(isMarkedSupport(jira.state.property), false);
    const repaired = recorder();
    await panelFor(jira, { audit: repaired.audit }).getPanel(reqFor({}));
    assert.deepEqual(repaired.events.map((e) => [e.type, e.decision, e.by]), [['support', 'support-marked', 'agent-1']]);
  });

  test('round 5: confirm, mark, undo, mark again (4 agents) logs each action once, and a repair invents no Confirm for the undo', async () => {
    const jira = await checkedTicket('Thanks.');
    let t = Date.parse('2026-11-01T09:02:00.000Z');
    const now = () => new Date((t += 60000));
    const stored = new Map();
    const log = [];
    const audit = async (list, { checkFirst = false } = {}) => {
      for (const e of [].concat(list)) {
        if (!e || stored.has(e.id) || (e.alsoKnownAs || []).some((id) => stored.has(id))) continue;
        stored.set(e.id, e);
        log.push([checkFirst ? 'repair' : 'live', e.type, e.decision, e.by]);
      }
    };
    const panel = panelFor(jira, { audit, now });
    const view = async () => (await panel.getPanel(reqFor({}, 'agent-x'))).view;
    assert.equal((await panel.decide(reqFor({ decision: 'confirm', revision: (await view()).revision }, 'agent-0'))).ok, true);
    assert.equal((await panel.markSupport(reqFor({ revision: (await view()).supportRevision }, 'agent-1'))).conflict, undefined);
    assert.equal((await panel.markSupport(reqFor({ undo: true, revision: (await view()).supportRevision }, 'agent-2'))).conflict, undefined);
    assert.equal(jira.state.property.status, 'confirmed');
    assert.equal((await panel.markSupport(reqFor({ revision: (await view()).supportRevision }, 'agent-3'))).conflict, undefined);
    await view();
    await view();
    assert.deepEqual(log, [
      ['live', 'decision', 'confirmed', 'agent-0'],
      ['live', 'support', 'support-marked', 'agent-1'],
      ['live', 'support', 'support-undone', 'agent-2'],
      ['live', 'support', 'support-marked', 'agent-3'],
    ]);
    // With every event lost, the repair rebuilds exactly the same four.
    const repaired = recorder();
    await panelFor(jira, { audit: repaired.audit }).getPanel(reqFor({}));
    assert.deepEqual(
      [...new Set(repaired.events.map((e) => e.id))].sort(),
      [...stored.keys()].sort()
    );
    assert.deepEqual(repaired.events.filter((e) => e.type === 'decision').map((e) => e.by), ['agent-0']);
  });

  test('history field names stay as #62 expects: markedSupportBy, undoneBy, decidedBy', () => {
    const at = '2026-11-01T09:00:00.000Z';
    const marked = markedAsSupport({ status: 'pending', signals: [] }, 'agent-1', at);
    assert.equal(marked.history.at(-1).markedSupportBy, 'agent-1');
    assert.equal(marked.decidedBy, 'agent-1');
    const undone = withoutSupportMark(marked, 'agent-2', '2026-11-01T09:10:00.000Z');
    assert.equal(undone.history.at(-1).undoneBy, 'agent-2');
    assert.equal(undone.history.at(-1).decidedBy, 'agent-1');
  });

  test('no support event id is built from `by` (#62); `by` is passed through to the writer', () => {
    const fields = { issueId: '10001', previous: 'pending', status: 'support', at: '2026-11-01T09:00:00.000Z' };
    const a = supportEvent({ ...fields, by: 'agent-1' });
    const b = supportEvent({ ...fields, by: 'agent-2' });
    assert.equal(a.id, b.id);
    assert.equal(a.by, 'agent-1');
    // The writer swaps the accountId for a pseudonym before cleanEvent,
    // which keeps `by` only as a pseudonym (#62).
    assert.equal(cleanEvent(a).by, undefined);
    assert.equal(cleanEvent({ ...a, by: 'staff-0123456789abcdef0123456789abcdef' }).by, 'staff-0123456789abcdef0123456789abcdef');
    assert.notEqual(supportEvent({ ...fields, undo: true, by: 'agent-1' }).id, a.id);
    assert.notEqual(supportEvent({ ...fields, at: '2026-11-01T09:00:01.000Z', by: 'agent-1' }).id, a.id);
    // The decision event is #62's to change; it is left as main has it.
    assert.equal(typeof decisionEvent({ ...fields, decision: 'confirmed', by: 'agent-1' }).id, 'string');
  });
});

describe('S4: a quiet comment never leaves a mark that did not stay', () => {
  test('a comment run that writes its older copy during the mark\'s settle wait: the mark sees it and returns a conflict', async () => {
    const jira = await checkedTicket('Is anyone there? My mum is 90 and on her own.');
    const view = (await panelFor(jira).getPanel(reqFor({}))).view;
    // The comment run read the property before the mark. Its write lands
    // after the mark's read-back, while the mark waits SETTLE_MS.
    const stale = structuredClone(jira.state.property);
    let wrote = false;
    const sleep = async () => {
      if (wrote) return;
      wrote = true;
      jira.state.property = { ...stale, quietComments: ['30001'] };
    };
    const { events, audit } = recorder();
    const result = await panelFor(jira, { audit, sleep }).markSupport(reqFor({ revision: view.supportRevision }));
    assert.equal(result.ok, true);
    assert.equal(result.conflict, true);
    assert.equal(isMarkedSupport(jira.state.property), false);
    assert.equal(jira.state.property.escalated, 'true');
    // The audit log never says "marked" for a mark that did not stay.
    assert.deepEqual(events, []);
  });

  test('an undo overwritten the same way is applied again on the newer value', async () => {
    const jira = await markedTicket('Thanks.');
    const stale = structuredClone(jira.state.property);
    let wrote = false;
    const sleep = async () => {
      if (wrote) return;
      wrote = true;
      jira.state.property = { ...stale, quietComments: ['30001'] };
    };
    const { events, audit } = recorder();
    const result = await panelFor(jira, { audit, sleep }).markSupport(reqFor({ undo: true, revision: supportRevisionOf(stale) }, 'agent-2'));
    assert.equal(result.ok, true);
    assert.equal(result.conflict, undefined);
    assert.equal(isMarkedSupport(jira.state.property), false);
    assert.equal(jira.state.property.escalated, 'true');
    assert.deepEqual(jira.state.property.quietComments, ['30001']);
    assert.deepEqual(events.map((e) => e.decision), ['support-undone']);
  });

  test('a quiet comment on a marked ticket merges onto the newest property and is read back', async () => {
    const jira = await markedTicket('Thank you very much.');
    jira.state.calls.length = 0;
    const result = await runComment(jira);
    assert.equal(result.reason, 'no-signals');
    assert.equal(isMarkedSupport(jira.state.property), true);
    const propertyCalls = jira.state.calls.filter((c) => c.endsWith('/properties/caresignal'));
    // early read, quiet read, storeChecked: read, write, read back.
    assert.deepEqual(propertyCalls.slice(-3), [
      'GET /rest/api/3/issue/10001/properties/caresignal',
      'PUT /rest/api/3/issue/10001/properties/caresignal',
      'GET /rest/api/3/issue/10001/properties/caresignal',
    ]);
  });
});

describe('N1: a thank-you does not re-open a marked ticket', () => {
  const THANKS = [
    'Thanks so much for sorting the braille bills.',
    'Lovely, thank you very much.',
    'Thank you.',
    'Brilliant, thanks.',
    'Thanks for your help.',
    'Thank you for sorting that out. Kind regards',
  ];
  const NOT_THANKS = [
    'Thanks for nothing.',
    'Lovely, thank you. The heating is off.',
    'Thanks, but nobody has rung me back.',
    'Great.',
    'Thanks?',
    'Thanks for sorting the bills!! 😡',
  ];

  test('thanksOnly and calmComment', () => {
    for (const text of THANKS) assert.equal(calmComment(text), true, text);
    for (const text of NOT_THANKS) assert.equal(calmComment(text), false, text);
    // Only for the re-open: the suggestion's allowlist is unchanged.
    assert.equal(thanksOnly('Lovely, thank you very much.'), true);
    assert.equal(supportEligible('Lovely, thank you very much.'), false);
  });

  for (const comment of THANKS.slice(0, 2)) {
    test(`"${comment}" leaves the mark alone: no note, no priority change`, async () => {
      const jira = await markedTicket(comment);
      jira.state.priority = { id: '4', name: 'Low' };
      const notes = jira.state.notes.length;
      const result = await runComment(jira);
      assert.equal(result.reopened, false);
      assert.equal(isMarkedSupport(jira.state.property), true);
      assert.equal(jira.state.notes.length, notes);
      assert.equal(jira.state.priority.name, 'Low');
    });
  }

  test('"Thanks for nothing." re-opens it', async () => {
    const jira = await markedTicket('Thanks for nothing.');
    const result = await runComment(jira);
    assert.equal(result.reopened, true);
    assert.equal(jira.state.property.escalated, 'true');
  });
});

describe('round 5: supportMarked is stored as the string "true"', () => {
  test('a mark stores "true"; the round 4 boolean still counts; "false" and absent do not', () => {
    const property = { version: 3, flagged: 'true', escalated: 'true', crisis: 'false', signals: [{ category: 'disability', label: 'Disability', confidence: 'high', crisis: false, evidence: [] }], status: 'pending', outcome: 'priority' };
    const marked = markedAsSupport(property, 'agent-1', NOW().toISOString());
    assert.equal(marked.supportMarked, 'true');
    assert.equal(isMarkedSupport(marked), true);
    assert.equal(isMarkedSupport({ ...marked, supportMarked: true }), true);
    assert.equal(isMarkedSupport({ ...marked, supportMarked: 'false' }), false);
    assert.equal(isMarkedSupport({ ...marked, supportMarked: undefined }), false);
    assert.equal('supportMarked' in withoutSupportMark(marked, 'agent-2', NOW().toISOString()), false);
  });
});

describe('N3: a marked ticket shows the undo, not Confirm and Dismiss', () => {
  test('canDecide is false only on a marked ticket, and the decision line names the mark', () => {
    const property = { version: 3, flagged: 'true', escalated: 'true', crisis: 'false', signals: [{ category: 'disability', label: 'Disability', confidence: 'high', crisis: false, evidence: [] }], status: 'pending', outcome: 'priority' };
    assert.equal('canDecide' in buildView(property), false);
    const marked = buildView(markedAsSupport(property, 'agent-1', NOW().toISOString()));
    assert.equal(marked.canDecide, false);
    assert.equal(marked.canUndoSupport, true);
    assert.match(decisionText(marked), /^Marked as a support need on .* by$/);
    assert.match(decisionText({ status: 'confirmed', decidedAt: NOW().toISOString() }), /^Confirmed on/);
  });
});
