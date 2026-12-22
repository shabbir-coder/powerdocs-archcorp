const { sql } = require('../config/db');
const { docIdFilter, BULK_IDS } = require('../utils/sql');
const { Filters, parsePaging, parseSort, runList } = require('../utils/listQuery');
const { documentScope } = require('../utils/access');
const {
  isReleased, CONTRACTOR_STATUS_SQL, CONTRACTOR_FLOW_SQL, CONTRACTOR_STEP_SQL,
} = require('../utils/contractorView');

function mapFile(r) {
  if (!r) return null;
  // StoredName holds the full Firebase Storage download URL.
  return { name: r.OriginalName, ver: r.Version, size: r.SizeLabel, url: r.StoredName };
}

// Every resubmission already inserts a new DccDocumentFiles row (kind='in',
// Version = the new round) — the full revision ladder is just that history,
// read back and labeled against the document's current round/flow. No
// separate revisions table needed, and nothing here is client-only anymore.
// A returned round ("Revise and re-submit" / "Rejected") is Completed too — but not approved.
const RETURNED = ['Revise and re-submit', 'Rejected'];
function mapRevisions(history, round, flow, status) {
  const current = RETURNED.includes(status) ? 'Current — returned for revision' : flow === 'Completed' ? 'Current — approved' : 'Current — in review';
  return (history || []).map((h) => ({
    rev: h.version,
    date: h.at,
    status: h.version < round ? 'Superseded' : current,
    file: h.name,
    current: h.version === round,
  }));
}

// ---- document team (the Register's Team column) ----
// Who is on a document:
//   'Submitted by' - SubmittedBy
//   'Engineer'     - each tagged engineer (ReviewerIds); reviewed = marked the current round reviewed
//   'RE'           - the document's RE, else the project's RE
//   'DC'           - the Admins/DCs on the project team (they get the DC hand-overs)
// A person with several parts appears once, with every part in `roles`. Ids of
// people who are no longer active (some migrated PowerDocs reviewers) are left out.
// People, project REs and project DCs are small tables, so they're read once per
// request, not per document.
async function loadTeamDirectory(pool) {
  const { recordsets } = await pool.request().query(`
    SELECT Id, Name FROM dbo.DccEmployees WHERE IsActive = 1;
    SELECT Id, Name FROM dbo.DccContractors WHERE IsActive = 1;
    SELECT Id, ReId FROM dbo.DccProjects WHERE ReId IS NOT NULL;
    SELECT a.ProjectId, a.PersonId FROM dbo.DccProjectAssignments a
      JOIN dbo.DccEmployees e ON e.Id = a.PersonId AND e.IsActive = 1 AND e.Role IN ('Admin', 'DC')
      WHERE a.PersonType = 'internal';`);
  const [employees, contractors, projects, dcs] = recordsets;
  const dcsByProject = new Map();
  for (const r of dcs) (dcsByProject.get(r.ProjectId) || dcsByProject.set(r.ProjectId, []).get(r.ProjectId)).push(r.PersonId);
  return {
    names: new Map([...employees, ...contractors].map((p) => [p.Id, p.Name])),
    projectRe: new Map(projects.map((p) => [p.Id, p.ReId])),
    dcsByProject,
  };
}

function buildTeam(r, dir) {
  const members = new Map();
  const add = (id, role, reviewed = false) => {
    const name = id && dir.names.get(id);
    if (!name) return;
    const m = members.get(id) || { id, name, roles: [], reviewed: false };
    if (!m.roles.includes(role)) m.roles.push(role);
    m.reviewed = m.reviewed || reviewed;
    members.set(id, m);
  };
  const reviewed = r.Step ? (r.ReviewedIds || '').split(',').filter(Boolean) : [];
  add(r.SubmittedBy, 'Submitted by');
  for (const id of r.ReviewerIds.split(',').filter(Boolean)) add(id, 'Engineer', reviewed.includes(id));
  // A sent file (Kind 'transfer') is only the sender and the recipients: no RE / DC hand-overs.
  if (r.Kind === 'transfer') return [...members.values()];
  add(r.ReId || dir.projectRe.get(r.ProjectId), 'RE');
  for (const id of dir.dcsByProject.get(r.ProjectId) || []) add(id, 'DC');
  return [...members.values()];
}

