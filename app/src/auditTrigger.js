// Forge scheduled trigger for the audit log retention (issue #55; see
// manifest.yml, `caresignal-audit-retention`). Once a week it deletes audit
// events and saved report snapshots older than RETENTION_YEARS (5 years,
// see ./audit/log.js and README.md, "Audit log"). It runs as the app, reads
// and deletes only CareSignal's own KVS entities, and logs counts only.
//
// Scheduled triggers are not retried by Forge and may run twice; a second
// run finds nothing more to delete. A run that hits its time budget leaves
// the rest for the next week.

import { purgeExpired } from './audit/log.js';

export const handler = async () => {
  await purgeExpired({ logger: console });
  // A scheduled trigger's return value is not used by Forge.
  return undefined;
};
