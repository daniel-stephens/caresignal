// Tests for the status at a glance (jira:issueContext): the helpers in
// src/shared/status.js and the dynamicProperties handler in
// src/resolvers/status.js. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

import {
  glanceStatus,
  headerStatus,
  dynamicStatus,
  crisisBanner,
  GLANCE_UNAVAILABLE,
  GLANCE_OPEN_TO_CHECK,
} from '../src/shared/status.js';
import * as viewModule from '../src/frontend/view.js';
import { createStatusHandler } from '../src/resolvers/status.js';
import { buildView, STATE, NEW_TICKET_WINDOW_MS } from '../src/resolvers/panel.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';

const ISSUE_ID = '10001';
const PROPERTY_PATH = `/rest/api/3/issue/${ISSUE_ID}/properties/${PROPERTY_KEY}`;
const ISSUE_INFO_PATH = `/rest/api/3/issue/${ISSUE_ID}?fields=project,created`;
const NOW = new Date('2026-10-31T12:00:00.000Z');

// The second argument Forge passes to the function. On the dev site it was
// { principal: { accountId }, installContext, installation, workspaceId }.
const USER_CONTEXT = { principal: { accountId: 'agent-1' }, installContext: 'ari:cloud:jira::site/1' };

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => '',
});

const signal = (category, extra = {}) => ({
  category,
  label: category,
  confidence: 'high',
  evidence: ['some words'],
  ...extra,
});

const property = (extra = {}) => ({
  version: 3,
  flagged: 'true',
  escalated: 'true',
  crisis: 'false',
  signals: [signal('medical'), signal('financial')],
  status: 'pending',
  detectedAt: '2026-10-31T09:00:00.000Z',
  ...extra,
});

const payload = (projectType = 'service_desk') => ({
  cloudId: 'cloud-1',
  extension: {
    type: 'jira:issueContext',
    issue: { id: ISSUE_ID, key: 'SUP-1' },
    project: { id: '1', key: 'SUP', type: projectType },
  },
});

const silentLogger = () => {
  const lines = [];
  return { lines, error: (line) => lines.push(line), warn: (line) => lines.push(line), info: () => {} };
};

// A fake Jira that answers by path and records every call. Unknown paths
// answer 404, like Jira does for an issue the user cannot see.
const fakeJira = (routes) => {
  const calls = [];
  const requestJira = async (path, init) => {
    calls.push({ path, init });
    const answer = routes[path];
    if (answer instanceof Error) throw answer;
    return answer || response(404, {});
  };
  return { calls, requestJira };
};

const handlerFor = (routes, logger = silentLogger()) => {
  const jira = fakeJira(routes);
  return { ...jira, logger, handler: createStatusHandler({ requestJira: jira.requestJira, now: () => NOW, logger }) };
};

const crisisProperty = () => property({ crisis: 'true', signals: [signal('self-harm', { crisis: true })] });
const CRISIS = { status: { type: 'lozenge', value: { label: 'Crisis', type: 'removed' } } };
const OPEN_TO_CHECK = dynamicStatus(GLANCE_OPEN_TO_CHECK);
const UNAVAILABLE = dynamicStatus(GLANCE_UNAVAILABLE);

// What Forge throws when the user has not allowed access yet.
const consentError = () => Object.assign(new Error('Authentication Required'), { name: 'NEEDS_AUTHENTICATION_ERR' });

