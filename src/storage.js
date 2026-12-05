'use strict';
/**
 * Storage for training materials (PDF / video files).
 *  - Production: Vercel Blob with *private* access (files have no public URL; the app streams them
 *    to authorised participants only). Requires BLOB_READ_WRITE_TOKEN (set automatically when a
 *    Blob store is connected to the Vercel project).
 *  - Local dev: files are written to ./data/uploads.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const util = require('./util');

const crypto = require('node:crypto');

const LOCAL_DIR = process.env.UPLOAD_DIR || path.join(__dirname, '..', 'data', 'uploads');
const MAX_BYTES = Number(process.env.MAX_UPLOAD_MB || 1024) * 1024 * 1024;
const CHUNK = 3.5 * 1024 * 1024; // keep each streamed range well under serverless response limits

const TYPES = {
  pdf: ['application/pdf'],
  video: ['video/mp4', 'video/webm', 'video/quicktime', 'video/ogg', 'video/x-m4v'],
};
const ALL_TYPES = [...TYPES.pdf, ...TYPES.video];

function kindForMime(mime) {
  if (TYPES.pdf.includes(mime)) return 'pdf';
  if (TYPES.video.includes(mime)) return 'video';
  return null;
}
function extFor(name, mime) {
  const m = /\.([a-z0-9]{2,5})$/i.exec(String(name || ''));
  if (m) return m[1].toLowerCase();
  return { 'application/pdf': 'pdf', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/ogg': 'ogv' }[mime] || 'mp4';
}

const blobEnabled = () => Boolean(process.env.BLOB_READ_WRITE_TOKEN);
/**
 * blob  - Vercel Blob (used by every deployment that shares the production database, e.g. Vercel + Hostinger)
 * local - files on this server's disk (local development, or STORAGE=local for a single-server install)
 * none  - uploads disabled: a production database without a Blob token, so files would not be visible
 *         to other deployments using the same database
 */
const mode = () => {
  if (blobEnabled()) return 'blob';
  if (process.env.STORAGE === 'local') return 'local';
  return process.env.VERCEL || process.env.DATABASE_URL ? 'none' : 'local';
};

/** Pathname for a new upload: materials/<random>/<safe-name>.<ext> */
function newPathname(filename, mime) {
  const base = util.slugify(String(filename || 'file').replace(/\.[a-z0-9]{2,5}$/i, '')).slice(0, 50) || 'file';
  return `materials/${util.randomToken(8)}/${base}.${extFor(filename, mime)}`;
}

/** Short-lived token that lets the admin's browser upload one file directly to Vercel Blob. */
async function clientToken(pathname, size) {
  const { generateClientTokenFromReadWriteToken } = require('@vercel/blob/client');
  return generateClientTokenFromReadWriteToken({
    pathname,
    allowedContentTypes: ALL_TYPES,
    maximumSizeInBytes: Math.max(1, Math.min(MAX_BYTES, Number(size) || MAX_BYTES)),
    validUntil: Date.now() + 15 * 60 * 1000,
    addRandomSuffix: false,
  });
}

/** Metadata of a stored file, or null. */
async function stat(key, storage) {
  if (storage === 'blob') {
    const { head } = require('@vercel/blob');
    try {
      const h = await head(key);
      return { size: h.size, mime: h.contentType, key: h.url };
    } catch {
      return null;
    }
  }
  const p = localPath(key);
  if (!p || !fs.existsSync(p)) return null;
  return { size: fs.statSync(p).size, key };
}

