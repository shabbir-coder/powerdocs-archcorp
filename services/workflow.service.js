// Site review workflow (agreed with the site stakeholders, 2026-11):
//
//   assign     DC tags the engineers                (only when submitted with nobody tagged)
//   engineers  tagged engineers comment / mark snags, each clicks "Reviewed"
//   dc         all engineers done -> DC checks, forwards to the RE (or sends back)
//   re         RE decides: approve (signature stamped) / approve with comments
//              / revise and re-submit / reject
//   revise     contractor uploads the next revision -> back to "engineers"
//   approved   DC sends it to the contractor (transmittal + email + push)
//   sent       contractor accepts it
//   accepted   done
//
// "DC" = an Admin, or a DC-role employee on the document's project team.
// Every hand-over notifies the people who act next (saved + live + push), so no
// step depends on someone happening to open the register. Documents created
// before this existed have step = null and keep the old single-decision review.
const crypto = require('crypto');
const documentModel = require('../models/document.model');
const historyModel = require('../models/history.model');
const threadModel = require('../models/thread.model');
const projectModel = require('../models/project.model');
const employeeModel = require('../models/employee.model');
const lookupModel = require('../models/lookup.model');
const emailLogModel = require('../models/emailLog.model');
const notificationService = require('./notification.service');
const transmittalService = require('./transmittal.service');
const { decodeSignature, buildApprovedCopy } = require('./approvalStamp.service');
const { uploadBuffer } = require('../config/firebase');
const { sendMail } = require('../config/mailer');
const { getPerson } = require('../utils/person');
const assignmentModel = require('../models/assignment.model');
const { RE_ROLES, STAFF_ROLES, actorRole } = require('../utils/access');
const { genId } = require('../utils/id');
const transferService = require('./transfer.service');

const STEPS = ['assign', 'engineers', 'dc', 're', 'revise', 'approved', 'sent', 'accepted'];
const APPROVALS = ['Approved', 'Approved with Comments'];
const RETURNS = ['Revise and re-submit', 'Rejected'];
const DECISIONS = [...APPROVALS, ...RETURNS];
const REVIEWER_IDS_MAX = 200;

const STEP_LABELS = {
  assign: 'Assign engineers', engineers: 'Engineer review', dc: 'DC check', re: 'RE approval',
  revise: 'With contractor for revision', approved: 'Approved — to send', sent: 'Sent to contractor', accepted: 'Accepted by contractor',
};

function httpError(status, message, extra) {
  return Object.assign(new Error(message), { status, ...extra });
}

function roleLabel(user) {
  return actorRole(user.role);
}

function sizeLabel(bytes) {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(1) + ' MB';
}

function docLabel(doc) {
  return doc.docNo || doc.ref;
}

// ---- who to tell ----

/** DC = DCs and Admins on the project team; every active Admin if the team has none. */
async function dcFor(pool, projectId) {
  const { recordset } = await pool.request().input('project', projectId)
    .query(`SELECT a.PersonId FROM dbo.DccProjectAssignments a
            JOIN dbo.DccEmployees e ON e.Id = a.PersonId AND e.Role IN ('Admin', 'DC') AND e.IsActive = 1
            WHERE a.ProjectId = @project`);
  const ids = recordset.map((r) => r.PersonId);
  return ids.length ? ids : employeeModel.listActiveAdmins(pool);
}

/** The contractor side of a document: its submitter (if a contractor) plus the
 *  firm's contractors on the project team. */
async function contractorsFor(pool, doc) {
  const { recordset } = await pool.request().input('project', doc.project).input('firm', doc.firm).input('submitter', doc.submittedBy)
    .query(`SELECT c.Id FROM dbo.DccContractors c
            WHERE c.IsActive = 1 AND (
              c.Id = @submitter
              OR (c.FirmId = @firm AND EXISTS (SELECT 1 FROM dbo.DccProjectAssignments a WHERE a.ProjectId = @project AND a.PersonId = c.Id))
            )`);
  return recordset.map((r) => r.Id);
}

