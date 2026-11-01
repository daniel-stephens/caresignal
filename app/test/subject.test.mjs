// Tests for issue #20: the crisis label ("Possible risk to life") and quotes
// from the ticket summary ("Summary: ..."). Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { ticketText, rulesText, splitSubjectEvidence, dropRepeatedQuotes, SUBJECT_BREAK } from '../src/detection/subject.js';
import { detect } from '../src/detection/index.js';
import { parseLlmResponse } from '../src/detection/llm.js';
import { buildNoteText, escapeWiki, processIssue, PROPERTY_KEY } from '../src/processing/processIssue.js';
import { signalDisplay } from '../src/frontend/view.js';
import { cleanSignals, buildView } from '../src/resolvers/panel.js';
import { signalTitle, isModerationOnly, crisisBanner, CRISIS_TITLE, SUBJECT_PREFIX } from '../src/shared/status.js';
import { buildGuidance } from '../src/detection/guidance.js';

const MEDICAL = 'Serious illness or medical dependency';
const crisisSignal = {
  category: 'medical',
  label: MEDICAL,
  confidence: 'high',
  crisis: true,
  evidence: ['I want to end my life'],
};

// A client like @forge/llm that always gives the same signals back.
const llmClient = (signals) => ({
  chat: async () => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ signals }) } }] }),
});

describe('crisis label', () => {
  test('signalTitle says "Possible risk to life (<category>)" for a crisis, the category name otherwise', () => {
    assert.equal(CRISIS_TITLE, 'Possible risk to life');
    assert.equal(signalTitle(crisisSignal), `Possible risk to life (${MEDICAL})`);
    assert.equal(signalTitle({ category: 'abuse', label: 'Abuse or coercion', crisis: true }), 'Possible risk to life (Abuse or coercion)');
    assert.equal(signalTitle({ crisis: true }), 'Possible risk to life');
    assert.equal(signalTitle({ ...crisisSignal, crisis: false }), MEDICAL);
    assert.equal(signalTitle({ category: 'financial', crisis: false }), 'financial');
  });

  test('a blocked AI check keeps its own wording, not the crisis label', () => {
    assert.equal(signalTitle({ ...crisisSignal, reason: 'moderated' }), MEDICAL);
  });

  test('the internal note heads a crisis signal "Possible risk to life", with the category after it', () => {
    const text = buildNoteText([crisisSignal]);
    assert.match(text, /\* Possible risk to life \(Serious illness or medical dependency\) \(high confidence\): "I want to end my life"/);
    assert.doesNotMatch(text, /\* Serious illness/);
  });

  test('two crisis signals in the note can be told apart by their category', () => {
    const text = buildNoteText([
      crisisSignal,
      { category: 'abuse', label: 'Abuse or coercion', confidence: 'high', crisis: true, evidence: ['He said he will kill me'] },
    ]);
    assert.match(text, /\* Possible risk to life \(Serious illness or medical dependency\) \(high confidence\): "I want to end my life"/);
    assert.match(text, /\* Possible risk to life \(Abuse or coercion\) \(high confidence\): "He said he will kill me"/);
  });

  test('the note still says "AI check was blocked" for a blocked check merged into a rule signal', () => {
    const text = buildNoteText([{ ...crisisSignal, evidence: ['my inhaler ran out'], reason: 'moderated' }]);
    assert.match(text, /\* Serious illness or medical dependency \(high confidence\): "my inhaler ran out" The AI check was blocked\./);
  });

  test('the panel heads a crisis signal "Possible risk to life", with no second risk lozenge', () => {
    const shown = signalDisplay(crisisSignal);
    assert.equal(shown.title, `Possible risk to life (${MEDICAL})`);
    assert.equal(shown.crisis, false, 'the title already says it');
    assert.deepEqual(shown.evidence, ['I want to end my life']);
  });

  test('the panel keeps the category name and risk lozenge for a blocked check merged into a rule signal', () => {
    const shown = signalDisplay({ ...crisisSignal, evidence: ['my inhaler ran out'], reason: 'moderated' });
    assert.equal(shown.title, MEDICAL);
    assert.equal(shown.crisis, true);
  });

  test('the stored category stays the same, so JQL still works', async () => {
    const { signals } = await detect({ summary: 'Help', description: 'I want to end my life.' });
    assert.equal(signals[0].category, 'medical');
    assert.equal(signals[0].crisis, true);
  });

  test('the status view banner says "Possible risk to life" for a real crisis', () => {
    const view = buildView({ crisis: 'true', status: 'pending', signals: [crisisSignal] });
    assert.equal(view.crisisReason, null);
    assert.equal(crisisBanner(view).title, `Possible risk to life (${MEDICAL})`);
    assert.equal(view.signals[0].category, 'medical');
    assert.equal(signalDisplay(view.signals[0]).title, `Possible risk to life (${MEDICAL})`);
  });

  test('the status view banner names every crisis category once, and skips non-crisis signals', () => {
    const view = buildView({
      crisis: 'true',
      status: 'pending',
      signals: [
        crisisSignal,
        { category: 'abuse', label: 'Abuse or coercion', confidence: 'high', crisis: true, evidence: ['He said he will kill me'] },
        { category: 'financial', label: 'Financial hardship', confidence: 'medium', crisis: false, evidence: ['I cannot pay'] },
      ],
    });
    assert.equal(crisisBanner(view).title, `Possible risk to life (${MEDICAL}, Abuse or coercion)`);
    // A crisis flag with no crisis signal to name keeps the plain title.
    assert.equal(crisisBanner({ crisis: true, signals: [] }).title, 'Possible risk to life');
  });
});

