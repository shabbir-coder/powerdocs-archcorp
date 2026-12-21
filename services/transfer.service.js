// Send files (2026-12): on sites that run their document process in Aconex or
// Unifier, the DC downloads what came in there and sends it to the engineers
// inside DCC, without the review workflow (no RE, no contractor, no numbering).
//
//   A sent file is an ordinary document with Kind = 'transfer' and Step = 'transfer':
//   ReviewerIds  = the recipients
//   ReviewedIds  = recipients who marked it reviewed (or "seen", for information)
//   'Opened'     = one history row per recipient the first time they open it
//   DocNo        = the Aconex / Unifier reference, Source = where it came from
//   Status       = 'Under Review' (purpose review) or 'For Information' (purpose info);
//                  Flow turns Completed once every recipient has marked it.
// Contractors never see sent files (utils/access.js).
const documentModel = require('../models/document.model');
const historyModel = require('../models/history.model');
const threadModel = require('../models/thread.model');
const employeeModel = require('../models/employee.model');
const assignmentModel = require('../models/assignment.model');
const { actorRole, STAFF_ROLES } = require('../utils/access');
const { genId } = require('../utils/id');

const KIND = 'transfer';
const SOURCES = ['Aconex', 'Unifier', 'Email', 'Other'];
const PURPOSE_STATUS = { review: 'Under Review', info: 'For Information' };
const REVIEWER_IDS_MAX = 200;
const DEFAULT_DUE_DAYS = 7;
const INTERNAL_FIRM_ID = 'f_pd_archcorp';

// Loaded lazily: workflow.service requires this module too.
const workflow = () => require('./workflow.service');

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function isTransfer(doc) {
  return doc?.kind === KIND;
}

function purposeOf(doc) {
  return doc.status === PURPOSE_STATUS.info ? 'info' : 'review';
}

function label(doc) {
  return doc.docNo || doc.ref;
}

/** The web app's address, for links in emails: APP_URL, else the calling page's origin. */
function appUrl(req) {
  const base = process.env.APP_URL || req.get('origin') || `${req.protocol}://${req.get('host')}`;
  return base.replace(/\/+$/, '');
}

/** Admin anywhere; a DC on the project's team. */
async function canSend(pool, user, projectId) {
  if (user.role === 'Admin') return true;
  return user.role === 'DC' && assignmentModel.canAccessProject(pool, projectId, user.id, user.role);
}

/** The sender, or the project's DC / an Admin, may add recipients. */
async function canManage(pool, user, doc) {
  return doc.submittedBy === user.id || canSend(pool, user, doc.project);
}

/** Recipients must be active staff; the joined ids must fit ReviewerIds (NVARCHAR(200)). */
async function checkRecipients(pool, ids) {
  if (!ids.length) return { error: 'Choose at least one recipient (reviewers)' };
  if (ids.join(',').length > REVIEWER_IDS_MAX) return { error: 'Too many recipients on one file — send it in two batches' };
  const people = [];
  for (const id of ids) {
    const emp = await employeeModel.findActiveById(pool, id);
    if (!emp || !STAFF_ROLES.includes(emp.role)) return { error: `Unknown or inactive staff member ${id}` };
    people.push(emp);
  }
  return { people };
}

/** null when not given; an error for an unknown source. */
function parseSource(value) {
  const v = String(value || '').trim();
  if (!v) return { source: null };
  const match = SOURCES.find((s) => s.toLowerCase() === v.toLowerCase());
  return match ? { source: match } : { error: `source must be one of: ${SOURCES.join(', ')}` };
}

/** Days from now to dueDate (at least 1), or the default. */
function parseDueDays(dueDate) {
  if (!dueDate) return { dueDays: DEFAULT_DUE_DAYS };
  const d = new Date(dueDate);
  if (Number.isNaN(d.getTime())) return { error: 'dueDate must be a valid date' };
  return { dueDays: Math.max(1, Math.ceil((d.getTime() - Date.now()) / 86400000)) };
}