/** Saves + delivers one notification; never throws (the workflow step already happened). */
async function notify(pool, { to, from, doc, kind, text }) {
  const recipients = [...new Set((to || []).filter((id) => id && id !== from))];
  if (!recipients.length) return null;
  // DccNotifications.ToPersons is NVARCHAR(400) — split very long lists.
  const batches = [];
  let batch = [];
  for (const id of recipients) {
    if ([...batch, id].join(',').length > 400) {
      batches.push(batch);
      batch = [];
    }
    batch.push(id);
  }
  if (batch.length) batches.push(batch);
  try {
    for (const b of batches) {
      await notificationService.create(pool, {
        id: genId('n'), to: b, from, docId: doc.id, project: doc.project, text, kind, at: new Date().toISOString(),
      });
    }
  } catch (err) {
    console.error(`Workflow notification (${kind}) failed:`, err.message);
  }
  return recipients;
}

async function emailPeople(pool, personIds, { subject, body, doc, type }) {
  for (const id of personIds) {
    const person = await getPerson(pool, id);
    if (!person?.email) continue;
    try {
      await sendMail({ to: person.email, subject, text: `Dear ${person.name || ''},\n\n${body}` });
    } catch (err) {
      console.error(`[mailer] ${type} email to ${person.email} failed:`, err.message);
    }
    try {
      await emailLogModel.insert(pool, {
        id: genId('em'), to: person.email, firm: person.firm || '', subject, body, doc: doc.id, at: new Date().toISOString(), type,
      });
    } catch (err) {
      console.error('Email log failed:', err.message);
    }
  }
}

// ---- helpers ----

async function addHistory(pool, doc, user, action, comment, round = doc.round) {
  return historyModel.insert(pool, {
    id: genId('h'), doc: doc.id, project: doc.project, at: new Date().toISOString(), action, actor: user.id,
    role: roleLabel(user), round, comment,
  });
}

// `status` 'decision' marks the RE's decision narration — the one internal
// comment the contractor sees once the review is released to them.
async function addThreadComment(pool, doc, user, txt, status = null) {
  const text = (txt || '').trim();
  if (!text) return;
  await threadModel.insert(pool, {
    id: genId('sn'), documentId: doc.id, seqIndex: await threadModel.getNextSeqIndex(pool, doc.id),
    by: user.id, role: roleLabel(user), type: 'comment', loc: null, status, txt: text, parent: null, at: new Date().toISOString(),
  });
}

function requireStep(doc, ...steps) {
  if (!steps.includes(doc.step)) {
    throw httpError(409, `Not allowed while the document is at "${STEP_LABELS[doc.step] || doc.step}"`, { step: doc.step });
  }
}

/** True for an Admin, or a DC assigned to this document's project. */
async function isDcFor(pool, user, doc) {
  if (user.role === 'Admin') return true;
  return user.role === 'DC' && assignmentModel.canAccessProject(pool, doc.project, user.id, user.role);
}

async function requireDc(pool, user, doc) {
  if (!(await isDcFor(pool, user, doc))) throw httpError(403, "Only this project's Document Controller can do this");
}

function parsePeople(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return [...new Set(list.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))];
}

async function assertEngineers(pool, ids) {
  if (!ids.length) throw httpError(400, 'reviewers (one or more engineer ids) is required');
  if (ids.join(',').length > REVIEWER_IDS_MAX) throw httpError(400, 'Too many engineers tagged on one document');
  for (const id of ids) {
    const emp = await employeeModel.findActiveById(pool, id);
    if (!emp) throw httpError(400, `Unknown or inactive engineer ${id}`);
  }
}

