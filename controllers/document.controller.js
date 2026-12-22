const path = require('path');
const crypto = require('crypto');
const { getPool } = require('../config/db');
const documentModel = require('../models/document.model');
const threadModel = require('../models/thread.model');
const historyModel = require('../models/history.model');
const projectModel = require('../models/project.model');
const lookupModel = require('../models/lookup.model');
const memberReviewModel = require('../models/memberReview.model');
const markupModel = require('../models/markup.model');
const notificationService = require('../services/notification.service');
const workflowService = require('../services/workflow.service');
const transferService = require('../services/transfer.service');
const chatModel = require('../models/chat.model');
const { broadcastMessage } = require('../realtime/chat.socket');
const emailLogModel = require('../models/emailLog.model');
const assignmentModel = require('../models/assignment.model');
const firmModel = require('../models/firm.model');
const { genId } = require('../utils/id');
const { withPagination } = require('../utils/listQuery');
const { buildPlaceholderPdf } = require('../db/pdfPlaceholder');
const {
  bucket, uploadBuffer, deleteFile, createUploadSession, uploadSessionOffset, describeStoredFile,
} = require('../config/firebase');
const { getPerson } = require('../utils/person');
const { actorRole, documentScope } = require('../utils/access');
const { isContractor, isReleased, RELEASED_SQL } = require('../utils/contractorView');
const { Filters } = require('../utils/listQuery');
const { sendMail } = require('../config/mailer');
const { FORM_CODE, ADISC, stageOf, stageCodeFor, buildDocNo } = require('../utils/docNumbering');
const { listZip, sendZipEntry, isZipName, ZipError } = require('../utils/zip');
const { sendFile, sendFileError } = require('../utils/fileProxy');

function normalizeRole(role) {
  return actorRole(role);
}

function sizeLabel(bytes) {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(1) + ' MB';
}

// Uploads straight to Firebase Storage — no local disk I/O — and returns the
// download URL + size label ready to hand to documentModel.insertFile().
async function storePlaceholder(docId, kind, version, title) {
  const buffer = buildPlaceholderPdf(title);
  const destination = `documents/${docId}/${kind}_v${version}_${crypto.randomUUID()}.pdf`;
  const url = await uploadBuffer(buffer, destination, 'application/pdf');
  return { url, size: sizeLabel(buffer.length) };
}

async function storeUploadedFile(docId, kind, version, file) {
  const ext = path.extname(file.originalname) || '.pdf';
  const destination = `documents/${docId}/${kind}_v${version}_${crypto.randomUUID()}${ext}`;
  const url = await uploadBuffer(file.buffer, destination, file.mimetype || 'application/pdf');
  return { url, size: sizeLabel(file.size) };
}

// ---- direct-to-storage uploads (web, up to 1 GB) ----
// The browser uploads straight to Firebase Storage through a resumable session
// this API opens, then passes the resulting `storagePath` to POST /documents.
// The multipart `file` field (50 MB, held in memory) stays for older clients.
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;
const UPLOAD_PREFIX = 'documents/uploads/';

function safeFileName(name) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\- ()&]+/g, '_').trim();
  return base.slice(-150) || 'file';
}

async function createUploadSessionHandler(req, res, next) {
  try {
    const { fileName, contentType, size, origin } = req.body || {};
    const bytes = Number(size);
    if (!fileName) return res.status(400).json({ error: 'fileName is required' });
    if (!Number.isFinite(bytes) || bytes <= 0) return res.status(400).json({ error: 'size must be a positive number of bytes' });
    if (bytes > MAX_UPLOAD_BYTES) return res.status(413).json({ error: 'File is larger than the 1 GB limit' });
    const storagePath = `${UPLOAD_PREFIX}${req.user.id}/${crypto.randomUUID()}/${safeFileName(fileName)}`;
    const uploadUrl = await createUploadSession(storagePath, contentType || 'application/octet-stream', origin || req.headers.origin);
    res.status(201).json({ uploadUrl, storagePath, maxBytes: MAX_UPLOAD_BYTES });
  } catch (err) {
    next(err);
  }
}

async function uploadStatusHandler(req, res, next) {
  try {
    const { uploadUrl, size } = req.body || {};
    // Only ever query our own bucket's upload sessions — never an arbitrary URL.
    const allowed = `https://storage.googleapis.com/upload/storage/v1/b/${bucket.name}/o?`;
    if (typeof uploadUrl !== 'string' || !uploadUrl.startsWith(allowed)) {
      return res.status(400).json({ error: 'Not an upload session of this bucket' });
    }
    const bytes = Number(size);
    if (!Number.isFinite(bytes) || bytes <= 0) return res.status(400).json({ error: 'size must be a positive number of bytes' });
    res.json(await uploadSessionOffset(uploadUrl, bytes));
  } catch (err) {
    next(err);
  }
}

// Validates a browser-uploaded object before a document points at it: it must
// sit under this user's upload prefix, exist, and be within the size limit.
async function resolveStoredUpload(req, storagePath) {
  const mine = `${UPLOAD_PREFIX}${req.user.id}/`;
  if (typeof storagePath !== 'string' || !storagePath.startsWith(mine) || storagePath.includes('..')) {
    return { error: 'storagePath is not one of your uploads' };
  }
  const stored = await describeStoredFile(storagePath);
  if (!stored) return { error: 'Uploaded file not found — upload it again' };
  if (stored.size > MAX_UPLOAD_BYTES) {
    await deleteFile(storagePath).catch(() => {});
    return { error: 'File is larger than the 1 GB limit' };
  }
  return { url: stored.url, size: sizeLabel(stored.size), name: path.basename(storagePath) };
}