/** Archcorp's own firm (sent files have no contractor), else any firm (FirmId is required). */
async function internalFirmId(pool) {
  const { recordset } = await pool.request().input('id', INTERNAL_FIRM_ID).query(
    `SELECT TOP 1 Id FROM dbo.DccFirms WHERE Id = @id OR Name LIKE 'Archcorp%' ORDER BY CASE WHEN Id = @id THEN 0 ELSE 1 END`,
  );
  if (recordset[0]) return recordset[0].Id;
  const any = await pool.request().query('SELECT TOP 1 Id FROM dbo.DccFirms ORDER BY Id');
  return any.recordset[0]?.Id || null;
}

async function addHistory(pool, doc, user, action, comment) {
  return historyModel.insert(pool, {
    id: genId('h'), doc: doc.id, project: doc.project, at: new Date().toISOString(), action, actor: user.id,
    role: actorRole(user.role), round: doc.round, comment,
  });
}

async function addComment(pool, doc, user, txt) {
  const text = String(txt || '').trim();
  if (!text) return;
  await threadModel.insert(pool, {
    id: genId('sn'), documentId: doc.id, seqIndex: await threadModel.getNextSeqIndex(pool, doc.id),
    by: user.id, role: actorRole(user.role), type: 'comment', loc: null, status: null, txt: text, parent: null, at: new Date().toISOString(),
  });
}

/** In-app + push + email to the recipients. Never throws: the file is already sent. */
async function tellRecipients(pool, user, doc, ids, { base, note } = {}) {
  try {
    const info = purposeOf(doc) === 'info';
    const from = doc.source ? ` (from ${doc.source}${doc.docNo ? ` ${doc.docNo}` : ''})` : '';
    await workflow().notify(pool, {
      to: ids, from: user.id, doc, kind: 'transfer',
      text: `${user.name} sent you ${doc.title}${from} — ${info ? 'for information' : 'please review'}`,
    });
    const link = base ? `${base}/register/${doc.id}` : '';
    const due = new Date(new Date(doc.created).getTime() + doc.dueDays * 86400000).toISOString().slice(0, 10);
    await workflow().emailPeople(pool, ids.filter((id) => id !== user.id), {
      doc, type: 'transfer',
      subject: `[DCC] ${info ? 'For information' : 'For review'}: ${doc.title}${doc.docNo ? ` (${doc.docNo})` : ''}`,
      body: `${user.name} sent you a file in Archcorp DCC ${info ? 'for your information' : 'to review'}.\n\n`
        + `File: ${doc.title}\n`
        + (doc.source ? `Source: ${doc.source}${doc.docNo ? ` — ${doc.docNo}` : ''}\n` : '')
        + (info ? '' : `Please review by: ${due}\n`)
        + (note ? `\nNote: ${note}\n` : '')
        + (link ? `\nOpen it here: ${link}\n` : '')
        + `\nWhen done, press "${info ? 'Mark as seen' : 'Mark as reviewed'}" on the file.\n\nRegards,\nArchcorp DCC`,
    });
  } catch (err) {
    console.error('Send-file notifications failed:', err.message);
  }
}

// ---- actions (POST /documents/{id}/workflow) ----

/** A recipient opened the file: recorded once (history 'Opened'). No-op for anyone else. */
async function opened(pool, user, doc) {
  if (!doc.reviewers.includes(user.id) || (doc.openedBy || []).includes(user.id)) return [];
  return [await addHistory(pool, doc, user, 'Opened', `${user.name} opened the file`)];
}

