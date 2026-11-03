// Tests for the resolver wiring (src/resolvers/index.js) with a mocked
// @forge/api object and a fake Resolver. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { NeedsAuthenticationError } from '@forge/api';
import { userRequester, appRequester, defineResolvers, handler } from '../src/resolvers/index.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';

const ISSUE_ID = '10001';
// KVS with nothing stored: the settings are the defaults. (Without it the
// real @forge/kvs fails outside Forge, and a failed read now turns the
// customer history off; PR #43 review, item 4.)
const EMPTY_KVS = { get: async () => undefined };
const PROPERTY_PATH = `/rest/api/3/issue/${ISSUE_ID}/properties/${PROPERTY_KEY}`;

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => '',
});

/**
 * A mock of the parts of @forge/api we use: asUser() and asApp(). `answer`
 * picks the response for each (who, path, init); by default every call gets
 * 200 with `{ value: null }`.
 */
const mockApi = (answer = () => response(200, { value: null })) => {
  const calls = { asUser: 0, asApp: 0, requests: [] };
  const requester = (who) => async (route, init) => {
    calls.requests.push({ who, route, init });
    return answer(who, route.value, init || {});
  };
  return {
    calls,
    asUser: () => {
      calls.asUser += 1;
      return { requestJira: requester('user') };
    },
    asApp: () => {
      calls.asApp += 1;
      return { requestJira: requester('app') };
    },
  };
};

// Collects resolver.define calls, like @forge/resolver does.
const fakeResolver = () => {
  const defs = {};
  return { defs, define: (name, fn) => (defs[name] = fn), getDefinitions: () => defs };
};

const request = () => ({ payload: {}, context: { accountId: 'a', extension: { issue: { id: ISSUE_ID } } } });

describe('userRequester and appRequester', () => {
  test('userRequester runs every request as the user, never as the app', async () => {
    const api = mockApi();
    const send = userRequester(api);
    const init = { method: 'GET' };
    await send(PROPERTY_PATH, init);
    assert.equal(api.calls.asUser, 1);
    assert.equal(api.calls.asApp, 0);
    assert.equal(api.calls.requests.length, 1);
    assert.equal(api.calls.requests[0].init, init);
    // The path is wrapped in a Forge Route that keeps the exact path.
    assert.equal(api.calls.requests[0].route.value, PROPERTY_PATH);
  });

  test('appRequester runs every request as the app', async () => {
    const api = mockApi();
    await appRequester(api)(PROPERTY_PATH, { method: 'GET' });
    assert.equal(api.calls.asApp, 1);
    assert.equal(api.calls.asUser, 0);
    assert.equal(api.calls.requests[0].route.value, PROPERTY_PATH);
  });
});

