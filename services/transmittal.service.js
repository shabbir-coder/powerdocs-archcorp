const projectModel = require('../models/project.model');
const { actorRole } = require('../utils/access');
const documentModel = require('../models/document.model');
const historyModel = require('../models/history.model');
const transmittalModel = require('../models/transmittal.model');
const emailLogModel = require('../models/emailLog.model');
const { genId } = require('../utils/id');
const { getPerson } = require('../utils/person');
const { sendMail } = require('../config/mailer');

// Issues a transmittal: numbers it, logs a "Transmitted" history entry on each
// document and emails every recipient (logged in the email log either way).
// Used by POST /projects/:id/transmittals and by the review workflow's
// "Send to contractor" step. Returns null when the project doesn't exist.
async function issue(pool, { projectId, sender, purpose, to, docs, remarks, mailType }) {
  const project = await projectModel.getById(pool, projectId);
  if (!project) return null;

  // Server owns number generation so it can never collide/duplicate across clients.
  const cnt = (await transmittalModel.countForProject(pool, projectId)) + 1;
  const now = new Date().toISOString();
  const transmittal = await transmittalModel.insert(pool, {
    id: genId('t'), number: `${project.pid}-TR-${String(cnt).padStart(3, '0')}`, project: projectId,
    mailType: mailType || 'Transmittal', purpose, from: sender.id, to, docs, createdAt: now, status: 'Issued', remarks: remarks || '',
  });

  const historyEntries = [];
  const docSummaries = [];
  for (const docId of docs) {
    const doc = await documentModel.getByIdFull(pool, docId);
    if (!doc) continue;
    const entry = await historyModel.insert(pool, {
      id: genId('h'), doc: docId, project: doc.project, at: now, action: 'Transmitted',
      actor: sender.id, role: actorRole(sender.role), round: doc.round,
      comment: `${transmittal.number} — ${purpose}`,
    });
    historyEntries.push(entry);
    docSummaries.push(`${doc.docNo || doc.ref} — ${doc.title}`);
  }

  const subject = `[${transmittal.number}] ${purpose}`;
  const bodyFor = (recipientName) =>
    `Dear ${recipientName || ''},\n\n${sender.name} has issued transmittal ${transmittal.number} (${purpose}) on ${project.pid} — ${project.name}.\n\n` +
    `Documents (${docSummaries.length}):\n${docSummaries.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\n` +
    (remarks ? `Remarks:\n${remarks}\n\n` : '') +
    `Please access the full document set in the Archcorp DCC portal.\n\nRegards,\n${sender.name}\nArchcorp`;

  const emails = [];
  for (const personId of to) {
    const person = await getPerson(pool, personId);
    if (!person?.email) continue;
    const body = bodyFor(person.name);
    let delivered = false;
    let deliveryError = null;
    try {
      await sendMail({ to: person.email, subject, text: body });
      delivered = true;
    } catch (err) {
      deliveryError = err.message;
      console.error(`[mailer] transmittal email to ${person.email} failed:`, err.message);
    }
    const email = await emailLogModel.insert(pool, {
      id: genId('em'), to: person.email, firm: person.firm || '', subject, body, doc: null, at: now, type: 'transmittal',
    });
    emails.push({ ...email, delivered, deliveryError });
  }

  return { transmittal, historyEntries, emails };
}

module.exports = { issue };