/** Reads the first bytes of a stored file. */
async function readHead(key, storage, n = 1024) {
  if (storage === 'blob') {
    const { get } = require('@vercel/blob');
    const r = await get(key, { access: 'private', useCache: false, headers: { range: `bytes=0-${n - 1}` } });
    if (!r || !r.stream) return null;
    const chunks = [];
    let len = 0;
    for await (const c of Readable.fromWeb(r.stream)) {
      chunks.push(c);
      len += c.length;
      if (len >= n) break;
    }
    return Buffer.concat(chunks).subarray(0, n);
  }
  const p = localPath(key);
  if (!p || !fs.existsSync(p)) return null;
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Checks the file's real content (magic bytes), not just its declared type, so a disguised file
 * (e.g. an HTML page renamed to .pdf) is rejected. Returns 'pdf' | 'video' | null.
 */
function sniffKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.subarray(0, 1024).includes(Buffer.from('%PDF-'))) return 'pdf';
  const box = buf.subarray(4, 8).toString('latin1');
  if (['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(box)) return 'video'; // MP4 / MOV / M4V
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video'; // WebM / Matroska
  if (buf.subarray(0, 4).toString('latin1') === 'OggS') return 'video';
  return null;
}

function localPath(key) {
  const p = path.resolve(LOCAL_DIR, String(key || ''));
  return p.startsWith(path.resolve(LOCAL_DIR) + path.sep) ? p : null;
}

/** Stream an incoming request body to local disk (dev mode). */
async function saveLocal(req, pathname) {
  const dest = localPath(pathname);
  if (!dest) throw new Error('Bad path');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let size = 0;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BYTES) {
        req.destroy();
        out.destroy();
        reject(new Error('File is too large'));
      }
    });
    req.pipe(out);
    out.on('finish', resolve);
    out.on('error', reject);
    req.on('error', reject);
  });
  return { key: pathname, size };
}

async function remove(key, storage) {
  try {
    if (storage === 'blob') {
      dropCache(key);
      const { del } = require('@vercel/blob');
      await del(key);
    } else if (storage === 'local') {
      const p = localPath(key);
      if (p && fs.existsSync(p)) fs.rmSync(p);
    }
  } catch (e) {
    console.error('storage remove failed', e.message);
  }
}


// ---- Disk cache for Blob files (long-running servers such as Hostinger) ---------------------------
// Each range request to Vercel Blob costs a round trip from the server to the store. On a server with
// a persistent disk the whole file is downloaded once in the background and later requests are
// served from disk. Not used on Vercel (serverless instances are short-lived).
// Kept inside the app's private data folder (never served as a static file).
const CACHE_DIR = process.env.MEDIA_CACHE_DIR || path.join(__dirname, '..', 'data', 'media-cache');
const CACHE_MAX = Number(process.env.MEDIA_CACHE_MB || 1024) * 1024 * 1024;
const cacheEnabled = () => !process.env.VERCEL && process.env.MEDIA_CACHE !== 'off';
const cachePath = (key) => path.join(CACHE_DIR, crypto.createHash('sha256').update(String(key)).digest('hex'));
const filling = new Map();

function cachedFile(m) {
  if (!cacheEnabled()) return null;
  const p = cachePath(m.file_key);
  try {
    const st = fs.statSync(p);
    if (st.size === Number(m.size_bytes)) {
      fs.utimes(p, new Date(), st.mtime, () => {});
      return p;
    }
  } catch { /* not cached */ }
  return null;
}

function evict() {
  try {
    const files = fs.readdirSync(CACHE_DIR).filter((f) => !f.endsWith('.part')).map((f) => {
      const p = path.join(CACHE_DIR, f);
      const st = fs.statSync(p);
      return { p, size: st.size, used: st.atimeMs };
    }).sort((a, b) => a.used - b.used);
    let total = files.reduce((n, f) => n + f.size, 0);
    for (const f of files) {
      if (total <= CACHE_MAX) break;
      fs.rmSync(f.p, { force: true });
      total -= f.size;
    }
  } catch { /* best effort */ }
}

