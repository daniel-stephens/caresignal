// Tests for the status at a glance (jira:issueContext): the glanceStatus and
// dynamicStatus helpers in src/frontend/view.js and the dynamicProperties
// handler in src/resolvers/status.js. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { glanceStatus, dynamicStatus, GLANCE_UNAVAILABLE } from '../src/frontend/view.js';
import { createStatusHandler } from '../src/resolvers/status.js';
import { buildView, STATE } from '../src/resolvers/panel.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';

const ISSUE_ID = '10001';
const PROPERTY_PATH = `/rest/api/3/issue/${ISSUE_ID}/properties/${PROPERTY_KEY}`;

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
  return { lines, error: (line) => lines.push(line), info: () => {} };
};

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

  test('the entry point in src/index.js exports the handler', async () => {
    const entry = await import('../src/resolvers/index.js');
    assert.equal(typeof entry.statusHandler, 'function');
  });

  test('reads the property and returns the lozenge', async () => {
    const calls = [];
    const handler = createStatusHandler({
      requestJira: async (path, init) => {
        calls.push({ path, init });
        return response(200, { value: property({ crisis: 'true', signals: [signal('x', { crisis: true })] }) });
      },
      logger: silentLogger(),
    });
    const result = await handler(payload());
    assert.deepEqual(result, { status: { type: 'lozenge', value: { label: 'Crisis', type: 'removed' } } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, PROPERTY_PATH);
    assert.equal(calls[0].init.method, 'GET');
  });

  test('no property yet means "Not checked"', async () => {
    const handler = createStatusHandler({ requestJira: async () => response(404, {}), logger: silentLogger() });
    assert.equal((await handler(payload())).status.value.label, 'Not checked');
  });

  test('a non service desk project makes no Jira call', async () => {
    let called = false;
    const handler = createStatusHandler({
      requestJira: async () => {
        called = true;
        return response(200, { value: property() });
      },
      logger: silentLogger(),
    });
    assert.equal((await handler(payload('software'))).status.value.label, 'Not a service desk ticket');
    assert.equal(called, false);
  });

  test('a missing issue or a Jira error never throws, and logs only the status', async () => {
    const logger = silentLogger();
    const handler = createStatusHandler({ requestJira: async () => response(503, {}), logger });
    assert.deepEqual(await handler(payload()), dynamicStatus(GLANCE_UNAVAILABLE));
    assert.deepEqual(logger.lines, ['CareSignal status: reading the status failed: HTTP 503']);

    const thrower = createStatusHandler({
      requestJira: async () => {
        throw new Error('network down');
      },
      logger: silentLogger(),
    });
    assert.equal((await thrower(payload())).status.value.label, 'Status unavailable');
    assert.equal((await thrower({})).status.value.label, 'Status unavailable');
    assert.equal((await thrower(undefined)).status.value.label, 'Status unavailable');
  });
});

describe('manifest', () => {
  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');

  test('the status module is an issue context, JSM only, not in the portal', () => {
    const block = manifest.split('jira:issueContext:')[1].split('\n  # ')[0];
    assert.match(block, /key: caresignal-status/);
    assert.match(block, /dynamicProperties:\s+function: status-glance/);
    assert.match(block, /displayConditions:\s+projectType: service_desk/);
    assert.doesNotMatch(block, /unlicensedAccess/);
    assert.match(manifest, /key: status-glance\s+handler: index\.statusHandler/);
  });
});
