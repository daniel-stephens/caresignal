// Staff accountIds: pseudonyms for the audit log and the saved reports, and
// the register the personal data report reads them from (issue #62).
//
// Why pseudonyms
// --------------
// The audit log (../audit/log.js) and the saved report snapshots
// (../report/snapshot.js) are append-only: an entry is written once and no
// code path changes it. But the Forge user privacy guidelines treat an
// accountId as personal data that must be erased when Atlassian says the
// account is closed. Rewriting an entry would break the append-only promise,
// and "hiding" a stored accountId on read would not erase it.
//
// So those entries never hold the accountId at all. They hold a pseudonym:
// "staff-" plus 32 random hex characters, made once per person and unrelated
// to the accountId (it is random, not a hash, so nobody can work it out from
// the accountId). The link between the two lives only here, in two small,
// ordinary (mutable) KVS records:
//
//   caresignal-staff:<accountId>             { version, pseudonym, updatedAt }
//   caresignal-staff-pseudonym:<pseudonym>   { version, accountId }
//
// The first is the register: one record per staff member CareSignal holds an
// accountId for (agents who decided, admins who saved the settings, people
// who saved a report), with the last time we stored or saw it. The personal
// data report pages through it (../privacy/reporter.js), so each person is
// one record and is reported once per cycle. The second turns a pseudonym
// back into an accountId, for a page that shows who decided or who saved a
// report.
//
// When Atlassian answers "closed", erase() deletes both records. The
// entries in the log and the snapshots are unchanged, byte for byte, but
// nothing links their pseudonym to anyone any more: what is left is
// anonymous. Readers show "a former user". This is sometimes called crypto
// shredding; here the "key" is the link record.
//
// Concurrency: a pseudonym is created with `keyPolicy: 'FAIL_IF_EXISTS'`, so
// two first events by the same person at the same moment agree on one
// pseudonym (the loser reads the winner's). After that every write copies
// the stored pseudonym, so it never changes until the record is erased. The
// reverse record is written after the register record, and written again
// whenever the register record is refreshed, so a crash between the two
// writes heals itself. erase() deletes the reverse record first, so a crash
// in between leaves the register record, which the next cycle reports and
// erases again; it never leaves an orphaned accountId behind.
//
// This module only uses KVS get, set and delete (as the app), so it works
// from resolvers, triggers and queue consumers alike, and tests pass a fake.

import { kvs as forgeKvs } from '@forge/kvs';
import { isStorableAccountId, isPseudonym, PSEUDONYM } from '../shared/accountId.js';

export { isPseudonym, PSEUDONYM };

export const STAFF_PREFIX = 'caresignal-staff:';
export const PSEUDONYM_PREFIX = 'caresignal-staff-pseudonym:';
export const STAFF_VERSION = 1;

/** The register key for an accountId, or null if it is not one we store. */
export const staffKey = (accountId) => (isStorableAccountId(accountId) ? `${STAFF_PREFIX}${accountId}` : null);

/** The accountId in a register key, or null if the key is not one of ours. */
export const accountIdFromStaffKey = (key) => {
  if (typeof key !== 'string' || !key.startsWith(STAFF_PREFIX)) return null;
  const accountId = key.slice(STAFF_PREFIX.length);
  return staffKey(accountId) === key ? accountId : null;
};

const pseudonymKey = (pseudonym) => `${PSEUDONYM_PREFIX}${pseudonym}`;

// An ISO time, or now.
const isoOr = (value, now) => {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : now().toISOString();
};

const validRecord = (record) => Boolean(record && typeof record === 'object' && isPseudonym(record.pseudonym));

/**
 * Build the register.
 *
 * @param {object} [deps]
 * @param {{ get, set, delete }} [deps.kvs]  Forge KVS (@forge/kvs).
 * @param {Function} [deps.now]       () => Date
 * @param {Function} [deps.randomId]  () => UUID string
 */
export const createStaffRegistry = ({
  kvs = forgeKvs,
  now = () => new Date(),
  randomId = () => globalThis.crypto.randomUUID(),
} = {}) => {
  const newPseudonym = () => `staff-${String(randomId()).replace(/-/g, '').toLowerCase()}`;

  /**
   * The pseudonym for a staff accountId, made the first time it is needed.
   * `at` is when we stored or saw that accountId (an ISO time; now by
   * default): the record's `updatedAt` only ever moves forward to it, and a
   * record that is already as new is not written again. Throws on a KVS
   * failure or an accountId we do not store; the caller then stores nothing
   * (see ../audit/log.js).
   */
  const pseudonymFor = async (accountId, at) => {
    const key = staffKey(accountId);
    if (!key) throw new TypeError('not a storable accountId');
    const updatedAt = isoOr(at, now);
    let record = await kvs.get(key);
    if (!validRecord(record)) {
      const fresh = { version: STAFF_VERSION, pseudonym: newPseudonym(), updatedAt };
      let created = true;
      try {
        await kvs.set(key, fresh, { keyPolicy: 'FAIL_IF_EXISTS' });
      } catch (error) {
        // Someone else made it first: use theirs.
        record = await kvs.get(key);
        if (!validRecord(record)) throw error;
        created = false;
      }
      if (created) {
        await kvs.set(pseudonymKey(fresh.pseudonym), { version: STAFF_VERSION, accountId });
        return fresh.pseudonym;
      }
    }
    if (typeof record.updatedAt !== 'string' || record.updatedAt < updatedAt) {
      await kvs.set(key, { version: STAFF_VERSION, pseudonym: record.pseudonym, updatedAt });
      await kvs.set(pseudonymKey(record.pseudonym), { version: STAFF_VERSION, accountId });
    }
    return record.pseudonym;
  };

  /** The pseudonym an accountId already has, or null. Never creates one. */
  const lookup = async (accountId) => {
    const key = staffKey(accountId);
    if (!key) return null;
    const record = await kvs.get(key);
    return validRecord(record) ? record.pseudonym : null;
  };

  /**
   * The accountId behind a pseudonym, or null when there is none any more
   * (the account was closed and erased): show "a former user".
   */
  const resolve = async (pseudonym) => {
    if (!isPseudonym(pseudonym)) return null;
    const record = await kvs.get(pseudonymKey(pseudonym));
    return record && typeof record === 'object' && isStorableAccountId(record.accountId) ? record.accountId : null;
  };

  /**
   * Forget a closed account: delete the link from the pseudonym, then the
   * register record. Resolves to true when there was a record, false when
   * there was none (nothing is written then). Throws on a KVS failure (the register record is then
   * still there, so the next cycle reports and erases it again).
   */
  const erase = async (accountId) => {
    const key = staffKey(accountId);
    if (!key) return false;
    const record = await kvs.get(key);
    if (record === undefined || record === null) return false;
    if (validRecord(record)) await kvs.delete(pseudonymKey(record.pseudonym));
    await kvs.delete(key);
    return true;
  };

  return { pseudonymFor, lookup, resolve, erase };
};