// Multipart sends a repeated `reviewers` field as an array and a single one as
// a string; a comma-separated string is accepted too. `reviewer` (singular) is
// the original single-select field, still sent by older/mobile clients.
function parseReviewers(body) {
  const raw = body.reviewers ?? body.reviewer ?? [];
  const list = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map((x) => String(x).trim())
    .filter(Boolean);
  return [...new Set(list)];
}

// ReviewerIds is NVARCHAR(200) — the joined list has to fit.
const REVIEWER_IDS_MAX = 200;

async function createDocument(req, res, next) {
  try {
    const pool = await getPool();
    const body = req.body;
    const submittedBy = req.user.id;
    const projects = await projectModel.getAll(pool);
    const project = projects.find((p) => p.id === body.project);
    if (!project) return res.status(400).json({ error: `Unknown project ${body.project}` });

    // transfer=true: Send files — a file sent to engineers outside the review workflow.
    if (String(body.transfer) === 'true') return await createTransfer(req, res, pool, project);

    // archived=true files a past (pre-DCC) document straight into the archive:
    // completed flow, no review round, nobody notified. Used by the folder import.
    const archived = String(body.archived) === 'true';
    if (archived && req.user.role === 'Contractor') {
      return res.status(403).json({ error: 'Contractors cannot import past documents' });
    }
    const reviewers = parseReviewers(body);
    if (reviewers.join(',').length > REVIEWER_IDS_MAX) {
      return res.status(400).json({ error: 'Too many reviewers tagged on one document' });
    }
    let archivedStatus = null;
    if (archived) {
      archivedStatus = body.status || 'For Information';
      if (!(await lookupModel.getStatusByName(pool, archivedStatus))) {
        return res.status(400).json({ error: `Unknown status ${archivedStatus}` });
      }
    }
    let issuedAt = null;
    if (archived && body.issuedAt) {
      const d = new Date(body.issuedAt);
      if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'issuedAt must be a valid date' });
      issuedAt = d.toISOString();
    }

    // A file the browser already put in storage (direct upload) — checked
    // before anything is written so a bad path never leaves a half-made document.
    let directUpload = null;
    if (body.storagePath) {
      directUpload = await resolveStoredUpload(req, body.storagePath);
      if (directUpload.error) return res.status(400).json({ error: directUpload.error });
    }

    const docType = await lookupModel.getDocTypeByName(pool, body.type);
    const cnt = (await documentModel.countForProject(pool, body.project)) + 1;
    const ref = `${project.pid}-${docType?.refCode || 'DOC'}-${String(cnt).padStart(3, '0')}`;
    const category = docType?.category || 'Others';
    const now = new Date().toISOString();
    const created = issuedAt || now;

    // Aconex-style composed number — segments either come from the numbering
    // builder in the upload form (resolved against the project's own code
    // tables client-side) or fall back to a sane default here.
    // Clients that don't send segments (e.g. mobile) get the project's saved
    // Number builder defaults from Numbering & Config.
    const firmRow = body.firm ? await firmModel.getById(pool, body.firm) : null;
    const defaults = project.numberingConfig?.defaults || {};
    const originator = body.originator || defaults.originator || firmRow?.code || 'ARC';
    const functional = body.functional || defaults.functional || 'XXX';
    const spatial = body.spatial || defaults.spatial || 'XXX';
    const form = body.form || FORM_CODE[body.type] || defaults.form || 'DOC';
    const discCode = body.discCode || ADISC[body.discipline] || defaults.discipline || 'XXX';
    const stageCode = stageCodeFor(project.status);
    const stage = stageOf(project.status);
    const reasonForIssue = body.reasonForIssue || 'S01 - Issued for Approval';
    const docNo = buildDocNo({ proj: project.pid, orig: originator, func: functional, spatial, form, disc: discCode, num: cnt });

    const doc = {
      id: genId('d'), ref, project: body.project, type: body.type, title: body.title,
      disciplines: [body.discipline], firm: body.firm, submittedBy, reviewers,
      status: archivedStatus || 'Submitted', flow: archived ? 'Completed' : 'In-Process', priority: body.priority || 'Medium', round: 1, category,
      // New submissions follow the site review workflow; archive imports don't.
      step: archived ? null : reviewers.length ? 'engineers' : 'assign',
      dueDays: docType?.defaultDueDays ?? 14, created, updated: created, storage: `/${project.pid}/${category}/`,
      docNo, originator, functional, spatial, form, discCode, stageCode, stage, reasonForIssue,
      createdByOrg: firmRow?.name || 'Archcorp Architectural Engineering',
    };
    await documentModel.insert(pool, doc);

    let originalName;
    let stored;
    if (directUpload) {
      originalName = safeFileName(body.fileName || directUpload.name);
      stored = { url: directUpload.url, size: directUpload.size };
    } else if (req.file) {
      originalName = req.file.originalname;
      stored = await storeUploadedFile(doc.id, 'in', 1, req.file);
    } else {
      originalName = `${ref}_R1.pdf`;
      stored = await storePlaceholder(doc.id, 'in', 1, doc.title);
    }
    await documentModel.insertFile(pool, {
      documentId: doc.id, kind: 'in', originalName, storedName: stored.url, version: 1, sizeLabel: stored.size, uploadedAt: now,
    });

    const remarks = (body.remarks || '').trim();
    if (remarks) {
      await threadModel.insert(pool, {
        id: genId('sn'), documentId: doc.id, seqIndex: await threadModel.getNextSeqIndex(pool, doc.id),
        by: submittedBy, role: normalizeRole(req.user.role), type: 'comment', loc: null, status: null, txt: remarks, parent: null, at: now,
      });
    }

    const historyEntry = await historyModel.insert(pool, archived
      ? {
        id: genId('h'), doc: doc.id, project: body.project, at: now, action: 'Imported', actor: submittedBy,
        role: normalizeRole(req.user.role), round: 1, comment: `Past document filed to archive as ${archivedStatus}`,
      }
      : {
        id: genId('h'), doc: doc.id, project: body.project, at: now, action: 'Submitted', actor: submittedBy,
        role: normalizeRole(req.user.role), round: 1, comment: `Rev 1 submitted${remarks ? ': ' + remarks.slice(0, 40) : ''}`,
      });

    // Tagged engineers (or DC, when nobody was tagged) hear about it straight
    // away. The document is already saved, so a failed notification must not
    // turn the request into an error (the client would retry and duplicate it).
    if (!archived) await workflowService.onSubmitted(pool, req.user, { ...doc, docNo });

    const document = await documentModel.getByIdFull(pool, doc.id);
    res.status(201).json({ document, historyEntries: [historyEntry] });
  } catch (err) {
    next(err);
  }
}

