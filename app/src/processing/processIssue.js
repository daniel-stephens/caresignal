// Process one Jira Service Management ticket: detect vulnerability signals,
// store the result on the issue, and (if escalated) quietly raise the priority
// and add an internal, agent-only note.
//
// This module deliberately does NOT import @forge/api. Callers inject a
// `requestJira(path, init)` function instead. That gives us two things:
//
//   1. The caller chooses who the request runs as. The issue-created trigger
//      has no user, so it passes an `asApp()` requester (see ../trigger.js).
//      The agent panel (a later issue) can pass an `asUser()` requester from a
//      resolver so Jira's own permission checks apply to the agent.
//   2. Unit tests can pass a fake requester and check every call we make
//      without touching a real Jira site.
//
// `requestJira` must behave like Forge's `requestJira`: it receives a path
// such as `/rest/api/3/issue/10001` plus fetch-style options, and resolves to
// a fetch-style Response ({ ok, status, json(), text() }). Every path built
// here encodes its dynamic parts with encodeURIComponent, which is why the
// trigger adapter can safely wrap paths with `assumeTrustedRoute`.

import { detectSignals, shouldEscalate } from '../detection/rules.js';
import { adfToText } from './adf.js';

// Issue property key. The `jira:entityProperty` module in manifest.yml indexes
// this property so JQL can query it.
export const PROPERTY_KEY = 'caresignal';

// Bump when the stored shape changes so readers can migrate old values.
export const PROPERTY_VERSION = 1;

// Statuses that mean a person has already made a decision. Re-processing must
// never overwrite these.
export const DECIDED_STATUSES = ['confirmed', 'dismissed'];

// Priority set on escalated tickets (only ever raised, never lowered).
export const TARGET_PRIORITY = 'High';

// Issue property on a comment that makes it internal in Jira Service
// Management: agents see it, customers in the portal and on email do not.
export const INTERNAL_COMMENT_PROPERTY = { key: 'sd.public.comment', value: { internal: true } };

// Booleans are stored as the strings "true" / "false".
//
// Why: Jira's entity property index supports the types number, string, text,
// user and date; there is no boolean type. Indexing these fields as `string`
// and storing string values makes exact-match JQL reliable:
//
//   issue.property[caresignal].escalated = "true"
//   caresignalEscalated = "true"                      (same, via searchAlias)
//   caresignalFlagged = "true" AND caresignalStatus = "pending"
//   caresignalCategory = "medical"                    (matches any array item)
//
// Readers should compare with `=== 'true'` (see `isTrue` below) rather than
// relying on truthiness, because the string "false" is truthy in JavaScript.
const bool = (value) => (value ? 'true' : 'false');
export const isTrue = (value) => value === true || value === 'true';

const FIELDS = ['summary', 'description', 'priority', 'project', 'reporter'];

const defaultLogger = console;

