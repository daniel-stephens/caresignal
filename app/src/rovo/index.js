// Forge function handlers for the CareSignal Insights Rovo agent's actions
// (issue #42; see the `action` modules in manifest.yml and ./insights.js).
//
// Rovo calls a handler with (payload, context). `payload` holds the inputs
// Rovo filled in from the conversation (projectKey, period, category); they
// are checked in ./insights.js and never trusted. `context` is not used.
//
// Every Jira call runs as the person asking Rovo (`asUser()`), the same
// requester as the dashboard gadget, so Jira's own permission checks apply
// and nobody counts tickets they cannot browse. Atlassian's Rovo example
// apps (rovo-jira-issue-analyst, forge-rovo-skills) call api.asUser() from
// action functions in the same way.
//
// The Forge docs do not say whether an action function is told which action
// called it, so each action has its own function entry and handler below;
// all three share the code in ./insights.js.

import { userRequester } from '../resolvers/index.js';
import { createInsightsActions } from './insights.js';

const actions = createInsightsActions({ requestJira: userRequester() });

export const overviewAction = (payload) => actions.getOverview(payload);
export const categoryStatsAction = (payload) => actions.getCategoryStats(payload);
export const reviewBacklogAction = (payload) => actions.getReviewBacklog(payload);
