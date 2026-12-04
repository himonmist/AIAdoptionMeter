'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const { one, all, run, insert, logActivity } = require('../src/db');
const util = require('../src/util');
const { platformStats } = require('../src/stats');
const { sendMail } = require('../src/mailer');
const { rateLimit, loginBlocked } = require('../src/auth');

const router = express.Router();

async function publicTrainings() {
  return (await all("SELECT * FROM trainings WHERE status = 'published' ORDER BY start_date DESC, id DESC")).map((t) => ({
    ...t,
    reg: util.registrationState(t),
  }));
}

router.get('/', async (req, res) => {
  const trainings = await publicTrainings();
  const order = { open: 0, upcoming: 1, closed: 2 };
  trainings.sort((a, b) => order[a.reg] - order[b.reg] || (a.reg === 'upcoming' ? a.start_date.localeCompare(b.start_date) : b.start_date.localeCompare(a.start_date)));
  res.render('landing', { title: 'AI Literacy Meter – Measure. Train. Improve.', trainings, stats: await platformStats() });
});

router.get('/participate', async (req, res) => {
  const open = (await publicTrainings()).filter((t) => t.reg === 'open');
  if (open.length === 1) return res.redirect(`/t/${open[0].slug}`);
  res.redirect('/#trainings');
});

async function findTraining(slug) {
  const t = await one("SELECT * FROM trainings WHERE slug = ? AND status IN ('published','archived')", slug);
  if (t) t.reg = util.registrationState(t);
  return t;
}

router.get('/t/:slug', async (req, res) => {
  const t = await findTraining(req.params.slug);
  if (!t) return res.status(404).render('error', { title: 'Training not found', message: 'This training programme does not exist or is not published yet.' });
  const enrolled = res.locals.user ? await one('SELECT 1 FROM enrollments WHERE user_id = ? AND training_id = ?', res.locals.user.id, t.id) : null;
  const count = (await one('SELECT COUNT(*) AS n FROM enrollments WHERE training_id = ?', t.id)).n;
  res.render('training', { title: `${t.title} – Register`, t, enrolled: Boolean(enrolled), count, form: {}, errors: {} });
});

router.post('/t/:slug/register', rateLimit({ max: 30 }), async (req, res) => {
  const t = await findTraining(req.params.slug);
  if (!t) return res.redirect('/');
  if (t.reg !== 'open') {
    req.flash('error', 'Registration for this training is not open right now.');
    return res.redirect(`/t/${t.slug}`);
  }
  const form = {
    name: String(req.body.name || '').trim().slice(0, 100),
    email: String(req.body.email || '').trim().toLowerCase().slice(0, 160),
    phone: String(req.body.phone || '').trim().slice(0, 30),
    organization: String(req.body.organization || '').trim().slice(0, 120),
    designation: String(req.body.designation || '').trim().slice(0, 120),
  };
  const password = String(req.body.password || '');
  const errors = {};
  if (form.name.length < 2) errors.name = 'Please enter your full name.';
  if (!util.isEmail(form.email)) errors.email = 'Please enter a valid email address.';
  if (form.phone && !/^[+\d][\d\s-]{5,}$/.test(form.phone)) errors.phone = 'Please enter a valid phone number (or leave it empty).';
  if (password.length < 6) errors.password = 'Password must be at least 6 characters.';
  const existing = util.isEmail(form.email) ? await one('SELECT * FROM users WHERE email = ?', form.email) : null;
  if (existing) errors.email = 'This email is already registered. Please log in to join this training.';
  if (Object.keys(errors).length) {
    const count = (await one('SELECT COUNT(*) AS n FROM enrollments WHERE training_id = ?', t.id)).n;
    return res.status(400).render('training', { title: `${t.title} – Register`, t, enrolled: false, count, form, errors, existing: Boolean(existing) });
  }
  const pwHash = bcrypt.hashSync(password, 10);
  let uid;
  try {
    uid = await insert(
      'INSERT INTO users (name, email, phone, organization, designation, password_hash, last_login_at) VALUES (?,?,?,?,?,?,now())',
      form.name, form.email, form.phone || null, form.organization || null, form.designation || null, pwHash
    );
  } catch (e) {
    if (e.code !== '23505') throw e;
    req.flash('error', 'This email is already registered. Please log in to join this training.');
    return res.redirect(`/login?email=${encodeURIComponent(form.email)}`);
  }
  await run('INSERT INTO enrollments (user_id, training_id) VALUES (?,?) ON CONFLICT DO NOTHING', uid, t.id);
  req.session.uid = uid;
  req.session.uv = util.passwordVersion(pwHash);
  await logActivity({ actorType: 'user', actorId: uid, actorLabel: form.email, action: 'register', detail: `Registered for "${t.title}"`, trainingId: t.id, ip: req.ip });
  req.flash('success', `Welcome, ${form.name.split(' ')[0]}! You are registered. Let's measure your AI literacy before the training starts.`);
  res.redirect(t.pre_open ? `/assess/${t.id}/pre` : '/me');
});

