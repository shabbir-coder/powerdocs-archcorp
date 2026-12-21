// What a contractor sees of a document.
//
// Contractors are a third party, not part of the internal review team (Admin,
// DC, engineers, RE). While Archcorp is reviewing a document, a contractor sees
// only what they submitted: their own file, a neutral status ("Submitted" /
// "Re-submitted"), and their own comments. The internal status, workflow step,
// team, timeline, markups, member reviews, internal comments and any file the
// team replaced stay internal.
//
// Once the review comes back to them ("released"), they see the outcome: the
// real status, the reviewed / signed copy, the markups, and the review points
// (snags) with their replies plus the decision narration — what has to change,
// not the internal discussion or the timeline.
//
// Applied in one place: contractorViewMiddleware rewrites every `document` /
// `documents` / `history` / `historyEntries` an API response carries for a
// contractor, so no endpoint can leak them by forgetting to.

// Workflow steps where the document is back with (or issued to) the contractor.
const RELEASED_STEPS = ['revise', 'sent', 'accepted'];
// Statuses that mean "still with Archcorp" on documents outside the workflow (Step NULL).
const IN_REVIEW_STATUSES = ['Submitted', 'Re-submitted', 'Under Review', 'Reviewed', 'With RE'];

const sqlList = (list) => list.map((s) => `'${s}'`).join(', ');

/** SQL (unaliased dbo.DccDocuments): 1 when the contractor may see the review outcome. */
const RELEASED_SQL = `(CASE
  WHEN Step IS NOT NULL THEN CASE WHEN Step IN (${sqlList(RELEASED_STEPS)}) THEN 1 ELSE 0 END
  WHEN Flow = 'Completed' OR Status NOT IN (${sqlList(IN_REVIEW_STATUSES)}) THEN 1 ELSE 0 END)`;
/** The status / flow / step columns as a contractor sees them — used for their filters and sorting. */
const CONTRACTOR_STATUS_SQL = `(CASE WHEN ${RELEASED_SQL} = 1 THEN Status WHEN Round > 1 THEN 'Re-submitted' ELSE 'Submitted' END)`;
const CONTRACTOR_FLOW_SQL = `(CASE WHEN ${RELEASED_SQL} = 1 THEN Flow ELSE 'In-Process' END)`;
const CONTRACTOR_STEP_SQL = `(CASE WHEN ${RELEASED_SQL} = 1 THEN Step END)`;

function isContractor(user) {
  return user?.role === 'Contractor';
}

/** Same rule as RELEASED_SQL, on a mapped document. */
function isReleased(doc) {
  if (doc.step) return RELEASED_STEPS.includes(doc.step);
  return doc.flow === 'Completed' || !IN_REVIEW_STATUSES.includes(doc.status);
}

// Released: review points (snags) and the replies under them, the decision
// narration (status 'decision'), and the contractor side's own posts with the
// replies to those. Before release: only the contractor side's own posts.
function contractorThread(thread, released) {
  const keep = new Set();
  for (const t of thread) {
    if (t.type === 'reply') continue;
    const ownSide = t.role === 'Contractor';
    if (ownSide || (released && (t.type === 'snag' || t.status === 'decision'))) keep.add(t.seq);
  }
  return thread.filter((t) => (t.type === 'reply' ? keep.has(t.parent) && (released || t.role === 'Contractor') : keep.has(t.seq)));
}

/** A copy of a hydrated document with the internal parts removed. */
function redactDocument(doc) {
  if (!doc) return doc;
  const released = isReleased(doc);
  const out = {
    ...doc,
    released,
    reviewers: [],
    re: undefined,
    reviewedBy: undefined,
    memberReviews: [],
    team: [],
    clientReview: undefined, // the client's answer on a share link is internal
    thread: contractorThread(doc.thread || [], released),
  };
  if (!released) {
    out.status = doc.round > 1 ? 'Re-submitted' : 'Submitted';
    out.flow = 'In-Process';
    out.step = undefined;
    out.outFile = null;
    // The file they sent — not a copy the internal team replaced it with.
    if (doc.submittedFile) out.inFile = doc.submittedFile;
    out.revisions = (doc.revisions || []).map((r) =>
      r.current ? { ...r, status: 'Current — in review', file: doc.submittedFile?.name || r.file } : r);
  }
  return out;
}

/** History a contractor may see: only their own actions (submitted, re-submitted, accepted, callback). */
function contractorHistory(entries, user) {
  return (entries || []).filter((h) => h.actor === user.id);
}

function redactBody(body, user) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out = { ...body };
  if ('document' in out) out.document = redactDocument(out.document);
  if (Array.isArray(out.documents)) out.documents = out.documents.map(redactDocument);
  if (Array.isArray(out.history)) out.history = contractorHistory(out.history, user);
  if (Array.isArray(out.historyEntries)) out.historyEntries = contractorHistory(out.historyEntries, user);
  return out;
}

/** Express middleware (after requireAuth): redacts every JSON response for a contractor. */
function contractorViewMiddleware(req, res, next) {
  if (!isContractor(req.user)) return next();
  const json = res.json.bind(res);
  res.json = (body) => json(redactBody(body, req.user));
  next();
}

module.exports = {
  RELEASED_STEPS, IN_REVIEW_STATUSES, RELEASED_SQL, CONTRACTOR_STATUS_SQL, CONTRACTOR_FLOW_SQL, CONTRACTOR_STEP_SQL,
  isContractor, isReleased, redactDocument, contractorViewMiddleware,
};
