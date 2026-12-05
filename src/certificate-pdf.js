'use strict';
/**
 * Certificate PDF renderer (pdf-lib), ported from the QRCertificate / LVQRCertificate platform:
 *  - 'classic'   : QRCertificate design. Double green border on cream, "CERTIFICATE of PARTICIPATION",
 *                  chief trainer signature bottom-left, "Supported by" logo/name bottom-right.
 *  - 'logo_left' : LVQRCertificate design. Same layout with the signature centred, an "Organized by"
 *                  logo/name bottom-left and an "Issued by" logo/name bottom-right.
 * Both have a QR code (top-right) that opens the public verification page.
 */
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const QRCode = require('qrcode');

const WIDTH = 841.89; // A4 landscape, points
const HEIGHT = 595.28;
const GREEN = [0.05, 0.33, 0.19];
const MUTED = [0.35, 0.33, 0.3];
const INK = [0.12, 0.11, 0.1];
const CREAM = [0.996, 0.984, 0.937];

const DESIGNS = {
  classic: { label: 'Classic: signature left, "Supported by" right' },
  logo_left: { label: 'Logo left: "Organized by" logo left, signature centred, "Issued by" right' },
};
const isDesign = (v) => Object.prototype.hasOwnProperty.call(DESIGNS, v);

/** The standard PDF fonts only cover Latin-1; replace anything else so rendering never throws. */
function latin1(text) {
  return String(text ?? '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/[^\x20-\x7e\xa0-\xff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function wrapTextToLines(font, text, size, maxWidth, maxLines = 3) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && font.widthOfTextAtSize(candidate, size) > maxWidth) {
      lines.push(current);
      current = word;
    } else current = candidate;
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) return [...lines.slice(0, maxLines - 1), lines.slice(maxLines - 1).join(' ')];
  return lines;
}

/** Largest size (down to minSize) at which text fits within maxWidth. */
function fitFontSizeToWidth(font, text, baseSize, maxWidth, minSize = Math.max(9, Math.round(baseSize * 0.55))) {
  let size = baseSize;
  while (size > minSize && font.widthOfTextAtSize(text, size) > maxWidth) size -= 1;
  return size;
}

const centeredX = (font, text, size, pageWidth) => pageWidth / 2 - font.widthOfTextAtSize(text, size) / 2;
function drawCentered(page, font, text, size, y, pageWidth, color = INK) {
  page.drawText(text, { x: centeredX(font, text, size, pageWidth), y, size, font, color: rgb(...color) });
}

function drawCenteredRich(page, segments, y, pageWidth, gap = 10) {
  const widths = segments.map((s) => s.font.widthOfTextAtSize(s.text, s.size));
  const total = widths.reduce((a, w) => a + w, 0) + gap * (segments.length - 1);
  let x = pageWidth / 2 - total / 2;
  segments.forEach((s, i) => {
    page.drawText(s.text, { x, y, size: s.size, font: s.font, color: rgb(...(s.color || INK)) });
    x += widths[i] + gap;
  });
}

function drawCenteredBlock(page, font, text, baseSize, topY, maxWidth, pageWidth, color, minSize) {
  const size = fitFontSizeToWidth(font, text, baseSize, maxWidth, minSize);
  const lines = font.widthOfTextAtSize(text, size) > maxWidth ? wrapTextToLines(font, text, size, maxWidth) : [text];
  const lh = size * 1.25;
  lines.forEach((line, i) => drawCentered(page, font, line, size, topY - i * lh, pageWidth, color));
  return topY - lines.length * lh;
}

/** A centred paragraph made of differently styled runs (e.g. the training title in bold), word-wrapped. */
function drawCenteredParagraph(page, runs, baseSize, topY, maxWidth, pageWidth, color = INK, minSize = 10, maxLines = 4) {
  const tokens = [];
  for (const r of runs) for (const word of r.text.split(/\s+/).filter(Boolean)) tokens.push({ word, font: r.font });
  const spaceFont = tokens[0] ? tokens[0].font : runs[0].font;
  const wrap = (size) => {
    const sw = spaceFont.widthOfTextAtSize(' ', size);
    const lines = [];
    let cur = [];
    let w = 0;
    for (const t of tokens) {
      const ww = t.font.widthOfTextAtSize(t.word, size);
      const add = cur.length ? sw + ww : ww;
      if (cur.length && w + add > maxWidth) {
        lines.push(cur);
        cur = [t];
        w = ww;
      } else {
        cur.push(t);
        w += add;
      }
    }
    if (cur.length) lines.push(cur);
    return lines;
  };
  let size = baseSize;
  let lines = wrap(size);
  while (lines.length > maxLines && size > minSize) lines = wrap(--size);
  const sw = spaceFont.widthOfTextAtSize(' ', size);
  const lh = size * 1.3;
  lines.forEach((line, i) => {
    const lw = line.reduce((s, t, idx) => s + t.font.widthOfTextAtSize(t.word, size) + (idx ? sw : 0), 0);
    let x = pageWidth / 2 - lw / 2;
    line.forEach((t, idx) => {
      if (idx) x += sw;
      page.drawText(t.word, { x, y: topY - i * lh, size, font: t.font, color: rgb(...color) });
      x += t.font.widthOfTextAtSize(t.word, size);
    });
  });
  return topY - lines.length * lh;
}