describe('glanceStatus', () => {
  test('crisis is red and says "CareSignal: Crisis"', () => {
    const view = buildView(property({ crisis: 'true', signals: [signal('self-harm', { crisis: true })] }));
    const status = glanceStatus(view);
    assert.equal(status.text, 'CareSignal: Crisis');
    assert.equal(status.label, 'Crisis');
    assert.equal(status.appearance, 'removed');
    assert.equal(status.crisis, true);
    assert.equal(status.hasSignals, true);
  });

  test('a confirmed crisis stays red', () => {
    const view = buildView(property({ crisis: 'true', status: 'confirmed', signals: [signal('x', { crisis: true })] }));
    assert.equal(glanceStatus(view).label, 'Crisis · Confirmed');
    assert.equal(glanceStatus(view).appearance, 'removed');
  });

  test('a dismissed crisis is shown as dismissed signals, not red', () => {
    const view = buildView(property({ crisis: 'true', status: 'dismissed', signals: [signal('x', { crisis: true })] }));
    const status = glanceStatus(view);
    assert.equal(status.text, 'CareSignal: 1 signal · Dismissed');
    assert.equal(status.crisis, false);
    assert.notEqual(status.appearance, 'removed');
  });

  test('signals show the count and the review status', () => {
    assert.equal(glanceStatus(buildView(property())).text, 'CareSignal: 2 signals · Pending review');
    assert.equal(glanceStatus(buildView(property())).appearance, 'inprogress');
    const confirmed = glanceStatus(buildView(property({ status: 'confirmed' })));
    assert.equal(confirmed.text, 'CareSignal: 2 signals · Confirmed');
    assert.equal(confirmed.appearance, 'success');
    assert.equal(glanceStatus(buildView(property({ signals: [signal('medical')] }))).label, '1 signal · Pending review');
  });

  test('red is only ever used for a crisis', () => {
    for (const status of ['pending', 'confirmed', 'dismissed']) {
      assert.notEqual(glanceStatus(buildView(property({ status }))).appearance, 'removed');
    }
  });

  test('clean and unchecked tickets get a neutral grey label', () => {
    const clear = glanceStatus(buildView(property({ signals: [], flagged: 'false', status: 'clear' })));
    assert.deepEqual([clear.label, clear.appearance, clear.hasSignals], ['No signals', 'default', false]);
    assert.equal(glanceStatus(buildView(null)).label, 'Not checked');
    assert.equal(glanceStatus(buildView(null, { state: STATE.CHECKING })).label, 'Checking');
    assert.equal(glanceStatus(undefined).appearance, 'default');
  });

  test('headerStatus shows no lozenge for clean, unchecked and non service desk tickets', () => {
    assert.deepEqual(headerStatus(buildView(property({ signals: [], flagged: 'false', status: 'clear' }))), {});
    assert.deepEqual(headerStatus(buildView(null)), {});
    assert.deepEqual(headerStatus(buildView(null, { state: STATE.NOT_SERVICE_DESK })), {});
    assert.deepEqual(headerStatus(undefined), {});
  });

  test('headerStatus shows a lozenge for crisis, signals and brand-new tickets', () => {
    assert.deepEqual(headerStatus(buildView(crisisProperty())), CRISIS);
    assert.equal(headerStatus(buildView(property())).status.value.label, '2 signals · Pending review');
    assert.equal(headerStatus(buildView(null, { state: STATE.CHECKING })).status.value.label, 'Checking');
  });

  test('"could not check" is yellow, never grey and never red', () => {
    assert.equal(GLANCE_OPEN_TO_CHECK.appearance, 'moved');
    assert.equal(GLANCE_UNAVAILABLE.appearance, 'default');
  });

  test('view.js re-exports the shared helpers, so both sides use the same code', () => {
    assert.equal(viewModule.glanceStatus, glanceStatus);
    assert.equal(viewModule.headerStatus, headerStatus);
    assert.equal(viewModule.GLANCE_UNAVAILABLE, GLANCE_UNAVAILABLE);
  });

  test('a crisis from a blocked AI check only says "AI check blocked", still red', () => {
    const moderated = { category: 'medical', label: 'Medical', confidence: 'high', crisis: true, evidence: [], reason: 'moderated' };
    const view = buildView(property({ crisis: 'true', signals: [moderated] }));
    assert.equal(view.crisisReason, 'moderated');
    const status = glanceStatus(view);
    assert.equal(status.label, 'AI check blocked');
    assert.equal(status.appearance, 'removed');
    assert.equal(status.crisis, true);
    assert.equal(status.moderated, true);
    assert.equal(glanceStatus(buildView(property({ crisis: 'true', status: 'confirmed', signals: [moderated] }))).label, 'AI check blocked · Confirmed');
    assert.equal(headerStatus(view).status.value.label, 'AI check blocked');
    const banner = crisisBanner(view);
    assert.deepEqual(banner, { title: 'AI check blocked', text: 'The AI check was blocked. Please read the ticket carefully.', moderated: true });
    // A real crisis next to it is still "Crisis".
    const both = buildView(property({ crisis: 'true', signals: [moderated, signal('financial', { crisis: true })] }));
    assert.equal(both.crisisReason, null);
    assert.equal(glanceStatus(both).label, 'Crisis');
    assert.equal(crisisBanner(both).title, 'Possible risk to life (financial)');
    assert.equal(glanceStatus(buildView(crisisProperty())).moderated, false);
  });

  test('dynamicStatus has the shape Jira expects', () => {
    assert.deepEqual(dynamicStatus(glanceStatus(buildView(property()))), {
      status: { type: 'lozenge', value: { label: '2 signals · Pending review', type: 'inprogress' } },
    });
  });
});

