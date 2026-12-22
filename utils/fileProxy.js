// Streams a stored file (Firebase Storage, or the old PowerDocs file server)
// through the API to the browser — the file hosts send no CORS headers.
//
//  - Range requests pass through (206), so pdf.js can show page 1 of a large
//    drawing before the whole file has downloaded.
//  - A file host that doesn't answer within HEADERS_TIMEOUT_MS is remembered as
//    offline for DEAD_HOST_MS, so the next files on it fail at once (504
//    FILE_SERVER_OFFLINE) instead of each hanging for the network timeout.
//  - An ETag (from the stored URL, which changes whenever the file does) lets
//    the browser revalidate a file it already has: 304, no upstream fetch.
//  - The upstream download is cancelled when the browser goes away.

const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const HEADERS_TIMEOUT_MS = 8000;
const DEAD_HOST_MS = 2 * 60 * 1000;
const deadHosts = new Map(); // host -> retry after (ms epoch)

class FileServerError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function isHostOffline(url) {
  const until = deadHosts.get(hostOf(url));
  return !!until && until > Date.now();
}

function offline() {
  return new FileServerError(504, 'The file server for this document is offline — try again later', 'FILE_SERVER_OFFLINE');
}

/** fetch() with a time limit on the response headers only (the body of a 1 GB file may take minutes). */
async function openUpstream(url, { range, signal } = {}) {
  const host = hostOf(url);
  if (isHostOffline(url)) throw offline();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), HEADERS_TIMEOUT_MS);
  const onClientGone = () => ac.abort();
  signal?.addEventListener('abort', onClientGone, { once: true });
  try {
    const upstream = await fetch(url, { headers: range ? { Range: range } : {}, signal: ac.signal });
    deadHosts.delete(host);
    return { upstream, cancel: () => ac.abort() };
  } catch (err) {
    signal?.removeEventListener('abort', onClientGone);
    if (signal?.aborted) throw err; // the browser left; nothing to answer
    deadHosts.set(host, Date.now() + DEAD_HOST_MS);
    throw offline();
  } finally {
    clearTimeout(timer);
  }
}

function etagFor(url) {
  return `"${crypto.createHash('sha1').update(String(url)).digest('base64url').slice(0, 27)}"`;
}

/**
 * Sends `url`'s bytes as the response. `headers` are set as given (e.g.
 * Content-Disposition); `cacheControl` defaults to a private, revalidated cache;
 * `defaultType` is the Content-Type when the file host sends none.
 */
async function sendFile(req, res, url, { headers = {}, cacheControl = 'private, no-cache', defaultType = 'application/octet-stream' } = {}) {
  const etag = etagFor(url);
  const range = typeof req.headers.range === 'string' && /^bytes=\d*-\d*(,\s*\d*-\d*)*$/.test(req.headers.range) ? req.headers.range : null;
  // no-transform: compression() leaves it alone, so byte ranges and Content-Length stay valid.
  res.setHeader('Cache-Control', `${cacheControl}, no-transform`);
  res.setHeader('ETag', etag);
  if (!range && req.headers['if-none-match'] === etag) return void res.status(304).end();

  const client = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) client.abort();
  });
  const { upstream } = await openUpstream(url, { range, signal: client.signal });
  if (upstream.status === 416) {
    await upstream.body?.cancel().catch(() => {});
    res.setHeader('Content-Range', upstream.headers.get('content-range') || '*/0');
    return void res.status(416).end();
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    throw new FileServerError(502, 'Could not fetch the source file', 'FILE_FETCH_FAILED');
  }
  res.status(upstream.status === 206 ? 206 : 200);
  res.setHeader('Content-Type', upstream.headers.get('content-type') || defaultType);
  for (const h of ['content-length', 'content-range', 'accept-ranges', 'last-modified']) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  await pipeline(Readable.fromWeb(upstream.body), res).catch((err) => {
    if (!client.signal.aborted) throw err;
  });
}

/** The JSON answer for a FileServerError (other errors go to the error handler). */
function sendFileError(err, res, next) {
  if (!(err instanceof FileServerError)) {
    if (res.headersSent) return res.destroy();
    return next(err);
  }
  if (res.headersSent) return res.destroy();
  res.status(err.status).json({ error: err.message, code: err.code });
}

module.exports = { sendFile, sendFileError, openUpstream, isHostOffline, FileServerError, HEADERS_TIMEOUT_MS };
