'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const { one, all, run, insert, tx, logActivity } = require('../src/db');
const util = require('../src/util');
const { requireAdmin, rateLimit, loginBlocked } = require('../src/auth');
const { trainingAnalytics, platformStats, parseRow } = require('../src/stats');
const { sendResultEmail, sendMail, smtpConfigured, smtpProblem } = require('../src/mailer');
const { QUESTIONS, DIMENSIONS, AI_TOOLS } = require('../src/questions');

const router = express.Router();

const log = (req, action, detail, trainingId = null) =>
  logActivity({ actorType: 'admin', actorId: req.session.aid, actorLabel: req.adminEmail || null, action, detail, trainingId, ip: req.ip });

router.use(async (req, res, next) => {
  res.locals.layoutAdmin = true;
  res.locals.apath = req.path;
  req.adminEmail = res.locals.admin ? res.locals.admin.email : null;
  res.locals.smtp = smtpConfigured();
  res.locals.smtpProblem = smtpProblem();
  next();
});

// ---- Auth --------------------------------------------------------------------
router.get('/login', async (req, res) => {
  if (res.locals.admin) return res.redirect('/admin');
  res.render('admin/login', { title: 'Admin login' });
});
router.post('/login', rateLimit({ max: 15 }), async (req, res) => {
  const emailIn = String(req.body.email || '').trim().toLowerCase();
  const blocked = await loginBlocked('admin_login_failed', emailIn.slice(0, 100), req.ip);
  if (blocked) {
    req.flash('error', blocked);
    return res.redirect('/admin/login');
  }
  const a = await one('SELECT * FROM admins WHERE email = ?', emailIn);
  if (!a || !bcrypt.compareSync(String(req.body.password || ''), a.password_hash)) {
    await logActivity({ actorType: 'admin', actorLabel: emailIn.slice(0, 100), action: 'admin_login_failed', ip: req.ip });
    req.flash('error', 'Incorrect email or password.');
    return res.redirect('/admin/login');
  }
  req.session.aid = a.id;
  req.session.av = util.passwordVersion(a.password_hash);
  req.session.csrf = util.randomToken(16);
  await logActivity({ actorType: 'admin', actorId: a.id, actorLabel: a.email, action: 'admin_login', ip: req.ip });
  res.redirect('/admin');
});
router.post('/logout', async (req, res) => {
  req.session = null;
  res.redirect('/admin/login');
});

router.use(requireAdmin);
router.use(require('./admin-content'));
router.use(require('./admin-certificates'));

// ---- Dashboard -----------------------------------------------------------------
router.get('/', async (req, res) => {
  const trainings = (await all(
    `SELECT t.*,
       (SELECT COUNT(*) FROM enrollments e WHERE e.training_id = t.id) AS enrolled,
       (SELECT COUNT(*) FROM assessments a WHERE a.training_id = t.id AND a.phase='pre') AS pre_done,
       (SELECT COUNT(*) FROM assessments a WHERE a.training_id = t.id AND a.phase='post') AS post_done,
       (SELECT ROUND(AVG(score)::numeric,1) FROM assessments a WHERE a.training_id = t.id AND a.phase='pre') AS pre_avg,
       (SELECT ROUND(AVG(score)::numeric,1) FROM assessments a WHERE a.training_id = t.id AND a.phase='post') AS post_avg
     FROM trainings t ORDER BY t.start_date DESC, t.id DESC`
  )).map((t) => ({ ...t, reg: util.registrationState(t) }));
  const recent = await all('SELECT * FROM activities ORDER BY id DESC LIMIT 12');
  res.render('admin/dashboard', { title: 'Admin dashboard', trainings, stats: await platformStats(), recent });
});

