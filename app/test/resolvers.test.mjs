// Tests for the resolver wiring (src/resolvers/index.js) with a mocked
// @forge/api object and a fake Resolver. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { userRequester, defineResolvers, handler } from '../src/resolvers/index.js';
import { PROPERTY_KEY } from '../src/processing/processIssue.js';

// A mock of the parts of @forge/api we use: asUser() and asApp().
const mockApi = () => {
  const calls = { asUser: 0, asApp: 0, requests: [] };
  const requestJira = async (route, init) => {
    calls.requests.push({ route, init });
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ value: null }), text: async () => '' };
  };
  return {
    calls,
    asUser: () => {
      calls.asUser += 1;
      return { requestJira };
    },
    asApp: () => {
      calls.asApp += 1;
      return { requestJira };
    },
  };
};

// Collects resolver.define calls, like @forge/resolver does.
const fakeResolver = () => {
  const defs = {};
  return { defs, define: (name, fn) => (defs[name] = fn), getDefinitions: () => defs };
};

describe('userRequester', () => {
  test('runs every request as the user, never as the app', async () => {
    const api = mockApi();
    const request = userRequester(api);
    const init = { method: 'GET' };
    const path = `/rest/api/3/issue/10001/properties/${PROPERTY_KEY}`;
    await request(path, init);
    assert.equal(api.calls.asUser, 1);
    assert.equal(api.calls.asApp, 0);
    assert.equal(api.calls.requests.length, 1);
    assert.equal(api.calls.requests[0].init, init);
    // The path is wrapped in a Forge Route that keeps the exact path.
    assert.equal(api.calls.requests[0].route.value, path);
  });
});

describe('defineResolvers', () => {
  test('defines getPanel, decide and check', () => {
    const resolver = fakeResolver();
    defineResolvers(resolver, { requestJira: async () => ({}) });
    assert.deepEqual(Object.keys(resolver.defs).sort(), ['check', 'decide', 'getPanel']);
  });

  test('the defined resolvers run Jira calls through asUser', async () => {
    const api = mockApi();
    const resolver = fakeResolver();
    defineResolvers(resolver, { requestJira: userRequester(api), logger: { error() {} } });
    const result = await resolver.defs.getPanel({
      payload: {},
      context: { accountId: 'a', extension: { issue: { id: '10001' } } },
    });
    assert.equal(result.ok, true);
    assert.equal(api.calls.asUser, 1);
    assert.equal(api.calls.asApp, 0);
  });

  test('exports a Forge handler', () => {
    assert.equal(typeof handler, 'function');
  });
});
