// The CareSignal Insights MCP tools (issue #47).
//
// The same figures as the Rovo agent (issues #42 and #54), exposed through
// the `rovo:mcp` module so a team lead can ask from any MCP client: Claude, a
// Rovo Studio agent, or another client connected to the app's Atlassian MCP
// endpoint. See the `rovo:mcp` module in manifest.yml and "MCP tools" in
// README.md.
//
//   caresignal_overview         = get-overview
//   caresignal_category_stats   = get-category-stats
//   caresignal_review_backlog   = get-review-backlog
//   caresignal_response_times   = get-response-times (issue #54)
//
// Each tool is a thin wrapper over ./insights.js: no JQL, no checks and no
// wording of its own, so a tool and the Rovo action give the same answer for
// the same input, and the data rules are the same:
//   - it runs as the person calling the tool (`asUser()`, see ./index.js),
//     so Jira only counts tickets they can browse;
//   - only counts, ticket keys and durations, never ticket text;
//   - a failed figure is "couldn't get this figure", never 0;
//   - every answer has a `scope` saying which project and period it covers.
//
// There are two differences. A Rovo action returns an object to Rovo; an MCP
// tool result reaches the client as text, so a tool returns the same object
// as JSON text, which any client model can read. And a refused period gets
// its own message (MCP_ERROR_TEXT below): the Rovo message suggests phrases
// such as "this month", but a tool's `period` input is an integer, so a
// client model is told to send a number instead.

import { createInsightsActions } from './insights.js';
import { PERIODS } from '../resolvers/dashboard.js';

const PERIOD_CHOICES = PERIODS.join(', ').replace(/, (\d+)$/, ' or $1');

// Messages that differ from the Rovo action's ERROR_TEXT (./insights.js).
export const MCP_ERROR_TEXT = {
  'bad-period': `CareSignal counts tickets created in the last ${PERIOD_CHOICES} days. Call the tool again with period set to ${PERIOD_CHOICES} as a number, or leave it out for 30.`,
};

// The Rovo answer, with an MCP message where the tools have their own.
const forMcp = (answer) =>
  answer && answer.ok === false && Object.hasOwn(MCP_ERROR_TEXT, answer.error)
    ? { ...answer, message: MCP_ERROR_TEXT[answer.error] }
    : answer;

// Tool names, as MCP clients see them. They are the `action` keys listed in
// the `rovo:mcp` module, and each maps to the insight it wraps.
export const MCP_TOOLS = {
  caresignal_overview: 'getOverview',
  caresignal_category_stats: 'getCategoryStats',
  caresignal_review_backlog: 'getReviewBacklog',
  caresignal_response_times: 'getResponseTimes',
};

/**
 * Build the tool handlers. Each takes the tool payload (the inputs
 * the client filled in; checked in ./insights.js, never trusted) and
 * resolves to JSON text: { ok: true, scope, figures, notes } or
 * { ok: false, error, message }. Errors are thrown as for the Rovo actions,
 * including the consent error. Atlassian's docs say only that asUser() can
 * fail when a tool is called remotely and the person has no consent entry
 * for the app in their Atlassian account's Connected apps; they don't say
 * what an MCP client then shows. See "MCP tools" in README.md.
 *
 * @param {object} deps  As for createInsightsActions; `requestJira` runs as
 *   the USER.
 */
export const createMcpTools = (deps = {}) => {
  const actions = createInsightsActions({ source: 'MCP', ...deps });
  return Object.fromEntries(
    Object.entries(MCP_TOOLS).map(([tool, insight]) => [
      tool,
      async (payload) => JSON.stringify(forMcp(await actions[insight](payload))),
    ])
  );
};