// ---- Trainings ---------------------------------------------------------------
function trainingForm(body) {
  return {
    title: String(body.title || '').trim().slice(0, 160),
    description: String(body.description || '').trim().slice(0, 3000),
    organizer: String(body.organizer || '').trim().slice(0, 160),
    venue: String(body.venue || '').trim().slice(0, 200),
    start_date: String(body.start_date || '').trim(),
    end_date: String(body.end_date || body.start_date || '').trim(),
    reg_mode: ['auto', 'open', 'closed'].includes(body.reg_mode) ? body.reg_mode : 'auto',
  };
}
function validateTraining(f) {
  const e = {};
  if (f.title.length < 3) e.title = 'Training name is required.';
  if (!util.isDate(f.start_date)) e.start_date = 'Training date is required.';
  if (!util.isDate(f.end_date)) e.end_date = 'End date is invalid.';
  else if (f.end_date < f.start_date) e.end_date = 'End date cannot be before the start date.';
  return e;
}
async function uniqueSlug(base, ignoreId = 0) {
  let slug = util.slugify(base);
  let i = 1;
  while (await one('SELECT 1 FROM trainings WHERE slug = ? AND id != ?', slug, ignoreId)) slug = `${util.slugify(base)}-${++i}`;
  return slug;
}

router.get('/trainings/new', async (req, res) => {
  res.render('admin/training-form', { title: 'New training', t: { start_date: util.today(), end_date: util.today(), reg_mode: 'auto' }, errors: {} });
});

router.post('/trainings', async (req, res) => {
  const f = trainingForm(req.body);
  const errors = validateTraining(f);
  if (Object.keys(errors).length) return res.status(400).render('admin/training-form', { title: 'New training', t: f, errors });
  const publish = req.body.publish === '1';
  const id = await insert(
    `INSERT INTO trainings (title, slug, description, organizer, venue, start_date, end_date, reg_mode, status, published_at)
     VALUES (?,?,?,?,?,?,?,?,?, ${publish ? 'now()' : 'NULL'})`,
    f.title, await uniqueSlug(f.title + '-' + f.start_date), f.description, f.organizer, f.venue, f.start_date, f.end_date, f.reg_mode, publish ? 'published' : 'draft'
  );
  await log(req, publish ? 'training_create_publish' : 'training_create', f.title, id);
  req.flash('success', publish ? 'Training created and published.' : 'Training saved as draft.');
  res.redirect(`/admin/trainings/${id}`);
});

async function getTraining(req, res) {
  const t = await one('SELECT * FROM trainings WHERE id = ?', Number(req.params.id));
  if (!t) {
    res.status(404).render('error', { title: 'Not found', message: 'Training not found.' });
    return null;
  }
  t.reg = util.registrationState(t);
  return t;
}

router.get('/trainings/:id', async (req, res) => {
  const t = await getTraining(req, res);
  if (!t) return;
  const link = `${util.baseUrl(req)}/t/${t.slug}`;
  const analytics = await trainingAnalytics(t.id);
  const qr = await QRCode.toDataURL(link, { margin: 1, width: 320, color: { dark: '#0b1023', light: '#ffffff' } });
  const activity = await all('SELECT * FROM activities WHERE training_id = ? ORDER BY id DESC LIMIT 30', t.id);
  res.render('admin/training', { title: t.title, t, link, qr, analytics, activity, AI_TOOLS, tab: req.query.tab || 'overview' });
});

router.get('/trainings/:id/present', async (req, res) => {
  const t = await getTraining(req, res);
  if (!t) return;
  const link = `${util.baseUrl(req)}/t/${t.slug}`;
  const qr = await QRCode.toDataURL(link, { margin: 1, width: 600, color: { dark: '#0b1023', light: '#ffffff' } });
  res.render('admin/present', { title: t.title, t, link, qr });
});

router.get('/trainings/:id/edit', async (req, res) => {
  const t = await getTraining(req, res);
  if (!t) return;
  res.render('admin/training-form', { title: 'Edit training', t, errors: {} });
});

router.post('/trainings/:id', async (req, res) => {
  const t = await getTraining(req, res);
  if (!t) return;
  const f = trainingForm(req.body);
  const errors = validateTraining(f);
  if (Object.keys(errors).length) return res.status(400).render('admin/training-form', { title: 'Edit training', t: { ...t, ...f }, errors });
  await run('UPDATE trainings SET title=?, description=?, organizer=?, venue=?, start_date=?, end_date=?, reg_mode=? WHERE id=?',
    f.title, f.description, f.organizer, f.venue, f.start_date, f.end_date, f.reg_mode, t.id);
  await log(req, 'training_update', f.title, t.id);
  req.flash('success', 'Training updated.');
  res.redirect(`/admin/trainings/${t.id}`);
});

