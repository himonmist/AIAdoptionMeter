'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const bcrypt = require('bcryptjs');
const { one, run, ready } = require('./db');
const util = require('./util');
const { DIMENSIONS, QUESTIONS, LEVELS, levelFor } = require('./questions');
const { BADGES } = require('./scoring');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
// Number of reverse proxies in front of the app (Vercel: 1). Used for the client IP and HTTPS detection.
app.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY || '') ? Number(process.env.TRUST_PROXY) : 1);
app.disable('x-powered-by');

// ---- Admin bootstrap -------------------------------------------------------
let bootPromise = null;
async function ensureAdmin() {
  await ready();
  const count = (await one('SELECT COUNT(*) AS n FROM admins')).n;
  if (count > 0) return;
  const email = (process.env.ADMIN_EMAIL || 'admin@ailiteracymeter.local').toLowerCase();
  const generated = !process.env.ADMIN_PASSWORD;
  const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(6).toString('base64url');
  await run('INSERT INTO admins (name, email, password_hash) VALUES (?,?,?) ON CONFLICT (email) DO NOTHING', process.env.ADMIN_NAME || 'MD Hasan Mahfuz', email, bcrypt.hashSync(password, 10));
  console.log('──────────────────────────────────────────────');
  console.log(' Admin account created');
  console.log(`   Email:    ${email}`);
  if (generated) console.log(`   Password: ${password}   (change it in Admin → Settings)`);
  console.log('──────────────────────────────────────────────');
}

const SESSION_SECRET = process.env.SESSION_SECRET || (() => {
  if (process.env.NODE_ENV === 'production') console.warn('WARNING: SESSION_SECRET is not set. Sessions will reset on restart.');
  return crypto.randomBytes(32).toString('hex');
})();

// ---- Middleware ------------------------------------------------------------
app.use((req, res, next) => {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.locals.nonce = nonce;
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://www.hasanmahfuz.site",
    "media-src 'self' blob:",
    "connect-src 'self' https://vercel.com https://*.blob.vercel-storage.com",
    "frame-src https://www.youtube-nocookie.com https://player.vimeo.com",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (process.env.COOKIE_SECURE === 'true') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: '7d' }));
// Certificate templates and signatures carry small images (data URLs) in the form.
app.use('/admin/certificates', express.urlencoded({ extended: true, limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '200kb' }));
app.use(
  cookieSession({
    name: 'alm_session',
    keys: [SESSION_SECRET],
    maxAge: 14 * 24 * 60 * 60 * 1000,
    sameSite: 'lax',
    httpOnly: true,
    secure: process.env.COOKIE_SECURE === 'true',
  })
);
// If a hosting proxy does not report HTTPS (X-Forwarded-Proto), a secure cookie cannot be set and every
// request would fail. Fall back to a normal cookie for that request instead (HSTS still forces HTTPS).
let warnedProto = false;
app.use((req, res, next) => {
  if (process.env.COOKIE_SECURE === 'true' && !req.secure && req.sessionOptions) {
    req.sessionOptions.secure = false;
    if (!warnedProto) { warnedProto = true; console.warn('COOKIE_SECURE is on but the request is not seen as HTTPS: check TRUST_PROXY / proxy headers.'); }
  }
  next();
});

// Make sure the database schema and first admin exist (once per process / serverless instance)
app.use(async (req, res, next) => {
  try {
    if (!bootPromise) bootPromise = ensureAdmin().catch((e) => { bootPromise = null; throw e; });
    await bootPromise;
    next();
  } catch (e) {
    next(e);
  }
});

// CSRF token + flash + common locals
app.use(async (req, res, next) => {
  if (!req.session.csrf) req.session.csrf = util.randomToken(16);
  res.locals.csrf = req.session.csrf;
  res.locals.flash = req.session.flash || null;
  req.session.flash = null;
  req.flash = (type, msg) => {
    req.session.flash = { type, msg };
  };
  // A session is only valid while the account's password is unchanged (changing it logs out other devices).
  const u = req.session.uid ? await one('SELECT id, name, email, password_hash FROM users WHERE id = ?', req.session.uid) : null;
  const a = req.session.aid ? await one('SELECT id, name, email, password_hash FROM admins WHERE id = ?', req.session.aid) : null;
  res.locals.user = u && req.session.uv === util.passwordVersion(u.password_hash) ? { id: u.id, name: u.name, email: u.email } : null;
  res.locals.admin = a && req.session.av === util.passwordVersion(a.password_hash) ? { id: a.id, name: a.name, email: a.email } : null;
  if (req.session.uid && !res.locals.user) req.session.uid = null;
  if (req.session.aid && !res.locals.admin) req.session.aid = null;
  res.locals.path = req.path;
  res.locals.util = util;
  res.locals.DIMENSIONS = DIMENSIONS;
  res.locals.QUESTIONS = QUESTIONS;
  res.locals.LEVELS = LEVELS;
  res.locals.BADGES = BADGES;
  res.locals.levelFor = levelFor;
  res.locals.title = 'AI Literacy Meter';
  next();
});

app.use((req, res, next) => {
  if (req.method !== 'POST') return next();
  const token = (req.body && req.body._csrf) || req.get('x-csrf-token');
  if (!token || token !== req.session.csrf) {
    return res.status(403).render('error', { title: 'Session expired', message: 'Your session expired or the form was out of date. Please go back, refresh the page and try again.' });
  }
  next();
});

// Health check for hosting panels / uptime monitors (no secrets, no session needed)
app.get('/healthz', async (req, res) => {
  try {
    await one('SELECT 1 AS ok');
    res.set('Cache-Control', 'no-store').json({ ok: true, db: 'up' });
  } catch {
    res.status(503).json({ ok: false, db: 'down' });
  }
});

app.use(require('../routes/public'));
app.use(require('../routes/participant'));
app.use(require('../routes/learn'));
app.use(require('../routes/certificates'));
app.use('/admin', require('../routes/admin'));

app.use((req, res) => res.status(404).render('error', { title: 'Page not found', message: 'The page you are looking for does not exist.' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('error', { title: 'Something went wrong', message: 'An unexpected error occurred. Please try again.' });
});

module.exports = app;
