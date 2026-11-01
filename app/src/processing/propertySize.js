// Keep the `caresignal` issue property well under Jira's size limit.
//
// Jira rejects an issue property whose value is larger than 32 KB with an
// HTTP 400. That error is not transient: every later write of the same value
// would fail the same way, so a ticket whose property grew too big would stop
// taking new comment findings for good (issue #27 review, item 5).
//
// Most of the property has a fixed upper bound (six categories, two quotes
// of at most 140 characters each, at most six PSR suggestions). The parts
// that grow with the conversation are trimmed here, oldest first, before
// every write (see writeProperty in ./processIssue.js and in
// ../resolvers/panel.js), until the value fits in PROPERTY_SAFE_BYTES:
//   1. `quietComments`, the ids of comments that had no signals. Losing one
//      only means an edit of that comment is checked again.
//   2. `history`, earlier decisions undone by a comment. The newest stays.
//   3. Quotes left in comment records by older code, then comment records
//      in `comments` that are finished: no claim, and no
//      note still to post. The newest record is always kept (it is usually
//      the one being written), and so is any record a run is still working
//      on. The signals a record added stay in `signals`; only the
//      bookkeeping goes.
//   4. Comment quotes (`commentEvidence`), the last quote of the signal with
//      the most quotes first. The signal itself stays.
// The ticket's own signals, evidence, PSR suggestions and the decision are
// never trimmed. If the value still does not fit (which the bounds above
// make very unlikely), it is written as it is and Jira's error is reported.
//
// This module has no imports so every writer can use it.

// Jira's documented limit for an entity property value.
export const PROPERTY_MAX_BYTES = 32 * 1024;
// What we aim for: a quarter below the limit, so JSON overhead, multi-byte
// characters and a later small change all still fit.
export const PROPERTY_SAFE_BYTES = 24 * 1024;

const encoder = new TextEncoder();

/** Size of a value as Jira stores it: UTF-8 bytes of its JSON. */
export const propertyBytes = (value) => encoder.encode(JSON.stringify(value)).length;

// A record a run is still working on: it holds a claim, or it should get a
// note that has not been posted (or given up) yet. Never trimmed.
const isBusy = (record) =>
  Boolean(record) &&
  (Boolean(record.claim) ||
    ((record.escalate === true || record.reopened === true || record.support === true) && !record.noteCommentId && !record.noteError));

// A copy of a record's signal without its `evidence` field.
const withoutEvidence = (signal) => {
  const copy = { ...signal };
  delete copy.evidence;
  return copy;
};

/**
 * Return `value`, or a trimmed copy of it, that fits in `limit` bytes when
 * that is possible. Never changes the input.
 */
export const fitProperty = (value, limit = PROPERTY_SAFE_BYTES) => {
  if (!value || typeof value !== 'object' || propertyBytes(value) <= limit) return value;
  const out = { ...value };
  const fits = () => propertyBytes(out) <= limit;

  // 1. Ids of comments with no signals, oldest first.
  if (Array.isArray(out.quietComments)) {
    out.quietComments = [...out.quietComments];
    while (out.quietComments.length && !fits()) out.quietComments.shift();
    if (out.quietComments.length === 0) delete out.quietComments;
    if (fits()) return out;
  }

  // 2. Older decisions, keeping the newest.
  if (Array.isArray(out.history) && out.history.length > 1) {
    out.history = [...out.history];
    while (out.history.length > 1 && !fits()) out.history.shift();
    if (fits()) return out;
  }

  // 3. Comment records. First drop any quotes a record still carries (only
  //    records written before the quotes moved to `commentEvidence` have
  //    them; the merge never reads them back). Then drop finished records,
  //    oldest first; never the newest or a busy one.
  if (Array.isArray(out.comments)) {
    out.comments = out.comments.map((c) =>
      c && Array.isArray(c.signals) && c.signals.some((s) => s && 'evidence' in s)
        ? { ...c, signals: c.signals.map((s) => (s && 'evidence' in s ? withoutEvidence(s) : s)) }
        : c
    );
    if (fits()) return out;
  }
  if (Array.isArray(out.comments) && out.comments.length > 1) {
    for (let i = 0; i < out.comments.length - 1 && !fits(); ) {
      if (isBusy(out.comments[i])) i += 1;
      else out.comments.splice(i, 1);
    }
    if (fits()) return out;
  }

  // 4. Comment quotes, from the signal with the most of them.
  if (Array.isArray(out.signals)) {
    out.signals = out.signals.map((s) => (s && Array.isArray(s.commentEvidence) ? { ...s, commentEvidence: [...s.commentEvidence] } : s));
    for (;;) {
      if (fits()) break;
      const most = out.signals.reduce(
        (best, s) => (s && Array.isArray(s.commentEvidence) && s.commentEvidence.length > (best ? best.commentEvidence.length : 0) ? s : best),
        null
      );
      if (!most) break;
      most.commentEvidence.pop();
      if (most.commentEvidence.length === 0) delete most.commentEvidence;
    }
  }
  return out;
};
