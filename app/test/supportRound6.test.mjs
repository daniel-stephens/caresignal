// Tests for issue #39 after PR #52 review round 6:
//   S1  a comment with a photo or a file is never calm, and a photo with no
//       text re-opens a marked ticket instead of being skipped as empty;
//       a ticket that is not marked behaves exactly as before;
//   S2  a marked ticket never keeps an abuse signal: one at any confidence,
//       even from a calm comment, re-opens it, and isMarkedSupport is false
//       for a ticket with an abuse signal;
//   S3  farewell-like thanks ("Thank you for everything") are not calm;
//   N2  an edited comment on a marked ticket is checked again when it is no
//       longer calm; on any other ticket an edit is still not checked again.
// Run with `npm test` from app/.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { quiet } from './helpers/parityProbe.mjs';
import { snapshotJira } from '../scripts/energy-snapshot.mjs';
import { isCalmComment } from '../src/detection/calm.js';
import { adfToText, hasUnreadContent } from '../src/processing/adf.js';
import { processIssue, isMarkedSupport, outcomeFromProperty } from '../src/processing/processIssue.js';
import { processComment, mergeCommentIntoProperty } from '../src/processing/processComment.js';
import { createPanelResolvers, canMarkSupport, markedAsSupport } from '../src/resolvers/panel.js';
import { DEFAULT_SETTINGS, settingsOf } from '../src/shared/settings.js';

const NOW = () => new Date('2026-11-01T09:00:00.000Z');
const CLOCK = () => Date.parse('2026-11-01T09:00:00.000Z');
const TEXT = 'Please send my bills in braille. I am registered blind.';
const COMMENTS_OFF = settingsOf({ ...DEFAULT_SETTINGS, monitorComments: false });

// ADF building blocks.
const text = (t) => ({ type: 'text', text: t });
const paragraph = (...content) => ({ type: 'paragraph', content });
const doc = (...content) => ({ type: 'doc', version: 1, content });
const media = { type: 'media', attrs: { id: 'abc-123', type: 'file', collection: 'jira-10001' } };
const photo = { type: 'mediaSingle', attrs: { layout: 'center' }, content: [media] };
const files = { type: 'mediaGroup', content: [media, media] };
const inlineFile = { type: 'mediaInline', attrs: { id: 'abc-123', type: 'file', collection: 'jira-10001' } };

// snapshotJira, with the comment's body (ADF) given as is.
const withBody = (jira, body) => ({
  ...jira,
  requestJira: async (path, init = {}) => {
    if ((init.method || 'GET') === 'GET' && path === '/rest/api/3/issue/10001/comment/30001') {
      jira.state.calls.push(`GET ${path}`);
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ id: '30001', jsdPublic: true, author: { accountId: 'r1', accountType: 'customer' }, body }), text: async () => '' };
    }
    return jira.requestJira(path, init);
  },
});

const reqFor = (payload, accountId = 'agent-1') => ({ payload, context: { accountId, extension: { issue: { id: '10001' } } } });
const panelFor = (jira) =>
  createPanelResolvers({ requestJira: jira.requestJira, appRequestJira: jira.requestJira, logger: quiet, now: NOW, sleep: async () => {} });
const runComment = (jira, options = {}) =>
  processComment('10001', '30001', { requestJira: jira.requestJira, logger: quiet, now: NOW, clock: CLOCK, sleep: async () => {}, token: 't1', ...options });