function mapDocumentRow(r, files, thread, memberReviews, fileHistory, teamDir, clientReviews, openedBy) {
  const docFiles = files[r.Id] || {};
  const doc = {
    id: r.Id,
    ref: r.Ref,
    project: r.ProjectId,
    type: r.Type,
    title: r.Title,
    disciplines: r.Disciplines.split(',').filter(Boolean),
    firm: r.FirmId,
    submittedBy: r.SubmittedBy,
    reviewers: r.ReviewerIds.split(',').filter(Boolean),
    status: r.Status,
    flow: r.Flow,
    priority: r.Priority,
    round: r.Round,
    category: r.Category,
    dueDays: r.DueDays,
    created: r.Created.toISOString(),
    updated: r.Updated.toISOString(),
    storage: r.Storage,
    inFile: mapFile(docFiles.in),
    outFile: mapFile(docFiles.out),
    thread: thread[r.Id] || [],
    activity: r.Activity || undefined,
    leadDays: r.LeadDays ?? undefined,
    material: r.Material || undefined,
    qty: r.Qty || undefined,
    mode: r.Mode,
    memberReviews: (memberReviews && memberReviews[r.Id]) || [],
    docNo: r.DocNo || undefined,
    originator: r.Originator || undefined,
    functional: r.Functional || undefined,
    spatial: r.Spatial || undefined,
    form: r.Form || undefined,
    discCode: r.DiscCode || undefined,
    stageCode: r.StageCode || undefined,
    stage: r.Stage || undefined,
    reasonForIssue: r.ReasonForIssue || undefined,
    createdByOrg: r.CreatedByOrg || undefined,
    revisions: mapRevisions((fileHistory && fileHistory[r.Id]) || [], r.Round, r.Flow, r.Status),
    // Site review workflow — absent on documents that predate it (single-decision review).
    step: r.Step || undefined,
    re: r.ReId || undefined,
    reviewedBy: r.Step ? (r.ReviewedIds || '').split(',').filter(Boolean) : undefined,
    team: teamDir ? buildTeam(r, teamDir) : [],
    // A contractor's request to withdraw a wrongly submitted document, until DC / a reviewer decides it.
    callback: r.CallbackAt ? { by: r.CallbackBy, at: r.CallbackAt.toISOString(), reason: r.CallbackReason || '' } : null,
    // The client's latest answer on the document's share link (POST /public/shares/{token}/response).
    clientReview: (clientReviews && clientReviews[r.Id]) || null,
    // Send files: a file sent to engineers outside the review workflow (Kind 'transfer').
    kind: r.Kind || undefined,
    source: r.Source || undefined,
    // Recipients of a sent file who have opened it (reviewedBy = marked it reviewed / seen).
    openedBy: r.Kind === 'transfer' ? (openedBy && openedBy[r.Id]) || [] : undefined,
  };
  // Whether the review outcome is back with the contractor (see utils/contractorView).
  doc.released = isReleased(doc);
  // The file the submitter sent this round (before any internal replace). Not
  // serialized: only the contractor view uses it.
  Object.defineProperty(doc, 'submittedFile', { value: mapFile(docFiles.firstIn), enumerable: false });
  return doc;
}

async function getLatestFiles(pool, docIds) {
  if (!docIds.length) return {};
  const request = pool.request();
  const ids = docIdFilter(request, 'f.DocumentId', docIds);
  const { recordset } = await request.query(
    `SELECT DocumentId, Kind, OriginalName, StoredName, Version, SizeLabel, UploadedAt, rn, rnFirst FROM (
       SELECT f.*, ROW_NUMBER() OVER (PARTITION BY f.DocumentId, f.Kind ORDER BY f.UploadedAt DESC, f.Id DESC) AS rn,
              ROW_NUMBER() OVER (PARTITION BY f.DocumentId, f.Kind ORDER BY f.UploadedAt ASC, f.Id ASC) AS rnFirst
       FROM dbo.DccDocumentFiles f
       JOIN dbo.DccDocuments d ON d.Id = f.DocumentId AND f.Version = d.Round
       WHERE ${ids.sql}
     ) x WHERE rn = 1 OR (rnFirst = 1 AND Kind = 'in')`
  );
  // in / out: the round's current files. firstIn: the round's first 'in' file — what was submitted.
  const byDoc = {};
  for (const r of recordset) {
    if (ids.keep && !ids.keep.has(r.DocumentId)) continue;
    byDoc[r.DocumentId] = byDoc[r.DocumentId] || {};
    // ROW_NUMBER() is a BIGINT, which the driver returns as a string.
    if (Number(r.rn) === 1) byDoc[r.DocumentId][r.Kind] = r;
    if (Number(r.rnFirst) === 1 && r.Kind === 'in') byDoc[r.DocumentId].firstIn = r;
  }
  return byDoc;
}

