const path = require('path');
const crypto = require('crypto');
const { initializeApp, cert } = require('firebase-admin/app');
const { getStorage, getDownloadURL } = require('firebase-admin/storage');

const serviceAccount = require(path.join(__dirname, '..', process.env.FIREBASE_SERVICE_ACCOUNT_FILE));

initializeApp({
  credential: cert(serviceAccount),
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
});

const bucket = getStorage().bucket();

// Uploads a buffer straight to Firebase Storage (no local disk I/O) and returns
// a public download URL, matching what the client SDK's getDownloadURL() gives you.
async function uploadBuffer(buffer, destination, contentType) {
  const file = bucket.file(destination);
  await file.save(buffer, { metadata: { contentType }, resumable: false });
  return getDownloadURL(file);
}

async function deleteFile(destination) {
  await bucket.file(destination).delete({ ignoreNotFound: true });
}

// Starts a GCS resumable upload session the browser PUTs to directly (no hop
// through this API). Binding it to the page's origin makes GCS send CORS
// headers for that session, so the bucket needs no CORS configuration.
async function createUploadSession(destination, contentType, origin) {
  const [uri] = await bucket.file(destination).createResumableUpload({
    metadata: { contentType },
    origin,
  });
  return uri;
}

// Asks GCS how many bytes of a resumable session are already stored — used
// to resume a chunk upload after a dropped connection. Done server-side
// because browsers can't reliably read GCS's 308 `Range` header.
async function uploadSessionOffset(uri, size) {
  const r = await fetch(uri, { method: 'PUT', headers: { 'Content-Range': `bytes */${size}` }, redirect: 'manual' });
  if (r.status === 200 || r.status === 201) return { offset: size, complete: true };
  if (r.status === 308) {
    const range = r.headers.get('range'); // "bytes=0-1048575"
    const end = range ? Number(range.split('-')[1]) : -1;
    return { offset: end + 1, complete: false };
  }
  if (r.status === 404 || r.status === 410) return { offset: 0, complete: false, expired: true };
  throw new Error(`Upload status check failed (${r.status})`);
}

// Size/type of an object the browser uploaded, plus its download URL. Objects
// written outside the Firebase SDK may carry no download token, so one is
// added when missing.
async function describeStoredFile(destination) {
  const file = bucket.file(destination);
  const [exists] = await file.exists();
  if (!exists) return null;
  const [meta] = await file.getMetadata();
  let url;
  try {
    url = await getDownloadURL(file);
  } catch (err) {
    if (err?.code !== 'storage/no-download-token' && !/download token/i.test(err?.message || '')) throw err;
    await file.setMetadata({ metadata: { firebaseStorageDownloadTokens: crypto.randomUUID() } });
    url = await getDownloadURL(file);
  }
  return { size: Number(meta.size), contentType: meta.contentType, url };
}

module.exports = { bucket, uploadBuffer, deleteFile, createUploadSession, uploadSessionOffset, describeStoredFile };
