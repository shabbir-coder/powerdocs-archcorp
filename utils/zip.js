// Reads a .zip straight from its file URL (Firebase Storage or the old
// PowerDocs file server) without downloading the whole archive: the listing
// comes from the zip's central directory at the end of the file, and one entry
// is streamed out by reading only its own bytes. Both file hosts answer HTTP
// Range requests, so a 300 MB zip is listed with two small reads.
//
// Supports stored and deflated entries (what Windows, macOS and 7-Zip write
// by default) and ZIP64 archives. Encrypted entries and other compression
// methods (Deflate64, LZMA, ...) are listed but can't be extracted.

const zlib = require('zlib');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
// The end record is 22 bytes plus a comment of up to 64 KB, with a 20-byte ZIP64 locator before it.
const TAIL_BYTES = 22 + 0xffff + 20;
const MAX_DIRECTORY_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 50000;
// Fallback for a host that ignores Range: the whole file is read into memory, so keep it small.
const MAX_UNRANGED_BYTES = 100 * 1024 * 1024;
const READ_TIMEOUT_MS = 30000;

class ZipError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.status = status;
  }
}

// ---- reading byte ranges from the file URL ----

function totalFromContentRange(res) {
  const m = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
  return m ? Number(m[1]) : null;
}

async function readBody(res) {
  return Buffer.from(await res.arrayBuffer());
}