async function getInFileHistory(pool, docIds) {
  if (!docIds.length) return {};
  const request = pool.request();
  const ids = docIdFilter(request, 'f.DocumentId', docIds);
  // One row per revision: a file re-uploaded via POST /documents/:id/file adds a
  // newer row for the same round, and the newest is that round's file.
  const { recordset } = await request.query(
    `SELECT DocumentId, Version, OriginalName, UploadedAt FROM (
       SELECT f.*, ROW_NUMBER() OVER (PARTITION BY f.DocumentId, f.Version ORDER BY f.UploadedAt DESC, f.Id DESC) AS rn
       FROM dbo.DccDocumentFiles f
       WHERE f.Kind = 'in' AND ${ids.sql}
     ) x WHERE rn = 1
     ORDER BY DocumentId, Version ASC`
  );
  const byDoc = {};
  for (const r of recordset) {
    if (ids.keep && !ids.keep.has(r.DocumentId)) continue;
    (byDoc[r.DocumentId] = byDoc[r.DocumentId] || []).push({ version: r.Version, name: r.OriginalName, at: r.UploadedAt.toISOString() });
  }
  return byDoc;
}

// Every file stored for one document, newest first — including the copies a
// replace (POST /documents/:id/file) superseded, which are never deleted.
//   current  - the file the document shows now (newest of its kind in the current round)
//   replaces - for a re-upload within a round, the id of the file it took over from
// A 'File replaced' history entry's `at` equals the new file's uploadedAt.
async function listFiles(pool, docId) {
  const { recordset } = await pool.request().input('id', docId).query(
    `SELECT f.Id, f.Kind, f.OriginalName, f.StoredName, f.Version, f.SizeLabel, f.UploadedAt, d.Round
     FROM dbo.DccDocumentFiles f JOIN dbo.DccDocuments d ON d.Id = f.DocumentId
     WHERE f.DocumentId = @id
     ORDER BY f.UploadedAt DESC, f.Id DESC`
  );
  const files = recordset.map((r) => ({
    id: r.Id, kind: r.Kind, rev: r.Version, name: r.OriginalName, size: r.SizeLabel, url: r.StoredName,
    uploadedAt: r.UploadedAt.toISOString(), current: false, replaces: null,
  }));
  const seenCurrent = new Set();
  const previousInRound = new Map();
  // Oldest first, so each file's predecessor in its round is the one seen last.
  for (let i = files.length - 1; i >= 0; i--) {
    const f = files[i];
    const key = `${f.kind}|${f.rev}`;
    if (previousInRound.has(key)) f.replaces = previousInRound.get(key);
    previousInRound.set(key, f.id);
  }
  for (const f of files) {
    if (f.rev === recordset[0].Round && !seenCurrent.has(f.kind)) {
      f.current = true;
      seenCurrent.add(f.kind);
    }
  }
  return files;
}

async function getFile(pool, docId, fileId) {
  const id = Number(fileId);
  if (!Number.isInteger(id)) return null;
  const { recordset } = await pool.request().input('doc', docId).input('id', id).query(
    `SELECT Id, Kind, OriginalName, StoredName, Version, SizeLabel, UploadedAt FROM dbo.DccDocumentFiles
     WHERE DocumentId = @doc AND Id = @id`
  );
  const r = recordset[0];
  return r ? { id: r.Id, kind: r.Kind, rev: r.Version, name: r.OriginalName, size: r.SizeLabel, url: r.StoredName, uploadedAt: r.UploadedAt.toISOString() } : null;
}

/** Whether `user` may open this document — the same rule as the register list (documentScope). */
async function isVisible(pool, docId, user) {
  const request = pool.request();
  const scope = documentScope(new Filters(request, {}), user);
  request.input('docId', docId);
  const { recordset } = await request.query(`SELECT 1 AS ok FROM dbo.DccDocuments WHERE Id = @docId${scope ? ` AND ${scope}` : ''}`);
  return recordset.length > 0;
}