async function resolveRe(pool, doc, requested) {
  const project = await projectModel.getById(pool, doc.project);
  const reId = (typeof requested === 'string' && requested.trim()) || doc.re || project?.re;
  if (!reId) throw httpError(400, 'No RE set for this project — choose one (re) or set it in Project Master');
  const emp = await employeeModel.findActiveById(pool, reId);
  if (!emp || !RE_ROLES.includes(emp.role)) throw httpError(400, `${reId} is not an active Admin/DC/Reviewer`);
  return emp;
}

async function saveSignature(user, buffer) {
  const ext = buffer[0] === 0x89 ? 'png' : 'jpg';
  return uploadBuffer(buffer, `signatures/${user.id}_${crypto.randomUUID()}.${ext}`, ext === 'png' ? 'image/png' : 'image/jpeg');
}

async function loadSignature(pool, user, dataUrl, keep) {
  if (dataUrl !== undefined && dataUrl !== null && dataUrl !== '') {
    const buf = decodeSignature(dataUrl);
    if (!buf) throw httpError(400, 'signature must be a PNG or JPEG data URL');
    if (buf.length > 1024 * 1024) throw httpError(400, 'signature image is too large (max 1 MB)');
    if (keep !== false) await employeeModel.setSignatureUrl(pool, user.id, await saveSignature(user, buf));
    return buf;
  }
  const saved = await employeeModel.getSignatureUrl(pool, user.id);
  if (!saved) return null;
  const res = await fetch(saved).catch(() => null);
  return res?.ok ? Buffer.from(await res.arrayBuffer()) : null;
}

// ---- actions ----

/** DC tags (or re-tags) the engineers. */
async function assign(pool, user, doc, body) {
  await requireDc(pool, user, doc);
  requireStep(doc, 'assign', 'engineers', 'dc');
  const reviewers = parsePeople(body.reviewers);
  await assertEngineers(pool, reviewers);
  const added = reviewers.filter((id) => !doc.reviewers.includes(id));
  const reviewedBy = (doc.reviewedBy || []).filter((id) => reviewers.includes(id));
  // Everyone left on the list has already reviewed -> it's DC's turn again.
  const allDone = reviewers.every((id) => reviewedBy.includes(id));
  await documentModel.updateWorkflow(pool, doc.id, {
    reviewers, reviewedBy, step: allDone ? 'dc' : 'engineers',
    status: allDone ? 'Reviewed' : doc.round > 1 ? 'Re-submitted' : 'Under Review', updated: new Date().toISOString(),
  });
  await addThreadComment(pool, doc, user, body.comment);
  const names = await Promise.all(reviewers.map(async (id) => (await getPerson(pool, id))?.name || id));
  const h = await addHistory(pool, doc, user, 'Engineers assigned', names.join(', '));
  await notify(pool, { to: added, from: user.id, doc, kind: 'review', text: `${user.name} assigned you to review ${docLabel(doc)} — ${doc.title}` });
  return [h];
}

/** A tagged engineer finishes their review. The last one hands it to DC. */
async function markReviewed(pool, user, doc, body) {
  requireStep(doc, 'engineers');
  if (!doc.reviewers.includes(user.id)) throw httpError(403, 'Only an engineer tagged on this document can mark it reviewed');
  await addThreadComment(pool, doc, user, body.comment);
  const reviewedBy = [...new Set([...(doc.reviewedBy || []), user.id])];
  const allDone = doc.reviewers.every((id) => reviewedBy.includes(id));
  const now = new Date().toISOString();
  await documentModel.updateWorkflow(pool, doc.id, {
    reviewedBy, step: allDone ? 'dc' : 'engineers', status: allDone ? 'Reviewed' : 'Under Review', updated: now,
  });
  const openSnags = doc.thread.filter((t) => t.type === 'snag' && t.status === 'open').length;
  const h = await addHistory(pool, doc, user, 'Reviewed by engineer',
    `${user.name} marked review complete (${reviewedBy.length}/${doc.reviewers.length})${allDone ? ' — sent to DC' : ''}`);
  if (allDone) {
    await notify(pool, {
      to: await dcFor(pool, doc.project), from: user.id, doc, kind: 'reviewed',
      text: `${docLabel(doc)} reviewed by all engineers${openSnags ? ` (${openSnags} open snag${openSnags > 1 ? 's' : ''})` : ''} — ready to forward to RE`,
    });
  }
  return [h];
}

