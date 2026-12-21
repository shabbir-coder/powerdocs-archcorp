// Client share links.
//
// Internal (signed in, staff who can see the document):
//   GET    /documents/:id/share   the live link (or null) + every client response
//   POST   /documents/:id/share   the live link, created if there is none
//   DELETE /documents/:id/share   revoke it — the old URL stops working
//
// Public (no sign-in — the token is the only key):
//   GET  /public/shares/:token           what the page shows: the document's latest revision
//   GET  /public/shares/:token/file      its latest file (?download=1 as an attachment)
//   POST /public/shares/:token/response  approve / reject with a note
//
// The client's answer is recorded on the document's timeline ('Client approved'
// / 'Client rejected'), shown as `clientReview`, and pushed to the internal
// team. It does not move the review workflow: the team decides what follows.
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { getPool } = require('../config/db');
const documentModel = require('../models/document.model');
const historyModel = require('../models/history.model');
const projectModel = require('../models/project.model');
const shareModel = require('../models/share.model');
const workflowService = require('../services/workflow.service');
const { getPerson } = require('../utils/person');
const { STAFF_ROLES, actorRole } = require('../utils/access');
const { genId } = require('../utils/id');

const DECISIONS = ['approved', 'rejected'];

function shareUrl(req, token) {
  const base = process.env.APP_URL || req.get('origin') || `${req.protocol}://${req.get('host')}`;
  return `${base.replace(/\/+$/, '')}/share/${token}`;
}

function withUrl(req, share) {
  return share ? { ...share, url: shareUrl(req, share.token) } : null;
}

/** The document, if `req.user` is staff who can see it; otherwise answers 403/404 and returns null. */
async function staffDocument(pool, req, res) {
  if (!STAFF_ROLES.includes(req.user.role)) return void res.status(403).json({ error: 'Share links are managed by the internal team' });
  const doc = await documentModel.getByIdFull(pool, req.params.id);
  if (!doc) return void res.status(404).json({ error: 'Document not found' });
  if (!(await documentModel.isVisible(pool, doc.id, req.user))) return void res.status(403).json({ error: 'You do not have access to this document' });
  return doc;
}

async function addHistory(pool, doc, entry) {
  return historyModel.insert(pool, {
    id: genId('h'), doc: doc.id, project: doc.project, at: new Date().toISOString(), round: doc.round, ...entry,
  });
}

// ---- internal ----

async function getShare(req, res, next) {
  try {
    const pool = await getPool();
    const doc = await staffDocument(pool, req, res);
    if (!doc) return;
    const [share, responses] = await Promise.all([shareModel.getActive(pool, doc.id), shareModel.listResponses(pool, doc.id)]);
    res.json({ share: withUrl(req, share), responses });
  } catch (err) {
    next(err);
  }
}

async function createShare(req, res, next) {
  try {
    const pool = await getPool();
    const doc = await staffDocument(pool, req, res);
    if (!doc) return;
    const existing = await shareModel.getActive(pool, doc.id);
    if (existing) return res.json({ share: withUrl(req, existing), historyEntries: [] });
    const share = await shareModel.create(pool, doc.id, req.user.id);
    const h = await addHistory(pool, doc, {
      action: 'Share link created', actor: req.user.id, role: actorRole(req.user.role),
      comment: `${req.user.name} created a client share link`,
    });
    res.status(201).json({ share: withUrl(req, share), historyEntries: [h] });
  } catch (err) {
    next(err);
  }
}

async function revokeShare(req, res, next) {
  try {
    const pool = await getPool();
    const doc = await staffDocument(pool, req, res);
    if (!doc) return;
    const n = await shareModel.revoke(pool, doc.id);
    if (!n) return res.status(404).json({ error: 'This document has no active share link' });
    const h = await addHistory(pool, doc, {
      action: 'Share link revoked', actor: req.user.id, role: actorRole(req.user.role),
      comment: `${req.user.name} revoked the client share link`,
    });
    res.json({ share: null, historyEntries: [h] });
  } catch (err) {
    next(err);
  }
}

// ---- public ----

/** The link's document, or answers 404 (unknown / revoked link, or the document is gone). */
async function sharedDocument(pool, req, res) {
  const share = await shareModel.findActive(pool, req.params.token);
  const doc = share && (await documentModel.getByIdFull(pool, share.documentId));
  if (!doc) return void res.status(404).json({ error: 'This link is no longer valid — ask Archcorp for a new one' });
  return { share, doc };
}

