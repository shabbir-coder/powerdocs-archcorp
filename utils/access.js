// Who can see and do what. Roles:
//   Admin      — super admin: every project, every document, all setup screens.
//   DC         — Document Controller: the DC workflow steps (assign engineers,
//                forward to RE, send to contractor, ...), but only on the
//                projects they are assigned to.
//   Reviewer   — engineer / RE: the projects they are assigned to.
//   Contractor — their firm's documents, and the projects they're assigned to.

const STAFF_ROLES = ['Admin', 'DC', 'Reviewer'];
// Roles that can be picked as a project's / document's RE (approver).
const RE_ROLES = ['Admin', 'DC', 'Reviewer'];

function isAdmin(user) {
  return user?.role === 'Admin';
}

// History/thread rows record staff as 'Reviewer' (the column predates Admin/DC).
function actorRole(role) {
  return role === 'Admin' || role === 'DC' ? 'Reviewer' : role;
}

/** SQL condition: the project column `idCol` is one this user may see.
 *  `filters` is a listQuery Filters (for its param()). Null for Admin = no limit. */
function projectScope(filters, user, idCol) {
  if (isAdmin(user)) return null;
  const me = filters.param(user.id);
  const assigned = `${idCol} IN (SELECT a.ProjectId FROM dbo.DccProjectAssignments a WHERE a.PersonId = ${me})`;
  if (user.role === 'Contractor') {
    const firmDocs = user.firm
      ? `d.FirmId = ${filters.param(user.firm)} OR d.SubmittedBy = ${me}`
      : `d.SubmittedBy = ${me}`;
    return `(${assigned} OR ${idCol} IN (SELECT d.ProjectId FROM dbo.DccDocuments d WHERE d.Kind IS NULL AND (${firmDocs})))`;
  }
  // Staff: also any project where they submitted or are tagged on a document
  // (the same documents documentScope lets them see).
  const tagged = `${idCol} IN (SELECT d.ProjectId FROM dbo.DccDocuments d
    WHERE d.ReId = ${me} OR d.SubmittedBy = ${me} OR (',' + ISNULL(d.ReviewerIds, '') + ',') LIKE '%,' + ${me} + ',%')`;
  return `(${assigned} OR ${tagged})`;
}

/** SQL condition on dbo.DccDocuments (unaliased) for the documents this user may see.
 *  Staff see every document on their projects — including ones a contractor just
 *  uploaded that nobody is tagged on yet. Null for Admin = no limit. */
function documentScope(filters, user) {
  if (isAdmin(user)) return null;
  const me = filters.param(user.id);
  if (user.role === 'Contractor') {
    // Sent files (Kind 'transfer') are internal: never shown to a contractor.
    const own = user.firm ? `(FirmId = ${filters.param(user.firm)} OR SubmittedBy = ${me})` : `SubmittedBy = ${me}`;
    return `(Kind IS NULL AND ${own})`;
  }
  return `(ProjectId IN (SELECT a.ProjectId FROM dbo.DccProjectAssignments a WHERE a.PersonId = ${me})
    OR ReId = ${me} OR SubmittedBy = ${me}
    OR (',' + ISNULL(ReviewerIds, '') + ',') LIKE '%,' + ${me} + ',%')`;
}

module.exports = { STAFF_ROLES, RE_ROLES, isAdmin, actorRole, projectScope, documentScope };