/** Downloads a Blob file to the disk cache in the background (once per file at a time). */
function fillCache(m) {
  if (!cacheEnabled() || filling.has(m.file_key) || Number(m.size_bytes) > CACHE_MAX / 2) return;
  const dest = cachePath(m.file_key);
  const tmp = `${dest}.${process.pid}.part`;
  const job = (async () => {
    fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    const { get } = require('@vercel/blob');
    const r = await get(m.file_key, { access: 'private' });
    if (!r || !r.stream) return;
    await require('node:stream/promises').pipeline(Readable.fromWeb(r.stream), fs.createWriteStream(tmp, { mode: 0o600 }));
    if (fs.statSync(tmp).size !== Number(m.size_bytes)) throw new Error('size mismatch');
    fs.renameSync(tmp, dest);
    evict();
  })().catch((e) => {
    fs.rmSync(tmp, { force: true });
    console.error('media cache fill failed', e.message);
  }).finally(() => filling.delete(m.file_key));
  filling.set(m.file_key, job);
}

function dropCache(key) {
  try { fs.rmSync(cachePath(key), { force: true }); } catch { /* ignore */ }
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start;
  let end;
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end: Math.min(end, start + CHUNK - 1) };
}

/**
 * View-only streaming of a material to the response. Supports HTTP Range requests (video seeking,
 * PDF.js partial loading). Every response is capped to a few MB so nothing large is served at once.
 */
async function stream(m, req, res) {
  const size = Number(m.size_bytes) || 0;
  res.setHeader('Content-Type', m.mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Robots-Tag', 'noindex');
  // The file itself can never run scripts or be framed by another site.
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  let range = parseRange(req.headers.range, size);
  if (range === 'invalid') {
    res.setHeader('Content-Range', `bytes */${size}`);
    return res.status(416).end();
  }
  // No Range header: send only the first chunk as a partial response; players then request the rest.
  if (!range) range = { start: 0, end: Math.min(size - 1, CHUNK - 1) };
  const { start, end } = range;
  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  res.setHeader('Content-Length', String(end - start + 1));
  if (req.method === 'HEAD') return res.end();

  if (m.storage === 'blob') {
    const disk = cachedFile(m);
    if (disk) return fs.createReadStream(disk, { start, end }).pipe(res);
    fillCache(m);
    const { get } = require('@vercel/blob');
    const r = await get(m.file_key, { access: 'private', headers: { range: `bytes=${start}-${end}` } });
    if (!r || !r.stream) return res.status(404).end();
    const body = Readable.fromWeb(r.stream);
    // If the store ignored the Range header, cut the slice out of the full stream ourselves.
    const partial = r.headers && r.headers.get('content-range');
    if (partial) return body.pipe(res);
    return pipeSlice(body, start, end, res);
  }
  const p = localPath(m.file_key);
  if (!p || !fs.existsSync(p)) return res.status(404).end();
  fs.createReadStream(p, { start, end }).pipe(res);
}

function pipeSlice(body, start, end, res) {
  let pos = 0;
  body.on('data', (c) => {
    const from = Math.max(0, start - pos);
    const to = Math.min(c.length, end - pos + 1);
    if (to > from) res.write(c.subarray(from, to));
    pos += c.length;
    if (pos > end) {
      body.destroy();
      res.end();
    }
  });
  body.on('end', () => res.end());
  body.on('error', () => res.end());
}

/** Turns a YouTube / Vimeo / other link into an embeddable player URL (or null). */
function embedUrl(link) {
  let u;
  try {
    u = new URL(String(link || '').trim());
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.replace(/^www\.|^m\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.slice(1);
  else if (host.endsWith('youtube.com')) id = u.searchParams.get('v') || (/^\/(embed|shorts|live)\/([^/?]+)/.exec(u.pathname) || [])[2];
  if (id && /^[\w-]{6,20}$/.test(id)) return `https://www.youtube-nocookie.com/embed/${id}?rel=0&modestbranding=1`;
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const v = (/(\d{6,12})/.exec(u.pathname) || [])[1];
    if (v) return `https://player.vimeo.com/video/${v}?dnt=1`;
  }
  return null;
}

module.exports = { parseRange, readHead, sniffKind, TYPES, ALL_TYPES, MAX_BYTES, kindForMime, newPathname, clientToken, stat, saveLocal, remove, stream, embedUrl, mode, blobEnabled };
