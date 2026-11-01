// The compliance evidence report's figures (issue #46), worked out from what
// ./source.js read from Jira. Pure functions only: no Jira calls, so every
// rule here is unit tested with plain objects.
//
// Privacy rule for this whole file: the only things that leave it are
// counts, durations, dates, ticket keys and our own fixed words (category
// keys, confidence levels, review statuses, PSR need names from our own
// list). The `caresignal` property also holds evidence quotes, and a comment
// has a body; neither is ever copied into a result. ticketFacts is the one
// place a property is read, and it copies named fields only (an allow-list),
// each checked against a fixed set of values or a date/number shape.

import { CATEGORY_KEYS, median } from '../resolvers/dashboard.js';
import { CATEGORIES, CONFIDENCE_LEVELS } from '../detection/rules.js';
import { PROPERTY_KEY, FIRST_DETECTED_FROM_DETECTED_AT, isTrue, isMarkedSupport } from '../processing/processIssue.js';
import { isCustomerSide } from '../processing/processComment.js';
import { cleanPsr } from '../detection/psr.js';

// A Jira issue key, such as "SUP-123" (the same rule as the gadget).
export const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

const STATUSES = ['pending', 'confirmed', 'dismissed', 'clear'];
const MINUTE = 60 * 1000;

/** A date-time string Jira gave us, as an ISO string, or null. */
export const isoOrNull = (value) => {
  if (typeof value !== 'string' || value === '') return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};

const msOf = (iso) => (iso ? new Date(iso).getTime() : NaN);

/**
 * When the agent's decision clock starts for one ticket, as { at, source }:
 *   - 'reopened': a later comment re-opened a dismissed ticket (#27), so the
 *     current decision answers that re-open; the newest `reopenedAt` in
 *     `history` is used;
 *   - 'first-detected': `firstDetectedAt`, set once (issue #46);
 *   - 'detected': a property written before #46 has only `detectedAt`, which
 *     a re-run moves later, so the time to decision may be too short. The
 *     same goes for a `firstDetectedAt` that a later run copied from such a
 *     `detectedAt` (marked `firstDetectedAtFrom: 'detectedAt'`, see
 *     firstDetectedAtFor in ../processing/processIssue.js). The report
 *     counts these and says so.
 * { at: null } when there is no usable time.
 */
export const decisionStart = (property) => {
  const history = Array.isArray(property.history) ? property.history : [];
  const reopened = history
    .map((h) => isoOrNull(h && h.reopenedAt))
    .filter(Boolean)
    .sort();
  if (reopened.length) return { at: reopened[reopened.length - 1], source: 'reopened' };
  const first = isoOrNull(property.firstDetectedAt);
  if (first) return { at: first, source: property.firstDetectedAtFrom === FIRST_DETECTED_FROM_DETECTED_AT ? 'detected' : 'first-detected' };
  const detected = isoOrNull(property.detectedAt);
  return detected ? { at: detected, source: 'detected' } : { at: null, source: null };
};

/**
 * The safe facts about one flagged ticket from a search result (fields
 * `created` and `reporter`, property `caresignal`), or null when it has no
 * usable key or property. Only allow-listed values are copied (see the top
 * of this file).
 *
 * @param {object} issue  One search result.
 * @param {object} [options]
 * @param {Array|null} [options.psrNeeds]  The preset's PSR needs list
 *   (psrNeedsFor), or null when the preset has no register: then `psrNeeds`
 *   is always empty.
 */
