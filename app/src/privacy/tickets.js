// Staff accountIds in the `caresignal` issue property (issue #62).
//
// When an agent presses Confirm or Dismiss, the panel stores their accountId
// in the ticket's `caresignal` issue property (`decidedBy`, with
// `decidedAt`). When a customer comment re-opens a dismissed ticket,
// processComment moves that pair into `history[]` (status "dismissed"). The
// Forge user privacy guidelines treat accountIds in entity properties as
// personal data, so the weekly personal data cycle (./reporter.js) does two
// things with them:
//
//   1. Report: it pages through the tickets with a decision and puts every
//      accountId it finds into the staff register (./staff.js), with the
//      latest decision time as `updatedAt`. The register is what gets
//      reported, so each person is reported once per cycle however many
//      tickets they decided. (One found for the first time is reported in
//      the next cycle: the ticket pass runs after the register is reported,
//      see below.)
//   2. Erase: on a ticket that holds a closed account's accountId, it
//      replaces that accountId with CLOSED_ACCOUNT ("closed-account"), in
//      `decidedBy` and in every accountId field of `history[]` (the
//      STAFF_FIELDS list below, which also covers the support-mark fields
//      #52 adds). The decision, its time and
//      every other field stay exactly as they were. The panel shows "a
//      former user".
//
// Finding the tickets: JQL on the indexed `status` value (searchAlias
// `caresignalStatus`, manifest.yml). "confirmed" and "dismissed" hold
// `decidedBy`; "pending" is included because a re-opened ticket is pending
// again, with the old decision in `history`. POST /rest/api/3/search/jql
// with `properties: ['caresignal']` returns the property with each issue
// (as in ../resolvers/history.js), so a page is one request. Pages of
// TICKET_PAGE_SIZE, continued with Jira's `nextPageToken` through the same
// queue as the rest of the cycle.
//
// Writing, as the app (the reporter has no user): issue properties have no
// compare-and-set, so eraseTicket reads the property fresh, works out the
// change, reads it once more right before the PUT and writes only if
// nothing changed in between (an agent's decision, a comment). If something
// did, it starts again from the newer value, up to MAX_ERASE_ATTEMPTS times;
// after that the ticket is left for the next cycle. A very small window
// between that last read and the PUT remains; Jira gives no way to close it.
// The PUT sends the value exactly as read with only those fields changed
// (no trimming), so nothing else can change.
//
// Scopes: read:jira-work (search, read the property) and write:jira-work
// (write the property), which the app already has. Logs: counts and HTTP
// statuses only (see ./reporter.js).

import { CLOSED_ACCOUNT, isStorableAccountId } from '../shared/accountId.js';

