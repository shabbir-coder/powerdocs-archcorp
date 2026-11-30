const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');

// PDFs bigger than this aren't loaded into memory to stamp; the approval goes
// on a separate one-page approval sheet instead (same for non-PDF files).
const MAX_STAMP_BYTES = 150 * 1024 * 1024;

const STAMP_W = 210;
const STAMP_H = 96;
const MARGIN = 18;

function isPng(buf) {
  return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}
function isJpeg(buf) {
  return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

/** "data:image/png;base64,...." -> Buffer (PNG/JPEG only), else null. */
function decodeSignature(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl.trim());
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  return isPng(buf) || isJpeg(buf) ? buf : null;
}

async function embedSignature(pdf, signature) {
  if (!signature) return null;
  if (isPng(signature)) return pdf.embedPng(signature);
  if (isJpeg(signature)) return pdf.embedJpg(signature);
  return null;
}

// The standard PDF fonts only cover WinAnsi (Latin) — anything else (Arabic
// names, symbols in titles) would throw, so it is replaced rather than lost silently.
function safe(text) {
  return String(text ?? '').replace(/[^\x20-\x7E\xA0-\xFF\u2013\u2014\u2018\u2019\u201C\u201D\u2022]/g, '?');
}

function fmtDate(iso) {
  const d = new Date(iso);
  return `${String(d.getUTCDate()).padStart(2, '0')}-${d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })}-${d.getUTCFullYear()}`;
}

// Draws the approval box: outcome + code, RE name, date and signature.
function drawStamp(page, x, y, fonts, sigImage, info) {
  const green = rgb(0.06, 0.45, 0.25);
  page.drawRectangle({ x, y, width: STAMP_W, height: STAMP_H, color: rgb(1, 1, 1), opacity: 0.92, borderColor: green, borderWidth: 1.6 });
  page.drawText(safe(info.status.toUpperCase()), { x: x + 8, y: y + STAMP_H - 17, size: 10.5, font: fonts.bold, color: green, maxWidth: STAMP_W - 16 });
  page.drawText(safe(`Code ${info.code} · ${info.docLabel}`.slice(0, 48)), { x: x + 8, y: y + STAMP_H - 30, size: 7, font: fonts.regular, color: rgb(0.2, 0.2, 0.2) });
  if (sigImage) {
    const box = { w: 110, h: 38 };
    const scale = Math.min(box.w / sigImage.width, box.h / sigImage.height);
    page.drawImage(sigImage, { x: x + 8, y: y + 20, width: sigImage.width * scale, height: sigImage.height * scale });
  }
  page.drawText(safe(`RE: ${info.reName}`.slice(0, 40)), { x: x + 8, y: y + 8, size: 7.5, font: fonts.bold, color: rgb(0.1, 0.1, 0.1) });
  page.drawText(fmtDate(info.at), { x: x + STAMP_W - 62, y: y + 8, size: 7.5, font: fonts.regular, color: rgb(0.1, 0.1, 0.1) });
}

async function fontsFor(pdf) {
  return { regular: await pdf.embedFont(StandardFonts.Helvetica), bold: await pdf.embedFont(StandardFonts.HelveticaBold) };
}

/** Stamps the approval on the bottom-right of page 1 of the submitted PDF. */
async function stampPdf(bytes, signature, info) {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const page = pdf.getPage(0);
  const { width } = page.getSize();
  const fonts = await fontsFor(pdf);
  const sig = await embedSignature(pdf, signature);
  drawStamp(page, Math.max(MARGIN, width - STAMP_W - MARGIN), MARGIN, fonts, sig, info);
  return Buffer.from(await pdf.save());
}

/** One-page A4 approval sheet, for files that can't be stamped directly. */
async function approvalSheet(signature, info) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const fonts = await fontsFor(pdf);
  const sig = await embedSignature(pdf, signature);
  const line = (text, y, size = 11, font = fonts.regular) =>
    page.drawText(safe(text).slice(0, 90), { x: 56, y, size, font, color: rgb(0.1, 0.1, 0.1) });
  line('Archcorp DCC — Approval sheet', 770, 18, fonts.bold);
  line(`Document: ${info.docLabel}`, 730);
  line(`Title: ${info.title}`, 710);
  line(`File: ${info.fileName || '—'}`, 690);
  line(`Revision: R${info.round}`, 670);
  line(`Outcome: ${info.status} (Code ${info.code})`, 650, 11, fonts.bold);
  if (info.narration) line(`Remarks: ${info.narration}`, 630);
  drawStamp(page, 595 - STAMP_W - 56, 540, fonts, sig, info);
  return Buffer.from(await pdf.save());
}

/**
 * Builds the signed "reviewed copy" for an RE approval.
 * @returns {{ buffer: Buffer, stamped: boolean }} stamped=false means an approval sheet was produced instead.
 */
async function buildApprovedCopy({ fileUrl, fileName, signature, info }) {
  const looksPdf = /\.pdf$/i.test(fileName || '');
  if (fileUrl && looksPdf) {
    try {
      const head = await fetch(fileUrl, { method: 'HEAD' });
      const size = Number(head.headers.get('content-length') || 0);
      if (head.ok && size > 0 && size <= MAX_STAMP_BYTES) {
        const res = await fetch(fileUrl);
        if (res.ok) {
          const bytes = Buffer.from(await res.arrayBuffer());
          return { buffer: await stampPdf(bytes, signature, info), stamped: true };
        }
      }
    } catch (err) {
      console.error('Approval stamp on PDF failed, using an approval sheet:', err.message);
    }
  }
  return { buffer: await approvalSheet(signature, { ...info, fileName }), stamped: false };
}

module.exports = { decodeSignature, buildApprovedCopy };
