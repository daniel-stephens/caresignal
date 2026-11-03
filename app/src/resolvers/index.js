// Forge resolver for the CareSignal agent panel and the dashboard gadget
// (see manifest.yml).
//
// getPanel, decide, markSupport, sendReply, getHistory, getDashboard, getDashboardMedian, getSettings,
// saveSettings and the "Get started" resolvers (issue #56) run every Jira call as the signed-in user (`asUser()`), so
// Jira's own permission checks apply. check
// proves the agent may edit the ticket (as the user) and then runs
// processIssue as the app, like the issue-created trigger. The logic lives in
// ./panel.js, ./history.js and ./dashboard.js.

import ResolverModule from '@forge/resolver';
import api, { assumeTrustedRoute } from '@forge/api';
import { createPanelResolvers } from './panel.js';
import { createReplyResolver } from './reply.js';
import { createStatusHandler } from './status.js';
import { createHistoryResolver } from './history.js';
import { createDashboardResolver, createDashboardMedianResolver } from './dashboard.js';
import { kvs as forgeKvs } from '@forge/kvs';
import { createSettingsResolvers } from './settings.js';
import { createGetStartedResolvers } from './getStarted.js';
import { backfillQueue } from '../backfill/index.js';
import { createReportResolvers } from './report.js';
import { loadSettings as loadStoredSettings } from '../settings/store.js';
import { createPortalResolvers, createCustomerPreferencesResolver } from './preferences.js';
import { createAuditWriter } from '../audit/log.js';
import { createSnapshotStore } from '../report/snapshot.js';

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
  // The CareSignal settings (issue #37), read from Forge storage as the app.
  // Each resolver calls this at most once per call, so every call sees the
  // current settings and no copy outlives it. A failed read gives the
  // defaults (see ../settings/store.js).
  const loadSettings = deps.loadSettings || (() => loadStoredSettings({ kvs: deps.kvs || forgeKvs, logger: deps.logger || console }));
  // The append-only audit log (issue #55), written as the app. Decisions
  // (including "Mark as support need" and its undo, issue #39), the checks
  // "Check this ticket" runs and settings saves go through it.
  const audit = deps.audit || createAuditWriter({ kvs: deps.kvs || forgeKvs, logger: deps.logger || console });
  const { getPanel, decide, markSupport, check } = createPanelResolvers({
    requestJira: userRequester(),
    appRequestJira: appRequester(),
    ...deps,
    loadSettings,
    audit,
  });
  resolver.define('getPanel', getPanel);
  resolver.define('decide', decide);
  // "Mark as support need" and its undo (issue #39), as the agent.
  resolver.define('markSupport', markSupport);
  resolver.define('check', check);
  // "Send reply" (issue #40): the agent posts the reply as a public comment,
  // as themselves (`asUser()`), never as the app; see ./reply.js. The
  // double-send guard lives in Forge storage, as the app.
  resolver.define(
    'sendReply',
    createReplyResolver({
      requestJira: deps.requestJira || userRequester(),
      kvs: deps.kvs || forgeKvs,
      audit,
      logger: deps.logger || console,
      ...(deps.now ? { now: deps.now } : {}),
    })
  );
  // Earlier flagged tickets from the same reporter (issue #31). Its own
  // resolver, so the search never slows down getPanel; see ./history.js.
  resolver.define(
    'getHistory',
    createHistoryResolver({ requestJira: deps.requestJira || userRequester(), logger: deps.logger || console, loadSettings })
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
  // The compliance evidence report page (issue #46): as the signed-in user,
  // like the gadget; the settings are read as the app. See ./report.js.
  const report = createReportResolvers({
    requestJira: deps.requestJira || userRequester(),
    loadSettings,
    logger: deps.logger || console,
    // Saved report snapshots (issue #55), stored as the app.
    snapshots: deps.snapshots || createSnapshotStore({ kvs: deps.kvs || forgeKvs }),
  });
  resolver.define('getReport', report.getReport);
  resolver.define('getReportBaseline', report.getReportBaseline);
  resolver.define('saveReport', report.saveReport);
  resolver.define('listReports', report.listReports);
  resolver.define('getSavedReport', report.getSavedReport);
  // The "CareSignal settings" admin page (issue #37). Both check, as the
  // signed-in user, that they are a Jira admin; see ./settings.js.
  const settings = createSettingsResolvers({
    requestJira: deps.requestJira || userRequester(),
    kvs: deps.kvs || forgeKvs,
    logger: deps.logger || console,
    audit,
  });
  resolver.define('getSettings', settings.getSettings);
  resolver.define('saveSettings', settings.saveSettings);
  // The "Get started" section of the same page (issue #56): health checks
  // and "Check recent tickets". Admins only, checked the same way; the
  // backfill itself runs on a Forge queue (see ../backfill/run.js).
  const getStarted = createGetStartedResolvers({
    requestJira: deps.requestJira || userRequester(),
    // As the app only to read the app user's time zone (issue #56 review).
    appRequestJira: deps.appRequestJira || appRequester(),
    kvs: deps.kvs || forgeKvs,
    queue: deps.backfillQueue || backfillQueue,
    loadSettings,
    logger: deps.logger || console,
  });
  resolver.define('getGetStarted', getStarted.getGetStarted);
  resolver.define('getBackfill', getStarted.getBackfill);
  resolver.define('previewBackfill', getStarted.previewBackfill);
  resolver.define('startBackfill', getStarted.startBackfill);
  resolver.define('stopBackfill', getStarted.stopBackfill);
  resolver.define('resumeBackfill', getStarted.resumeBackfill);
  // The reporter's own support preferences (issue #38), read-only, for the
  // top of the panel. The reporter is read as the agent; see ./preferences.js.
  resolver.define(
    'getCustomerPreferences',
    createCustomerPreferencesResolver({
      requestJira: deps.requestJira || userRequester(),
      kvs: deps.kvs || forgeKvs,
      logger: deps.logger || console,
    })
  );
  return resolver;
};

export const handler = defineResolvers().getDefinitions();

/**
 * The portal resolvers (issue #38), on their own Forge function
 * (`portal-resolver` in manifest.yml), so the customer portal modules can
 * reach only these three and none of the agent resolvers above. Each one
 * works on the signed-in person's own record only; see ./preferences.js.
 */
export const definePortalResolvers = (resolver = new Resolver(), deps = {}) => {
  const kvs = deps.kvs || forgeKvs;
  const { getMyPreferences, saveMyPreferences, removeMyPreferences } = createPortalResolvers({
    kvs,
    // The admin settings (issue #37), read as the app once per call: the
    // industry preset decides whether the form offers the register.
    loadSettings: deps.loadSettings || (() => loadStoredSettings({ kvs, logger: deps.logger || console })),
    logger: deps.logger || console,
    ...(deps.now ? { now: deps.now } : {}),
  });
  resolver.define('getMyPreferences', getMyPreferences);
  resolver.define('saveMyPreferences', saveMyPreferences);
  resolver.define('removeMyPreferences', removeMyPreferences);
  return resolver;
};

export const portalHandler = definePortalResolvers().getDefinitions();

/**
 * The dynamicProperties function of the status module (jira:issueContext).
 * Jira calls it directly to get the lozenge. It reads only as the signed-in
 * user (`asUser()`), never as the app; see ./status.js.
 */
export const statusHandler = createStatusHandler({ requestJira: userRequester() });