const looksLikePng = (b) => b && b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const looksLikeJpg = (b) => b && b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
async function embedImage(pdfDoc, bytes) {
  if (looksLikePng(bytes)) return pdfDoc.embedPng(bytes);
  if (looksLikeJpg(bytes)) return pdfDoc.embedJpg(bytes);
  throw new Error('Unsupported image');
}

/** Makes near-white pixels of a PNG logo transparent so it blends into the cream background. */
function stripNearWhiteBackground(bytes, threshold = 235) {
  if (!looksLikePng(bytes)) return bytes;
  try {
    const { PNG } = require('pngjs');
    const png = PNG.sync.read(bytes);
    const d = png.data;
    for (let i = 0; i < png.width * png.height; i++) {
      const o = i * 4;
      if (d[o] >= threshold && d[o + 1] >= threshold && d[o + 2] >= threshold) d[o + 3] = 0;
    }
    return PNG.sync.write(png);
  } catch {
    return bytes;
  }
}

/** Image data stored as a data: URL (or raw buffer) -> Buffer, or null. */
function imageBytes(v) {
  if (!v) return null;
  if (Buffer.isBuffer(v)) return v;
  const m = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=]+)$/.exec(String(v));
  return m ? Buffer.from(m[2], 'base64') : null;
}

/**
 * values: { participant_name, program_title, training_date, location, organized_by, issued_by,
 *           trainer_name, trainer_title, certificate_id }
 * opts:   { design, verifyUrl, signature, logo, organizerLogo } (images as data: URLs or Buffers)
 */