describe('defineResolvers', () => {
  test('defines getPanel, decide, markSupport, check, getHistory, getDashboard, getDashboardMedian, getReport, getReportBaseline, saveReport, listReports, getSavedReport, getCustomerPreferences, getSettings, saveSettings, sendReply and the Get started resolvers', () => {
    const resolver = fakeResolver();
    defineResolvers(resolver, { requestJira: async () => ({}), appRequestJira: async () => ({}) });
    assert.deepEqual(Object.keys(resolver.defs).sort(), [
      'check',
      'decide',
      'getBackfill',
      'getCustomerPreferences',
      'getDashboard',
      'getDashboardMedian',
      'getGetStarted',
      'getHistory',
      'getPanel',
      'getReport',
      'getReportBaseline',
      'getSavedReport',
      'getSettings',
      'listReports',
      'markSupport',
      'previewBackfill',
      'resumeBackfill',
      'saveReport',
      'saveSettings',
      'sendReply',
      'startBackfill',
      'stopBackfill',
    ]);
  });

  test('getHistory runs its Jira calls through asUser only', async () => {
    const api = mockApi((who, path) => {
      if (path.endsWith('?fields=reporter')) {
        return response(200, { id: ISSUE_ID, fields: { reporter: { accountId: '712020:abc', accountType: 'customer' } } });
      }
      if (path === '/rest/api/3/search/jql') return response(200, { issues: [], isLast: true });
      return response(404, null);
    });
    const resolver = fakeResolver();
    defineResolvers(resolver, { requestJira: userRequester(api), appRequestJira: appRequester(api), kvs: EMPTY_KVS, logger: { error() {} } });
    const result = await resolver.defs.getHistory(request());
    assert.equal(result.ok, true);
    assert.deepEqual(result.history.items, []);
    assert.deepEqual(
      api.calls.requests.map((r) => [r.who, r.init.method]),
      [
        ['user', 'GET'],
        ['user', 'POST'],
      ]
    );
    assert.equal(api.calls.asApp, 0);
  });

  test('getDashboard runs its Jira calls through asUser only (issue #33)', async () => {
    const api = mockApi((who, path) => {
      if (path === '/rest/api/3/search/approximate-count') return response(200, { count: 2 });
      if (path === '/rest/api/3/search/jql') return response(200, { issues: [], isLast: true });
      return response(404, null);
    });
    const resolver = fakeResolver();
    defineResolvers(resolver, { requestJira: userRequester(api), appRequestJira: appRequester(api), kvs: EMPTY_KVS, logger: { error() {} } });
    const result = await resolver.defs.getDashboard({ payload: { days: 7 }, context: {} });
    assert.equal(result.ok, true);
    assert.equal(result.overview.flagged, 2);
    const median = await resolver.defs.getDashboardMedian({ payload: { days: 7 }, context: {} });
    assert.equal(median.ok, true);
    assert.deepEqual(median.decision, { medianMs: null, sample: 0, capped: false });
    assert.ok(api.calls.requests.length > 0);
    assert.ok(api.calls.requests.some((r) => r.route.value === '/rest/api/3/search/jql' && Array.isArray(JSON.parse(r.init.body).properties)));
    assert.ok(api.calls.requests.every((r) => r.who === 'user' && r.init.method === 'POST'));
    assert.equal(api.calls.asApp, 0);
  });

  test('getPanel runs its Jira calls through asUser only', async () => {
    const api = mockApi();
    const resolver = fakeResolver();
    defineResolvers(resolver, { requestJira: userRequester(api), appRequestJira: appRequester(api), kvs: EMPTY_KVS, logger: { error() {} } });
    const result = await resolver.defs.getPanel(request());
    assert.equal(result.ok, true);
    // The property read, then the issue read (no property yet).
    assert.equal(api.calls.asUser, 2);
    assert.equal(api.calls.asApp, 0);
  });

  test('check uses asUser for the permission checks and asApp for processing', async () => {
    const api = mockApi((who, path) => {
      if (path === PROPERTY_PATH) return response(404, null);
      if (path.startsWith('/rest/api/3/mypermissions')) {
        return response(200, { permissions: { EDIT_ISSUES: { havePermission: true } } });
      }
      if (path.endsWith('?fields=project,created')) {
        return response(200, { fields: { project: { projectTypeKey: 'service_desk' }, created: '2026-01-01T00:00:00.000Z' } });
      }
      return response(404, null);
    });
    const processed = [];
    const resolver = fakeResolver();
    defineResolvers(resolver, {
      requestJira: userRequester(api),
      appRequestJira: appRequester(api),
      processIssue: async (issueId, options) => {
        // processIssue's own calls must go out as the app.
        await options.requestJira(`/rest/api/3/issue/${issueId}?fields=summary`, { method: 'GET' });
        processed.push(issueId);
        return { outcome: 'skipped', reason: 'not-service-desk', errors: [] };
      },
      logger: { error() {} },
    });
    const result = await resolver.defs.check(request());
    assert.equal(result.ok, true);
    assert.deepEqual(processed, [ISSUE_ID]);
    const order = api.calls.requests.map((r) => r.who);
    assert.deepEqual(order, ['user', 'user', 'user', 'app', 'app']);
  });

  test('a real Forge NeedsAuthenticationError leaves the resolver', async () => {
    const api = {
      asUser: () => ({
        requestJira: async () => {
          throw new NeedsAuthenticationError('Authentication Required', 'atlassian-token-service-key');
        },
      }),
      asApp: () => ({ requestJira: async () => response(200, null) }),
    };
    const resolver = fakeResolver();
    defineResolvers(resolver, { requestJira: userRequester(api), appRequestJira: appRequester(api), kvs: EMPTY_KVS, logger: { error() {} } });
    for (const name of ['getPanel', 'decide', 'check', 'getHistory']) {
      const req = request();
      if (name === 'decide') req.payload = { decision: 'confirm', revision: 'x' };
      await assert.rejects(resolver.defs[name](req), (error) => error instanceof NeedsAuthenticationError, name);
    }
  });

  test('exports a Forge handler', () => {
    assert.equal(typeof handler, 'function');
  });
});