// A ticket checked by processIssue (rules only): escalated, in Priority Care.
const checkedTicket = async (comment = 'unused') => {
  const jira = snapshotJira({ summary: 'Account query', description: TEXT, comment });
  await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: NOW });
  assert.equal(jira.state.property.escalated, 'true');
  return jira;
};
// The same ticket, marked as a support need by agent-1, with the priority
// lowered to Medium by the agent.
const markedTicket = async (comment) => {
  const jira = await checkedTicket(comment);
  const view = (await panelFor(jira).getPanel(reqFor({}))).view;
  const marked = await panelFor(jira).markSupport(reqFor({ revision: view.supportRevision }));
  assert.equal(marked.ok, true);
  assert.equal(isMarkedSupport(jira.state.property), true);
  jira.state.priority = { id: '3', name: 'Medium' };
  return jira;
};
// The ticket is back in Priority Care because of comment 30001.
const assertReopened = (jira, result) => {
  assert.equal(result.outcome, 'stored');
  assert.equal(result.record.supportReopened, true);
  const p = jira.state.property;
  assert.equal(isMarkedSupport(p), false);
  assert.equal(p.supportMarked, undefined);
  assert.equal(p.escalated, 'true');
  assert.equal(p.status, 'pending');
  assert.ok(['priority', 'crisis'].includes(p.outcome), p.outcome);
  assert.equal(jira.state.priority.name, 'High');
  assert.ok(jira.state.notes.at(-1).includes('An agent had marked this ticket as a support need'));
};
// An LLM that counts its calls and returns `signals`.
const countingLlm = (signals = []) => {
  const llm = { calls: 0 };
  llm.client = {
    chat: async () => {
      llm.calls += 1;
      return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ signals }) } }] };
    },
  };
  return llm;
};

describe('S1: hasUnreadContent finds what adfToText drops', () => {
  test('media nodes, at any depth', () => {
    for (const body of [doc(photo), doc(files), doc(paragraph(text('Thanks.'), inlineFile)), doc(paragraph(text('Thanks.')), photo), doc({ type: 'blockquote', content: [photo] })]) {
      assert.equal(hasUnreadContent(body), true, JSON.stringify(body));
    }
  });

  test('an unknown node with nothing to read (an extension), but not a known empty one (a rule)', () => {
    assert.equal(hasUnreadContent(doc({ type: 'extension', attrs: { extensionKey: 'x' } })), true);
    assert.equal(hasUnreadContent(doc({ type: 'inlineExtension', attrs: {} })), true);
    assert.equal(hasUnreadContent(doc(paragraph(text('Thanks.')), { type: 'rule' })), false);
  });

  test('text, emoji, mentions, links and plain strings hide nothing', () => {
    assert.equal(hasUnreadContent(doc(paragraph(text('Thanks '), { type: 'emoji', attrs: { shortName: ':smile:', text: '😄' } }))), false);
    assert.equal(hasUnreadContent(doc(paragraph({ type: 'mention', attrs: { id: 'a', text: '@Jo' } }, text(' thanks'), { type: 'hardBreak' }))), false);
    assert.equal(hasUnreadContent(doc(paragraph({ type: 'inlineCard', attrs: { url: 'https://example.com' } }))), false);
    assert.equal(hasUnreadContent('Thanks.'), false);
    assert.equal(hasUnreadContent(null), false);
    // The photo really is dropped from the text.
    assert.equal(adfToText(doc(paragraph(text('Thanks.')), photo)), 'Thanks.');
    assert.equal(adfToText(doc(photo)), '');
  });
});

describe('S1: a photo or a file re-opens a marked ticket', () => {
  for (const [why, body] of [
    ['a photo with no text', doc(photo)],
    ['files with no text', doc(files)],
    ['"Thanks." and a photo', doc(paragraph(text('Thanks.')), photo)],
    ['"Thank you very much." and an inline file', doc(paragraph(text('Thank you very much. '), inlineFile))],
  ]) {
    test(`${why}: back in Priority Care, priority raised, a note says why`, async () => {
      const jira = withBody(await markedTicket(), body);
      const llm = countingLlm();
      const result = await runComment(jira, { llm });
      assertReopened(jira, result);
      // Nothing to read means no LLM call; text still goes to the LLM.
      assert.equal(llm.calls, adfToText(body) === '' ? 0 : 1);
      // Done: a second delivery changes nothing.
      const notes = jira.state.notes.length;
      const again = await runComment(jira, { token: 't2' });
      assert.equal(again.outcome, 'skipped');
      assert.equal(jira.state.notes.length, notes);
    });
  }

  test('with comment monitoring off, a photo on a marked ticket is skipped like any non-crisis comment', async () => {
    const jira = withBody(await markedTicket(), doc(photo));
    const before = JSON.stringify(jira.state.property);
    const result = await runComment(jira, { settings: COMMENTS_OFF });
    assert.deepEqual([result.outcome, result.reason], ['skipped', 'comments-off']);
    assert.equal(JSON.stringify(jira.state.property), before);
  });
});

