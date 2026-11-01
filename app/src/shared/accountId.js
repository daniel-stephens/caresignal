// Which Atlassian accountIds CareSignal may store or report (issues #38, #44).
//
// Plain JavaScript with no imports, so the UI bundle, the function bundle and
// the tests can all use it.

// Atlassian accountIds only use these characters (for example
// "712020:3f2a1b4c-..." or "qm:..."), the same allow-list as
// ../resolvers/history.js.
export const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

// Forge gives every anonymous visitor the same accountId, "unidentified"
// (Forge docs, "Access to Forge apps for unlicensed JSM users"). Storing
// under it would share one record between strangers, so it is refused.
export const ANONYMOUS_ACCOUNT_ID = 'unidentified';

// The Forge user privacy guidelines ("Note about reporting personal data
// storage") say Jira may return the accountId "unknown", and that apps
// should not store personal data for it or include it in reports.
export const UNKNOWN_ACCOUNT_ID = 'unknown';

/**
 * Whether this accountId may be stored against or reported to Atlassian's
 * personal data reporting API: a string of the usual shape that is neither
 * "unidentified" nor "unknown".
 */
export const isStorableAccountId = (accountId) =>
  typeof accountId === 'string' &&
  accountId !== ANONYMOUS_ACCOUNT_ID &&
  accountId !== UNKNOWN_ACCOUNT_ID &&
  ACCOUNT_ID.test(accountId);