// ---- Send files (services/transfer.service.js) ----
// One file per call: the web sends each picked file as its own POST /documents.
async function createTransfer(req, res, pool, project) {
  const body = req.body;
  const user = req.user;
  if (!(await transferService.canSend(pool, user, project.id))) {
    return res.status(403).json({ error: "Only an Admin or this project's Document Controller can send files" });
  }
  const recipients = parseReviewers(body);
  const check = await transferService.checkRecipients(pool, recipients);
  if (check.error) return res.status(400).json({ error: check.error });
  const { source, error: sourceError } = transferService.parseSource(body.source);
  if (sourceError) return res.status(400).json({ error: sourceError });
  const { dueDays, error: dueError } = transferService.parseDueDays(body.dueDate);
  if (dueError) return res.status(400).json({ error: dueError });
  const purpose = body.purpose === 'info' ? 'info' : 'review';
  if (body.purpose && !['info', 'review'].includes(body.purpose)) {
    return res.status(400).json({ error: "purpose must be 'review' or 'info'" });
  }

  let directUpload = null;
  if (body.storagePath) {
    directUpload = await resolveStoredUpload(req, body.storagePath);
    if (directUpload.error) return res.status(400).json({ error: directUpload.error });
  } else if (!req.file) {
    return res.status(400).json({ error: 'A file is required (storagePath from POST /documents/uploads, or file)' });
  }
  const originalName = directUpload ? safeFileName(body.fileName || directUpload.name) : req.file.originalname;
  const title = String(body.title || '').trim().slice(0, 400) || originalName.replace(/\.[^.]+$/, '');

  const firm = await transferService.internalFirmId(pool);
  const docType = body.type ? await lookupModel.getDocTypeByName(pool, body.type) : null;
  const cnt = (await documentModel.countForProject(pool, project.id)) + 1;
  const disciplines = body.discipline
    ? [body.discipline]
    : [...new Set(check.people.map((p) => p.disc).filter((d) => d && d !== '-'))];
  const now = new Date().toISOString();
  const doc = {
    id: genId('d'), ref: `${project.pid}-TRF-${String(cnt).padStart(3, '0')}`, project: project.id,
    type: docType?.name || String(body.type || '').trim().slice(0, 100) || 'Sent file', title, disciplines, firm,
    submittedBy: user.id, reviewers: recipients, status: transferService.PURPOSE_STATUS[purpose], flow: 'In-Process',
    priority: ['High', 'Medium', 'Low'].includes(body.priority) ? body.priority : 'Medium', round: 1,
    category: docType?.category || 'Others', dueDays, created: now, updated: now, storage: `/${project.pid}/Sent files/`,
    step: 'transfer', kind: transferService.KIND, source,
    docNo: String(body.externalRef || '').trim().slice(0, 150) || null,
    createdByOrg: String(body.fromOrg || '').trim().slice(0, 200) || null,
  };
  await documentModel.insert(pool, doc);

  const stored = directUpload ? { url: directUpload.url, size: directUpload.size } : await storeUploadedFile(doc.id, 'in', 1, req.file);
  await documentModel.insertFile(pool, {
    documentId: doc.id, kind: 'in', originalName, storedName: stored.url, version: 1, sizeLabel: stored.size, uploadedAt: now,
  });

  const note = String(body.remarks || '').trim();
  await transferService.addComment(pool, doc, user, note);
  const names = check.people.map((p) => p.name);
  const historyEntry = await transferService.addHistory(pool, doc, user, 'Sent',
    `Sent ${purpose === 'info' ? 'for information' : 'for review'} to ${names.length > 4 ? `${names.slice(0, 4).join(', ')} +${names.length - 4}` : names.join(', ')}`
    + `${source ? ` · ${source}${doc.docNo ? ` ${doc.docNo}` : ''}` : ''}`);
  await transferService.tellRecipients(pool, user, doc, recipients, { base: transferService.appUrl(req), note });

  const document = await documentModel.getByIdFull(pool, doc.id);
  return res.status(201).json({ document, historyEntries: [historyEntry] });
}

