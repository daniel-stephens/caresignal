// The two time-to-first-response reads, shared by the compliance evidence
// report (issue #46, ../resolvers/report.js) and the Rovo action and MCP
// tool for response times (issue #54, ../rovo/insights.js), so they read
// the same tickets in the same way and work the figures out with the same
// rules (./figures.js). Neither builds JQL of its own beyond what
// ./source.js does: the caller passes the scope.
//
//   readFlaggedFacts      the flagged tickets of a scope (oldest first, at
//                         most FLAGGED_CAP), as allow-listed facts, plus the
//                         search results they came from (needed for the
//                         reporter and created time when reading comments);
//   readBaselineFigures   the baseline: unflagged tickets CareSignal checked
//                         (at most BASELINE_CAP), their first responses and
//                         the figures for them.
//
// Both use the caller's report source (createReportSource), so its deadline
// applies to every Jira call they make.

import { BASELINE_CAP } from './source.js';
import { ticketFacts, responseFigures } from './figures.js';

/**
 * The flagged tickets of `scope`, read once.
 * Resolves to null when the search failed, or to
 *   { flagged, facts, read }
 * where `flagged` is the search result ({ issues, capped, timedOut }),
 * `facts` the ticketFacts of each usable ticket, and `read` the search
 * result behind each fact, in the same order.
 *
 * @param {object} source  A report source (./source.js).
 * @param {string} scope   The scope JQL (project and dates).
 * @param {object} [options]
 * @param {Array|null} [options.psrNeeds]  Passed on to ticketFacts.
 */
export const readFlaggedFacts = async (source, scope, { psrNeeds = null } = {}) => {
  const flagged = await source.flaggedTickets(scope);
  if (!flagged) return null;
  const facts = flagged.issues.map((issue) => ticketFacts(issue, { psrNeeds })).filter(Boolean);
  const read = facts.map((f) => flagged.issues.find((i) => i && i.key === f.key));
  return { flagged, facts, read };
};

/**
 * The baseline for `scope`: unflagged tickets CareSignal checked, and the
 * time to their first response. Resolves to null when the search failed,
 * or to { figures, created } where `figures` is responseFigures plus
 *   capped, cap         whether there were more than BASELINE_CAP;
 *   timedOut            tickets the deadline cut short (not checked);
 *   searchTimedOut      whether the deadline stopped the search itself;
 * and `created` lists the tickets' created times (for the dates they cover).
 */
export const readBaselineFigures = async (source, scope) => {
  const baseline = await source.baselineTickets(scope);
  if (!baseline) return null;
  const { responses, timedOut } = await source.firstResponses(baseline.issues);
  return {
    figures: {
      ...responseFigures([...responses.values()]),
      capped: baseline.capped,
      cap: BASELINE_CAP,
      timedOut,
      searchTimedOut: baseline.timedOut,
    },
    created: baseline.issues.map((issue) => issue && issue.fields && issue.fields.created),
  };
};
