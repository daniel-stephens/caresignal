// Forge trigger handler for `avi:jira:created:issue` (see manifest.yml).
//
// Triggers run without a signed-in user, so Jira calls go through `asApp()`
// (the app's own identity, limited to the scopes in manifest.yml). All of the
// real work lives in processing/processIssue.js so the agent panel can re-run
// it later with an `asUser()` requester.

import api, { assumeTrustedRoute } from '@forge/api';
import { processIssue } from './processing/processIssue';

// Adapter from the plain `(path, init)` requester that processIssue expects to
// Forge's `requestJira`, which only accepts Route objects. processIssue builds
// every path itself and encodes all dynamic parts with encodeURIComponent, so
// marking the path as trusted is safe here.
export const appRequester = (path, init) => api.asApp().requestJira(assumeTrustedRoute(path), init);

export const handler = async (event) => {
  const issueId = event && event.issue && event.issue.id;
  if (!issueId) {
    console.warn('CareSignal: issue-created event without an issue id; ignoring');
    return;
  }

  try {
    const result = await processIssue(issueId, { requestJira: appRequester });
    // Log only the outcome and categories, never ticket text or evidence.
    console.log(
      `CareSignal: issue ${issueId} ${result.outcome}` +
        (result.reason ? ` (${result.reason})` : '') +
        (result.property && result.outcome === 'stored'
          ? ` categories=[${result.property.categories.join(',')}] escalated=${result.property.escalated}`
          : '') +
        (result.errors && result.errors.length ? ` errors=${result.errors.map((e) => e.action).join(',')}` : '')
    );
  } catch (error) {
    // Log and swallow: a retry cannot fix a permissions or data problem, and
    // the panel can re-run processing later.
    console.error(`CareSignal: failed to process issue ${issueId}: ${error.message}`);
  }
};