async function addComment(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const { txt, loc, page } = req.body;
    // Review points (snags) are raised by the internal team; a contractor posts comments.
    const isSnag = !!req.body.isSnag && !isContractor(req.user);
    const actorId = req.user.id;
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    const now = new Date().toISOString();
    const role = normalizeRole(req.user.role);
    await threadModel.insert(pool, {
      id: genId('sn'), documentId: id, seqIndex: await threadModel.getNextSeqIndex(pool, id),
      by: actorId, role, type: isSnag ? 'snag' : 'comment', loc: loc || null, page: loc ? (page || 1) : 1, status: isSnag ? 'open' : null,
      txt, parent: null, at: now,
    });
    await documentModel.touchUpdated(pool, id, now);
    const historyEntry = await historyModel.insert(pool, {
      id: genId('h'), doc: id, project: doc.project, at: now, action: isSnag ? 'Snag raised' : 'Comment added',
      actor: actorId, role, round: doc.round, comment: txt.slice(0, 60),
    });

    const document = await documentModel.getByIdFull(pool, id);
    res.json({ document, historyEntries: [historyEntry] });
  } catch (err) {
    next(err);
  }
}

async function addReply(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const { parentIndex, txt } = req.body;
    const now = new Date().toISOString();
    await threadModel.insert(pool, {
      id: genId('sn'), documentId: id, seqIndex: await threadModel.getNextSeqIndex(pool, id),
      by: req.user.id, role: normalizeRole(req.user.role), type: 'reply', loc: null, status: null, txt, parent: parentIndex, at: now,
    });
    await documentModel.touchUpdated(pool, id, now);
    const document = await documentModel.getByIdFull(pool, id);
    res.json({ document });
  } catch (err) {
    next(err);
  }
}

async function toggleThread(req, res, next) {
  try {
    const pool = await getPool();
    const { id, seqIndex } = req.params;
    const status = await threadModel.toggleStatus(pool, id, Number(seqIndex));
    if (status === null) return res.status(404).json({ error: 'Thread item not found' });
    await documentModel.touchUpdated(pool, id, new Date().toISOString());
    const document = await documentModel.getByIdFull(pool, id);
    res.json({ document, status });
  } catch (err) {
    next(err);
  }
}

async function review(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const { status, narration } = req.body;
    const actorId = req.user.id;
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    // Workflow documents: this endpoint is the RE's decision (kept so older
    // clients that only know /review still work); every other step has its
    // own action on POST /documents/{id}/workflow.
    if (doc.step) {
      const { historyEntries } = await workflowService.act(pool, req.user, doc, 'decide', req.body);
      const document = await documentModel.getByIdFull(pool, id);
      return res.json({ document, historyEntries });
    }

    const now = new Date().toISOString();
    const statusRow = await lookupModel.getStatusByName(pool, status);
    const flow = lookupModel.flowForStatus(status, statusRow);
    await documentModel.updateReview(pool, id, { status, flow, updated: now });

    const stored = await storePlaceholder(id, 'out', doc.round, `${doc.ref} — Reviewed`);
    await documentModel.insertFile(pool, {
      documentId: id, kind: 'out', originalName: `${doc.ref}_R${doc.round}_REVIEWED.pdf`, storedName: stored.url,
      version: doc.round, sizeLabel: stored.size, uploadedAt: now,
    });

    const role = normalizeRole(req.user.role);
    const trimmedNarration = (narration || '').trim();
    if (trimmedNarration) {
      await threadModel.insert(pool, {
        id: genId('sn'), documentId: id, seqIndex: await threadModel.getNextSeqIndex(pool, id),
        by: actorId, role, type: 'comment', loc: null, status: 'decision', txt: trimmedNarration, parent: null, at: now,
      });
    }

    const historyEntry = await historyModel.insert(pool, {
      id: genId('h'), doc: id, project: doc.project, at: now, action: status, actor: actorId, role,
      round: doc.round, comment: trimmedNarration || `Decision: ${status}`,
    });
    // The submitter hears of a decision; an in-review status stays internal (contractor view).
    const decided = isReleased({ step: null, flow, status });
    await workflowService.notify(pool, {
      to: [...(decided ? [doc.submittedBy] : []), ...doc.reviewers], from: actorId, doc, kind: 'decision',
      text: `${doc.docNo || doc.ref} — ${status}${trimmedNarration ? ': ' + trimmedNarration.slice(0, 100) : ''}`,
    });

    const document = await documentModel.getByIdFull(pool, id);
    res.json({ document, historyEntries: [historyEntry] });
  } catch (err) {
    next(err);
  }
}