const DOC_COLUMNS = `Id, Ref, ProjectId, Type, Title, Disciplines, FirmId, SubmittedBy, ReviewerIds, Status, Flow,
  Priority, Round, Category, DueDays, Created, Updated, Storage, Activity, LeadDays, Material, Qty, Mode,
  DocNo, Originator, Functional, Spatial, Form, DiscCode, StageCode, Stage, ReasonForIssue, CreatedByOrg,
  Step, ReId, ReviewedIds, CallbackReason, CallbackBy, CallbackAt, Kind, Source`;

// SQL Server rejects a request with more than 2,100 parameters, and each id in
// an IN clause is one — so an unpaged list (thousands of docs once PowerDocs is
// migrated) loads its related rows a chunk of ids at a time.
const HYDRATE_CHUNK = 1000;

async function byChunks(ids, load) {
  // A big set is read in one pass without an id list (see utils/sql docIdFilter).
  if (ids.length > BULK_IDS) return ids.length ? load(ids) : {};
  const merged = {};
  for (let i = 0; i < ids.length; i += HYDRATE_CHUNK) {
    Object.assign(merged, await load(ids.slice(i, i + HYDRATE_CHUNK)));
  }
  return merged;
}

// Who opened each sent file: one 'Opened' history row per recipient (see transfer.service).
async function getOpenedBy(pool, docIds) {
  if (!docIds.length) return {};
  const request = pool.request();
  const ids = docIdFilter(request, 'DocumentId', docIds);
  const { recordset } = await request.query(
    `SELECT DISTINCT DocumentId, Actor FROM dbo.DccDocumentHistory WHERE Action = 'Opened' AND ${ids.sql}`,
  );
  const byDoc = {};
  for (const r of recordset) if (!ids.keep || ids.keep.has(r.DocumentId)) (byDoc[r.DocumentId] = byDoc[r.DocumentId] || []).push(r.Actor);
  return byDoc;
}

async function hydrate(pool, recordset) {
  const ids = recordset.map((r) => r.Id);
  const transferIds = recordset.filter((r) => r.Kind === 'transfer').map((r) => r.Id);
  const thread = require('./thread.model');
  const memberReview = require('./memberReview.model');
  const shareModel = require('./share.model');
  const [files, threadByDoc, memberReviewsByDoc, fileHistory, teamDir, clientReviews, openedBy] = await Promise.all([
    byChunks(ids, (c) => getLatestFiles(pool, c)), byChunks(ids, (c) => thread.getForDocuments(pool, c)),
    byChunks(ids, (c) => memberReview.getForDocuments(pool, c)), byChunks(ids, (c) => getInFileHistory(pool, c)),
    ids.length ? loadTeamDirectory(pool) : null,
    byChunks(ids, (c) => shareModel.latestForDocuments(pool, c)),
    byChunks(transferIds, (c) => getOpenedBy(pool, c)),
  ]);
  return recordset.map((r) => mapDocumentRow(r, files, threadByDoc, memberReviewsByDoc, fileHistory, teamDir, clientReviews, openedBy));
}

// Mirrors the client's overdue rule: In-Process and Math.round(days since Created) > DueDays.
const OVERDUE = "(Flow = 'In-Process' AND DATEADD(hour, DueDays * 24 + 12, Created) <= SYSUTCDATETIME())";

const SORTS = {
  created: 'Created', updated: 'Updated', ref: 'Ref', title: 'Title', status: 'Status', flow: 'Flow',
  priority: 'Priority', round: 'Round', type: 'Type', due: 'DATEADD(day, DueDays, Created)',
};