/** DC forwards to the RE — from "dc", or early from "engineers". */
async function forward(pool, user, doc, body) {
  await requireDc(pool, user, doc);
  requireStep(doc, 'dc', 'engineers');
  const re = await resolveRe(pool, doc, body.re);
  await addThreadComment(pool, doc, user, body.comment);
  await documentModel.updateWorkflow(pool, doc.id, { re: re.id, step: 're', status: 'With RE', updated: new Date().toISOString() });
  const early = doc.step === 'engineers' ? ' (before all engineers finished)' : '';
  const h = await addHistory(pool, doc, user, 'Forwarded to RE', `Sent to ${re.name} for approval${early}`);
  await notify(pool, { to: [re.id], from: user.id, doc, kind: 'approval', text: `${user.name} sent ${docLabel(doc)} — ${doc.title} for your approval` });
  // Internal progress: told to a staff submitter only — a contractor sees nothing until the review is released.
  if (await employeeModel.findActiveById(pool, doc.submittedBy)) {
    await notify(pool, { to: [doc.submittedBy], from: user.id, doc, kind: 'status', text: `${docLabel(doc)} is now with the RE for approval` });
  }
  return [h];
}

/** DC sends it back to the engineers (from DC check, or pulled back from the RE). */
async function sendBack(pool, user, doc, body) {
  await requireDc(pool, user, doc);
  requireStep(doc, 'dc', 're');
  const comment = (body.comment || '').trim();
  if (!comment) throw httpError(400, 'comment (what the engineers should look at) is required');
  await addThreadComment(pool, doc, user, comment);
  await documentModel.updateWorkflow(pool, doc.id, { reviewedBy: [], step: 'engineers', status: 'Under Review', updated: new Date().toISOString() });
  const h = await addHistory(pool, doc, user, 'Returned to engineers', comment.slice(0, 200));
  await notify(pool, { to: doc.reviewers, from: user.id, doc, kind: 'returned', text: `${user.name} sent ${docLabel(doc)} back for another look: ${comment.slice(0, 120)}` });
  if (doc.step === 're' && doc.re) {
    await notify(pool, { to: [doc.re], from: user.id, doc, kind: 'status', text: `${docLabel(doc)} was pulled back to the engineers by ${user.name}` });
  }
  return [h];
}