router.post('/trainings/:id/action', async (req, res) => {
  const t = await getTraining(req, res);
  if (!t) return;
  const action = String(req.body.action || '');
  const msgs = {
    publish: ["UPDATE trainings SET status='published', published_at=COALESCE(published_at, now()) WHERE id=?", 'Training published. The registration link is live on its training date.'],
    unpublish: ["UPDATE trainings SET status='draft' WHERE id=?", 'Training moved back to draft.'],
    archive: ["UPDATE trainings SET status='archived', pre_open=0, post_open=0 WHERE id=?", 'Training archived.'],
    open_pre: ['UPDATE trainings SET pre_open=1 WHERE id=?', 'Pre-training assessment opened.'],
    close_pre: ['UPDATE trainings SET pre_open=0 WHERE id=?', 'Pre-training assessment closed.'],
    open_post: ['UPDATE trainings SET post_open=1 WHERE id=?', 'Post-training assessment opened. Participants can now take it from their dashboard.'],
    close_post: ['UPDATE trainings SET post_open=0 WHERE id=?', 'Post-training assessment closed.'],
    reg_open: ["UPDATE trainings SET reg_mode='open' WHERE id=?", 'Registration forced open.'],
    reg_auto: ["UPDATE trainings SET reg_mode='auto' WHERE id=?", 'Registration set to open automatically on the training date(s).'],
    reg_closed: ["UPDATE trainings SET reg_mode='closed' WHERE id=?", 'Registration closed.'],
  };
  if (action === 'delete') {
    if (String(req.body.confirm || '') !== t.title) {
      req.flash('error', 'To delete, type the exact training name to confirm.');
      return res.redirect(`/admin/trainings/${t.id}?tab=settings`);
    }
    await run('DELETE FROM trainings WHERE id = ?', t.id);
    await log(req, 'training_delete', t.title);
    req.flash('success', 'Training deleted.');
    return res.redirect('/admin');
  }
  if (!msgs[action]) return res.redirect(`/admin/trainings/${t.id}`);
  await run(msgs[action][0], t.id);
  await log(req, `training_${action}`, t.title, t.id);
  req.flash('success', msgs[action][1]);
  res.redirect(req.get('referer') && req.get('referer').includes(`/admin/trainings/${t.id}`) ? req.get('referer') : `/admin/trainings/${t.id}`);
});

function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // spreadsheet formula injection guard
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get('/trainings/:id/export.csv', async (req, res) => {
  const t = await getTraining(req, res);
  if (!t) return;
  const { participants } = await trainingAnalytics(t.id);
  const toolLabel = Object.fromEntries(AI_TOOLS.map((x) => [x.value, x.label]));
  const head = ['Name', 'Email', 'Phone', 'Organization', 'Designation', 'Registered', 'Pre score', 'Pre level', 'Pre completed', 'Post score', 'Post level', 'Post completed', 'Gain',
    ...DIMENSIONS.flatMap((d) => [`Pre ${d.short}`, `Post ${d.short}`]),
    ...QUESTIONS.flatMap((q) => [`Pre Q${q.n}`, `Post Q${q.n}`])];
  const ans = (a, q) => {
    if (!a) return '';
    const v = a.answers[q.id];
    if (!v) return '';
    if (q.type === 'multi') return v.tools.map((x) => toolLabel[x] || x).join('; ') + (v.other ? ` (${v.other})` : '');
    return v.value + (v.text ? ` (${v.text})` : '');
  };
  const lines = [head.map(csvCell).join(',')];
  for (const p of participants) {
    lines.push([
      p.name, p.email, p.phone, p.organization, p.designation, p.enrolled_at,
      p.pre?.score, p.pre?.level, p.pre?.completed_at, p.post?.score, p.post?.level, p.post?.completed_at, p.gain,
      ...DIMENSIONS.flatMap((d) => [p.pre?.dimensions[d.key], p.post?.dimensions[d.key]]),
      ...QUESTIONS.flatMap((q) => [ans(p.pre, q), ans(p.post, q)]),
    ].map(csvCell).join(','));
  }
  await log(req, 'export_csv', t.title, t.id);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${t.slug}-results.csv"`);
  res.send('﻿' + lines.join('\r\n'));
});