async function renderCertificatePdf(rawValues, opts = {}) {
  const v = Object.fromEntries(Object.entries(rawValues).map(([k, x]) => [k, latin1(x)]));
  const variant = isDesign(opts.design) ? opts.design : 'classic';
  const width = WIDTH;
  const height = HEIGHT;
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(`Certificate ${v.certificate_id} - ${v.participant_name}`);
  pdfDoc.setAuthor(v.issued_by || 'AI Literacy Meter');
  pdfDoc.setSubject(v.program_title);
  pdfDoc.setCreator('AI Literacy Meter');
  const page = pdfDoc.addPage([width, height]);

  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const italic = await pdfDoc.embedFont(StandardFonts.TimesRomanItalic);
  const nameFont = await pdfDoc.embedFont(StandardFonts.TimesRomanBoldItalic);
  const contentMaxWidth = width - 180;

  page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(...CREAM) });
  page.drawRectangle({ x: 28, y: 28, width: width - 56, height: height - 56, borderColor: rgb(...GREEN), borderWidth: 1.5 });
  page.drawRectangle({ x: 18, y: 18, width: width - 36, height: height - 36, borderColor: rgb(...GREEN), borderWidth: 5 });

  let y = height - 95;
  drawCenteredRich(page, [
    { text: 'CERTIFICATE', font: bold, size: 32 },
    { text: 'of', font: italic, size: 24, color: GREEN },
    { text: 'PARTICIPATION', font: bold, size: 32 },
  ], y, width);

  y -= 32;
  page.drawLine({ start: { x: width / 2 - 90, y }, end: { x: width / 2 - 20, y }, thickness: 1, color: rgb(...GREEN) });
  page.drawLine({ start: { x: width / 2 + 20, y }, end: { x: width / 2 + 90, y }, thickness: 1, color: rgb(...GREEN) });
  page.drawEllipse({ x: width / 2, y, xScale: 4, yScale: 4, color: rgb(...GREEN) });

  y -= 34;
  drawCentered(page, regular, 'THIS CERTIFICATE IS HEREWITH PRESENTED TO', 11, y, width, MUTED);
  y -= 48;
  y = drawCenteredBlock(page, nameFont, v.participant_name, 28, y, contentMaxWidth, width, INK, 16);

  y -= 30;
  y = drawCenteredParagraph(page, [
    { text: 'He/She has successfully completed', font: regular },
    { text: `"${v.program_title}"`, font: bold },
    { text: 'on', font: regular },
    { text: v.location ? `${v.training_date},` : `${v.training_date}.`, font: bold },
    ...(v.location ? [{ text: `at ${v.location}.`, font: regular }] : []),
  ], 13, y, contentMaxWidth, width, INK, 10);

  const zoneCenter = (font, text, size, cx, yy, color) => {
    page.drawText(text, { x: cx - font.widthOfTextAtSize(text, size) / 2, y: yy, size, font, color: rgb(...color) });
  };
  const zoneBlock = (font, text, baseSize, cx, topY, maxWidth, color, minSize) => {
    if (!text) return;
    const size = fitFontSizeToWidth(font, text, baseSize, maxWidth, minSize);
    const lines = font.widthOfTextAtSize(text, size) > maxWidth ? wrapTextToLines(font, text, size, maxWidth) : [text];
    lines.forEach((line, i) => zoneCenter(font, line, size, cx, topY - i * size * 1.15, color));
  };

  // "ON THIS DAY" + date
  y -= 34;
  const dayLeft = 70;
  page.drawText('ON THIS DAY', { x: dayLeft, y, size: 13, font: bold, color: rgb(...INK) });
  const lineStart = dayLeft + bold.widthOfTextAtSize('ON THIS DAY', 13) + 24;
  const lineEnd = width - 70;
  const dateSize = fitFontSizeToWidth(italic, v.training_date, 14, lineEnd - lineStart - 20, 9);
  page.drawText(v.training_date, { x: (lineStart + lineEnd) / 2 - italic.widthOfTextAtSize(v.training_date, dateSize) / 2, y, size: dateSize, font: italic, color: rgb(...INK) });
  y -= 12;
  page.drawLine({ start: { x: lineStart, y }, end: { x: lineEnd, y }, thickness: 1, color: rgb(...GREEN) });

  // Footer
  const footerLineY = 90;
  const trainerX = variant === 'logo_left' ? width / 2 : 145;
  const leftZoneX = 150;
  const orgX = width - 150;

  const sig = imageBytes(opts.signature);
  if (sig) {
    try {
      const img = await embedImage(pdfDoc, sig);
      const scale = Math.min(140 / img.width, 55 / img.height);
      page.drawImage(img, { x: trainerX - (img.width * scale) / 2, y: footerLineY + 6, width: img.width * scale, height: img.height * scale });
    } catch { /* signature line still renders */ }
  }
  page.drawLine({ start: { x: trainerX - 70, y: footerLineY }, end: { x: trainerX + 70, y: footerLineY }, thickness: 1, color: rgb(...GREEN) });
  if (v.trainer_name) {
    zoneCenter(bold, v.trainer_title || 'Chief Trainer', 10, trainerX, footerLineY - 14, INK);
    zoneBlock(italic, v.trainer_name, 12, trainerX, footerLineY - 30, 190, INK, 8);
  }

  const drawLogo = async (bytes, cx, top, maxW, maxH, strip) => {
    const img = await embedImage(pdfDoc, strip ? stripNearWhiteBackground(bytes) : bytes);
    const scale = Math.min(maxW / img.width, maxH / img.height);
    const h = img.height * scale;
    page.drawImage(img, { x: cx - (img.width * scale) / 2, y: top - h, width: img.width * scale, height: h });
  };
  const logo = imageBytes(opts.logo);
  const orgLogo = imageBytes(opts.organizerLogo);

  // Labelled logo zones, spaced so a logo at its maximum height never covers its label
  // (the spacing LVQRCertificate uses). White logo backgrounds are made transparent.
  const LABEL_Y = footerLineY + 8;
  const IMG_TOP = footerLineY - 2;
  const TEXT_Y = footerLineY - 10;
  const logoZone = async (label, bytes, fallback, cx, maxW) => {
    zoneCenter(bold, label, 11, cx, LABEL_Y, MUTED);
    if (bytes) {
      try {
        await drawLogo(bytes, cx, IMG_TOP, maxW, 34, true);
        return;
      } catch { /* fall back to the name */ }
    }
    zoneBlock(bold, fallback, 13, cx, TEXT_Y, 190, INK, 9);
  };
  if (variant === 'logo_left') {
    await logoZone('Organized by', orgLogo, v.organized_by, leftZoneX, 120);
    await logoZone('Issued by', logo, v.issued_by, orgX, 150);
    page.drawText(`Certificate ID: ${v.certificate_id}`, { x: 40, y: height - 45, size: 8, font: regular, color: rgb(...MUTED) });
  } else {
    await logoZone('Supported by', logo, v.issued_by, orgX, 150);
    page.drawText(`Certificate ID: ${v.certificate_id}`, { x: 40, y: 40, size: 8, font: regular, color: rgb(...MUTED) });
  }

  if (opts.verifyUrl) {
    const qr = await QRCode.toBuffer(opts.verifyUrl, { type: 'png', margin: 1, width: 320, errorCorrectionLevel: 'M' });
    const qrImg = await pdfDoc.embedPng(qr);
    const qrSize = 62;
    page.drawImage(qrImg, { x: width - 40 - qrSize, y: height - 40 - qrSize, width: qrSize, height: qrSize });
    const label = 'Scan to verify';
    page.drawText(label, { x: width - 40 - qrSize / 2 - regular.widthOfTextAtSize(label, 6.5) / 2, y: height - 40 - qrSize - 9, size: 6.5, font: regular, color: rgb(...MUTED) });
  }
  return Buffer.from(await pdfDoc.save());
}

module.exports = { renderCertificatePdf, DESIGNS, isDesign, imageBytes, latin1 };