// The next revision. Takes the contractor's new file (multipart `file`, or
// `storagePath` from a direct upload); a placeholder PDF is only used by older
// clients that send none, and only for documents outside the workflow.
async function resubmit(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const actorId = req.user.id;
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    if (doc.step) {
      if (doc.step !== 'revise') {
        return res.status(409).json({ error: 'Only a document returned for revision can be re-submitted', step: doc.step });
      }
      const allowed = req.user.role === 'Admin'
        || (req.user.role === 'DC' && (await assignmentModel.canAccessProject(pool, doc.project, req.user.id, req.user.role)))
        || (req.user.role === 'Contractor' && (!req.user.firm || req.user.firm === doc.firm));
      if (!allowed) return res.status(403).json({ error: 'Only the contractor (or DC on their behalf) can re-submit' });
    }

    let directUpload = null;
    if (req.body?.storagePath) {
      directUpload = await resolveStoredUpload(req, req.body.storagePath);
      if (directUpload.error) return res.status(400).json({ error: directUpload.error });
    }
    if (doc.step && !directUpload && !req.file) {
      return res.status(400).json({ error: 'The revised file is required (file or storagePath)' });
    }

    const now = new Date().toISOString();
    const round = doc.round + 1;
    let stored;
    let originalName;
    if (directUpload) {
      originalName = safeFileName(req.body.fileName || directUpload.name);
      stored = { url: directUpload.url, size: directUpload.size };
    } else if (req.file) {
      originalName = req.file.originalname;
      stored = await storeUploadedFile(id, 'in', round, req.file);
    } else {
      originalName = `${doc.ref}_R${round}.pdf`;
      stored = await storePlaceholder(id, 'in', round, doc.title);
    }

    if (doc.step) {
      await documentModel.updateWorkflow(pool, id, {
        round, status: 'Re-submitted', flow: 'In-Process', step: doc.reviewers.length ? 'engineers' : 'assign', reviewedBy: [], updated: now,
      });
    } else {
      await documentModel.resubmit(pool, id, { round, status: 'Submitted', flow: 'In-Process', updated: now });
    }
    await documentModel.insertFile(pool, {
      documentId: id, kind: 'in', originalName, storedName: stored.url, version: round, sizeLabel: stored.size, uploadedAt: now,
    });

    const remarks = (req.body?.remarks || '').trim();
    const role = normalizeRole(req.user.role);
    if (remarks) {
      await threadModel.insert(pool, {
        id: genId('sn'), documentId: id, seqIndex: await threadModel.getNextSeqIndex(pool, id),
        by: actorId, role, type: 'comment', loc: null, status: null, txt: remarks, parent: null, at: now,
      });
    }
    const historyEntry = await historyModel.insert(pool, {
      id: genId('h'), doc: id, project: doc.project, at: now, action: doc.step ? 'Re-submitted' : 'Submitted', actor: actorId, role, round,
      comment: `Rev ${round} re-submitted${remarks ? ': ' + remarks.slice(0, 60) : ' addressing prior comments'}`,
    });
    await workflowService.onResubmitted(pool, req.user, doc, round);

    const document = await documentModel.getByIdFull(pool, id);
    res.json({ document, historyEntries: [historyEntry] });
  } catch (err) {
    next(err);
  }
}

// Who may swap a document's file for an edited copy: the internal team on the
// document (staff submitter, tagged engineers, RE) and Admin / the project's DC.
// Not contractors — a wrong submission is withdrawn with a callback request.
async function canReplaceFile(pool, user, doc) {
  if (user.role === 'Admin') return true;
  if (user.role === 'Contractor') return false;
  if (doc.submittedBy === user.id || doc.reviewers.includes(user.id) || doc.re === user.id) return true;
  return user.role === 'DC' && assignmentModel.canAccessProject(pool, doc.project, user.id, user.role);
}

// POST /documents/:id/file — replaces the current file with an edited copy that
// was changed outside DCC (downloaded, shared, edited, sent back offline).
// Unlike resubmit, nothing moves: status, flow, step, round and Updated stay as
// they are. The new file is a new row for the same round, so it becomes the
// current file and the old one is kept (GET /documents/:id/files lists it).
// One "File replaced" history entry records the swap. `kind` 'in' (default) is
// the submitted file; 'out' is the reviewed/signed copy, and only if the
// current round has one. The file is an upload (storagePath or multipart
// `file`), or `fileId`: an earlier file of this document to restore.
async function replaceFile(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (!(await canReplaceFile(pool, req.user, doc))) {
      return res.status(403).json({ error: 'Only the internal document team or the DC can replace its file' });
    }
    const restoreFrom = req.body?.fileId != null && req.body.fileId !== '' ? await documentModel.getFile(pool, id, req.body.fileId) : null;
    if (req.body?.fileId != null && req.body.fileId !== '' && !restoreFrom) return res.status(400).json({ error: 'fileId is not a file of this document' });
    const kind = req.body?.kind || restoreFrom?.kind || 'in';
    if (!['in', 'out'].includes(kind)) return res.status(400).json({ error: "kind must be 'in' or 'out'" });
    const current = kind === 'out' ? doc.outFile : doc.inFile;
    if (kind === 'out' && !current) return res.status(409).json({ error: 'This document has no reviewed copy to replace' });
    if (restoreFrom && restoreFrom.kind !== kind) return res.status(400).json({ error: 'fileId is not a file of that kind' });
    if (restoreFrom && restoreFrom.url === current?.url) return res.status(409).json({ error: 'That file is already the current one' });

    let stored;
    let originalName;
    if (restoreFrom) {
      // Same stored object, new row: the restored copy becomes current again.
      originalName = restoreFrom.name;
      stored = { url: restoreFrom.url, size: restoreFrom.size };
    } else if (req.body?.storagePath) {
      const direct = await resolveStoredUpload(req, req.body.storagePath);
      if (direct.error) return res.status(400).json({ error: direct.error });
      originalName = safeFileName(req.body.fileName || direct.name);
      stored = { url: direct.url, size: direct.size };
    } else if (req.file) {
      originalName = req.file.originalname;
      stored = await storeUploadedFile(id, kind, doc.round, req.file);
    } else {
      return res.status(400).json({ error: 'The edited file is required (file or storagePath)' });
    }

    const now = new Date().toISOString();
    await documentModel.insertFile(pool, {
      documentId: id, kind, originalName, storedName: stored.url, version: doc.round, sizeLabel: stored.size, uploadedAt: now,
    });
    const note = String(req.body?.note || '').trim().slice(0, 500);
    const what = kind === 'out' ? 'Reviewed copy' : 'Document file';
    const historyEntry = await historyModel.insert(pool, {
      id: genId('h'), doc: id, project: doc.project, at: now, action: 'File replaced', actor: req.user.id,
      role: normalizeRole(req.user.role), round: doc.round,
      comment: restoreFrom
        ? `${what} restored by ${req.user.name}: ${current?.name || 'no file'} → ${originalName} (copy of R${restoreFrom.rev}, uploaded ${restoreFrom.uploadedAt.slice(0, 10)})${note ? ` — ${note}` : ''}`
        : `${what} re-uploaded by ${req.user.name}: ${current?.name || 'no file'} → ${originalName}${note ? ` — ${note}` : ''}`,
    });

    const document = await documentModel.getByIdFull(pool, id);
    res.json({ document, historyEntries: [historyEntry] });
  } catch (err) {
    next(err);
  }
}