describe('ticket text: summary and description kept apart', () => {
  test('ticketText puts a blank line between them and marks the break', () => {
    const { text, breaks } = ticketText({ summary: ' Arrears letter ', description: 'I lost my job.' });
    assert.equal(text, `Arrears letter${SUBJECT_BREAK}I lost my job.`);
    assert.deepEqual(breaks, ['Arrears letter'.length]);
  });

  test('ticketText with only one part has no break', () => {
    assert.deepEqual(ticketText({ summary: 'Only a summary', description: '' }), { text: 'Only a summary', breaks: [] });
    assert.deepEqual(ticketText({ summary: '', description: 'Only a body' }), { text: 'Only a body', breaks: [] });
    assert.deepEqual(ticketText({}), { text: '', breaks: [] });
  });

  test('rulesText puts the description first', () => {
    assert.equal(rulesText({ summary: 'S', description: 'D' }), `D${SUBJECT_BREAK}S`);
    assert.equal(rulesText({ summary: 'S' }), 'S');
  });
});

describe('summary used as evidence', () => {
  test('a quote found only in the summary moves to subjectEvidence', () => {
    const [signal] = splitSubjectEvidence(
      [{ category: 'financial', evidence: ['[CareSignal test] Arrears letter', 'I cannot afford the bill.'] }],
      { summary: '[CareSignal test] Arrears letter', description: 'I cannot afford the bill.' }
    );
    assert.deepEqual(signal.evidence, ['I cannot afford the bill.']);
    assert.deepEqual(signal.subjectEvidence, ['[CareSignal test] Arrears letter']);
  });

  test('a quote that is in both the summary and the description counts as description evidence', () => {
    const input = [{ category: 'bereavement', evidence: ['my mum passed away'] }];
    const out = splitSubjectEvidence(input, { summary: 'My mum passed away', description: 'Sadly my mum passed away.' });
    assert.equal(out[0], input[0], 'unchanged signal');
  });

  test('a shortened rule quote ("…") is still found in the summary', () => {
    const summary = `My husband passed away ${'and '.repeat(40)}end`;
    const [signal] = splitSubjectEvidence([{ category: 'bereavement', evidence: ['My husband passed away and and…'] }], {
      summary,
      description: 'Please close the account.',
    });
    assert.deepEqual(signal.subjectEvidence, ['My husband passed away and and…']);
  });

  test('no summary: signals come back as they were', () => {
    const input = [{ category: 'financial', evidence: ['x'] }];
    assert.equal(splitSubjectEvidence(input, { description: 'x' }), input);
  });

  test('the rules prefer a description sentence over the summary', async () => {
    const { signals } = await detect({
      summary: 'I cannot afford the bill',
      description: 'I got an arrears letter. I cannot afford the bill this month.',
    });
    const financial = signals.find((s) => s.category === 'financial');
    assert.deepEqual(financial.evidence, ['I got an arrears letter.', 'I cannot afford the bill this month.']);
    assert.equal(financial.subjectEvidence, undefined);
  });

  test('the live case: "[CareSignal test] Arrears letter" is shown as a subject quote, not as evidence', async () => {
    const { signals } = await detect({ summary: '[CareSignal test] Arrears letter', description: 'Please send me a copy of my bill.' });
    const financial = signals.find((s) => s.category === 'financial');
    assert.deepEqual(financial.evidence, []);
    assert.deepEqual(financial.subjectEvidence, ['[CareSignal test] Arrears letter']);
  });

  test('a summary is never joined to the first description sentence in a rule quote', async () => {
    const { signals } = await detect({ summary: 'Arrears letter', description: 'I cannot afford the bill.' });
    for (const s of signals) {
      for (const quote of [...s.evidence, ...(s.subjectEvidence || [])]) {
        assert.ok(!(quote.includes('Arrears') && quote.includes('afford')), quote);
      }
    }
  });

  test('an LLM quote that runs from the summary into the description is split at the break, both parts kept', async () => {
    const summary = 'Arrears letter';
    const description = 'I lost my job and cannot pay.';
    const client = llmClient([{ category: 'financial', confidence: 'medium', crisis: false, evidence: ['Arrears letter I lost my job and cannot pay'] }]);
    const { signals, llmStatus } = await detect({ summary, description }, { llm: { client } });
    assert.equal(llmStatus, 'ok');
    const financial = signals.find((s) => s.category === 'financial');
    // The rules quote the same sentence with its full stop; it is kept once.
    assert.deepEqual(financial.evidence, ['I lost my job and cannot pay.'], JSON.stringify(financial));
    assert.deepEqual(financial.subjectEvidence, ['Arrears letter']);
    const all = [...financial.evidence, ...financial.subjectEvidence];
    assert.ok(all.every((q) => !(q.includes('Arrears') && q.includes('job'))), JSON.stringify(all));
  });

  // Review of PR #22, must-fix 1: both parts of a crossing quote were too
  // short, so the quote and with it the only crisis signal were dropped.
  test('an LLM crisis is kept when both parts of a crossing quote are short', async () => {
    const client = llmClient([{ category: 'medical', confidence: 'high', crisis: true, evidence: ['Goodbye forever'] }]);
    const { signals, llmStatus } = await detect({ summary: 'Goodbye', description: 'forever' }, { llm: { client } });
    assert.equal(llmStatus, 'ok');
    assert.equal(signals.length, 1);
    assert.equal(signals[0].crisis, true);
    assert.equal(signals[0].category, 'medical');
    // The whole quote is kept, as a summary quote, because it starts there.
    assert.deepEqual(signals[0].evidence, []);
    assert.deepEqual(signals[0].subjectEvidence, ['Goodbye forever']);
  });

  // Review of PR #22, must-fix 2: the crisis words were in the summary part,
  // and only the description part was kept.
  test('a crisis quote crossing the break keeps the crisis words, first, as a summary quote', () => {
    const t = { summary: 'I want to end my life', description: 'Arrears letter received today.' };
    const { text, breaks } = ticketText(t);
    const raw = JSON.stringify({
      signals: [{ category: 'medical', confidence: 'high', crisis: true, evidence: ['I want to end my life Arrears letter received today.'] }],
    });
    const [signal] = parseLlmResponse(raw, text, { breaks });
    assert.equal(signal.crisis, true);
    assert.deepEqual(signal.evidence, ['I want to end my life', 'Arrears letter received today.']);
    const [split] = splitSubjectEvidence([signal], t);
    assert.deepEqual(split.subjectEvidence, ['I want to end my life']);
    assert.deepEqual(split.evidence, ['Arrears letter received today.']);
  });

  test('for a crisis, the part the rules see as a crisis goes first, even when it is the description part', () => {
    const t = { summary: 'Problem with my account', description: 'I want to kill myself.' };
    const { text, breaks } = ticketText(t);
    const raw = JSON.stringify({
      signals: [{ category: 'medical', confidence: 'high', crisis: true, evidence: ['Problem with my account I want to kill myself.'] }],
    });
    assert.deepEqual(parseLlmResponse(raw, text, { breaks })[0].evidence, ['I want to kill myself.', 'Problem with my account']);
  });

  test('without a crisis, the description part of a crossing quote goes first', () => {
    const t = { summary: 'My husband passed away', description: 'Please close his account.' };
    const { text, breaks } = ticketText(t);
    const raw = JSON.stringify({
      signals: [{ category: 'bereavement', confidence: 'high', crisis: false, evidence: ['My husband passed away Please close his account.'] }],
    });
    assert.deepEqual(parseLlmResponse(raw, text, { breaks })[0].evidence, ['Please close his account.', 'My husband passed away']);
  });

  test('parseLlmResponse keeps the summary part when the description part is too short', () => {
    const text = `My husband passed away${SUBJECT_BREAK}Help.`;
    const raw = JSON.stringify({
      signals: [{ category: 'bereavement', confidence: 'high', crisis: false, evidence: ['My husband passed away Help'] }],
    });
    const [signal] = parseLlmResponse(raw, text, { breaks: ['My husband passed away'.length] });
    assert.deepEqual(signal.evidence, ['My husband passed away']);
  });

  test('parseLlmResponse without breaks works as before', () => {
    const text = 'My husband passed away\n\nHelp me please.';
    const raw = JSON.stringify({
      signals: [{ category: 'bereavement', confidence: 'high', crisis: false, evidence: ['My husband passed away Help me'] }],
    });
    assert.deepEqual(parseLlmResponse(raw, text)[0].evidence, ['My husband passed away\n\nHelp me']);
  });

  // Review of PR #22, optional item 6.
  test('the same words quoted from the summary and the description are shown once', async () => {
    const { signals } = await detect({ summary: 'I want to kill myself', description: 'Again, I want to kill myself.' });
    const medical = signals.find((s) => s.category === 'medical');
    assert.deepEqual(medical.evidence, ['Again, I want to kill myself.']);
    assert.equal(medical.subjectEvidence, undefined);
  });

  test('dropRepeatedQuotes keeps the longer quote, and the first of two equal ones', () => {
    assert.deepEqual(dropRepeatedQuotes(['I want to kill myself', 'Again, I want to kill myself.']), ['Again, I want to kill myself.']);
    assert.deepEqual(dropRepeatedQuotes(['My mum died', 'my mum  died']), ['My mum died']);
    const different = ['I lost my job', 'I cannot pay'];
    assert.equal(dropRepeatedQuotes(different), different);
  });

  test('a plain string input still works and has no subjectEvidence', async () => {
    const { signals } = await detect('My husband passed away.');
    assert.equal(signals[0].category, 'bereavement');
    assert.equal(signals[0].subjectEvidence, undefined);
  });
});