/** The RE's decision. Approvals need a signature, stamped onto the reviewed copy. */
async function decide(pool, user, doc, body) {
  requireStep(doc, 're');
  if (doc.re !== user.id) throw httpError(403, 'Only the RE this document was sent to can decide it');
  const status = body.status;
  if (!DECISIONS.includes(status)) throw httpError(400, `status must be one of: ${DECISIONS.join(', ')}`);
  const narration = (body.narration || '').trim();
  const approved = APPROVALS.includes(status);
  const now = new Date().toISOString();
  const statusRow = await lookupModel.getStatusByName(pool, status);

  let signedNote = '';
  if (approved) {
    const signature = await loadSignature(pool, user, body.signature, body.saveSignature);
    if (!signature) throw httpError(400, 'A signature is required to approve — draw or upload one (signature)');
    const copy = await buildApprovedCopy({
      fileUrl: doc.inFile?.url, fileName: doc.inFile?.name, signature,
      info: { status, code: statusRow?.reviewCode || '', reName: user.name, at: now, docLabel: docLabel(doc), title: doc.title, round: doc.round, narration },
    });
    const url = await uploadBuffer(copy.buffer, `documents/${doc.id}/out_v${doc.round}_${crypto.randomUUID()}.pdf`, 'application/pdf');
    await documentModel.insertFile(pool, {
      documentId: doc.id, kind: 'out', originalName: `${docLabel(doc)}_R${doc.round}_${copy.stamped ? 'SIGNED' : 'APPROVAL'}.pdf`,
      storedName: url, version: doc.round, sizeLabel: sizeLabel(copy.buffer.length), uploadedAt: now,
    });
    signedNote = copy.stamped ? ' — signed copy stamped' : ' — approval sheet signed';
  }

  await addThreadComment(pool, doc, user, narration, 'decision');
  await documentModel.updateWorkflow(pool, doc.id, {
    status, flow: statusRow?.isCompletedFlow ? 'Completed' : 'In-Process', step: approved ? 'approved' : 'revise', updated: now,
  });
  const h = await addHistory(pool, doc, user, status, `RE decision${signedNote}${narration ? ': ' + narration.slice(0, 160) : ''}`);

  const dc = await dcFor(pool, doc.project);
  if (approved) {
    await notify(pool, { to: dc, from: user.id, doc, kind: 'decision', text: `${user.name} ${status.toLowerCase()} ${docLabel(doc)} — ready to send to the contractor` });
    await notify(pool, { to: doc.reviewers, from: user.id, doc, kind: 'decision', text: `${docLabel(doc)} — ${status} by the RE` });
  } else {
    const contractors = await contractorsFor(pool, doc);
    const openSnags = doc.thread.filter((t) => t.type === 'snag' && t.status === 'open');
    const text = `${docLabel(doc)} — ${status}. ${openSnags.length ? `${openSnags.length} snag point(s) to address. ` : ''}Please revise and re-submit.`;
    await notify(pool, { to: contractors, from: user.id, doc, kind: 'revise', text });
    await notify(pool, { to: [...dc, ...doc.reviewers], from: user.id, doc, kind: 'decision', text: `${user.name} returned ${docLabel(doc)}: ${status}` });
    await emailPeople(pool, contractors, {
      doc, type: 'decision', subject: `[${docLabel(doc)}] ${status} — ${doc.title}`,
      body: `Document ${docLabel(doc)} (${doc.title}) has been reviewed by the RE with the outcome: ${status}.\n\n` +
        (narration ? narration + '\n\n' : '') +
        (openSnags.length ? `Open snag points (${openSnags.length}):\n${openSnags.map((s, i) => `${i + 1}. ${s.txt}`).join('\n')}\n\n` : '') +
        'Please address the comments and re-submit the next revision in the Archcorp DCC portal.\n\nRegards,\nArchcorp',
    });
  }
  return [h];
}

/** DC issues the approved document to the contractor. */
async function sendToContractor(pool, user, doc, body) {
  await requireDc(pool, user, doc);
  requireStep(doc, 'approved');
  const to = parsePeople(body.to);
  const recipients = to.length ? to : await contractorsFor(pool, doc);
  if (!recipients.length) throw httpError(400, 'No contractor found for this document — pass to (person ids)');
  const result = await transmittalService.issue(pool, {
    projectId: doc.project, sender: user, purpose: body.purpose || `${doc.status} — issued to contractor`,
    to: recipients, docs: [doc.id], remarks: body.remarks, mailType: 'Transmittal',
  });
  await documentModel.updateWorkflow(pool, doc.id, { step: 'sent', updated: new Date().toISOString() });
  await notify(pool, {
    to: recipients, from: user.id, doc, kind: 'sent',
    text: `${docLabel(doc)} — ${doc.status}. Issued to you on ${result.transmittal.number}; please review and accept`,
  });
  return { historyEntries: result.historyEntries, transmittal: result.transmittal, emails: result.emails };
}