// POST /documents/:id/workflow — one step of the site review workflow
// (services/workflow.service.js holds the rules for each action).
async function workflowAction(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const { action, ...body } = req.body || {};
    const result = await workflowService.act(pool, req.user, doc, action, body, { appUrl: transferService.appUrl(req) });
    const document = await documentModel.getByIdFull(pool, id);
    res.json({ document, ...result });
  } catch (err) {
    if (err.status === 409 && err.step !== undefined) return res.status(409).json({ error: err.message, step: err.step });
    next(err);
  }
}

async function setMode(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const { mode } = req.body;
    if (!['review', 'snagging'].includes(mode)) return res.status(400).json({ error: "mode must be 'review' or 'snagging'" });
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    await documentModel.setMode(pool, id, mode);
    const historyEntry = await historyModel.insert(pool, {
      id: genId('h'), doc: id, project: doc.project, at: new Date().toISOString(), action: 'Handling set',
      actor: req.user.id, role: normalizeRole(req.user.role), round: doc.round,
      comment: `Marked for ${mode === 'snagging' ? 'Snagging' : 'Review'} by ${req.user.name}`,
    });
    const document = await documentModel.getByIdFull(pool, id);
    res.json({ document, historyEntries: [historyEntry] });
  } catch (err) {
    next(err);
  }
}

async function addMemberReview(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const { verdict, comment } = req.body;
    if (!['endorse', 'object', 'comment'].includes(verdict)) return res.status(400).json({ error: 'Invalid verdict' });
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    await memberReviewModel.upsert(pool, id, req.user.id, verdict, comment || '');
    const historyEntry = await historyModel.insert(pool, {
      id: genId('h'), doc: id, project: doc.project, at: new Date().toISOString(), action: 'Member review',
      actor: req.user.id, role: normalizeRole(req.user.role), round: doc.round,
      comment: `${req.user.name}: ${verdict} — ${(comment || '').slice(0, 50)}`,
    });
    const document = await documentModel.getByIdFull(pool, id);
    res.json({ document, historyEntries: [historyEntry] });
  } catch (err) {
    next(err);
  }
}

async function list(req, res, next) {
  try {
    const pool = await getPool();
    const { items, pagination } = await documentModel.listFull(pool, req.query, req.user);
    res.json(withPagination({ documents: items }, pagination));
  } catch (err) {
    next(err);
  }
}

async function listHistory(req, res, next) {
  try {
    const pool = await getPool();
    // The timeline is internal: a contractor gets only their own actions.
    // Everyone but Admin gets only the documents they can see.
    const query = isContractor(req.user) ? { ...req.query, actor: req.user.id } : req.query;
    const { items, pagination } = await historyModel.list(pool, query, req.user);
    res.json(withPagination({ history: items }, pagination));
  } catch (err) {
    next(err);
  }
}

async function listMarkups(req, res, next) {
  try {
    const pool = await getPool();
    const { items, pagination } = await markupModel.list(pool, req.query);
    // Markups are internal until the review is released to the contractor.
    const allowed = isContractor(req.user) ? await releasedDocIds(pool, req.user) : null;
    const markups = {};
    for (const m of items) {
      if (!allowed || allowed.has(m.documentId)) markups[m.documentId] = m.marks;
    }
    res.json(withPagination({ markups }, pagination));
  } catch (err) {
    next(err);
  }
}

/** Ids of the documents a contractor can see whose review has been released to them. */
async function releasedDocIds(pool, user) {
  const request = pool.request();
  const scope = documentScope(new Filters(request, {}), user);
  const { recordset } = await request.query(`SELECT Id FROM dbo.DccDocuments WHERE ${RELEASED_SQL} = 1${scope ? ` AND ${scope}` : ''}`);
  return new Set(recordset.map((r) => r.Id));
}