export const ticketFacts = (issue, { psrNeeds = null } = {}) => {
  const key = issue && typeof issue.key === 'string' && ISSUE_KEY.test(issue.key) ? issue.key : null;
  const property = issue && issue.properties && issue.properties[PROPERTY_KEY];
  if (!key || !property || typeof property !== 'object') return null;

  const categories = [];
  for (const category of Array.isArray(property.categories) ? property.categories : []) {
    if (CATEGORY_KEYS.includes(category) && !categories.includes(category)) categories.push(category);
  }
  let highest = -1;
  for (const signal of Array.isArray(property.signals) ? property.signals : []) {
    const rank = CONFIDENCE_LEVELS.indexOf(signal && signal.confidence);
    if (rank > highest) highest = rank;
  }
  const history = Array.isArray(property.history) ? property.history : [];
  const comments = Array.isArray(property.comments) ? property.comments : [];
  const start = decisionStart(property);
  // Need names from our own list only (cleanPsr maps or drops anything
  // else), never the `why` quote that sits next to them.
  const psr = psrNeeds ? cleanPsr(property.psr, psrNeeds) || [] : [];
  const needs = [];
  for (const p of psr) if (!needs.includes(p.need)) needs.push(p.need);

  return {
    key,
    created: isoOrNull(issue.fields && issue.fields.created),
    categories,
    highestConfidence: highest >= 0 ? CONFIDENCE_LEVELS[highest] : null,
    // Escalated by CareSignal, even when an agent later marked it as a
    // support need (PR #52 review round 4, S2): a mark leaves Priority Care
    // but must not take the ticket out of the escalated first-response
    // figures, so marking can never improve them.
    escalated: isTrue(property.escalated) || isMarkedSupport(property),
    supportMarked: isMarkedSupport(property),
    crisis: isTrue(property.crisis),
    status: STATUSES.includes(property.status) ? property.status : null,
    decidedAt: property.status === 'confirmed' || property.status === 'dismissed' ? isoOrNull(property.decidedAt) : null,
    decisionStart: start.at,
    decisionStartSource: start.source,
    reopenings: history.filter((h) => h && isoOrNull(h.reopenedAt)).length,
    priorityRaised: property.priorityRaised === true,
    // The ticket's note, plus one per later comment that got its own note
    // (#27). Only whether an id is stored; the note itself is never read.
    notes: (property.noteCommentId ? 1 : 0) + comments.filter((c) => c && c.noteCommentId).length,
    psrNeeds: needs,
  };
};

/** The reporter's accountId and accountType from a search result, or null. */
export const reporterOf = (issue) => {
  const reporter = issue && issue.fields && issue.fields.reporter;
  if (!reporter || typeof reporter !== 'object' || typeof reporter.accountId !== 'string') return null;
  return { accountId: reporter.accountId, accountType: typeof reporter.accountType === 'string' ? reporter.accountType : null };
};

/**
 * Is this comment a response to the customer? The rules from issue #27
 * (isCustomerSide in ../processing/processComment.js), the other way round:
 *   - public (`jsdPublic: true`; internal notes, including CareSignal's own
 *     note, are never a response);
 *   - by an account with an accountId that is not an app (CareSignal and
 *     other apps or automation running as an app);
 *   - not from the customer side: not the reporter, and not a portal
 *     customer (such as a request participant).
 * Only the author and the flag are read, never the body.
 */
export const isResponse = (comment, reporter) => {
  if (!comment || comment.jsdPublic !== true) return false;
  const author = comment.author;
  if (!author || typeof author.accountId !== 'string' || author.accountId === '') return false;
  if (author.accountType === 'app') return false;
  return !isCustomerSide(author, reporter);
};

/**
 * The first response among one ticket's comments: the created time (ISO) of
 * the earliest comment that isResponse accepts, or null. Sorted here, so the
 * order Jira returns does not matter.
 */
export const firstResponseAt = (comments, reporter) => {
  const times = (Array.isArray(comments) ? comments : [])
    .filter((c) => isResponse(c, reporter))
    .map((c) => isoOrNull(c.created))
    .filter(Boolean)
    .sort();
  return times.length ? times[0] : null;
};

/**
 * The p-th percentile (0 < p <= 100) by the nearest-rank method: the
 * smallest value with at least p% of the values at or below it. With 10
 * values the 90th percentile is the 9th smallest. null for an empty list.
 */
export const percentile = (values, p) => {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0 || !(p > 0 && p <= 100)) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
};

/** Whole minutes, or null. */
export const toMinutes = (ms) => (Number.isFinite(ms) && ms >= 0 ? Math.round(ms / MINUTE) : null);

/**
 * Response figures for one group of tickets. Each entry is one ticket's
 * response, as ./source.js gives it:
 *   { state: 'responded', ms }   minutes from created to the first response;
 *   { state: 'none' }            no response yet;
 *   { state: 'unknown' }         the comments could not be read (an error,
 *                                the time limit, or too many comments).
 * Tickets with no response yet and tickets not checked are counted apart,
 * never dropped. The median and the 90th percentile cover responded tickets
 * only, so the page says so.
 */
