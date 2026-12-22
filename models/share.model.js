// Client share links: one unguessable token per document that opens a public
// page (no sign-in) with the document's latest file and an approve / reject
// form. The client's answers are kept in DccClientResponses.
const crypto = require('crypto');
const { docIdFilter } = require('../utils/sql');

function mapShare(r) {
  return r ? { token: r.Token, documentId: r.DocumentId, createdBy: r.CreatedBy, createdAt: r.CreatedAt.toISOString() } : null;
}

function mapResponse(r) {
  return {
    id: r.Id, documentId: r.DocumentId, round: r.Round, decision: r.Decision, note: r.Note || '', name: r.ClientName,
    at: r.At.toISOString(),
  };
}

/** The document's link that is still in use, or null. */
async function getActive(pool, documentId) {
  const { recordset } = await pool.request().input('doc', documentId).query(
    `SELECT TOP 1 Token, DocumentId, CreatedBy, CreatedAt FROM dbo.DccDocumentShares
     WHERE DocumentId = @doc AND RevokedAt IS NULL ORDER BY CreatedAt DESC`,
  );
  return mapShare(recordset[0]);
}

/** A link by its token — only while it hasn't been revoked. */
async function findActive(pool, token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const { recordset } = await pool.request().input('token', token).query(
    'SELECT Token, DocumentId, CreatedBy, CreatedAt FROM dbo.DccDocumentShares WHERE Token = @token AND RevokedAt IS NULL',
  );
  return mapShare(recordset[0]);
}

async function create(pool, documentId, createdBy) {
  const token = crypto.randomBytes(24).toString('base64url'); // 32 chars, 192 bits
  const at = new Date().toISOString();
  await pool.request().input('token', token).input('doc', documentId).input('by', createdBy).input('at', at).query(
    'INSERT INTO dbo.DccDocumentShares (Token, DocumentId, CreatedBy, CreatedAt) VALUES (@token, @doc, @by, @at)',
  );
  return { token, documentId, createdBy, createdAt: at };
}

/** Revokes every live link of the document; returns how many. */
async function revoke(pool, documentId) {
  const { rowsAffected } = await pool.request().input('doc', documentId).input('at', new Date().toISOString()).query(
    'UPDATE dbo.DccDocumentShares SET RevokedAt = @at WHERE DocumentId = @doc AND RevokedAt IS NULL',
  );
  return rowsAffected[0] || 0;
}

async function insertResponse(pool, r) {
  const { recordset } = await pool.request()
    .input('doc', r.documentId).input('token', r.token).input('round', r.round).input('decision', r.decision)
    .input('note', r.note || null).input('name', r.name).input('at', r.at)
    .query(`INSERT INTO dbo.DccClientResponses (DocumentId, Token, Round, Decision, Note, ClientName, At)
            OUTPUT INSERTED.*
            VALUES (@doc, @token, @round, @decision, @note, @name, @at)`);
  return mapResponse(recordset[0]);
}

async function listResponses(pool, documentId) {
  const { recordset } = await pool.request().input('doc', documentId).query(
    'SELECT * FROM dbo.DccClientResponses WHERE DocumentId = @doc ORDER BY At DESC, Id DESC',
  );
  return recordset.map(mapResponse);
}

/** The latest client response per document — the document's `clientReview`. */
async function latestForDocuments(pool, docIds) {
  if (!docIds.length) return {};
  const request = pool.request();
  const ids = docIdFilter(request, 'r.DocumentId', docIds);
  const { recordset } = await request.query(
    `SELECT * FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY r.DocumentId ORDER BY r.At DESC, r.Id DESC) AS rn
       FROM dbo.DccClientResponses r WHERE ${ids.sql}
     ) x WHERE rn = 1`,
  );
  const byDoc = {};
  for (const r of recordset) if (!ids.keep || ids.keep.has(r.DocumentId)) byDoc[r.DocumentId] = mapResponse(r);
  return byDoc;
}

module.exports = { getActive, findActive, create, revoke, insertResponse, listResponses, latestForDocuments };