// Small helper: throw a readable error for a failed REST call.
const failure = async (what, response) => {
  let detail = '';
  try {
    detail = await response.text();
  } catch {
    // Ignore: body may be unreadable.
  }
  const error = new Error(`${what} failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
  error.status = response.status;
  return error;
};

const jsonInit = (method, body) => ({
  method,
  headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const GET = { method: 'GET', headers: { Accept: 'application/json' } };

// ---------------------------------------------------------------------------
// Priority helpers
// ---------------------------------------------------------------------------

/**
 * Position of a priority in a list ordered highest first, matching by id or
 * (case-insensitive) name. Returns -1 when it is not in the list.
 */
export const priorityIndex = (priority, ordered) => {
  if (!priority || !Array.isArray(ordered)) return -1;
  const name = typeof priority === 'string' ? priority : priority.name;
  const id = typeof priority === 'string' ? undefined : priority.id;
  return ordered.findIndex(
    (p) => (id != null && String(p.id) === String(id)) || (name && p.name && p.name.toLowerCase() === name.toLowerCase())
  );
};

/**
 * Decide whether moving from `current` to `target` is a raise.
 *
 * `ordered` lists priorities highest first (index 0 = most urgent), which is
 * the order Jira's priority APIs return. Returns false when the target is not
 * configured on the site, or when the current priority is unknown (we would
 * rather leave it alone than risk lowering something). A ticket with no
 * priority at all is raised.
 */
export const shouldRaisePriority = (current, target, ordered) => {
  const targetIndex = priorityIndex(target, ordered);
  if (targetIndex === -1) return false;
  if (!current) return true;
  const currentIndex = priorityIndex(current, ordered);
  if (currentIndex === -1) return false;
  return targetIndex < currentIndex;
};

// Fetch all priorities, highest first. `GET /rest/api/3/priority` returns the
// full list in the site's priority order; if that (deprecated) endpoint is
// ever unavailable we fall back to the paginated search endpoint.
const fetchPriorities = async (requestJira) => {
  const response = await requestJira('/rest/api/3/priority', GET);
  if (response.ok) return response.json();

  const fallback = await requestJira('/rest/api/3/priority/search?maxResults=100', GET);
  if (!fallback.ok) throw await failure('Fetching priorities', fallback);
  const page = await fallback.json();
  return page.values || [];
};

const raisePriority = async (requestJira, issueId, current) => {
  const ordered = await fetchPriorities(requestJira);
  const target = ordered[priorityIndex(TARGET_PRIORITY, ordered)];
  if (!target) {
    return { raised: false, reason: `No "${TARGET_PRIORITY}" priority on this site` };
  }
  if (!shouldRaisePriority(current, target, ordered)) {
    return { raised: false, reason: 'Current priority is already the same or higher' };
  }

  const response = await requestJira(
    `/rest/api/3/issue/${encodeURIComponent(issueId)}`,
    jsonInit('PUT', { fields: { priority: { id: String(target.id) } } })
  );
  if (!response.ok) throw await failure('Raising priority', response);
  return { raised: true, from: current ? current.name : null, to: target.name };
};

// ---------------------------------------------------------------------------
// Internal note
// ---------------------------------------------------------------------------

const textNode = (text, marks) => (marks ? { type: 'text', text, marks } : { type: 'text', text });

/**
 * Build the ADF body of the internal note: which categories were found, the
 * evidence phrases, and a pointer to the CareSignal panel. Evidence is quoted
 * exactly as detected (short snippets, never the full ticket).
 */
export const buildNoteBody = (signals) => ({
  type: 'doc',
  version: 1,
  content: [
    {
      type: 'paragraph',
      content: [
        textNode('CareSignal: ', [{ type: 'strong' }]),
        textNode('possible vulnerability signals in this ticket. This note is internal and not visible to the customer.'),
      ],
    },
    {
      type: 'bulletList',
      content: signals.map((signal) => ({
        type: 'listItem',
        content: [
          {
            type: 'paragraph',
            content: [
              textNode(signal.label || signal.category, [{ type: 'strong' }]),
              textNode(` (${signal.confidence} confidence)`),
              ...(signal.evidence && signal.evidence.length
                ? [textNode(': '), textNode(signal.evidence.map((e) => `"${e}"`).join('; '), [{ type: 'em' }])]
                : []),
            ],
          },
        ],
      })),
    },
    {
      type: 'paragraph',
      content: [
        textNode(
          'Please review the CareSignal panel on this ticket and confirm or dismiss. Signals support, never replace, the judgement of a trained person.'
        ),
      ],
    },
  ],
});

const addInternalNote = async (requestJira, issueId, signals) => {
  const response = await requestJira(
    `/rest/api/3/issue/${encodeURIComponent(issueId)}/comment`,
    jsonInit('POST', { body: buildNoteBody(signals), properties: [INTERNAL_COMMENT_PROPERTY] })
  );
  if (!response.ok) throw await failure('Adding internal note', response);
  const comment = await response.json();
  return comment && comment.id != null ? String(comment.id) : 'unknown';
};

// ---------------------------------------------------------------------------
// Issue property
// ---------------------------------------------------------------------------

const propertyPath = (issueId) =>
  `/rest/api/3/issue/${encodeURIComponent(issueId)}/properties/${encodeURIComponent(PROPERTY_KEY)}`;

// Read the existing property, or null when it has never been set.
export const readProperty = async (requestJira, issueId) => {
  const response = await requestJira(propertyPath(issueId), GET);
  if (response.status === 404) return null;
  if (!response.ok) throw await failure('Reading CareSignal property', response);
  const body = await response.json();
  return body ? body.value : null;
};

const writeProperty = async (requestJira, issueId, value) => {
  const response = await requestJira(propertyPath(issueId), jsonInit('PUT', value));
  if (!response.ok) throw await failure('Storing CareSignal property', response);
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Detect, store and act on one issue.
 *
 * @param {string|number} issueId  Issue id or key.
 * @param {object} options
 * @param {Function} options.requestJira  (path, init) => Promise<Response>.
 *        Pass `asApp()` from a trigger, `asUser()` from a resolver.
 * @param {object} [options.logger]       Defaults to console.
 * @param {Function} [options.now]        Returns a Date; injectable for tests.
 *
 * @returns {Promise<object>} { outcome, reason?, property?, errors[] } where
 *   outcome is 'stored' or 'skipped'.
 *
 * Stored property shape (issue property `caresignal`):
 *   {
 *     version: 1,
 *     flagged: "true" | "false",        // any signal at all
 *     escalated: "true" | "false",      // any medium/high signal
 *     categories: ["medical", ...],
 *     signals: [...],                   // exactly as detectSignals returned
 *                                       // them (evidence snippets only)
 *     status: "pending" | "clear" | "confirmed" | "dismissed",
 *     detectedAt: ISO timestamp,
 *     priorityRaised: boolean,          // not indexed, so a real boolean
 *     noteCommentId: string | null      // id of our internal note, if added
 *   }
 *
 * Idempotency: if a person already confirmed or dismissed the signals, the
 * property is left untouched. When re-run on a pending ticket, the internal
 * note is not added again (we remember its id) and the priority is not
 * raised again if we already raised it once.
 */
export const processIssue = async (issueId, options = {}) => {
  const { requestJira, logger = defaultLogger, now = () => new Date() } = options;
  if (typeof requestJira !== 'function') throw new TypeError('processIssue needs options.requestJira');
  if (issueId == null || issueId === '') throw new TypeError('processIssue needs an issue id');

  // 1. Fetch only the fields we need.
  const issueResponse = await requestJira(
    `/rest/api/3/issue/${encodeURIComponent(issueId)}?fields=${FIELDS.join(',')}`,
    GET
  );
  if (!issueResponse.ok) throw await failure(`Fetching issue ${issueId}`, issueResponse);
  const issue = await issueResponse.json();
  const fields = issue.fields || {};

  // 2. Only Jira Service Management (service desk) projects.
  if (!fields.project || fields.project.projectTypeKey !== 'service_desk') {
    return { outcome: 'skipped', reason: 'not-service-desk', errors: [] };
  }

  // 3. Never overwrite a human decision.
  const existing = await readProperty(requestJira, issueId);
  if (existing && DECIDED_STATUSES.includes(existing.status)) {
    return { outcome: 'skipped', reason: 'already-decided', property: existing, errors: [] };
  }

  // 4. Detect. The text only lives in memory; we store evidence snippets.
  const text = [fields.summary || '', adfToText(fields.description)].filter(Boolean).join('\n');
  const signals = detectSignals(text);
  const flagged = signals.length > 0;
  const escalated = shouldEscalate(signals);

  const property = {
    version: PROPERTY_VERSION,
    flagged: bool(flagged),
    escalated: bool(escalated),
    categories: signals.map((s) => s.category),
    signals,
    status: flagged ? 'pending' : 'clear',
    detectedAt: now().toISOString(),
    priorityRaised: Boolean(existing && existing.priorityRaised === true),
    noteCommentId: (existing && existing.noteCommentId) || null,
  };

  // 5. Quiet actions for escalated tickets. Each is independent: a failure is
  //    logged and recorded, and we still store the property afterwards.
  const errors = [];
  if (escalated) {
    if (!property.priorityRaised) {
      try {
        const result = await raisePriority(requestJira, issueId, fields.priority);
        property.priorityRaised = result.raised;
        if (!result.raised) logger.info(`CareSignal: priority unchanged on ${issueId}: ${result.reason}`);
      } catch (error) {
        errors.push({ action: 'priority', message: error.message });
        logger.error(`CareSignal: could not raise priority on ${issueId}: ${error.message}`);
      }
    }

    if (!property.noteCommentId) {
      try {
        property.noteCommentId = await addInternalNote(requestJira, issueId, signals);
      } catch (error) {
        errors.push({ action: 'comment', message: error.message });
        logger.error(`CareSignal: could not add internal note on ${issueId}: ${error.message}`);
      }
    }
  }

  // 6. Store the result. A failure here is a real failure, so let it throw.
  await writeProperty(requestJira, issueId, property);
  return { outcome: 'stored', property, errors };
};
