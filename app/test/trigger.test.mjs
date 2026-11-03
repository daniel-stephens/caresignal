// Tests for the issue-created trigger adapter (src/trigger.js), with
// processIssue replaced by a stub. Run with `npm test`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { InvocationErrorCode } from '@forge/events';

import { createHandler, retryLater, MAX_RETRY_AFTER, llmEnabled } from '../src/trigger.js';
import { DEFAULT_RETRY_AFTER } from '../src/processing/processIssue.js';

const quietLogger = () => {
  const lines = [];
  const push = (m) => lines.push(m);
  return { lines, log: push, info: push, warn: push, error: push };
};

const httpError = (status, retryAfter) => Object.assign(new Error(`HTTP ${status}`), { status, retryAfter });

const storedResult = (errors = []) => ({
  outcome: 'stored',
  property: { flagged: 'true', escalated: 'true', outcome: 'priority', categories: ['abuse'], signals: [{ category: 'abuse', evidence: ['he hits me'] }] },
  errors,
});

// Build a handler around a stub processIssue that records its calls.
const setup = (impl) => {
  const calls = [];
  const logger = quietLogger();
  const requestJira = async () => ({});
  const handler = createHandler({
    processIssue: async (issueId, options) => {
      calls.push({ issueId, options });
      return impl();
    },
    requestJira,
    logger,
  });
  return { handler, calls, logger, requestJira };
};

const retryAfterOf = (value) => value.retryOptions.retryAfter;

// `new InvocationError(...)` returns a plain object ({ _retry: true,
// retryOptions }) from its constructor, so `instanceof` does not work. This
// is the shape Forge reads from the handler's return value.
const isRetry = (value) => Boolean(value && value._retry === true && value.retryOptions);

describe('trigger handler', () => {
  test('passes event.issue.id and the injected requester to processIssue', async () => {
    const { handler, calls, requestJira } = setup(() => storedResult());
    const value = await handler({ eventType: 'avi:jira:created:issue', issue: { id: '10001', key: 'ES-1' } });
    assert.equal(value, undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].issueId, '10001');
    assert.equal(calls[0].options.requestJira, requestJira);
  });

  test('ignores an event with no issue id', async () => {
    const { handler, calls } = setup(() => storedResult());
    assert.equal(await handler({}), undefined);
    assert.equal(await handler(undefined), undefined);
    assert.equal(calls.length, 0);
  });

  test('logs only flags and counts, never categories or evidence', async () => {
    const { handler, logger } = setup(() => storedResult([{ action: 'comment', transient: false }]));
    await handler({ issue: { id: '10001' } });
    const all = logger.lines.join('\n');
    assert.match(all, /issue 10001 stored flagged=true escalated=true signals=1 outcome=priority errors=1/);
    assert.doesNotMatch(all, /abuse|hits me/);
  });

  for (const status of [429, 500, 503]) {
    test(`returns an InvocationError retry when processIssue throws HTTP ${status}`, async () => {
      const { handler } = setup(() => {
        throw httpError(status, 42);
      });
      const value = await handler({ issue: { id: '10001' } });
      assert.ok(isRetry(value), 'returns a retry request');
      assert.equal(value.retryOptions.retryReason, InvocationErrorCode.FUNCTION_RETRY_REQUEST);
      assert.equal(retryAfterOf(value), 42, 'honours Retry-After');
    });
  }

  for (const status of [400, 403, 404, undefined]) {
    test(`does not retry on ${status ? `HTTP ${status}` : 'a non-HTTP error'}`, async () => {
      const { handler, logger } = setup(() => {
        throw httpError(status);
      });
      assert.equal(await handler({ issue: { id: '10001' } }), undefined);
      assert.ok(logger.lines.some((l) => /failed to process issue 10001/.test(l)));
    });
  }

  test('retries when the property is stored but an action hit a transient error', async () => {
    const { handler } = setup(() => storedResult([{ action: 'priority', transient: true, retryAfter: 9 }]));
    const value = await handler({ issue: { id: '10001' } });
    assert.ok(isRetry(value), 'returns a retry request');
    assert.equal(retryAfterOf(value), 9);
  });

  test('does not retry for a skipped ticket', async () => {
    const { handler } = setup(() => ({ outcome: 'skipped', reason: 'not-service-desk', errors: [] }));
    assert.equal(await handler({ issue: { id: '10001' } }), undefined);
  });

  test('includes the retry count from retryContext in logs', async () => {
    const { handler, logger } = setup(() => storedResult());
    await handler({ issue: { id: '10001' }, retryContext: { retryCount: 2, retryReason: 'FUNCTION_RETRY_REQUEST' } });
    assert.ok(logger.lines.some((l) => / retry=2/.test(l)));
  });
});

describe('retryLater', () => {
  test('uses the default wait when Retry-After is missing, and clamps to 1..900 seconds', () => {
    assert.equal(retryAfterOf(retryLater(undefined)), DEFAULT_RETRY_AFTER);
    assert.equal(retryAfterOf(retryLater(5000)), MAX_RETRY_AFTER);
    assert.equal(retryAfterOf(retryLater(0.2)), 1);
    assert.equal(retryAfterOf(retryLater(120)), 120);
  });
});

describe('LLM flag', () => {
  test('the LLM is on unless CARESIGNAL_LLM turns it off', () => {
    assert.equal(llmEnabled({}), true);
    assert.equal(llmEnabled({ CARESIGNAL_LLM: 'on' }), true);
    for (const off of ['off', 'OFF', 'false', '0', 'no', ' off ']) assert.equal(llmEnabled({ CARESIGNAL_LLM: off }), false, off);
  });

  test('the flag is passed to processIssue', async () => {
    const calls = [];
    const handler = createHandler({ processIssue: async (id, options) => { calls.push(options); return { outcome: 'skipped', errors: [] }; }, requestJira: async () => ({}), logger: quietLogger(), llm: false });
    await handler({ issue: { id: '1' } });
    assert.equal(calls[0].llm, false);
  });
});
