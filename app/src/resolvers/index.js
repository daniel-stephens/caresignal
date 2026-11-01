// Forge resolver for the CareSignal agent panel (see manifest.yml).
//
// All Jira calls run as the signed-in agent (`asUser()`), so Jira's own
// permission checks apply. The logic lives in ./panel.js.

import ResolverModule from '@forge/resolver';
import api, { assumeTrustedRoute } from '@forge/api';
import { createPanelResolvers } from './panel.js';

// @forge/resolver is CommonJS. The Forge bundler gives us the class as the
// default import; plain Node (unit tests) gives the module object instead.
const Resolver = ResolverModule.default || ResolverModule;

/**
 * A plain `(path, init)` requester that runs as the current user. Every path
 * comes from panel.js or processIssue.js, which encode all dynamic parts with
 * encodeURIComponent, so marking the path as trusted is safe.
 *
 * `forgeApi` can be swapped in tests.
 */
export const userRequester =
  (forgeApi = api) =>
  (path, init) =>
    forgeApi.asUser().requestJira(assumeTrustedRoute(path), init);

/**
 * Register the panel resolvers on a Resolver. Both arguments can be swapped
 * in tests.
 */
export const defineResolvers = (resolver = new Resolver(), deps = {}) => {
  const { getPanel, decide, check } = createPanelResolvers({ requestJira: userRequester(), ...deps });
  resolver.define('getPanel', getPanel);
  resolver.define('decide', decide);
  resolver.define('check', check);
  return resolver;
};

export const handler = defineResolvers().getDefinitions();