// Filters run in SQL first, so files/threads/reviews are only loaded for the rows returned.
// `viewer` (the signed-in user) limits the list to the documents they may see.
async function listFull(pool, query, viewer) {
  const request = pool.request();
  // A contractor filters and sorts on what they can see: the neutral status
  // until the review is released, and no internal team filters.
  const contractor = viewer?.role === 'Contractor';
  const col = contractor
    ? { status: CONTRACTOR_STATUS_SQL, flow: CONTRACTOR_FLOW_SQL, step: CONTRACTOR_STEP_SQL, re: '(NULL)', reviewers: "('')" }
    : { status: 'Status', flow: 'Flow', step: 'Step', re: 'ReId', reviewers: 'ReviewerIds' };
  const filters = new Filters(request, query)
    .search(['Ref', 'Title', 'DocNo'])
    .in('id', 'Id').in('project', 'ProjectId').in('status', col.status).in('flow', col.flow).in('type', 'Type')
    .in('category', 'Category').in('priority', 'Priority').in('firm', 'FirmId').in('submittedBy', 'SubmittedBy')
    .in('mode', 'Mode').in('stage', 'Stage').in('stageCode', 'StageCode').in('discCode', 'DiscCode')
    .in('originator', 'Originator').in('createdByOrg', 'CreatedByOrg').in('reasonForIssue', 'ReasonForIssue')
    .in('activity', 'Activity').in('step', col.step).in('re', col.re).intIn('round', 'Round').intIn('revision', 'Round', 1)
    .inCsv('discipline', 'Disciplines').inCsv('reviewer', col.reviewers)
    .dateRange('createdFrom', 'createdTo', 'Created').dateRange('updatedFrom', 'updatedTo', 'Updated')
    .flag('overdue', OVERDUE, `NOT ${OVERDUE}`);
  // kind=transfer: sent files only; kind=submittal: everything else.
  if (query.kind === 'transfer') filters.raw("Kind = 'transfer'");
  else if (query.kind === 'submittal') filters.raw('Kind IS NULL');
  const scope = viewer ? documentScope(filters, viewer) : null;
  if (scope) filters.raw(scope);
  const { rows, pagination } = await runList(request, {
    select: DOC_COLUMNS, from: 'dbo.DccDocuments', filters,
    orderBy: parseSort(query, contractor ? { ...SORTS, status: CONTRACTOR_STATUS_SQL, flow: CONTRACTOR_FLOW_SQL } : SORTS,
      { key: 'created', order: 'desc' }, 'Id'),
    paging: parsePaging(query),
  });
  return { items: await hydrate(pool, rows), pagination };
}

async function getByIdFull(pool, id) {
  const { recordset } = await pool.request().input('id', id).query(`SELECT ${DOC_COLUMNS} FROM dbo.DccDocuments WHERE Id = @id`);
  if (!recordset.length) return null;
  return (await hydrate(pool, recordset))[0];
}

async function insert(pool, doc) {
  await pool.request()
    .input('id', doc.id).input('ref', doc.ref).input('project', doc.project).input('type', doc.type)
    .input('title', doc.title).input('disciplines', doc.disciplines.join(',')).input('firm', doc.firm)
    .input('submittedBy', doc.submittedBy).input('reviewerIds', doc.reviewers.join(','))
    .input('status', doc.status).input('flow', doc.flow).input('priority', doc.priority)
    .input('round', doc.round).input('category', doc.category).input('dueDays', doc.dueDays)
    .input('created', doc.created).input('updated', doc.updated).input('storage', doc.storage)
    .input('activity', doc.activity || null).input('leadDays', doc.leadDays ?? null)
    .input('material', doc.material || null).input('qty', doc.qty || null).input('mode', doc.mode || 'review')
    .input('docNo', doc.docNo || null).input('originator', doc.originator || null).input('functional', doc.functional || null)
    .input('spatial', doc.spatial || null).input('form', doc.form || null).input('discCode', doc.discCode || null)
    .input('stageCode', doc.stageCode || null).input('stage', doc.stage || null)
    .input('reasonForIssue', doc.reasonForIssue || null).input('createdByOrg', doc.createdByOrg || null)
    .input('step', doc.step || null).input('reId', doc.re || null).input('reviewedIds', doc.step ? '' : null)
    .input('kind', doc.kind || null).input('source', doc.source || null)
    .query(`INSERT INTO dbo.DccDocuments (${DOC_COLUMNS})
            VALUES (@id, @ref, @project, @type, @title, @disciplines, @firm, @submittedBy, @reviewerIds, @status,
                    @flow, @priority, @round, @category, @dueDays, @created, @updated, @storage, @activity, @leadDays,
                    @material, @qty, @mode,
                    @docNo, @originator, @functional, @spatial, @form, @discCode, @stageCode, @stage, @reasonForIssue, @createdByOrg,
                    @step, @reId, @reviewedIds, NULL, NULL, NULL, @kind, @source)`);
}

/** Records (or with null clears) a contractor's callback request. */
async function setCallback(pool, id, callback) {
  await pool.request().input('id', id)
    .input('reason', callback?.reason ?? null).input('by', callback?.by ?? null).input('at', callback?.at ?? null)
    .query('UPDATE dbo.DccDocuments SET CallbackReason = @reason, CallbackBy = @by, CallbackAt = @at WHERE Id = @id');
}