/** Only what the client page needs — no internal review, team or status. */
function publicView(doc, project, sharedBy, response) {
  return {
    document: {
      ref: doc.docNo || doc.ref, title: doc.title, type: doc.type, round: doc.round,
      project: project ? { pid: project.pid, name: project.name } : null,
      file: doc.inFile ? { name: doc.inFile.name, size: doc.inFile.size || null } : null,
    },
    sharedBy: sharedBy?.name || null,
    // The client's latest answer on this revision, so the page can show it (and let them change it).
    response: response && response.round === doc.round ? { decision: response.decision, note: response.note, name: response.name, at: response.at } : null,
  };
}

async function viewShare(req, res, next) {
  try {
    const pool = await getPool();
    const found = await sharedDocument(pool, req, res);
    if (!found) return;
    const { share, doc } = found;
    const [project, sharedBy] = await Promise.all([projectModel.getById(pool, doc.project).catch(() => null), getPerson(pool, share.createdBy)]);
    res.set('Cache-Control', 'no-store');
    res.json(publicView(doc, project, sharedBy, doc.clientReview));
  } catch (err) {
    next(err);
  }
}

async function shareFile(req, res, next) {
  try {
    const pool = await getPool();
    const found = await sharedDocument(pool, req, res);
    if (!found) return;
    const file = found.doc.inFile;
    if (!file?.url) return res.status(404).json({ error: 'No file on this document yet' });
    const upstream = await fetch(file.url);
    if (!upstream.ok || !upstream.body) return res.status(502).json({ error: 'Could not fetch the file' });
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
    const len = upstream.headers.get('content-length');
    if (len) res.setHeader('Content-Length', len);
    const name = file.name || 'document';
    const disposition = req.query.download ? 'attachment' : 'inline';
    res.setHeader('Content-Disposition', `${disposition}; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.set('Cache-Control', 'no-store');
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (err) {
    if (res.headersSent) return res.destroy();
    next(err);
  }
}

// A public form: a few answers per link per hour is plenty.
const RESPONSE_LIMIT = 10;
const RESPONSE_WINDOW_MS = 60 * 60 * 1000;
const recent = new Map();
function rateLimited(token) {
  const now = Date.now();
  const list = (recent.get(token) || []).filter((t) => now - t < RESPONSE_WINDOW_MS);
  if (list.length >= RESPONSE_LIMIT) return true;
  list.push(now);
  recent.set(token, list);
  if (recent.size > 5000) recent.delete(recent.keys().next().value);
  return false;
}

async function respondShare(req, res, next) {
  try {
    const pool = await getPool();
    const found = await sharedDocument(pool, req, res);
    if (!found) return;
    const { share, doc } = found;
    const decision = req.body?.decision;
    const name = String(req.body?.name || '').trim().slice(0, 100);
    const note = String(req.body?.note || '').trim().slice(0, 1000);
    if (!DECISIONS.includes(decision)) return res.status(400).json({ error: "decision must be 'approved' or 'rejected'" });
    if (!name) return res.status(400).json({ error: 'Your name is required' });
    if (decision === 'rejected' && !note) return res.status(400).json({ error: 'Add a note saying why it is rejected' });
    if (rateLimited(share.token)) return res.status(429).json({ error: 'Too many responses on this link — try again later' });

    const at = new Date().toISOString();
    const response = await shareModel.insertResponse(pool, { documentId: doc.id, token: share.token, round: doc.round, decision, note, name, at });
    const label = doc.docNo || doc.ref;
    const verb = decision === 'approved' ? 'approved' : 'rejected';
    await historyModel.insert(pool, {
      id: genId('h'), doc: doc.id, project: doc.project, at, round: doc.round,
      action: decision === 'approved' ? 'Client approved' : 'Client rejected', actor: 'client', role: 'Client',
      comment: `${name} ${verb} Rev ${doc.round} via the share link${note ? `: ${note}` : ''}`,
    });
    const dc = await workflowService.dcFor(pool, doc.project);
    await workflowService.notify(pool, {
      to: [...dc, ...doc.reviewers, doc.re, share.createdBy].filter(Boolean), from: 'client', doc, kind: 'client',
      text: `Client ${verb} ${label} — ${doc.title} (${name})${note ? `: ${note.slice(0, 120)}` : ''}`,
    });
    res.status(201).json({ response: { decision: response.decision, note: response.note, name: response.name, at: response.at } });
  } catch (err) {
    next(err);
  }
}

module.exports = { getShare, createShare, revokeShare, viewShare, shareFile, respondShare };