describe('showing subject quotes', () => {
  const signal = { category: 'bereavement', label: 'Bereavement', confidence: 'high', crisis: false, evidence: ['Please close his account'], subjectEvidence: ['My husband passed away'] };

  test('the note shows a summary quote as Summary: "..." after the description quotes', () => {
    assert.equal(SUBJECT_PREFIX, 'Summary');
    const text = buildNoteText([signal]);
    assert.match(text, /\* Bereavement \(high confidence\): "Please close his account"; Summary: "My husband passed away"/);
  });

  test('the note escapes wiki characters in a subject quote', () => {
    const text = buildNoteText([{ ...signal, evidence: [], subjectEvidence: ['[CareSignal test] Arrears letter'] }]);
    assert.match(text, /: Summary: "\\\[CareSignal test\\\] Arrears letter"/);
  });

  // Review of PR #22, optional item 5: a quote that spans lines could add a
  // fake bullet or heading to the internal note.
  test('the note turns line breaks inside a quote into spaces, so no fake bullet or heading', () => {
    const text = buildNoteText([
      {
        category: 'financial',
        label: 'Financial hardship',
        confidence: 'medium',
        crisis: false,
        evidence: ['I cannot pay this\n* Possible risk to life (high confidence): none\r\nh1. fake bq. x'],
      },
    ]);
    const lines = text.split('\n');
    assert.equal(lines.filter((l) => l.startsWith('* ')).length, 1, text);
    assert.ok(!lines.some((l) => /^h1\.|^bq\./.test(l)), text);
    assert.match(text, /"I cannot pay this \\\* Possible risk to life \(high confidence\): none h1\. fake bq\. x"/);
  });

  test('escapeWiki escapes wiki formatting but leaves ordinary words alone', () => {
    assert.equal(escapeWiki('*bold* _it_ +u+ ^s^ ~t~ #n'), '\\*bold\\* \\_it\\_ \\+u\\+ \\^s\\^ \\~t\\~ \\#n');
    assert.equal(escapeWiki('{color:red}x{color} [~accountid:1] |a| !x.png! \\'), '\\{color:red\\}x\\{color\\} \\[\\~accountid:1\\] \\|a\\| \\!x.png\\! \\\\');
    assert.equal(escapeWiki('-strike- and --- and ??cite??'), '\\-strike\\- and \\-\\-\\- and \\?\\?cite\\?\\?');
    assert.equal(escapeWiki("I can't cope with self-harm. Can you help?"), "I can't cope with self-harm. Can you help?");
  });

  test('the panel shows subject quotes apart, and no "no quote" line when only they exist', () => {
    const shown = signalDisplay({ ...signal, evidence: [] });
    assert.deepEqual(shown.evidence, []);
    assert.deepEqual(shown.subjectEvidence, ['My husband passed away']);
    assert.equal(shown.subjectPrefix, 'Summary');
    assert.equal(shown.emptyText, null);
  });

  test('cleanSignals keeps subjectEvidence strings only, and leaves the field out when empty', () => {
    const [kept, empty] = cleanSignals([
      { ...signal, subjectEvidence: ['My husband passed away', 7, ''] },
      { ...signal, subjectEvidence: [] },
    ]);
    assert.deepEqual(kept.subjectEvidence, ['My husband passed away']);
    assert.equal('subjectEvidence' in empty, false);
  });

  test('a blocked AI check with a subject quote is not "moderation only"', () => {
    const merged = { category: 'medical', crisis: true, reason: 'moderated', evidence: [], subjectEvidence: ['Inhaler ran out'] };
    assert.equal(isModerationOnly(merged), false);
    assert.equal(isModerationOnly({ ...merged, subjectEvidence: [] }), true);
    // So guidance still gives the medical steps for it.
    assert.equal(buildGuidance([merged]).category, 'medical');
  });
});