export const responseFigures = (entries) => {
  const list = Array.isArray(entries) ? entries : [];
  const times = list.filter((e) => e && e.state === 'responded' && Number.isFinite(e.ms) && e.ms >= 0).map((e) => e.ms);
  const noResponse = list.filter((e) => e && e.state === 'none').length;
  return {
    tickets: list.length,
    responded: times.length,
    noResponse,
    // Everything else, including a 'responded' entry with no usable time.
    notChecked: list.length - times.length - noResponse,
    medianMinutes: toMinutes(median(times)),
    p90Minutes: toMinutes(percentile(times, 90)),
  };
};

/**
 * Review figures from the facts of the flagged tickets read: the median
 * time from detection (see decisionStart) to the agent's decision, for
 * decided tickets, and the tickets whose decision a later comment re-opened.
 * `fallback` counts decided tickets timed from `detectedAt` (written before
 * #46, or copied from it into `firstDetectedAt`: see decisionStart), so the page can say the median may be too short for them.
 */
export const reviewFigures = (facts) => {
  const times = [];
  let fallback = 0;
  for (const f of facts) {
    if (!f.decidedAt || !f.decisionStart) continue;
    const ms = msOf(f.decidedAt) - msOf(f.decisionStart);
    if (!Number.isFinite(ms) || ms < 0) continue;
    times.push(ms);
    if (f.decisionStartSource === 'detected') fallback += 1;
  }
  return {
    decidedRead: times.length,
    medianMinutes: toMinutes(median(times)),
    fallback,
    reopenedTickets: facts.filter((f) => f.reopenings > 0).length,
    reopenings: facts.reduce((sum, f) => sum + f.reopenings, 0),
  };
};

/**
 * Actions taken, from the facts of the flagged tickets read: priority
 * raised, internal note added, and PSR needs suggested (tickets with at
 * least one, and a count per need, most common first).
 */
export const actionFigures = (facts) => {
  const byNeed = new Map();
  for (const f of facts) for (const need of f.psrNeeds) byNeed.set(need, (byNeed.get(need) || 0) + 1);
  return {
    tickets: facts.length,
    priorityRaised: facts.filter((f) => f.priorityRaised).length,
    noteTickets: facts.filter((f) => f.notes > 0).length,
    notes: facts.reduce((sum, f) => sum + f.notes, 0),
    psrTickets: facts.filter((f) => f.psrNeeds.length > 0).length,
    psrNeeds: [...byNeed.entries()]
      .map(([need, count]) => ({ need, count }))
      .sort((a, b) => b.count - a.count || a.need.localeCompare(b.need)),
  };
};

/**
 * First-response figures for escalated tickets: all of them, and one group
 * per category (a ticket in two categories is in both). `responses` maps a
 * ticket key to its response entry (see responseFigures).
 */
export const escalatedResponseFigures = (facts, responses) => {
  const escalated = facts.filter((f) => f.escalated);
  const entry = (f) => (responses && responses.get(f.key)) || { state: 'unknown' };
  return {
    all: responseFigures(escalated.map(entry)),
    categories: CATEGORY_KEYS.map((key) => ({
      key,
      ...responseFigures(escalated.filter((f) => f.categories.includes(key)).map(entry)),
    })),
  };
};

/**
 * One row per flagged ticket for the CSV export, from its facts and its
 * response entry. Only the columns issue #46 lists; no quotes, summaries,
 * names, account ids or comment text (none of them are in the facts).
 */
export const ticketRow = (f, response) => {
  const r = response || { state: 'unknown' };
  return {
    key: f.key,
    created: f.created,
    // The labels agents see, so the page does not import the detection rules.
    categories: f.categories.map((key) => CATEGORIES[key]),
    highestConfidence: f.highestConfidence,
    crisis: f.crisis,
    status: f.status,
    decidedAt: f.decidedAt,
    firstResponseMinutes: r.state === 'responded' ? toMinutes(r.ms) : null,
    firstResponse: r.state === 'responded' && toMinutes(r.ms) !== null ? 'responded' : r.state === 'none' ? 'none' : 'unknown',
    priorityRaised: f.priorityRaised,
    noteAdded: f.notes > 0,
    psrNeeds: f.psrNeeds,
  };
};

/** The share of `part` in `whole` as a whole percentage, or null. */
export const sharePercent = (part, whole) =>
  Number.isInteger(part) && Number.isInteger(whole) && whole > 0 ? Math.round((part / whole) * 100) : null;