/** Contractor (or DC on their behalf) accepts the approved document. */
async function accept(pool, user, doc, body) {
  requireStep(doc, 'sent');
  if (user.role === 'Contractor') {
    if (user.firm && user.firm !== doc.firm) throw httpError(403, 'This document belongs to another contractor');
  } else if (!(await isDcFor(pool, user, doc))) {
    throw httpError(403, 'Only the contractor (or DC on their behalf) can accept');
  }
  await addThreadComment(pool, doc, user, body.comment);
  await documentModel.updateWorkflow(pool, doc.id, { step: 'accepted', flow: 'Completed', updated: new Date().toISOString() });
  const onBehalf = user.role === 'Contractor' ? '' : ' (recorded by DC)';
  const h = await addHistory(pool, doc, user, 'Accepted by contractor', `${user.name} accepted ${doc.status}${onBehalf}`);
  await notify(pool, {
    to: [...(await dcFor(pool, doc.project)), doc.re].filter(Boolean), from: user.id, doc, kind: 'accepted',
    text: `${docLabel(doc)} accepted by ${user.name}${onBehalf}`,
  });
  return [h];
}

/** DC adds one person to a document's team, from the register's Team list.
 *  Unlike assign, this works at any step and on documents that predate the
 *  workflow (Step NULL), so the migrated PowerDocs documents can get an
 *  engineer or an RE too. `as` is 'engineer' or 're'. A DC is project-level
 *  (DCs/Admins on the project team), so it's added with POST /projects/{id}/team. */
async function addMember(pool, user, doc, body) {
  await requireDc(pool, user, doc);
  const as = body.as;
  const personId = typeof body.person === 'string' ? body.person.trim() : '';
  if (!['engineer', 're'].includes(as)) throw httpError(400, "as must be 'engineer' or 're'");
  if (!personId) throw httpError(400, 'person (an employee id) is required');
  const emp = await employeeModel.findActiveById(pool, personId);
  if (!emp) throw httpError(400, `Unknown or inactive employee ${personId}`);
  const now = new Date().toISOString();

  if (as === 'engineer') {
    if (doc.reviewers.includes(personId)) throw httpError(409, `${emp.name} is already an engineer on this document`);
    const reviewers = [...doc.reviewers, personId];
    if (reviewers.join(',').length > REVIEWER_IDS_MAX) throw httpError(400, 'Too many engineers tagged on one document');
    const fields = { reviewers, updated: now };
    // Before the RE has it, a new engineer joins the review: an "all reviewed"
    // document goes back to engineer review until they've marked it too.
    if (doc.step === 'assign' || doc.step === 'dc') {
      fields.step = 'engineers';
      fields.status = doc.round > 1 ? 'Re-submitted' : 'Under Review';
    }
    await documentModel.updateWorkflow(pool, doc.id, fields);
    await addThreadComment(pool, doc, user, body.comment);
    const h = await addHistory(pool, doc, user, 'Engineer added', `${emp.name} added as engineer`);
    await notify(pool, { to: [personId], from: user.id, doc, kind: 'review', text: `${user.name} added you to review ${docLabel(doc)} — ${doc.title}` });
    return [h];
  }

  // as === 're'
  if (!RE_ROLES.includes(emp.role)) throw httpError(400, `${emp.name} is not an Admin/DC/Reviewer and can't be the RE`);
  if (['approved', 'sent', 'accepted'].includes(doc.step)) {
    throw httpError(409, `The RE has already decided this document ("${STEP_LABELS[doc.step]}")`, { step: doc.step });
  }
  if (doc.re === personId) throw httpError(409, `${emp.name} is already the RE on this document`);
  const previous = doc.re;
  await documentModel.updateWorkflow(pool, doc.id, { re: personId, updated: now });
  await addThreadComment(pool, doc, user, body.comment);
  const h = await addHistory(pool, doc, user, 'RE assigned', `${emp.name} set as RE${previous ? ' (replacing the previous RE)' : ''}`);
  if (doc.step === 're') {
    // It's already waiting on the RE: hand it straight to the new one.
    await notify(pool, { to: [personId], from: user.id, doc, kind: 'approval', text: `${user.name} sent ${docLabel(doc)} — ${doc.title} for your approval` });
    if (previous) await notify(pool, { to: [previous], from: user.id, doc, kind: 'status', text: `${docLabel(doc)} was reassigned to ${emp.name} for approval` });
  } else {
    await notify(pool, { to: [personId], from: user.id, doc, kind: 'status', text: `${user.name} made you the RE for ${docLabel(doc)} — ${doc.title}` });
  }
  return [h];
}

