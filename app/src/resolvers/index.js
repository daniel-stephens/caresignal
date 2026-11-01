// Forge resolver for the CareSignal agent panel and the dashboard gadget
// (see manifest.yml).
//
// getPanel, decide, getHistory, getDashboard and getDashboardMedian run every
// Jira call as the signed-in user (`asUser()`), so Jira's own permission
// checks apply. check
// proves the agent may edit the ticket (as the user) and then runs
// processIssue as the app, like the issue-created trigger. The logic lives in
// ./panel.js, ./history.js and ./dashboard.js.

import ResolverModule from '@forge/resolver';
import api, { assumeTrustedRoute } from '@forge/api';
import { createPanelResolvers } from './panel.js';
import { createStatusHandler } from './status.js';
import { createHistoryResolver } from './history.js';
import { createDashboardResolver, createDashboardMedianResolver } from './dashboard.js';

// @forge/resolver is CommonJS. The Forge bundler gives us the class as the
// default import; plain Node (unit tests) gives the module object instead.
const Resolver = ResolverModule.default || ResolverModule;

/**
 * A plain `(path, init)` requester that runs as the current user. Every path
 * comes from panel.js or processIssue.js, which encode all dynamic parts with
 * encodeURIComponent, so marking the path as trusted is safe.
 *
 * If the user has not allowed access yet, Forge throws NeedsAuthenticationError
 * from here. panel.js lets that error through so Forge shows "Allow access".
 *
 * `forgeApi` can be swapped in tests.
 */
export const userRequester =
  (forgeApi = api) =>
  (path, init) =>
    forgeApi.asUser().requestJira(assumeTrustedRoute(path), init);

/**
 * The same kind of requester, but as the app (no user). Used only by the
 * `check` resolver, after it has checked the user's permissions, to run
 * processIssue exactly as the trigger does (see ../trigger.js).
 */
export const appRequester =
  (forgeApi = api) =>
  (path, init) =>
    forgeApi.asApp().requestJira(assumeTrustedRoute(path), init);

/**
 * Register the panel resolvers on a Resolver. Both arguments can be swapped
 * in tests.
 */
export const defineResolvers = (resolver = new Resolver(), deps = {}) => {
  const { getPanel, decide, check } = createPanelResolvers({
    requestJira: userRequester(),
    appRequestJira: appRequester(),
    ...deps,
  });
  resolver.define('getPanel', getPanel);
  resolver.define('decide', decide);
  resolver.define('check', check);
  // Earlier flagged tickets from the same reporter (issue #31). Its own
  // resolver, so the search never slows down getPanel; see ./history.js.
  resolver.define(
    'getHistory',
    createHistoryResolver({ requestJira: deps.requestJira || userRequester(), logger: deps.logger || console })
  );
  // The team-lead dashboard gadget (issue #33): aggregate counts only, as
  // the signed-in user; see ./dashboard.js.
  resolver.define(
    'getDashboard',
    createDashboardResolver({ requestJira: deps.requestJira || userRequester(), logger: deps.logger || console })
  );
  // The gadget's median time to decision, asked for after the counts have
  // rendered, so its slower paged search never holds them up (PR #34 review,
  // item 4). Also as the signed-in user.
  resolver.define(
    'getDashboardMedian',
    createDashboardMedianResolver({ requestJira: deps.requestJira || userRequester(), logger: deps.logger || console })
  );
  return resolver;
};

export const handler = defineResolvers().getDefinitions();

/**
 * The dynamicProperties function of the status module (jira:issueContext).
 * Jira calls it directly to get the lozenge. It reads only as the signed-in
 * user (`asUser()`), never as the app; see ./status.js.
 */
export const statusHandler = createStatusHandler({ requestJira: userRequester() });
