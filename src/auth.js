'use strict';

function requireUser(req, res, next) {
  if (res.locals.user) return next();
  req.session.returnTo = req.originalUrl;
  req.flash('info', 'Please log in to continue.');
  return res.redirect('/login');
}

function requireAdmin(req, res, next) {
  if (res.locals.admin) return next();
  return res.redirect('/admin/login');
}

/** Very small in-memory rate limiter for login / registration endpoints. */
const hits = new Map();
function rateLimit({ windowMs = 15 * 60 * 1000, max = 20 } = {}) {
  return (req, res, next) => {
    const key = `${req.path}|${req.ip}`;
    const now = Date.now();
    const h = (hits.get(key) || []).filter((t) => now - t < windowMs);
    h.push(now);
    hits.set(key, h);
    if (h.length > max) {
      return res.status(429).render('error', { title: 'Too many attempts', message: 'Too many attempts from your network. Please wait a few minutes and try again.' });
    }
    next();
  };
}

/**
 * Brute-force protection that works across serverless instances: counts recent failed logins in the
 * database (activities table). Returns an error message when the account or network must wait.
 */
const FAIL_WINDOW_MIN = 15;
async function loginBlocked(action, email, ip) {
  const { one } = require('./db');
  const r = await one(
    `SELECT COUNT(*) FILTER (WHERE actor_label = ?) AS by_email, COUNT(*) FILTER (WHERE ip = ?) AS by_ip
       FROM activities WHERE action = ? AND created_at > now() - interval '${FAIL_WINDOW_MIN} minutes'`,
    String(email || '').slice(0, 100), ip || '', action);
  if (r.by_email >= 8 || r.by_ip >= 40) return `Too many failed login attempts. Please wait ${FAIL_WINDOW_MIN} minutes and try again, or reset your password.`;
  return null;
}

module.exports = { requireUser, requireAdmin, rateLimit, loginBlocked };
