// Frozen report snapshots (issue #55).
//
// The compliance report (../resolvers/report.js) is computed live, so the
// same period run twice can give different figures (a ticket was decided, a
// reply came in). A regulator needs the figures exactly as they were
// handed over. "Save this report" stores them, once, unchanged:
//
//   1. getReport and getReportBaseline each keep the result they returned
//      as a short-lived DRAFT in KVS (one day, keyed by a random draft id
//      that only the page that ran the report knows, and tied to the
//      viewer's pseudonym, never their accountId: see ownsDraft below).
//   2. saveReport({ draftId }) builds the two CSV files on the server from
//      that draft, with the same functions the page uses
//      (../frontend/reportView.js and ../frontend/reportCsv.js), adds when
//      the figures were generated and saved, and seals each file with a
//      SHA-256 line. It stores them as a `report-snapshot` entity, written
//      once with FAIL_IF_EXISTS. The figures come from the server's own
//      draft, never from the browser, so a viewer cannot save figures the
//      report did not compute.
//   3. listReports and getSavedReport hand the stored files back byte for
//      byte, and check the hash again on every read.
//
// The hash line: the LAST line of each file is
//   Snapshot,SHA-256,<64 hex>,...      (summary)
//   SHA-256 of all lines above,<64 hex> (tickets)
// and the hash is SHA-256 over every byte before that line: the UTF-8 byte
// order mark, every row and its CRLF. Anyone can check it without
// CareSignal, for example on macOS or Linux:
//   sed '$d' caresignal-....csv | shasum -a 256
// The hash cannot cover the line it is written on, which is why it is last.
//
// What a snapshot holds: the files (counts, durations, dates, ticket keys
// and our own words, exactly what the report page shows; no quotes, names,
// account ids or comment text, see ../report/figures.js), the project key,
// the period, the generation and save times, the hashes, and who saved it
// (in the record, not in the files).
//
// Who saved it is a pseudonym, not an accountId (issue #62, see
// ../privacy/staff.js), in the record and in the `by-saver` index. A
// snapshot is written once and never changed, so this is what lets a closed
// account be erased without touching it: erasing the pseudonym's link
// leaves the record as it was, and the page shows "a former user". The CSV
// files never held an accountId, so they and their sealed hashes are not
// affected at all. The list and get functions below turn the pseudonym
// back into an accountId (`savedBy`), or give `savedBy: null` with
// `savedByFormer: true` once it has been erased. A snapshot saved by the
// #55 build, before pseudonyms, holds the accountId itself; it is read as
// it is.
//
// Who can read snapshots: only the person who saved it, and Jira admins
// (the "Administer Jira" permission, the same check as the settings page),
// and only while they can browse the project. A snapshot shows what the
// person who saved it could see, including ticket keys and categories of
// tickets with an issue security level, so it is never shown to other
// agents. ../resolvers/report.js checks this on every call.
//
// The baseline: getReportBaseline works out the dates to search on the
// server, from the draft's own sample (not from the browser), and attaches
// its result to the draft only when its project, period and time zone are
// the draft's own, once (FAIL_IF_EXISTS).

import { kvs as forgeKvs } from '@forge/kvs';
import { sha256Hex } from '../audit/events.js';
import { createStaffRegistry } from '../privacy/staff.js';
import { isPseudonym, isStorableAccountId } from '../shared/accountId.js';
import { SNAPSHOT_ENTITY } from '../audit/log.js';
import { reportDisplay, baselineDisplay, summaryRows } from '../frontend/reportView.js';
import { toCsv, csvField, summaryCsv, ticketsCsv, csvFileName } from '../frontend/reportCsv.js';

export const DRAFT_PREFIX = 'caresignal-report-draft:';
// How long a draft is kept: long enough to read the report and save it.
export const DRAFT_TTL = { value: 1, unit: 'DAYS' };
export const SNAPSHOT_VERSION = 1;
// How many saved reports the page lists for a project (newest first).
export const LIST_LIMIT = 20;