async function saveMarkups(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const { marks } = req.body;
    if (isContractor(req.user)) return res.status(403).json({ error: 'Markups are made by the internal review team' });
    if (!Array.isArray(marks)) return res.status(400).json({ error: 'marks array is required' });
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const saved = await markupModel.save(pool, id, marks);
    const historyEntry = await historyModel.insert(pool, {
      id: genId('h'), doc: id, project: doc.project, at: new Date().toISOString(), action: 'Markup saved',
      actor: req.user.id, role: normalizeRole(req.user.role), round: doc.round,
      comment: `${marks.length} markup${marks.length !== 1 ? 's' : ''} added by ${req.user.name}`,
    });
    res.json({ marks: saved, historyEntries: [historyEntry] });
  } catch (err) {
    next(err);
  }
}

/** The project's internal team (no contractors — review requests and follow-ups are internal), minus `except`. */
async function internalMembers(pool, projectId, except) {
  return (await assignmentModel.getForProject(pool, projectId)).filter((m) => m.t !== 'contractor').map((m) => m.a).filter((pid) => pid !== except);
}

async function notifyTeam(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const members = await internalMembers(pool, doc.project, req.user.id);
    const label = doc.docNo || doc.ref;
    const now = new Date().toISOString();
    const notification = await notificationService.create(pool, {
      id: genId('n'), to: members, from: req.user.id, docId: id, project: doc.project,
      text: `${req.user.name} requests review of ${label}`, kind: 'review', at: now,
    });
    const message = await chatModel.insert(pool, {
      id: genId('m'), project: doc.project, by: 'ai', kind: 'ai', at: now,
      text: `${req.user.name} notified the team to review <b>${label}</b> — ${doc.title}.`,
    });
    const historyEntry = await historyModel.insert(pool, {
      id: genId('h'), doc: id, project: doc.project, at: now, action: 'Team notified', actor: req.user.id,
      role: normalizeRole(req.user.role), round: doc.round, comment: `${members.length} member(s) notified for review`,
    });
    broadcastMessage(message);
    res.status(201).json({ notification, message, historyEntries: [historyEntry] });
  } catch (err) {
    next(err);
  }
}

async function followUp(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const { summary } = req.body;
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const label = doc.docNo || doc.ref;
    const members = await internalMembers(pool, doc.project, req.user.id);
    const now = new Date().toISOString();
    const message = await chatModel.insert(pool, {
      id: genId('m'), project: doc.project, by: req.user.id, kind: 'msg', at: now,
      text: `Follow-up on ${label} (${doc.title}) — currently ${summary || ''}. Please advise status.`,
    });
    const notification = await notificationService.create(pool, {
      id: genId('n'), to: members, from: req.user.id, docId: id, project: doc.project,
      text: `Follow-up requested on ${label}`, kind: 'followup', at: now,
    });
    const historyEntry = await historyModel.insert(pool, {
      id: genId('h'), doc: id, project: doc.project, at: now, action: 'Follow-up', actor: req.user.id,
      role: normalizeRole(req.user.role), round: doc.round, comment: `Follow-up posted by ${req.user.name}`,
    });
    broadcastMessage(message);
    res.status(201).json({ notification, message, historyEntries: [historyEntry] });
  } catch (err) {
    next(err);
  }
}

// Firebase Storage doesn't send CORS headers for browser-side fetch(), so the
// markup export (which needs the raw PDF bytes to burn annotations onto it)
// fetches the file server-side here instead, where CORS doesn't apply.
// The file a GET /documents/:id/file* request names: `fileId` (any file of the
// document, current or earlier — see GET /documents/:id/files), else the
// current file of `which` ('in' default, 'out' the reviewed copy).
// Answers 404/403 itself and returns null when there is nothing to serve.
// Range requests from the PDF viewer ask for the same file many times in a
// row: its lookup (document + access check) is kept briefly per user. The
// viewer adds `v` (from the file's URL), so a replaced file is a new key.
const FILE_LOOKUP_TTL_MS = 60 * 1000;
const fileLookups = new Map();

async function requestedFile(pool, req, res) {
  const key = req.query.v && !req.query.entry
    ? [req.user.id, req.user.role, req.params.id, req.query.which || '', req.query.fileId || '', req.query.v].join('|')
    : null;
  const hit = key && fileLookups.get(key);
  if (hit && hit.until > Date.now()) return hit.file;
  const file = await lookupRequestedFile(pool, req, res);
  if (key && file) {
    if (fileLookups.size > 2000) fileLookups.clear();
    fileLookups.set(key, { file, until: Date.now() + FILE_LOOKUP_TTL_MS });
  }
  return file;
}

async function lookupRequestedFile(pool, req, res) {
  const { id } = req.params;
  const doc = await documentModel.getByIdFull(pool, id);
  if (!doc) return void res.status(404).json({ error: 'Document not found' });
  if (!(await documentModel.isVisible(pool, id, req.user))) return void res.status(403).json({ error: 'You do not have access to this document' });
  if (isContractor(req.user)) {
    // Contractor: their submitted file while in review; the current and reviewed copies once released.
    if (req.query.fileId) return void res.status(403).json({ error: 'Earlier files are visible to the internal team only' });
    const file = req.query.which === 'out' ? (doc.released ? doc.outFile : null) : (doc.released ? doc.inFile : doc.submittedFile || doc.inFile);
    if (!file?.url) return void res.status(404).json({ error: 'File not available' });
    return file;
  }
  if (req.query.fileId) {
    const file = await documentModel.getFile(pool, id, req.query.fileId);
    if (!file?.url) return void res.status(404).json({ error: 'File not found on this document' });
    return file;
  }
  const file = req.query.which === 'out' ? doc.outFile : doc.inFile;
  if (!file?.url) return void res.status(404).json({ error: 'File not available' });
  return file;
}

