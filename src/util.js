'use strict';
const crypto = require('node:crypto');

const TZ = process.env.APP_TIMEZONE || 'Asia/Dhaka';

/** Today's date (YYYY-MM-DD) in the app time zone. */
function today(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function fmtDate(iso) {
  if (!iso) return '';
  if (iso instanceof Date) return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(iso);
  iso = String(iso);
  const d = new Date(iso.length === 10 ? iso + 'T00:00:00Z' : iso.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return iso;
  const opts = iso.length === 10
    ? { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }
    : { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' };
  return new Intl.DateTimeFormat('en-GB', opts).format(d);
}

function fmtRange(start, end) {
  if (!end || start === end) return fmtDate(start);
  return `${fmtDate(start)} – ${fmtDate(end)}`;
}

function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'training';
}

function randomToken(n = 24) {
  return crypto.randomBytes(n).toString('hex');
}

function isEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(s || ''));
}

function isDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s));
}

/**
 * Registration state of a training:
 *  open      - participants can register now
 *  upcoming  - published, registration opens on the training start date
 *  closed    - registration is over or closed by admin
 */
function registrationState(t, now = new Date()) {
  if (!t || t.status !== 'published') return 'closed';
  if (t.reg_mode === 'open') return 'open';
  if (t.reg_mode === 'closed') return 'closed';
  const d = today(now);
  if (d < t.start_date) return 'upcoming';
  if (d > t.end_date) return 'closed';
  return 'open';
}

/** Short fingerprint of a password hash, stored in the session to revoke sessions after a password change. */
function passwordVersion(hash) {
  return crypto.createHash('sha256').update(String(hash || '')).digest('hex').slice(0, 16);
}

/** Only same-site relative paths are allowed as redirect targets (blocks //evil.com and /\\evil.com). */
function safeRedirect(to, fallback = '/me') {
  const s = String(to || '');
  if (!/^\/(?![\/\\])[^\s]*$/.test(s) || s.length > 300) return fallback;
  return s;
}

function baseUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

module.exports = { TZ, today, fmtDate, fmtRange, slugify, randomToken, isEmail, isDate, registrationState, baseUrl, passwordVersion, safeRedirect };