/** A recipient marks the file reviewed (or seen); the last one completes it and the sender is told. */
async function reviewed(pool, user, doc, body) {
  if (!doc.reviewers.includes(user.id)) throw httpError(403, 'Only a recipient of this file can mark it');
  if ((doc.reviewedBy || []).includes(user.id)) throw httpError(409, 'You have already marked this file');
  const info = purposeOf(doc) === 'info';
  const comment = String(body.comment || '').trim();
  await addComment(pool, doc, user, comment);
  const history = [];
  if (!(doc.openedBy || []).includes(user.id)) history.push(await addHistory(pool, doc, user, 'Opened', `${user.name} opened the file`));
  const reviewedBy = [...new Set([...(doc.reviewedBy || []), user.id])];
  const allDone = doc.reviewers.every((id) => reviewedBy.includes(id));
  const fields = { reviewedBy, updated: new Date().toISOString() };
  if (allDone) {
    fields.flow = 'Completed';
    fields.status = info ? PURPOSE_STATUS.info : 'Reviewed';
  }
  await documentModel.updateWorkflow(pool, doc.id, fields);
  history.push(await addHistory(pool, doc, user, info ? 'Seen' : 'Reviewed',
    `${user.name} marked it ${info ? 'seen' : 'reviewed'} (${reviewedBy.length}/${doc.reviewers.length})${comment ? `: ${comment.slice(0, 160)}` : ''}`));
  if (allDone) {
    await workflow().notify(pool, {
      to: [doc.submittedBy], from: user.id, doc, kind: 'transfer',
      text: `All ${doc.reviewers.length} recipient${doc.reviewers.length > 1 ? 's' : ''} ${info ? 'have seen' : 'reviewed'} ${doc.title}`,
    });
  } else if (comment) {
    await workflow().notify(pool, {
      to: [doc.submittedBy], from: user.id, doc, kind: 'transfer',
      text: `${user.name} ${info ? 'saw' : 'reviewed'} ${doc.title}: ${comment.slice(0, 120)}`,
    });
  }
  return history;
}

/** Sender / DC adds a recipient (POST .../workflow add-member, as 'engineer'). A completed file reopens. */
async function addRecipient(pool, user, doc, body, ctx = {}) {
  if (!(await canManage(pool, user, doc))) throw httpError(403, "Only the sender or this project's Document Controller can add recipients");
  if (body.as && body.as !== 'engineer') throw httpError(400, "A sent file only has recipients — as must be 'engineer'");
  const personId = typeof body.person === 'string' ? body.person.trim() : '';
  if (!personId) throw httpError(400, 'person (an employee id) is required');
  if (doc.reviewers.includes(personId)) throw httpError(409, 'That person already has this file');
  const reviewers = [...doc.reviewers, personId];
  const check = await checkRecipients(pool, reviewers);
  if (check.error) throw httpError(400, check.error);
  const emp = check.people[check.people.length - 1];
  const fields = { reviewers, updated: new Date().toISOString() };
  if (doc.flow === 'Completed') {
    fields.flow = 'In-Process';
    fields.status = PURPOSE_STATUS[purposeOf(doc)];
  }
  await documentModel.updateWorkflow(pool, doc.id, fields);
  await addComment(pool, doc, user, body.comment);
  const h = await addHistory(pool, doc, user, 'Recipient added', `${emp.name} added`);
  await tellRecipients(pool, user, doc, [personId], { base: ctx.appUrl, note: body.comment });
  return [h];
}

const ACTIONS = { 'transfer-opened': opened, 'transfer-reviewed': reviewed, 'add-member': addRecipient };

/** Runs one action on a sent file; other workflow actions don't apply to it. */
async function act(pool, user, doc, action, body = {}, ctx = {}) {
  const fn = ACTIONS[action];
  if (!fn) throw httpError(409, `"${action}" does not apply to a sent file — use transfer-opened, transfer-reviewed or add-member`);
  return fn(pool, user, doc, body, ctx);
}

module.exports = {
  KIND, SOURCES, PURPOSE_STATUS, isTransfer, appUrl, canSend, checkRecipients, parseSource, parseDueDays,
  internalFirmId, addHistory, addComment, tellRecipients, act,
};