describe('S1: a ticket that is not marked behaves exactly as before', () => {
  test('a photo with no text is skipped as empty, with no write and no detection', async () => {
    const jira = withBody(await checkedTicket(), doc(photo));
    const before = JSON.stringify(jira.state.property);
    jira.state.calls.length = 0;
    const llm = countingLlm();
    const result = await runComment(jira, { llm });
    assert.deepEqual(result, { outcome: 'skipped', reason: 'empty', errors: [] });
    assert.equal(JSON.stringify(jira.state.property), before);
    assert.equal(llm.calls, 0);
    assert.ok(!jira.state.calls.some((c) => c.startsWith('PUT')));
  });

  test('a photo with no text on a ticket with no property yet is skipped as empty, not deferred', async () => {
    const jira = withBody(snapshotJira({ summary: 'Account query', description: TEXT }), doc(photo));
    const result = await runComment(jira);
    assert.deepEqual(result, { outcome: 'skipped', reason: 'empty', errors: [] });
  });

  test('"Thanks." and a photo is a quiet comment, as before', async () => {
    const jira = withBody(await checkedTicket(), doc(paragraph(text('Thanks.')), photo));
    const notes = jira.state.notes.length;
    const result = await runComment(jira);
    assert.deepEqual([result.outcome, result.reason], ['stored', 'no-signals']);
    assert.deepEqual(jira.state.property.quietComments, ['30001']);
    assert.equal(jira.state.property.escalated, 'true');
    assert.equal(jira.state.property.outcome, 'priority');
    assert.equal(jira.state.notes.length, notes);
  });

  test('an empty comment with no attachment is skipped before any property read', async () => {
    const jira = withBody(await markedTicket(), doc(paragraph(text('   '))));
    jira.state.calls.length = 0;
    const result = await runComment(jira);
    assert.deepEqual(result, { outcome: 'skipped', reason: 'empty', errors: [] });
    assert.ok(!jira.state.calls.some((c) => c.includes('/properties/')));
  });
});

describe('S2: a marked ticket never keeps an abuse signal', () => {
  const abuse = (confidence) => ({ category: 'abuse', label: 'Abuse or coercion', confidence, crisis: false, evidence: ['Thank you very much.'], source: 'llm' });
  const SIGNALS = [{ category: 'disability', label: 'Disability', confidence: 'high', crisis: false, evidence: ['I am registered blind'], source: 'both' }];
  const marked = () =>
    markedAsSupport(
      { version: 3, flagged: 'true', escalated: 'true', crisis: 'false', categories: ['disability'], signals: SIGNALS, status: 'pending', outcome: 'priority', priorityChecked: true },
      'agent-1',
      '2026-11-01T08:30:00.000Z'
    );

  for (const confidence of ['low', 'medium', 'high']) {
    test(`an abuse signal at ${confidence} confidence from a calm comment re-opens it`, () => {
      const result = mergeCommentIntoProperty(marked(), { commentId: '30001', signals: [abuse(confidence)], at: NOW().toISOString(), token: 't', text: 'Thank you very much.' });
      assert.equal(result.record.supportReopened, true);
      assert.equal(result.reopened, true);
      assert.equal(result.escalate, true);
      const p = result.property;
      assert.equal(isMarkedSupport(p), false);
      assert.equal(p.supportMarked, undefined);
      assert.equal(p.escalated, 'true');
      assert.equal(p.status, 'pending');
      assert.equal(p.outcome, 'priority');
      assert.ok(p.categories.includes('abuse'));
    });
  }

  test('a calm comment with a low signal of another kind still keeps the mark', () => {
    const low = { ...abuse('low'), category: 'financial', label: 'Financial difficulty' };
    const result = mergeCommentIntoProperty(marked(), { commentId: '30001', signals: [low], at: NOW().toISOString(), token: 't', text: 'Thank you very much.' });
    assert.equal(result.record.supportReopened, undefined);
    assert.equal(isMarkedSupport(result.property), true);
    assert.equal(result.property.escalated, 'false');
  });

  test('isMarkedSupport is false for a marked property holding an abuse signal, at any confidence', () => {
    assert.equal(isMarkedSupport(marked()), true);
    for (const confidence of ['low', 'medium', 'high']) {
      const p = { ...marked(), signals: [...SIGNALS, abuse(confidence)] };
      assert.equal(isMarkedSupport(p), false, confidence);
      assert.notEqual(outcomeFromProperty(p), 'support');
      assert.equal(canMarkSupport(p), false);
    }
  });

  test('end to end: the LLM finds low abuse in "Thank you very much." and the ticket goes back to Priority Care', async () => {
    const jira = await markedTicket('Thank you very much.');
    const llm = countingLlm([{ category: 'abuse', current_impact: true, confidence: 'low', crisis: false, evidence: ['Thank you very much.'] }]);
    const result = await runComment(jira, { llm });
    assert.equal(llm.calls, 1);
    assertReopened(jira, result);
    assert.ok(jira.state.property.categories.includes('abuse'));
  });
});