// ---- Participants --------------------------------------------------------------
router.get('/participants', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const like = `%${q}%`;
  const users = await all(
    `SELECT u.*,
       (SELECT COUNT(*) FROM enrollments e WHERE e.user_id = u.id) AS trainings,
       (SELECT COUNT(*) FROM assessments a WHERE a.user_id = u.id) AS assessments,
       (SELECT score FROM assessments a WHERE a.user_id = u.id ORDER BY a.completed_at DESC, a.id DESC LIMIT 1) AS latest
     FROM users u
     WHERE (? = '' OR u.name ILIKE ? OR u.email ILIKE ? OR u.phone ILIKE ? OR u.organization ILIKE ?)
     ORDER BY u.created_at DESC LIMIT 500`,
    q, like, like, like, like
  );
  res.render('admin/participants', { title: 'Participants', users, q });
});

router.get('/participants/:id', async (req, res) => {
  const u = await one('SELECT * FROM users WHERE id = ?', Number(req.params.id));
  if (!u) return res.status(404).render('error', { title: 'Not found', message: 'Participant not found.' });
  const assessments = (await all(
    `SELECT a.*, t.title AS training_title FROM assessments a JOIN trainings t ON t.id = a.training_id
      WHERE a.user_id = ? ORDER BY a.completed_at DESC`, u.id)).map(parseRow);
  const trainings = await all('SELECT t.* FROM enrollments e JOIN trainings t ON t.id = e.training_id WHERE e.user_id = ?', u.id);
  const activity = await all("SELECT * FROM activities WHERE actor_type = 'user' AND actor_id = ? ORDER BY id DESC LIMIT 50", u.id);
  const emails = await all('SELECT id, subject, status, created_at FROM emails WHERE to_email = ? ORDER BY id DESC LIMIT 20', u.email);
  res.render('admin/participant', { title: u.name, u, assessments, trainings, activity, emails });
});

router.post('/assessments/:id/resend', async (req, res) => {
  const a = await one('SELECT * FROM assessments WHERE id = ?', Number(req.params.id));
  if (!a) return res.redirect('/admin');
  const r = await sendResultEmail(a.id, util.baseUrl(req));
  await log(req, 'email_resend', `Assessment #${a.id}: ${r && r.status}`, a.training_id);
  req.flash(r && r.status === 'sent' ? 'success' : 'error', r && r.status === 'sent' ? 'Result email sent.' : r && r.status === 'logged' ? `Email not sent (${r.error}). Saved to the Email outbox.` : `Email failed: ${r && r.error}`);
  res.redirect(req.get('referer') || '/admin');
});

router.post('/assessments/:id/delete', async (req, res) => {
  const a = await one('SELECT * FROM assessments WHERE id = ?', Number(req.params.id));
  if (!a) return res.redirect('/admin');
  await run('DELETE FROM assessments WHERE id = ?', a.id);
  await log(req, 'assessment_delete', `Assessment #${a.id} (${a.phase}, score ${a.score}) deleted – participant may retake`, a.training_id);
  req.flash('success', 'Assessment deleted. The participant can now retake it.');
  res.redirect(req.get('referer') || '/admin');
});

router.post('/enrollments/remove', async (req, res) => {
  const uid = Number(req.body.user_id);
  const tid = Number(req.body.training_id);
  await tx(async (t) => {
    await t.run('DELETE FROM assessments WHERE user_id = ? AND training_id = ?', uid, tid);
    await t.run('DELETE FROM enrollments WHERE user_id = ? AND training_id = ?', uid, tid);
  });
  await log(req, 'enrollment_remove', `User #${uid} removed from training`, tid);
  req.flash('success', 'Participant removed from the training.');
  res.redirect(`/admin/trainings/${tid}?tab=participants`);
});