// ---- Login / logout ---------------------------------------------------------
router.get('/login', async (req, res) => {
  if (res.locals.user) return res.redirect('/me');
  if (req.query.next) req.session.returnTo = util.safeRedirect(req.query.next);
  res.render('login', { title: 'Participant login', email: req.query.email || '' });
});

router.post('/login', rateLimit({ max: 20 }), async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const blocked = await loginBlocked('login_failed', email, req.ip);
  if (blocked) {
    req.flash('error', blocked);
    return res.redirect('/login?email=' + encodeURIComponent(email));
  }
  const u = await one('SELECT * FROM users WHERE email = ?', email);
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) {
    await logActivity({ actorType: 'user', actorId: u ? u.id : null, actorLabel: email.slice(0, 100), action: 'login_failed', ip: req.ip });
    req.flash('error', 'Incorrect email or password.');
    return res.redirect('/login?email=' + encodeURIComponent(email));
  }
  req.session.uid = u.id;
  req.session.uv = util.passwordVersion(u.password_hash);
  req.session.csrf = util.randomToken(16);
  await run("UPDATE users SET last_login_at = now() WHERE id = ?", u.id);
  await logActivity({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'login', ip: req.ip });
  const to = util.safeRedirect(req.session.returnTo, '/me');
  req.session.returnTo = null;
  res.redirect(to);
});

router.post('/logout', async (req, res) => {
  if (res.locals.user) await logActivity({ actorType: 'user', actorId: res.locals.user.id, actorLabel: res.locals.user.email, action: 'logout', ip: req.ip });
  req.session = null;
  res.redirect('/');
});

// ---- Password reset ----------------------------------------------------------
router.get('/forgot', async (req, res) => res.render('forgot', { title: 'Reset password' }));

router.post('/forgot', rateLimit({ max: 10 }), async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const u = await one('SELECT * FROM users WHERE email = ?', email);
  if (u) {
    const token = crypto.randomBytes(24).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    await run('UPDATE users SET reset_token = ?, reset_expires = ? WHERE id = ?', hash, Date.now() + 60 * 60 * 1000, u.id);
    const link = `${util.baseUrl(req)}/reset/${token}`;
    await sendMail({
      to: u.email,
      subject: 'Reset your AI Literacy Meter password',
      html: `<p>Dear ${u.name.replace(/[<>&]/g, '')},</p><p>Click the link below to set a new password (valid for 1 hour):</p><p><a href="${link}">${link}</a></p><p>If you did not request this, you can ignore this email.</p>`,
    });
    await logActivity({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'password_reset_requested', ip: req.ip });
  }
  req.flash('success', 'If that email is registered, a password reset link has been sent to it.');
  res.redirect('/login');
});

router.get('/reset/:token', async (req, res) => {
  const hash = crypto.createHash('sha256').update(req.params.token).digest('hex');
  const u = await one('SELECT id FROM users WHERE reset_token = ? AND reset_expires > ?', hash, Date.now());
  if (!u) return res.render('error', { title: 'Link expired', message: 'This password reset link is invalid or has expired. Please request a new one.' });
  res.render('reset', { title: 'Set a new password', token: req.params.token });
});

router.post('/reset/:token', async (req, res) => {
  const hash = crypto.createHash('sha256').update(req.params.token).digest('hex');
  const u = await one('SELECT id, email FROM users WHERE reset_token = ? AND reset_expires > ?', hash, Date.now());
  if (!u) return res.render('error', { title: 'Link expired', message: 'This password reset link is invalid or has expired.' });
  const pw = String(req.body.password || '');
  if (pw.length < 6) {
    req.flash('error', 'Password must be at least 6 characters.');
    return res.redirect(`/reset/${req.params.token}`);
  }
  const newHash = bcrypt.hashSync(pw, 10);
  await run('UPDATE users SET password_hash = ?, reset_token = NULL, reset_expires = NULL WHERE id = ?', newHash, u.id);
  req.session.uid = u.id;
  req.session.uv = util.passwordVersion(newHash);
  await logActivity({ actorType: 'user', actorId: u.id, actorLabel: u.email, action: 'password_reset', ip: req.ip });
  req.flash('success', 'Your password has been updated.');
  res.redirect('/me');
});

module.exports = router;