describe('createStatusHandler', () => {
  test('needs a requester', () => {
    assert.throws(() => createStatusHandler({}), TypeError);
  });

  test('src/resolvers/index.js exports the handler, and src/index.js re-exports it', async () => {
    const entry = await import('../src/resolvers/index.js');
    assert.equal(typeof entry.statusHandler, 'function');
    // src/index.js uses extensionless imports (for the Forge bundler), so
    // plain Node cannot load it. Check its export line instead.
    const index = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    assert.match(index, /export \{[^}]*\bstatusHandler\b[^}]*\} from '\.\/resolvers'/);
  });

  test('the handler in src/resolvers/index.js reads as the user, never as the app', () => {
    const source = readFileSync(new URL('../src/resolvers/index.js', import.meta.url), 'utf8');
    assert.match(source, /statusHandler = createStatusHandler\(\{ requestJira: userRequester\(\) \}\)/);
    const status = readFileSync(new URL('../src/resolvers/status.js', import.meta.url), 'utf8');
    assert.doesNotMatch(status, /asApp\(|appRequester|from '@forge\/api'/);
  });

  test('user can see the issue: reads the property and returns the red lozenge', async () => {
    const { handler, calls } = handlerFor({ [PROPERTY_PATH]: response(200, { value: crisisProperty() }) });
    assert.deepEqual(await handler(payload(), USER_CONTEXT), CRISIS);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, PROPERTY_PATH);
    assert.equal(calls[0].init.method, 'GET');
  });

  test('user cannot see the issue (404 as the user): neutral label, nothing leaked', async () => {
    // Jira answers 404 for both the property and the issue.
    const { handler, calls, logger } = handlerFor({});
    assert.deepEqual(await handler(payload(), USER_CONTEXT), UNAVAILABLE);
    assert.deepEqual(
      calls.map((c) => c.path),
      [PROPERTY_PATH, ISSUE_INFO_PATH]
    );
    assert.deepEqual(logger.lines, ['CareSignal status: reading the status failed: HTTP 404']);
  });

  test('401 and 403 as the user also give the neutral label', async () => {
    for (const status of [401, 403]) {
      const { handler } = handlerFor({ [PROPERTY_PATH]: response(status, {}) });
      assert.deepEqual(await handler(payload(), USER_CONTEXT), UNAVAILABLE);
    }
  });

  test('no signed-in user: no Jira call at all, and "Open to check"', async () => {
    for (const context of [undefined, {}, { principal: {} }, { principal: { accountId: '' } }]) {
      const { handler, calls } = handlerFor({ [PROPERTY_PATH]: response(200, { value: crisisProperty() }) });
      assert.deepEqual(await handler(payload(), context), OPEN_TO_CHECK);
      assert.equal(calls.length, 0);
    }
  });

  test('user has not allowed access yet: "Open to check", and no app fallback', async () => {
    const { handler, calls, logger } = handlerFor({ [PROPERTY_PATH]: consentError() });
    assert.deepEqual(await handler(payload(), USER_CONTEXT), OPEN_TO_CHECK);
    assert.equal(calls.length, 1);
    assert.deepEqual(logger.lines, ['CareSignal status: the user has not allowed access yet']);
  });

  test('issue missing from payload.extension: uses payload.context.extension', async () => {
    const { handler, calls } = handlerFor({ [PROPERTY_PATH]: response(200, { value: crisisProperty() }) });
    const collapsed = {
      extension: { type: 'jira:issueContext' },
      context: { extension: payload().extension },
    };
    assert.deepEqual(await handler(collapsed, USER_CONTEXT), CRISIS);
    assert.equal(calls[0].path, PROPERTY_PATH);
  });

  test('issue missing everywhere: "Open to check" (never grey), and logged', async () => {
    const { handler, calls, logger } = handlerFor({});
    assert.deepEqual(await handler({ extension: { type: 'jira:issueContext' } }, USER_CONTEXT), OPEN_TO_CHECK);
    assert.deepEqual(await handler({}, USER_CONTEXT), OPEN_TO_CHECK);
    assert.deepEqual(await handler(undefined, USER_CONTEXT), OPEN_TO_CHECK);
    assert.equal(calls.length, 0);
    assert.equal(logger.lines[0], 'CareSignal status: no issue in the request');
  });

  test('Jira busy or a network error: "Open to check", logs only the status', async () => {
    const { handler, logger } = handlerFor({ [PROPERTY_PATH]: response(503, {}) });
    assert.deepEqual(await handler(payload(), USER_CONTEXT), OPEN_TO_CHECK);
    assert.deepEqual(logger.lines, ['CareSignal status: reading the status failed: HTTP 503']);

    const thrower = handlerFor({ [PROPERTY_PATH]: new Error('network down') });
    assert.deepEqual(await thrower.handler(payload(), USER_CONTEXT), OPEN_TO_CHECK);
  });

  test('no property on a brand-new ticket: "Checking", the same as the panel content', async () => {
    const created = new Date(NOW.getTime() - 30 * 1000).toISOString();
    const { handler, calls } = handlerFor({
      [ISSUE_INFO_PATH]: response(200, { fields: { project: { projectTypeKey: 'service_desk' }, created } }),
    });
    assert.deepEqual(await handler(payload(), USER_CONTEXT), {
      status: { type: 'lozenge', value: { label: 'Checking', type: 'default' } },
    });
    assert.deepEqual(
      calls.map((c) => c.path),
      [PROPERTY_PATH, ISSUE_INFO_PATH]
    );
  });

  test('no property on an older ticket: no lozenge', async () => {
    const created = new Date(NOW.getTime() - NEW_TICKET_WINDOW_MS - 1000).toISOString();
    const { handler } = handlerFor({
      [ISSUE_INFO_PATH]: response(200, { fields: { project: { projectTypeKey: 'service_desk' }, created } }),
    });
    assert.deepEqual(await handler(payload(), USER_CONTEXT), {});
  });

  test('a clean ticket: no lozenge', async () => {
    const { handler } = handlerFor({
      [PROPERTY_PATH]: response(200, { value: property({ signals: [], flagged: 'false', status: 'clear' }) }),
    });
    assert.deepEqual(await handler(payload(), USER_CONTEXT), {});
  });

  test('a non service desk project makes no Jira call and shows no lozenge', async () => {
    const { handler, calls } = handlerFor({ [PROPERTY_PATH]: response(200, { value: property() }) });
    assert.deepEqual(await handler(payload('software'), USER_CONTEXT), {});
    assert.equal(calls.length, 0);
  });
});

describe('manifest', () => {
  const manifest = yaml.load(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));

  test('the status module is an issue context, JSM only, not in the portal', () => {
    const modules = manifest.modules['jira:issueContext'];
    assert.equal(modules.length, 1);
    const [status] = modules;
    assert.equal(status.key, 'caresignal-status');
    assert.equal(status.render, 'native');
    assert.deepEqual(status.dynamicProperties, { function: 'status-glance' });
    assert.deepEqual(status.displayConditions, { projectType: 'service_desk' });
    assert.equal(status.unlicensedAccess, undefined);
    const fn = manifest.modules.function.find((f) => f.key === 'status-glance');
    assert.equal(fn.handler, 'index.statusHandler');
  });
});