// A source answers read(start, end) (inclusive) and stream(start, end).
// Ranged when the host honours Range; otherwise the file is held in memory.
async function openSource(url) {
  let res;
  try {
    res = await fetch(url, { headers: { Range: `bytes=-${TAIL_BYTES}` }, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  } catch {
    throw new ZipError('The file server did not respond', 502);
  }
  if (res.status === 206) {
    const size = totalFromContentRange(res);
    const tail = await readBody(res);
    if (!size) throw new ZipError('The file server did not report the file size', 502);
    return rangedSource(url, size, tail);
  }
  if (res.status === 200) {
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_UNRANGED_BYTES) {
      await res.body?.cancel();
      throw new ZipError('The file server does not support partial downloads for a file this large', 502);
    }
    const whole = await readBody(res);
    return bufferSource(whole);
  }
  await res.body?.cancel();
  throw new ZipError(`Could not read the file (${res.status})`, 502);
}

function rangedSource(url, size, tail) {
  const tailStart = size - tail.length;
  return {
    size,
    tail,
    async read(start, end) {
      if (start >= tailStart) return tail.subarray(start - tailStart, end - tailStart + 1);
      const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
      if (res.status !== 206) {
        await res.body?.cancel();
        throw new ZipError(`Could not read the file (${res.status})`, 502);
      }
      return readBody(res);
    },
    // No timeout here: a big entry can take minutes to stream.
    async stream(start, end) {
      const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
      if (res.status !== 206 || !res.body) {
        await res.body?.cancel();
        throw new ZipError(`Could not read the file (${res.status})`, 502);
      }
      return Readable.fromWeb(res.body);
    },
  };
}

function bufferSource(buf) {
  return {
    size: buf.length,
    tail: buf.subarray(Math.max(0, buf.length - TAIL_BYTES)),
    async read(start, end) {
      return buf.subarray(start, end + 1);
    },
    async stream(start, end) {
      return Readable.from([buf.subarray(start, end + 1)]);
    },
  };
}

// ---- parsing ----

const u64 = (buf, at) => Number(buf.readBigUInt64LE(at));

function findEndRecord(tail) {
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

async function readDirectoryLocation(source) {
  const { tail, size } = source;
  const tailStart = size - tail.length;
  const at = findEndRecord(tail);
  if (at < 0) throw new ZipError('This file is not a readable zip archive');
  let entries = tail.readUInt16LE(at + 10);
  let dirSize = tail.readUInt32LE(at + 12);
  let dirOffset = tail.readUInt32LE(at + 16);

  if (entries === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) {
    const loc = at - 20;
    if (loc < 0 || tail.readUInt32LE(loc) !== ZIP64_LOCATOR_SIG) throw new ZipError('This zip archive is damaged (ZIP64 record missing)');
    const recordAt = u64(tail, loc + 8);
    const record = recordAt >= tailStart
      ? tail.subarray(recordAt - tailStart, recordAt - tailStart + 56)
      : await source.read(recordAt, recordAt + 55);
    if (record.length < 56 || record.readUInt32LE(0) !== ZIP64_EOCD_SIG) throw new ZipError('This zip archive is damaged (ZIP64 record missing)');
    entries = u64(record, 32);
    dirSize = u64(record, 40);
    dirOffset = u64(record, 48);
  }
  if (dirOffset + dirSize > size) throw new ZipError('This zip archive is damaged or incomplete');
  if (dirSize > MAX_DIRECTORY_BYTES) throw new ZipError('This zip archive has too many files to list', 413);
  return { entries, dirSize, dirOffset };
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

// Names are UTF-8 when flagged (bit 11) — and in practice often UTF-8 without
// the flag; anything else is an old DOS code page, read as Latin-1.
function decodeName(bytes, utf8Flag) {
  if (utf8Flag) return bytes.toString('utf8');
  try {
    return utf8Strict.decode(bytes);
  } catch {
    return bytes.toString('latin1');
  }
}

function dosDateTime(date, time) {
  if (!date) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const y = (date >> 9) + 1980;
  const mo = (date >> 5) & 15;
  const d = date & 31;
  if (!mo || !d) return null;
  // Zip times carry no time zone: returned as written, without a zone suffix.
  return `${y}-${pad(mo)}-${pad(d)}T${pad(time >> 11)}:${pad((time >> 5) & 63)}:${pad((time & 31) * 2)}`;
}

function parseDirectory(dir, count) {
  const entries = [];
  let p = 0;
  while (p + 46 <= dir.length && entries.length < Math.min(count, MAX_ENTRIES)) {
    if (dir.readUInt32LE(p) !== CENTRAL_SIG) throw new ZipError('This zip archive is damaged (bad directory entry)');
    const flags = dir.readUInt16LE(p + 8);
    const method = dir.readUInt16LE(p + 10);
    const time = dir.readUInt16LE(p + 12);
    const date = dir.readUInt16LE(p + 14);
    let compressedSize = dir.readUInt32LE(p + 20);
    let size = dir.readUInt32LE(p + 24);
    const nameLen = dir.readUInt16LE(p + 28);
    const extraLen = dir.readUInt16LE(p + 30);
    const commentLen = dir.readUInt16LE(p + 32);
    let offset = dir.readUInt32LE(p + 42);
    let name = decodeName(dir.subarray(p + 46, p + 46 + nameLen), flags & 0x800);

    // Extra fields: ZIP64 sizes/offset (0x0001) and the Info-ZIP Unicode path (0x7075).
    const extra = dir.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
    for (let e = 0; e + 4 <= extra.length;) {
      const id = extra.readUInt16LE(e);
      const len = extra.readUInt16LE(e + 2);
      const body = extra.subarray(e + 4, e + 4 + len);
      if (id === 0x0001) {
        let q = 0;
        if (size === 0xffffffff && q + 8 <= body.length) { size = u64(body, q); q += 8; }
        if (compressedSize === 0xffffffff && q + 8 <= body.length) { compressedSize = u64(body, q); q += 8; }
        if (offset === 0xffffffff && q + 8 <= body.length) { offset = u64(body, q); q += 8; }
      } else if (id === 0x7075 && body.length > 5 && body[0] === 1) {
        name = body.subarray(5).toString('utf8');
      }
      e += 4 + len;
    }

    const path = name.replace(/\\/g, '/');
    const encrypted = !!(flags & 1);
    entries.push({
      path,
      dir: path.endsWith('/'),
      size,
      compressedSize,
      modified: dosDateTime(date, time),
      // Whether this API can extract it — see the header comment.
      supported: !encrypted && (method === 0 || method === 8),
      encrypted,
      method,
      offset,
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, truncated: count > MAX_ENTRIES };
}

// ---- listing cache: extracting one entry shouldn't re-read the directory ----

const cache = new Map();
const CACHE_MAX = 30;
const CACHE_TTL_MS = 10 * 60 * 1000;

async function readListing(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit;
  const source = await openSource(url);
  const loc = await readDirectoryLocation(source);
  const dir = loc.dirSize ? await source.read(loc.dirOffset, loc.dirOffset + loc.dirSize - 1) : Buffer.alloc(0);
  const { entries, truncated } = parseDirectory(dir, loc.entries);
  const listing = { at: Date.now(), size: source.size, entries, truncated, byPath: new Map(entries.map((e) => [e.path, e])) };
  cache.delete(url);
  cache.set(url, listing);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return listing;
}

// OS clutter nobody wants listed: macOS resource forks and .DS_Store, Windows Thumbs.db / desktop.ini.
const isJunk = (p) => p.startsWith('__MACOSX/') || /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(p);

/** The archive's entries (files and folders), in archive order. */
async function listZip(url) {
  const listing = await readListing(url);
  return {
    size: listing.size,
    truncated: listing.truncated,
    entries: listing.entries
      .filter((e) => !isJunk(e.path))
      .map(({ path, dir, size, compressedSize, modified, supported, encrypted }) => ({ path, dir, size, compressedSize, modified, supported, encrypted })),
  };
}

/** Streams one file out of the archive into `res`, as a download. */
async function sendZipEntry(url, entryPath, res) {
  const listing = await readListing(url);
  const entry = listing.byPath.get(entryPath);
  if (!entry || entry.dir) throw new ZipError('That file is not in this zip archive', 404);
  if (entry.encrypted) throw new ZipError('This file is password-protected inside the zip — download the whole zip instead', 415);
  if (!entry.supported) throw new ZipError('This file is compressed in a format the viewer cannot open — download the whole zip instead', 415);

  // The local header repeats the name/extra with its own lengths; the data follows it.
  const source = await openSource(url);
  const header = await source.read(entry.offset, entry.offset + 29);
  if (header.length < 30 || header.readUInt32LE(0) !== LOCAL_SIG) throw new ZipError('This zip archive is damaged (bad file header)');
  const dataStart = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);

  const fileName = entryPath.split('/').pop() || 'file';
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  res.setHeader('Content-Length', String(entry.size));
  if (!entry.compressedSize) return res.end();

  const raw = await source.stream(dataStart, dataStart + entry.compressedSize - 1);
  if (entry.method === 8) await pipeline(raw, zlib.createInflateRaw(), res);
  else await pipeline(raw, res);
}

const isZipName = (name) => /\.zip$/i.test(name || '');

module.exports = { listZip, sendZipEntry, isZipName, ZipError };