async function setMode(pool, id, mode) {
  await pool.request().input('id', id).input('mode', mode).query('UPDATE dbo.DccDocuments SET Mode = @mode WHERE Id = @id');
}

async function insertFile(pool, file) {
  await pool.request()
    .input('doc', file.documentId).input('kind', file.kind).input('originalName', file.originalName)
    .input('storedName', file.storedName).input('version', file.version).input('sizeLabel', file.sizeLabel)
    .input('uploadedAt', file.uploadedAt)
    .query(`INSERT INTO dbo.DccDocumentFiles (DocumentId, Kind, OriginalName, StoredName, Version, SizeLabel, UploadedAt)
            VALUES (@doc, @kind, @originalName, @storedName, @version, @sizeLabel, @uploadedAt)`);
}

async function updateReview(pool, id, { status, flow, updated }) {
  await pool.request().input('id', id).input('status', status).input('flow', flow).input('updated', updated)
    .query('UPDATE dbo.DccDocuments SET Status = @status, Flow = @flow, Updated = @updated WHERE Id = @id');
}

async function resubmit(pool, id, { round, status, flow, updated }) {
  await pool.request().input('id', id).input('round', round).input('status', status).input('flow', flow).input('updated', updated)
    .query('UPDATE dbo.DccDocuments SET Round = @round, Status = @status, Flow = @flow, Updated = @updated WHERE Id = @id');
}

// Partial update for the review workflow — only the given fields change.
const WORKFLOW_FIELDS = {
  status: ['Status', (v) => v], flow: ['Flow', (v) => v], step: ['Step', (v) => v], re: ['ReId', (v) => v || null],
  reviewers: ['ReviewerIds', (v) => v.join(',')], reviewedBy: ['ReviewedIds', (v) => v.join(',')],
  round: ['Round', (v) => v], updated: ['Updated', (v) => v],
  dueDays: ['DueDays', (v) => v],
};
async function updateWorkflow(pool, id, fields) {
  const request = pool.request().input('id', id);
  const sets = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || !WORKFLOW_FIELDS[key]) continue;
    const [column, toDb] = WORKFLOW_FIELDS[key];
    request.input(key, toDb(value));
    sets.push(`${column} = @${key}`);
  }
  if (sets.length) await request.query(`UPDATE dbo.DccDocuments SET ${sets.join(', ')} WHERE Id = @id`);
}

async function touchUpdated(pool, id, updated) {
  await pool.request().input('id', id).input('updated', updated)
    .query('UPDATE dbo.DccDocuments SET Updated = @updated WHERE Id = @id');
}

async function countForProject(pool, projectId) {
  const { recordset } = await pool.request().input('project', projectId)
    .query('SELECT COUNT(*) AS n FROM dbo.DccDocuments WHERE ProjectId = @project');
  return recordset[0].n;
}

// Every table with a foreign key to DccDocuments (checked against
// sys.foreign_keys) — child rows go first, all in one transaction, so a
// failure leaves the document fully intact. DccNotificationReads hangs off
// DccNotifications, so its rows are cleared before the notifications.
// Stored files in Firebase Storage are left alone; transmittals keep their
// comma-list record of what was sent.
const CHILD_TABLES = [
  'DccDocumentFiles', 'DccDocumentThread', 'DccDocumentHistory', 'DccDocumentMarkups',
  'DccMemberReviews', 'DccNotifications', 'DccEmailLog', 'DccClientResponses', 'DccDocumentShares',
];

async function remove(pool, id) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx).input('id', id).query(
      'DELETE r FROM dbo.DccNotificationReads r JOIN dbo.DccNotifications n ON n.Id = r.NotificationId WHERE n.DocumentId = @id',
    );
    for (const table of CHILD_TABLES) {
      await new sql.Request(tx).input('id', id).query(`DELETE FROM dbo.${table} WHERE DocumentId = @id`);
    }
    await new sql.Request(tx).input('id', id).query('DELETE FROM dbo.DccDocuments WHERE Id = @id');
    await tx.commit();
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  }
}

module.exports = {
  mapDocumentRow, listFull, getByIdFull, insert, insertFile, listFiles, getFile, isVisible, updateReview, resubmit, touchUpdated, countForProject, setMode,
  updateWorkflow, remove, setCallback,
};