// The issue property key, as in ../processing/processIssue.js (PROPERTY_KEY;
// a test checks they match). Not imported, so the privacy functions do not
// load the whole detection pipeline.
export const PROPERTY_KEY = 'caresignal';
const GET = { method: 'GET', headers: { Accept: 'application/json' } };
const jsonInit = (method, body) => ({
  method,
  headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const issuePath = (issueId) => `/rest/api/3/issue/${encodeURIComponent(issueId)}`;

export const DECIDED_JQL = 'caresignalStatus in ("confirmed", "dismissed", "pending") ORDER BY created ASC';
export const SEARCH_PATH = '/rest/api/3/search/jql';
// Issues per search page. The enhanced search returns at most 100 issues a
// page when it also returns properties, and every page is one request.
export const TICKET_PAGE_SIZE = 100;
// How many times eraseTicket starts again when the property changed while
// it worked.
export const MAX_ERASE_ATTEMPTS = 3;

const propertyPath = (issueId) => `${issuePath(issueId)}/properties/${encodeURIComponent(PROPERTY_KEY)}`;

// A failed Jira call, with only its HTTP status (never the body).
const httpFailure = (response) => Object.assign(new Error(`HTTP ${response.status}`), { status: response.status, headers: response.headers });

const timeOf = (value) => {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

// Every field that holds a staff accountId, with the field that holds its
// time, at the top level of the property and in each `history[]` entry. One
// list, so staffInProperty and eraseFromProperty always agree (PR #65
// review, item 5):
//   decidedBy        the agent who confirmed or dismissed (the panel);
//   markedSupportBy  the agent who marked the ticket as a support need, and
//   undoneBy         the agent who undid that mark (both added by #52, in
//                    `history[]`; handling them before #52 merges is
//                    harmless, because they are simply absent).
export const STAFF_FIELDS = [
  { by: 'decidedBy', at: 'decidedAt' },
  { by: 'markedSupportBy', at: 'markedSupportAt' },
  { by: 'undoneBy', at: 'undoneAt' },
];

/**
 * The staff accountIds in a property, each with the latest time it acted
 * there: [{ accountId, at }] (`at` null when no time is stored). Never the
 * closed-account marker, "unknown" or anything not shaped like an accountId.
 */
export const staffInProperty = (property) => {
  if (!property || typeof property !== 'object') return [];
  const latest = new Map();
  const note = (accountId, at) => {
    if (!isStorableAccountId(accountId)) return;
    const time = timeOf(at);
    if (!latest.has(accountId) || (time && (!latest.get(accountId) || latest.get(accountId) < time))) latest.set(accountId, time);
  };
  const noteAll = (record) => {
    for (const field of STAFF_FIELDS) note(record[field.by], record[field.at]);
  };
  noteAll(property);
  for (const entry of Array.isArray(property.history) ? property.history : []) {
    if (entry && typeof entry === 'object') noteAll(entry);
  }
  return [...latest].map(([accountId, at]) => ({ accountId, at }));
};

/**
 * The property with every closed accountId (a Set) replaced by
 * CLOSED_ACCOUNT, in the STAFF_FIELDS at the top level and in `history[]`
 * only, or null when there is nothing to replace. Every other field, and
 * every other history entry, is the same as before.
 */
export const eraseFromProperty = (property, closed) => {
  if (!property || typeof property !== 'object' || !closed || closed.size === 0) return null;
  let changed = false;
  // A copy of `record` with its closed STAFF_FIELDS replaced, or `record`
  // itself when it has none.
  const replace = (record) => {
    const fields = STAFF_FIELDS.filter((field) => closed.has(record[field.by]));
    if (fields.length === 0) return record;
    changed = true;
    const out = { ...record };
    for (const field of fields) out[field.by] = CLOSED_ACCOUNT;
    return out;
  };
  const out = replace(property);
  if (Array.isArray(property.history)) {
    const history = property.history.map((entry) => (entry && typeof entry === 'object' ? replace(entry) : entry));
    if (changed) return { ...out, history };
  }
  return changed ? out : null;
};

/**
 * One page of tickets with a decision (or a re-opened one), as the app.
 * Resolves to { issues: [{ id, property }], nextCursor }. Throws an error
 * with the HTTP `status` (and `headers`, for Retry-After) when the search
 * fails.
 */
export const readTicketPage = async (requestJira, cursor) => {
  const body = { jql: DECIDED_JQL, fields: ['id'], properties: [PROPERTY_KEY], maxResults: TICKET_PAGE_SIZE };
  if (cursor) body.nextPageToken = cursor;
  const response = await requestJira(SEARCH_PATH, jsonInit('POST', body));
  if (!response.ok) throw httpFailure(response);
  const data = (await response.json()) || {};
  const issues = (Array.isArray(data.issues) ? data.issues : [])
    .filter((issue) => issue && issue.id != null)
    .map((issue) => ({ id: String(issue.id), property: (issue.properties && issue.properties[PROPERTY_KEY]) || null }));
  const next = typeof data.nextPageToken === 'string' && data.nextPageToken && data.isLast !== true ? data.nextPageToken : null;
  return { issues, nextCursor: next };
};

const readProperty = async (requestJira, issueId) => {
  const response = await requestJira(propertyPath(issueId), GET);
  if (response.status === 404) return null;
  if (!response.ok) throw httpFailure(response);
  const body = await response.json();
  return body ? body.value : null;
};

/**
 * Replace the closed accountIds on one ticket, as the app. Resolves to
 * 'erased', 'unchanged' (nothing of theirs there any more), 'gone' (no
 * property) or 'busy' (it kept changing; tried again next cycle). Throws on
 * a failed Jira call.
 */
export const eraseTicket = async (requestJira, issueId, closed) => {
  for (let attempt = 0; attempt < MAX_ERASE_ATTEMPTS; attempt += 1) {
    const current = await readProperty(requestJira, issueId);
    if (!current) return 'gone';
    const next = eraseFromProperty(current, closed);
    if (!next) return 'unchanged';
    // Read again right before writing: if an agent decided, or a comment
    // was merged, in the meantime, start again from the newer value so it
    // is never overwritten.
    const again = await readProperty(requestJira, issueId);
    if (JSON.stringify(again) !== JSON.stringify(current)) continue;
    const response = await requestJira(propertyPath(issueId), jsonInit('PUT', next));
    if (!response.ok) throw httpFailure(response);
    return 'erased';
  }
  return 'busy';
};