const EOL = '\r\n';
const DRAFT_ID = /^[0-9a-f-]{36}$/;
const SNAPSHOT_ID = /^[0-9a-f]{64}$/;
const HASH = /[0-9a-f]{64}/;

const draftKey = (draftId) => `${DRAFT_PREFIX}${draftId}`;

/** Same project, period and time zone? */
export const sameScope = (a, b) =>
  Boolean(a && b && a.period && b.period) &&
  a.projectKey === b.projectKey &&
  a.period.from === b.period.from &&
  a.period.to === b.period.to &&
  (a.timeZone || null) === (b.timeZone || null);
const baselineKey = (draftId) => `${DRAFT_PREFIX}${draftId}:baseline`;

export const isDraftId = (value) => typeof value === 'string' && DRAFT_ID.test(value);
export const isSnapshotId = (value) => typeof value === 'string' && SNAPSHOT_ID.test(value);

/** One CSV row as text, with its CRLF, the same way toCsv writes rows. */
const csvLine = (cells) => cells.map(csvField).join(',') + EOL;

/**
 * Seal a CSV text: append the hash line. `hashRow(hex)` gives the cells of
 * that last line. Returns { text, sha256 }.
 */
export const sealCsv = (body, hashRow) => {
  const sha256 = sha256Hex(body);
  return { text: body + csvLine(hashRow(sha256)), sha256 };
};

/**
 * Check a sealed CSV: the hash on its last line must be the SHA-256 of
 * everything before that line. Returns { ok, sha256 } (sha256 is the one
 * written in the file, or null).
 */
export const verifyCsv = (text) => {
  if (typeof text !== 'string' || !text.endsWith(EOL)) return { ok: false, sha256: null };
  const end = text.length - EOL.length;
  const cut = text.lastIndexOf(EOL, end - 1);
  if (cut < 0) return { ok: false, sha256: null };
  const body = text.slice(0, cut + EOL.length);
  const found = text.slice(cut + EOL.length, end).match(HASH);
  const sha256 = found ? found[0] : null;
  return { ok: Boolean(sha256) && sha256Hex(body) === sha256, sha256 };
};

export const SUMMARY_HASH_COVERS = 'SHA-256 of every byte of this file above this line (UTF-8, with the byte order mark)';

/**
 * The two sealed files of a snapshot, from the getReport result and the
 * getReportBaseline result (null when there was none), built with the same
 * functions the page uses for its live export.
 */
export const buildSnapshotFiles = ({ result, baseline, id, savedAt }) => {
  const display = reportDisplay(result);
  const base = baselineDisplay(baseline || null);
  const stamp = [
    ['Snapshot', 'Generated at', result.ranAt, 'UTC. When CareSignal computed these figures.'],
    ['Snapshot', 'Saved at', savedAt, 'UTC. When this report was saved; it has not changed since.'],
    ['Snapshot', 'Snapshot id', id, 'The id CareSignal lists this saved report under.'],
  ];
  const summary = sealCsv(summaryCsv([...summaryRows(display, base, result), ...stamp]), (hex) => [
    'Snapshot',
    'SHA-256',
    hex,
    SUMMARY_HASH_COVERS,
  ]);
  const tickets = Array.isArray(result.rows)
    ? sealCsv(
        ticketsCsv(result.rows) +
          toCsv([[], ['Generated at (UTC)', result.ranAt], ['Saved at (UTC)', savedAt], ['Snapshot id', id]]).replace(/^﻿/, ''),
        (hex) => ['SHA-256 of all lines above', hex]
      )
    : null;
  return {
    summary: { name: csvFileName(result.scope, 'summary'), text: summary.text, sha256: summary.sha256 },
    tickets: tickets ? { name: csvFileName(result.scope, 'tickets'), text: tickets.text, sha256: tickets.sha256 } : null,
  };
};

// What the page gets for a saved report in a list: no file text.
// `savedBy` is the accountId (see who() in createSnapshotStore).
const metaOf = (value, { verified, savedBy = null, savedByFormer = false } = {}) => ({
  id: value.id,
  projectKey: value.projectKey,
  period: value.period,
  timeZone: value.timeZone || null,
  ranAt: value.ranAt,
  savedAt: value.savedAt,
  savedBy,
  ...(savedByFormer ? { savedByFormer: true } : {}),
  files: ['summary', 'tickets']
    .filter((k) => value.files && value.files[k])
    .map((k) => ({ kind: k, name: value.files[k].name, sha256: value.files[k].sha256 })),
  ...(verified === undefined ? {} : { verified }),
});

