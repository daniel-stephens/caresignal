// The CareSignal Insights MCP tools (issue #47).
//
// The same three figures as the Rovo agent (issue #42), exposed through the
// `rovo:mcp` module so a team lead can ask from any MCP client: Claude, a
// Rovo Studio agent, or another client connected to the app's Atlassian MCP
// endpoint. See the `rovo:mcp` module in manifest.yml and "MCP tools" in
// README.md.
//
//   caresignal_overview         = get-overview
//   caresignal_category_stats   = get-category-stats
//   caresignal_review_backlog   = get-review-backlog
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
// The only difference is the form of the answer. A Rovo action returns an
// object to Rovo; an MCP tool result reaches the client as text, so a tool
// returns the same object as JSON text, which any client model can read.

import { createInsightsActions } from './insights.js';

// Tool names, as MCP clients see them. They are the `action` keys listed in
// the `rovo:mcp` module, and each maps to the insight it wraps.
export const MCP_TOOLS = {
  caresignal_overview: 'getOverview',
  caresignal_category_stats: 'getCategoryStats',
  caresignal_review_backlog: 'getReviewBacklog',
};

/**
 * Build the three tool handlers. Each takes the tool payload (the inputs
 * the client filled in; checked in ./insights.js, never trusted) and
 * resolves to JSON text: { ok: true, scope, figures, notes } or
 * { ok: false, error, message }. The consent error is still thrown, so
 * Forge can ask the person for access.
 *
 * @param {object} deps  As for createInsightsActions; `requestJira` runs as
 *   the USER.
 */
export const createMcpTools = (deps = {}) => {
  const actions = createInsightsActions({ source: 'MCP', ...deps });
  return Object.fromEntries(
    Object.entries(MCP_TOOLS).map(([tool, insight]) => [
      tool,
      async (payload) => JSON.stringify(await actions[insight](payload)),
    ])
  );
};