function sendZipError(err, res, next) {
  if (!(err instanceof ZipError)) return next(err);
  if (res.headersSent) return res.destroy();
  res.status(err.status).json({ error: err.message });
}

// GET /documents/:id/file — the file's bytes, through this API (no CORS on the
// file hosts). With `entry`, the file is a zip and only that file inside it is
// sent, as a download.
async function proxyFile(req, res, next) {
  try {
    const pool = await getPool();
    const file = await requestedFile(pool, req, res);
    if (!file) return;

    if (req.query.entry) {
      if (!isZipName(file.name)) return res.status(400).json({ error: 'This file is not a zip archive' });
      return await sendZipEntry(file.url, String(req.query.entry), res);
    }

    // Streamed through, never buffered — files can be up to 1 GB. Byte ranges
    // pass through for the PDF viewer; see utils/fileProxy.
    await sendFile(req, res, file.url, { defaultType: 'application/pdf' });
  } catch (err) {
    if (err instanceof ZipError) return sendZipError(err, res, next);
    sendFileError(err, res, next);
  }
}

// GET /documents/:id/file/entries — what is inside a zip file (same file
// selection as GET /documents/:id/file). Read from the end of the archive only.
async function zipEntries(req, res, next) {
  try {
    const pool = await getPool();
    const file = await requestedFile(pool, req, res);
    if (!file) return;
    if (!isZipName(file.name)) return res.status(400).json({ error: 'This file is not a zip archive' });
    const listing = await listZip(file.url);
    res.json({ file: { id: file.id ?? null, name: file.name, size: listing.size }, truncated: listing.truncated, entries: listing.entries });
  } catch (err) {
    sendZipError(err, res, next);
  }
}

// GET /documents/:id/files — every file this document has had, newest first,
// with the copies replaced by POST /documents/:id/file still downloadable.
async function listFiles(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    if (!(await documentModel.getByIdFull(pool, id))) return res.status(404).json({ error: 'Document not found' });
    if (isContractor(req.user) || !(await documentModel.isVisible(pool, id, req.user))) {
      return res.status(403).json({ error: 'The file history is visible to the internal team only' });
    }
    res.json({ files: await documentModel.listFiles(pool, id) });
  } catch (err) {
    next(err);
  }
}

async function sendEmailLog(req, res, next) {
  try {
    const pool = await getPool();
    const { id } = req.params;
    const { status, narration } = req.body;
    const doc = await documentModel.getByIdFull(pool, id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const firm = await firmModel.getById(pool, doc.firm);
    const submitter = await getPerson(pool, doc.submittedBy);
    const openPts = doc.thread.filter((t) => t.type === 'snag' && t.status === 'open');
    const subject = `[${doc.ref}] ${status} — ${doc.title}`;
    const body =
      `Dear ${submitter?.name || ''},\n\nDocument ${doc.ref} (${doc.title}) has been reviewed with the outcome: ${status}.\n\n` +
      (narration ? narration + '\n\n' : '') +
      (openPts.length ? `Open review points (${openPts.length}):\n` + openPts.map((s, i) => `${i + 1}. ${s.txt}`).join('\n') + '\n\n' : '') +
      `Please access the reviewed copy and full comment thread in the Archcorp DCC portal.\n\nRegards,\n${req.user.name}\nArchcorp`;
    let delivered = false;
    let deliveryError = null;
    if (submitter?.email) {
      try {
        await sendMail({ to: submitter.email, subject, text: body });
        delivered = true;
      } catch (err) {
        deliveryError = err.message;
        console.error(`[mailer] decision email to ${submitter.email} failed:`, err.message);
      }
    } else {
      deliveryError = 'Submitter has no email on file';
    }

    const email = await emailLogModel.insert(pool, {
      id: genId('em'), to: submitter?.email || '', firm: firm?.name || '', subject, body, doc: id,
      at: new Date().toISOString(), type: 'decision',
    });
    res.status(201).json({ email, delivered, deliveryError });
  } catch (err) {
    next(err);
  }
}

// Admin (DC) only — enforced on the route. Permanently removes the document
// and its files/thread/history/markups/notifications rows (see documentModel.remove).
async function removeDocument(req, res, next) {
  try {
    const pool = await getPool();
    const doc = await documentModel.getByIdFull(pool, req.params.id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (!(await workflowService.canDeleteDocument(pool, req.user, doc))) {
      return res.status(403).json({ error: 'Only an Admin, or a DC / reviewer on this document or its project, can delete it' });
    }
    await documentModel.remove(pool, doc.id);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
}

module.exports = {
  list, listHistory, createDocument, addComment, addReply, toggleThread, review, resubmit, workflowAction,
  setMode, addMemberReview, listMarkups, saveMarkups, notifyTeam, followUp, sendEmailLog, proxyFile,
  createUploadSession: createUploadSessionHandler, uploadStatus: uploadStatusHandler, removeDocument, replaceFile, zipEntries, listFiles,
};