// ---- callback: the contractor withdraws a wrongly submitted document ----

/** Admin; or a DC / reviewer who can see the document (its project team, or tagged on it). */
async function canDeleteDocument(pool, user, doc) {
  if (user.role === 'Admin') return true;
  return STAFF_ROLES.includes(user.role) && documentModel.isVisible(pool, doc.id, user);
}

/** Until it has been issued back to them (sent / accepted, or a completed older document). */
function callbackOpen(doc) {
  return doc.step ? !['sent', 'accepted'].includes(doc.step) : doc.flow !== 'Completed';
}

/** Contractor asks to withdraw the document (wrong file / wrong document submitted). */
async function requestCallback(pool, user, doc, body) {
  if (user.role !== 'Contractor') throw httpError(403, 'Only the contractor can request a callback — staff can delete the document');
  if (doc.submittedBy !== user.id && !(user.firm && user.firm === doc.firm)) throw httpError(403, 'This document belongs to another contractor');
  if (doc.callback) throw httpError(409, 'A callback is already requested for this document');
  if (!callbackOpen(doc)) throw httpError(409, 'This document has already been issued back to you — it can no longer be called back');
  const reason = String(body.reason || '').trim().slice(0, 500);
  if (!reason) throw httpError(400, 'reason (why the document should be withdrawn) is required');
  const now = new Date().toISOString();
  await documentModel.setCallback(pool, doc.id, { by: user.id, at: now, reason });
  const h = await addHistory(pool, doc, user, 'Callback requested', reason);
  await notify(pool, {
    to: [...(await dcFor(pool, doc.project)), ...doc.reviewers, doc.re].filter(Boolean), from: user.id, doc, kind: 'callback',
    text: `${user.name} asked to call back ${docLabel(doc)} — ${doc.title}: ${reason.slice(0, 120)}`,
  });
  return [h];
}

async function requireCallbackDecider(pool, user, doc) {
  if (!doc.callback) throw httpError(409, 'No callback is requested for this document');
  if (!(await canDeleteDocument(pool, user, doc))) throw httpError(403, 'Only the DC or a reviewer on this document can decide a callback');
}

/** DC / reviewer keeps the document: the request is cleared and the contractor told why. */
async function rejectCallback(pool, user, doc, body) {
  await requireCallbackDecider(pool, user, doc);
  const comment = String(body.comment || '').trim().slice(0, 500);
  await documentModel.setCallback(pool, doc.id, null);
  const h = await addHistory(pool, doc, user, 'Callback rejected', comment || `Callback request kept by ${user.name}`);
  await notify(pool, {
    to: [...new Set([doc.callback.by, ...(await contractorsFor(pool, doc))])], from: user.id, doc, kind: 'callback',
    text: `Callback of ${docLabel(doc)} was not approved — the document stays in review${comment ? `: ${comment.slice(0, 120)}` : ''}`,
  });
  return [h];
}

/** DC / reviewer approves: the document is deleted. Notifications carry no docId (it no longer exists). */
async function approveCallback(pool, user, doc) {
  await requireCallbackDecider(pool, user, doc);
  const label = docLabel(doc);
  const at = new Date().toISOString();
  const tell = async (to, text) => {
    const recipients = [...new Set(to.filter((id) => id && id !== user.id))];
    if (!recipients.length) return;
    try {
      await notificationService.create(pool, { id: genId('n'), to: recipients, from: user.id, docId: null, project: doc.project, text, kind: 'callback', at });
    } catch (err) {
      console.error('Callback notification failed:', err.message);
    }
  };
  await documentModel.remove(pool, doc.id);
  await tell([doc.callback.by, ...(await contractorsFor(pool, doc))], `Callback approved — ${label} (${doc.title}) has been withdrawn`);
  await tell([...(await dcFor(pool, doc.project)), ...doc.reviewers, doc.re],
    `${label} — ${doc.title} was withdrawn at the contractor's request (approved by ${user.name})`);
  return { historyEntries: [], deleted: true };
}