describe('S3: farewell-like thanks are not calm', () => {
  for (const comment of [
    'Thanks for everything',
    'Thank you for everything. x',
    'Thank you so much for everything.',
    'Many thanks for sorting everything out.',
    'Thanks for all you have done.',
    "Thanks for all you've done",
    'Thank you for all your help over the years.',
    'Thanks. Goodbye.',
    'Thank you. Bye.',
    'Thanks, take care of yourselves.',
    'Thank you. Take care.',
    'Thanks for everything, goodbye',
  ]) {
    test(`not calm: ${comment}`, () => assert.equal(isCalmComment(comment), false));
  }

  for (const comment of ['Thanks for your help.', 'Thank you for sorting that out.', 'Thank you for all your help. Kind regards']) {
    test(`still calm: ${comment}`, () => assert.equal(isCalmComment(comment), true));
  }

  test('"Thank you for everything. x" re-opens a marked ticket', async () => {
    const jira = await markedTicket('Thank you for everything. x');
    assertReopened(jira, await runComment(jira));
  });
});

describe('N2: an edited comment', () => {
  // The comment was first "Thanks" (calm, stored as a quiet id), then edited.
  const editedOn = async (jira, edited) => {
    const first = await runComment(withBody(jira, doc(paragraph(text('Thanks')))));
    assert.deepEqual([first.outcome, first.reason], ['stored', 'no-signals']);
    assert.ok(jira.state.property.quietComments.includes('30001'));
    return runComment(withBody(jira, edited), { token: 't2' });
  };

  test('on a marked ticket, "Thanks" edited to say more re-opens it', async () => {
    const jira = await markedTicket();
    const result = await editedOn(jira, doc(paragraph(text('Thanks. The heating is off again and it is freezing.'))));
    assertReopened(jira, result);
  });

  test('on a marked ticket, "Thanks" edited to add a photo re-opens it', async () => {
    const jira = await markedTicket();
    assertReopened(jira, await editedOn(jira, doc(paragraph(text('Thanks')), photo)));
  });

  test('on a marked ticket, an edit that is still calm changes nothing', async () => {
    const jira = await markedTicket();
    const result = await editedOn(jira, doc(paragraph(text('Thank you very much.'))));
    assert.deepEqual([result.outcome, result.reason], ['skipped', 'already-checked']);
    assert.equal(isMarkedSupport(jira.state.property), true);
  });

  test('on a ticket that is not marked, an edit is not checked again, as before', async () => {
    const jira = await checkedTicket();
    const before = jira.state.notes.length;
    const llm = countingLlm();
    const first = await runComment(withBody(jira, doc(paragraph(text('Thanks')))));
    assert.equal(first.reason, 'no-signals');
    const result = await runComment(withBody(jira, doc(paragraph(text('I lost my job and cannot pay.')))), { token: 't2', llm });
    assert.deepEqual([result.outcome, result.reason], ['skipped', 'already-checked']);
    assert.equal(llm.calls, 0);
    assert.equal(jira.state.notes.length, before);
  });
});
