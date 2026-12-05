'use strict';
/** Public certificate verification + PDF download for the certificate holder (or an admin). */
const express = require('express');
const { one } = require('../src/db');
const util = require('../src/util');
const { isUid, certificatePdf } = require('../src/certificates');

const router = express.Router();

// Light per-IP limit on verification lookups, so certificate ids cannot be enumerated quickly.
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const h = hits.get(ip) || { n: 0, at: now };
  if (now - h.at > 60_000) { h.n = 0; h.at = now; }
  h.n += 1;
  hits.set(ip, h);
  if (hits.size > 5000) hits.clear();
  return h.n > 40;
}

router.get('/verify', (req, res) => {
  const id = String(req.query.id || '').trim().toUpperCase();
  if (id) return res.redirect(`/verify/${encodeURIComponent(id)}`);
  res.render('verify', { title: 'Verify a certificate', cert: null, snap: null, id: '', state: 'form' });
});

router.get('/verify/:uid', async (req, res) => {
  if (limited(req.ip)) return res.status(429).render('error', { title: 'Too many requests', message: 'Please wait a minute and try again.' });
  const id = String(req.params.uid || '').trim().toUpperCase();
  const cert = isUid(id) ? await one('SELECT uid, status, revoke_reason, snapshot, issued_at FROM certificates WHERE uid = ?', id) : null;
  res.set('X-Robots-Tag', 'noindex');
  if (!cert) return res.status(404).render('verify', { title: 'Certificate not found', cert: null, snap: null, id, state: 'missing' });
  res.render('verify', { title: `Certificate ${cert.uid}`, cert, snap: JSON.parse(cert.snapshot), id, state: cert.status === 'active' ? 'valid' : 'revoked' });
});

router.get('/certificates/:file', async (req, res) => {
  const m = /^(.+)\.pdf$/.exec(String(req.params.file || ''));
  const uid = m ? m[1].toUpperCase() : '';
  const cert = isUid(uid) ? await one('SELECT * FROM certificates WHERE uid = ?', uid) : null;
  const allowed = cert && (res.locals.admin || (res.locals.user && res.locals.user.id === cert.user_id && cert.status === 'active'));
  if (!allowed) {
    if (!res.locals.user && !res.locals.admin) {
      req.session.returnTo = req.originalUrl;
      req.flash('info', 'Please log in to download your certificate.');
      return res.redirect('/login');
    }
    return res.status(404).render('error', { title: 'Certificate not found', message: 'This certificate does not exist or belongs to another participant.' });
  }
  const pdf = await certificatePdf(cert, util.baseUrl(req));
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${req.query.view ? 'inline' : 'attachment'}; filename="Certificate-${cert.uid}.pdf"`,
    'Cache-Control': 'private, no-store',
    'Content-Length': String(pdf.length),
  });
  res.end(pdf);
});

module.exports = router;