// ---- Activities & emails --------------------------------------------------------
router.get('/activities', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const type = ['user', 'admin', 'system'].includes(req.query.type) ? req.query.type : '';
  const per = 50;
  const rows = await all(
    `SELECT a.*, t.title AS training_title FROM activities a LEFT JOIN trainings t ON t.id = a.training_id
      WHERE (? = '' OR a.actor_type = ?) ORDER BY a.id DESC LIMIT ? OFFSET ?`,
    type, type, per + 1, (page - 1) * per
  );
  res.render('admin/activities', { title: 'Activity log', rows: rows.slice(0, per), hasMore: rows.length > per, page, type });
});

router.get('/emails', async (req, res) => {
  const rows = await all('SELECT id, to_email, subject, status, error, created_at FROM emails ORDER BY id DESC LIMIT 200');
  res.render('admin/emails', { title: 'Email outbox', rows });
});
router.get('/emails/:id', async (req, res) => {
  const e = await one('SELECT * FROM emails WHERE id = ?', Number(req.params.id));
  if (!e) return res.status(404).send('Not found');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src * data:");
  res.send(e.html);
});

// ---- Question bank & settings ------------------------------------------------------
router.get('/questions', async (req, res) => res.render('admin/questions', { title: 'Question bank & scoring' }));

router.get('/settings', async (req, res) => {
  const admins = await all('SELECT id, name, email, created_at FROM admins ORDER BY id');
  const { driver } = require('../src/db');
  const server = {
    host: req.get('host'),
    appUrl: process.env.APP_URL || '(not set: links use the request host)',
    platform: process.env.VERCEL ? 'Vercel' : 'Node.js server',
    node: process.version,
    db: (await driver()).kind,
    storage: require('../src/storage').mode(),
    https: req.secure,
    ip: req.ip,
    trustProxy: req.app.get('trust proxy'),
  };
  res.render('admin/settings', { title: 'Settings', admins, server });
});

router.post('/settings/password', async (req, res) => {
  const a = await one('SELECT * FROM admins WHERE id = ?', req.session.aid);
  if (!bcrypt.compareSync(String(req.body.current || ''), a.password_hash)) {
    req.flash('error', 'Current password is incorrect.');
    return res.redirect('/admin/settings');
  }
  const pw = String(req.body.password || '');
  if (pw.length < 8) {
    req.flash('error', 'New password must be at least 8 characters.');
    return res.redirect('/admin/settings');
  }
  const newHash = bcrypt.hashSync(pw, 10);
  await run('UPDATE admins SET password_hash = ? WHERE id = ?', newHash, a.id);
  req.session.av = util.passwordVersion(newHash); // keep this session, sign out all others
  await log(req, 'admin_password_change', null);
  req.flash('success', 'Password changed.');
  res.redirect('/admin/settings');
});

router.post('/settings/test-email', async (req, res) => {
  const to = String(req.body.to || '').trim().toLowerCase();
  if (!util.isEmail(to)) {
    req.flash('error', 'Enter a valid email address.');
    return res.redirect('/admin/settings');
  }
  const r = await sendMail({
    to,
    subject: 'AI Literacy Meter: test email',
    html: '<p>This is a test email from <b>AI Literacy Meter</b>. If you can read this, result emails are working. ✅</p>',
  });
  await log(req, 'email_test', `${r.status} → ${to}${r.error ? ' (' + r.error.slice(0, 160) + ')' : ''}`);
  if (r.status === 'sent') req.flash('success', `Test email sent to ${to}. Check the inbox (and spam folder).`);
  else req.flash('error', `Test email not sent: ${r.error || r.status}`);
  res.redirect('/admin/settings');
});

router.post('/settings/admins', async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const pw = String(req.body.password || '');
  if (!name || !util.isEmail(email) || pw.length < 8) {
    req.flash('error', 'Enter a name, a valid email and a password of at least 8 characters.');
    return res.redirect('/admin/settings');
  }
  if (await one('SELECT 1 FROM admins WHERE email = ?', email)) {
    req.flash('error', 'An admin with that email already exists.');
    return res.redirect('/admin/settings');
  }
  await run('INSERT INTO admins (name, email, password_hash) VALUES (?,?,?)', name, email, bcrypt.hashSync(pw, 10));
  await log(req, 'admin_create', email);
  req.flash('success', `Admin ${email} added.`);
  res.redirect('/admin/settings');
});

module.exports = router;