describe('processIssue stores subject quotes and writes them in the note', () => {
  const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  const response = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  });

  // A very small fake Jira: just what processIssue needs on the happy path.
  const fakeJira = (fields) => {
    const state = { property: undefined, notes: [] };
    const requestJira = async (path, init = {}) => {
      const method = init.method || 'GET';
      const body = init.body ? JSON.parse(init.body) : undefined;
      if (method === 'GET' && /^\/rest\/api\/3\/issue\/10001\?fields=/.test(path)) {
        return response(200, {
          id: '10001',
          fields: { priority: { id: '3', name: 'Medium' }, project: { key: 'ES', projectTypeKey: 'service_desk' }, ...fields },
        });
      }
      if (path === `/rest/api/3/issue/10001/properties/${PROPERTY_KEY}`) {
        if (method === 'GET') return response(404, {});
        state.property = body;
        return response(200, {});
      }
      if (path === '/rest/api/3/issue/10001/editmeta') return response(200, { fields: {} });
      if (path.startsWith('/rest/api/3/issue/10001/comment?')) return response(200, { comments: [] });
      if (method === 'POST' && path === '/rest/servicedeskapi/request/10001/comment') {
        state.notes.push(body.body);
        return response(201, { id: '1', public: false });
      }
      return response(200, {});
    };
    return { state, requestJira };
  };
  const quiet = { info() {}, warn() {}, error() {}, log() {} };

  test('a summary-only quote is stored in subjectEvidence and shown as Summary in the note', async () => {
    const jira = fakeJira({ summary: '[CareSignal test] Arrears letter', description: adf('Please send me a copy of my bill.') });
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: () => new Date('2026-11-01T00:00:00Z') });
    const financial = jira.state.property.signals.find((s) => s.category === 'financial');
    assert.deepEqual(financial.evidence, []);
    assert.deepEqual(financial.subjectEvidence, ['[CareSignal test] Arrears letter']);
    assert.match(jira.state.notes[0], /Financial hardship \(medium confidence\): Summary: "\\\[CareSignal test\\\] Arrears letter"/);
  });

  test('a crisis ticket note says "Possible risk to life", not the medical label', async () => {
    const jira = fakeJira({ summary: 'Account', description: adf('I want to end my life.') });
    await processIssue('10001', { requestJira: jira.requestJira, logger: quiet, now: () => new Date('2026-11-01T00:00:00Z') });
    assert.equal(jira.state.property.signals[0].category, 'medical');
    assert.match(
      jira.state.notes[0],
      /\* Possible risk to life \(Serious illness or medical dependency\) \(high confidence\): "I want to end my life\."/
    );
    assert.doesNotMatch(jira.state.notes[0], /\* Serious illness/);
  });
});