/**
 * The snapshot store. All storage is as the app (KVS has no user context);
 * the resolvers check the viewer first.
 *
 * @param {object} deps
 * @param {object} [deps.kvs]
 * @param {Function} [deps.now]       () => Date
 * @param {Function} [deps.randomId]  () => UUID string
 */
export const createSnapshotStore = ({
  kvs = forgeKvs,
  now = () => new Date(),
  randomId = () => globalThis.crypto.randomUUID(),
  staff = createStaffRegistry({ kvs, now }),
} = {}) => {
  // Who saved a snapshot, for the page: { savedBy, savedByFormer }. A
  // pseudonym whose link is gone was a closed account. A read failure gives
  // an unknown saver (null) rather than failing the whole list.
  const who = async (stored) => {
    if (isPseudonym(stored)) {
      try {
        const accountId = await staff.resolve(stored);
        return accountId ? { savedBy: accountId } : { savedBy: null, savedByFormer: true };
      } catch {
        return { savedBy: null };
      }
    }
    // Saved before issue #62: the accountId itself.
    return { savedBy: isStorableAccountId(stored) ? stored : null };
  };

  // Whose draft is it? Drafts hold the viewer's pseudonym (`owner`), never
  // their accountId (PR #65 review, item 9), so a draft, its baseline and
  // the snapshot id derived from the draft id never link a pseudonym to an
  // accountId; erasing a closed account's link covers drafts too. The check
  // looks the viewer's pseudonym up and never creates one.
  const ownsDraft = async (record, accountId) => {
    if (!record || !isPseudonym(record.owner)) return false;
    return (await staff.lookup(accountId)) === record.owner;
  };

  return {
    /**
     * Keep a getReport result as a draft. Returns the draft id. The viewer
     * gets a pseudonym here if they have none yet (so they are in the staff
     * register, and reported). Throws when the pseudonym cannot be made, or
     * for a closed account; getReport then still returns its figures, only
     * without a draft to save.
     */
    saveDraft: async (accountId, result) => {
      const owner = await staff.pseudonymFor(accountId, now().toISOString());
      if (!owner) throw Object.assign(new Error('closed account'), { code: 'closed-account' });
      const draftId = randomId();
      await kvs.set(draftKey(draftId), { version: SNAPSHOT_VERSION, owner, result }, { ttl: DRAFT_TTL });
      return draftId;
    },

    /** The getReport result of this viewer's draft, or null. */
    loadDraft: async (draftId, accountId) => {
      if (!isDraftId(draftId)) return null;
      const draft = await kvs.get(draftKey(draftId));
      return draft && draft.result && draft.result.ok && (await ownsDraft(draft, accountId)) ? draft.result : null;
    },

    /**
     * Attach the baseline result to a draft of the same viewer, only when it
     * covers the draft's own project, period and time zone, and only once
     * (FAIL_IF_EXISTS: the first baseline stays). Returns true when stored.
     */
    saveBaseline: async (draftId, accountId, baseline) => {
      if (!isDraftId(draftId)) return false;
      const draft = await kvs.get(draftKey(draftId));
      if (!draft || !draft.result || !(await ownsDraft(draft, accountId))) return false;
      if (!baseline || !sameScope(baseline.scope, draft.result.scope)) return false;
      try {
        await kvs.set(baselineKey(draftId), { owner: draft.owner, baseline }, { keyPolicy: 'FAIL_IF_EXISTS', ttl: DRAFT_TTL });
        return true;
      } catch (error) {
        if (await kvs.get(baselineKey(draftId))) return false;
        throw error;
      }
    },

    /**
     * Freeze a draft. Returns { ok: true, snapshot } or { ok: false, code }
     * with 'no-draft' (unknown, expired or someone else's).
     * Saving the same draft twice gives the same snapshot (its id is the
     * SHA-256 of the draft id), never a second one.
     */
    save: async (draftId, accountId) => {
      if (!isDraftId(draftId)) return { ok: false, code: 'no-draft' };
      const draft = await kvs.get(draftKey(draftId));
      if (!draft || !draft.result || !draft.result.ok || !(await ownsDraft(draft, accountId))) return { ok: false, code: 'no-draft' };
      const id = sha256Hex(`snapshot:${draftId}`);
      const store = kvs.entity(SNAPSHOT_ENTITY);
      const existing = await store.get(id);
      if (existing) return { ok: true, snapshot: metaOf(existing.details, await who(existing.details.savedBy)), existing: true };
      // Who saved it: the draft's pseudonym (issue #62), with the register's
      // `updatedAt` moved to now. Throws on a KVS failure, so the save fails
      // rather than storing the accountId.
      const savedBy = await staff.pseudonymFor(accountId, now().toISOString());
      if (savedBy !== draft.owner) return { ok: false, code: 'no-draft' };

      const extra = await kvs.get(baselineKey(draftId));
      const baseline =
        extra && extra.owner === draft.owner && extra.baseline && sameScope(extra.baseline.scope, draft.result.scope) ? extra.baseline : null;
      const { result } = draft;
      const savedAt = now().toISOString();
      const value = {
        version: SNAPSHOT_VERSION,
        id,
        projectKey: result.scope.projectKey,
        period: { from: result.scope.period.from, to: result.scope.period.to },
        timeZone: result.scope.timeZone || null,
        ranAt: result.ranAt,
        savedAt,
        savedBy,
        files: buildSnapshotFiles({ result, baseline, id, savedAt }),
      };
      await store.set(id, { projectKey: value.projectKey, savedAt, savedBy, details: value }, { keyPolicy: 'FAIL_IF_EXISTS' });
      return { ok: true, snapshot: metaOf(value, { savedBy: accountId }) };
    },


    /**
     * The newest saved reports of a project, without file text. With
     * `savedBy`, only that person's (the `by-saver` index); without, all of
     * them (for Jira admins).
     */
    list: async (projectKey, { savedBy = null } = {}) => {
      const query = (index, partition) =>
        kvs.entity(SNAPSHOT_ENTITY).query().index(index, { partition }).sort('DESC').limit(LIST_LIMIT).getMany();
      const pages = [];
      if (!savedBy) {
        pages.push(await query('by-project', [projectKey]));
      } else {
        // This person's pseudonym (none yet: they have saved nothing since
        // #62), and their accountId for snapshots saved before #62.
        const pseudonym = await staff.lookup(savedBy);
        if (pseudonym) pages.push(await query('by-saver', [projectKey, pseudonym]));
        pages.push(await query('by-saver', [projectKey, savedBy]));
      }
      const values = pages
        .flatMap((page) => (page && page.results) || [])
        .map((r) => r && r.value && r.value.details)
        .filter(Boolean)
        .sort((a, b) => (a.savedAt < b.savedAt ? 1 : a.savedAt > b.savedAt ? -1 : 0))
        .slice(0, LIST_LIMIT);
      const out = [];
      for (const value of values) out.push(metaOf(value, await who(value.savedBy)));
      return out;
    },

    /**
     * One saved report with its files, exactly as stored, and whether each
     * file's hash still matches (`verified`). Null when there is none.
     */
    get: async (id) => {
      if (!isSnapshotId(id)) return null;
      const stored = await kvs.entity(SNAPSHOT_ENTITY).get(id);
      const value = stored && stored.details;
      if (!value) return null;
      const files = ['summary', 'tickets']
        .filter((k) => value.files && value.files[k])
        .map((k) => {
          const file = value.files[k];
          const check = verifyCsv(file.text);
          return { kind: k, name: file.name, text: file.text, sha256: file.sha256, verified: check.ok && check.sha256 === file.sha256 };
        });
      return { ...metaOf(value, { verified: files.every((f) => f.verified), ...(await who(value.savedBy)) }), files };
    },
  };
};
