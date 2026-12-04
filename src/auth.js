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

module.exports = { requireUser, requireAdmin, rateLimit };
