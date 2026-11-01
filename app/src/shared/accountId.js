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

// What replaces a closed account's accountId in the `caresignal` issue
// property (`decidedBy` and `history[].decidedBy`, issue #62). The decision
// and its time stay; the panel shows "a former user". It is not an
// accountId, so it is never stored as one or reported.
export const CLOSED_ACCOUNT = 'closed-account';

// A staff pseudonym (issue #62, ../privacy/staff.js): "staff-" and 32
// lowercase hex characters. The audit log and the saved reports store these
// instead of accountIds. No Atlassian accountId looks like this.
export const PSEUDONYM = /^staff-[0-9a-f]{32}$/;
export const isPseudonym = (value) => typeof value === 'string' && PSEUDONYM.test(value);

/**
 * Whether this accountId may be stored against or reported to Atlassian's
 * personal data reporting API: a string of the usual shape that is not
 * "unidentified", "unknown" or the closed-account marker.
 */
export const isStorableAccountId = (accountId) =>
  typeof accountId === 'string' &&
  accountId !== ANONYMOUS_ACCOUNT_ID &&
  accountId !== UNKNOWN_ACCOUNT_ID &&
  accountId !== CLOSED_ACCOUNT &&
  !isPseudonym(accountId) &&
  ACCOUNT_ID.test(accountId);
