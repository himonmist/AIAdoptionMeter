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
app.set('trust proxy', 1);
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
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: '7d' }));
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
  res.locals.user = req.session.uid ? await one('SELECT id, name, email FROM users WHERE id = ?', req.session.uid) : null;
  res.locals.admin = req.session.aid ? await one('SELECT id, name, email FROM admins WHERE id = ?', req.session.aid) : null;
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

app.use(require('../routes/public'));
app.use(require('../routes/participant'));
app.use(require('../routes/learn'));
app.use('/admin', require('../routes/admin'));

app.use((req, res) => res.status(404).render('error', { title: 'Page not found', message: 'The page you are looking for does not exist.' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('error', { title: 'Something went wrong', message: 'An unexpected error occurred. Please try again.' });
});

module.exports = app;