const ACTIONS = {
  assign, reviewed: markReviewed, forward, 'send-back': sendBack, decide, 'send-to-contractor': sendToContractor, accept,
  'add-member': addMember,
};
// Actions that also work on documents from before the workflow (Step NULL).
const ANY_DOCUMENT_ACTIONS = {
  'add-member': addMember, 'request-callback': requestCallback, 'approve-callback': approveCallback, 'reject-callback': rejectCallback,
};

/** Runs one workflow action; returns { historyEntries, ...extra }.
 *  `ctx.appUrl` is the web app's address, for links in emails. */
async function act(pool, user, doc, action, body = {}, ctx = {}) {
  // A sent file (Send files) has its own small set of actions.
  if (transferService.isTransfer(doc)) {
    const result = await transferService.act(pool, user, doc, action, body, ctx);
    return Array.isArray(result) ? { historyEntries: result } : result;
  }
  if (action === 'transfer-opened' || action === 'transfer-reviewed') {
    throw httpError(409, 'This document is not a sent file');
  }
  if (ANY_DOCUMENT_ACTIONS[action]) {
    const result = await ANY_DOCUMENT_ACTIONS[action](pool, user, doc, body);
    return Array.isArray(result) ? { historyEntries: result } : result;
  }
  if (!doc.step) throw httpError(409, 'This document predates the site review workflow — use POST /documents/{id}/review');
  const fn = ACTIONS[action];
  if (!fn) throw httpError(400, `action must be one of: ${[...new Set([...Object.keys(ACTIONS), ...Object.keys(ANY_DOCUMENT_ACTIONS)])].join(', ')}`);
  const result = await fn(pool, user, doc, body);
  return Array.isArray(result) ? { historyEntries: result } : result;
}

/** After a new submission: who's told depends on whether engineers were tagged. */
async function onSubmitted(pool, user, doc) {
  try {
    await notifySubmitted(pool, user, doc);
  } catch (err) {
    console.error('Submission notifications failed:', err.message);
  }
}
async function notifySubmitted(pool, user, doc) {
  const dc = await dcFor(pool, doc.project);
  if (doc.reviewers.length) {
    await notify(pool, { to: doc.reviewers, from: user.id, doc, kind: 'review', text: `${user.name} tagged you to review ${docLabel(doc)} — ${doc.title}` });
    await notify(pool, { to: dc, from: user.id, doc, kind: 'submitted', text: `New submission ${docLabel(doc)} — ${doc.title} (with engineers)` });
  } else {
    await notify(pool, { to: dc, from: user.id, doc, kind: 'assign', text: `New submission ${docLabel(doc)} — ${doc.title}: assign engineers` });
  }
}

/** After a contractor re-submits: engineers start again, DC and RE are told. */
async function onResubmitted(pool, user, doc, round) {
  try {
    await notifyResubmitted(pool, user, doc, round);
  } catch (err) {
    console.error('Re-submission notifications failed:', err.message);
  }
}
async function notifyResubmitted(pool, user, doc, round) {
  const text = `${docLabel(doc)} Rev ${round} re-submitted by ${user.name} — ${doc.title}`;
  await notify(pool, { to: doc.reviewers, from: user.id, doc, kind: 'resubmitted', text: `${text}: please review` });
  await notify(pool, { to: [...(await dcFor(pool, doc.project)), doc.re].filter(Boolean), from: user.id, doc, kind: 'resubmitted', text });
}

module.exports = {
  STEPS, STEP_LABELS, DECISIONS, act, onSubmitted, onResubmitted, notify, emailPeople, dcFor, contractorsFor, httpError, canDeleteDocument,
};
