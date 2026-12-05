'use strict';
const express = require('express');
const { one, all, run, insert, logActivity } = require('../src/db');
const util = require('../src/util');
const { requireUser } = require('../src/auth');
const { parseAnswers, scoreAnswers, badgesFor, recommendations } = require('../src/scoring');
const { parseRow, globalPercentile, batchPercentile } = require('../src/stats');
const { sendResultEmail } = require('../src/mailer');
const { curriculum } = require('../src/course');

const { autoIssueAfterPost, certificatesForUser } = require('../src/certificates');
const router = express.Router();

router.get('/me', requireUser, async (req, res) => {
  const uid = res.locals.user.id;
  const rows = await all(
    `SELECT t.* FROM enrollments e JOIN trainings t ON t.id = e.training_id
      WHERE e.user_id = ? ORDER BY t.start_date DESC`,
    uid
  );
  const done = await all('SELECT id, training_id, phase, score, level, completed_at FROM assessments WHERE user_id = ?', uid);
  const certs = await certificatesForUser(uid);
  const enrollments = [];
  for (const t of rows) {
    const a = done.filter((x) => x.training_id === t.id);
    const c = t.status === 'draft' ? null : await curriculum(t.id, { userId: uid });
    enrollments.push({
      ...t, pre: a.find((x) => x.phase === 'pre') || null, post: a.find((x) => x.phase === 'post') || null,
      cert: certs.find((c) => c.training_id === t.id && c.status === 'active') || null,
      course: c && c.total ? { total: c.total, completed: c.completed, pct: c.pct, lessons: c.flat.filter((i) => i.type === 'material').length, quizzes: c.flat.filter((i) => i.type === 'quiz').length } : null,
    });
  }
  const enrolledIds = new Set(enrollments.map((e) => e.id));
  const openTrainings = (await all("SELECT * FROM trainings WHERE status = 'published'"))
    .filter((t) => !enrolledIds.has(t.id) && util.registrationState(t) === 'open');
  const profile = await one('SELECT * FROM users WHERE id = ?', uid);
  res.render('me', { title: 'My AI Literacy Dashboard', enrollments, openTrainings, profile });
});

router.post('/me/profile', requireUser, async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 100);
  if (name.length < 2) {
    req.flash('error', 'Please enter your name.');
    return res.redirect('/me');
  }
  await run('UPDATE users SET name = ?, phone = ?, organization = ?, designation = ? WHERE id = ?',
    name,
    String(req.body.phone || '').trim().slice(0, 30) || null,
    String(req.body.organization || '').trim().slice(0, 120) || null,
    String(req.body.designation || '').trim().slice(0, 120) || null,
    res.locals.user.id);
  await logActivity({ actorType: 'user', actorId: res.locals.user.id, actorLabel: res.locals.user.email, action: 'profile_update', ip: req.ip });
  req.flash('success', 'Profile updated.');
  res.redirect('/me');
});

router.post('/t/:slug/join', requireUser, async (req, res) => {
  const t = await one("SELECT * FROM trainings WHERE slug = ? AND status = 'published'", req.params.slug);
  if (!t || util.registrationState(t) !== 'open') {
    req.flash('error', 'Registration for this training is not open right now.');
    return res.redirect(t ? `/t/${t.slug}` : '/');
  }
  const r = await run('INSERT INTO enrollments (user_id, training_id) VALUES (?,?) ON CONFLICT DO NOTHING', res.locals.user.id, t.id);
  if (r.changes) {
    await logActivity({ actorType: 'user', actorId: res.locals.user.id, actorLabel: res.locals.user.email, action: 'enroll', detail: `Joined "${t.title}"`, trainingId: t.id, ip: req.ip });
    req.flash('success', `You have joined "${t.title}".`);
  }
  res.redirect(t.pre_open ? `/assess/${t.id}/pre` : '/me');
});

/** Returns { t, error, done } describing whether the user may take this assessment. */
async function checkAccess(userId, trainingId, phase) {
  if (!['pre', 'post'].includes(phase)) return { error: 'Unknown assessment.' };
  const t = await one('SELECT * FROM trainings WHERE id = ?', trainingId);
  if (!t || t.status === 'draft') return { error: 'Training not found.' };
  const enrolled = await one('SELECT 1 FROM enrollments WHERE user_id = ? AND training_id = ?', userId, t.id);
  if (!enrolled) return { t, error: 'You are not registered for this training.' };
  const done = await one('SELECT id FROM assessments WHERE user_id = ? AND training_id = ? AND phase = ?', userId, t.id, phase);
  if (done) return { t, done };
  if (t.status !== 'published') return { t, error: 'This training is archived.' };
  if (phase === 'pre' && !t.pre_open) return { t, error: 'The pre-training assessment is closed.' };
  if (phase === 'post' && !t.post_open) return { t, error: 'The post-training assessment is not open yet. Your trainer will open it when the training is finished.' };
  return { t };
}

router.get('/assess/:tid/:phase', requireUser, async (req, res) => {
  const { t, error, done } = await checkAccess(res.locals.user.id, Number(req.params.tid), req.params.phase);
  if (done) return res.redirect(`/result/${done.id}`);
  if (error) {
    req.flash('error', error);
    return res.redirect('/me');
  }
  const hasPre = req.params.phase === 'post' ? await one("SELECT 1 FROM assessments WHERE user_id = ? AND training_id = ? AND phase = 'pre'", res.locals.user.id, t.id) : true;
  await logActivity({ actorType: 'user', actorId: res.locals.user.id, actorLabel: res.locals.user.email, action: `assessment_${req.params.phase}_start`, trainingId: t.id, ip: req.ip });
  res.render('assess', { title: `${req.params.phase === 'pre' ? 'Pre' : 'Post'}-training assessment`, t, phase: req.params.phase, errors: [], prev: {}, startedAt: Date.now(), hasPre: Boolean(hasPre) });
});

router.post('/assess/:tid/:phase', requireUser, async (req, res) => {
  const uid = res.locals.user.id;
  const phase = req.params.phase;
  const { t, error, done } = await checkAccess(uid, Number(req.params.tid), phase);
  if (done) return res.redirect(`/result/${done.id}`);
  if (error) {
    req.flash('error', error);
    return res.redirect('/me');
  }
  const { answers, errors } = parseAnswers(req.body);
  if (errors.length) {
    return res.status(400).render('assess', { title: 'Assessment', t, phase, errors, prev: req.body, startedAt: Number(req.body.startedAt) || Date.now(), hasPre: true });
  }
  const result = scoreAnswers(answers);
  const pre = phase === 'post' ? parseRow(await one("SELECT * FROM assessments WHERE user_id = ? AND training_id = ? AND phase = 'pre'", uid, t.id)) : null;
  const badges = badgesFor(answers, result, pre);
  const started = Number(req.body.startedAt);
  const duration = started && started < Date.now() ? Math.min(86400, Math.round((Date.now() - started) / 1000)) : null;
  let id;
  try {
    id = await insert(
      `INSERT INTO assessments (user_id, training_id, phase, answers, per_question, dimensions, score, level, badges, duration_sec)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      uid, t.id, phase, JSON.stringify(answers), JSON.stringify(result.perQuestion), JSON.stringify(result.dimensions),
      result.score, result.level.key, JSON.stringify(badges), duration
    );
  } catch (e) {
    if (e.code === '23505' || /unique|duplicate/i.test(e.message)) {
      const d = await one('SELECT id FROM assessments WHERE user_id = ? AND training_id = ? AND phase = ?', uid, t.id, phase);
      return res.redirect(`/result/${d.id}`);
    }
    throw e;
  }
  await logActivity({
    actorType: 'user', actorId: uid, actorLabel: res.locals.user.email,
    action: `assessment_${phase}_complete`,
    detail: `Score ${result.score}/100${pre ? ` (gain ${result.score - pre.score >= 0 ? '+' : ''}${result.score - pre.score})` : ''}`,
    trainingId: t.id, ip: req.ip,
  });
  const base = util.baseUrl(req);
  // Serverless-safe: send the result email (and, after the post-assessment, issue + email the
  // certificate) before responding, in parallel and bounded by timeouts.
  const resultMail = (async () => {
    try {
      const r = await Promise.race([sendResultEmail(id, base), new Promise((resolve) => setTimeout(() => resolve(null), 9000))]);
      await logActivity({ actorType: 'system', action: 'email_result', detail: `${r ? r.status : 'timeout'} → ${res.locals.user.email}${r && r.error ? ` (${r.error.slice(0, 160)})` : ''}`, trainingId: t.id });
    } catch (e) {
      console.error('result email error', e);
    }
  })();
  const certificate = phase === 'post' ? autoIssueAfterPost(t.id, uid, base) : null;
  await Promise.all([resultMail, certificate]);
  res.redirect(`/result/${id}?new=1`);
});

router.get('/result/:id', async (req, res) => {
  const a = parseRow(await one('SELECT * FROM assessments WHERE id = ?', Number(req.params.id)));
  const allowed = a && ((res.locals.user && res.locals.user.id === a.user_id) || res.locals.admin);
  if (!allowed) {
    if (!res.locals.user && !res.locals.admin) {
      req.session.returnTo = req.originalUrl;
      req.flash('info', 'Please log in to view your result.');
      return res.redirect('/login');
    }
    return res.status(404).render('error', { title: 'Result not found', message: 'This result does not exist or belongs to another participant.' });
  }
  const t = await one('SELECT * FROM trainings WHERE id = ?', a.training_id);
  const person = await one('SELECT name, email FROM users WHERE id = ?', a.user_id);
  const pre = a.phase === 'post' ? parseRow(await one("SELECT * FROM assessments WHERE user_id = ? AND training_id = ? AND phase = 'pre'", a.user_id, a.training_id)) : null;
  const post = a.phase === 'pre' ? await one("SELECT id, score FROM assessments WHERE user_id = ? AND training_id = ? AND phase = 'post'", a.user_id, a.training_id) : null;
  const global = await globalPercentile(a.score, a.phase);
  const batch = await batchPercentile(a.score, a.training_id, a.phase);
  const own = res.locals.user && res.locals.user.id === a.user_id;
  const courseTotal = a.phase === 'pre' && own && t.status !== 'draft' ? (await curriculum(a.training_id)).total : 0;
  const cert = a.phase === 'post' ? await one("SELECT uid, email_status FROM certificates WHERE user_id = ? AND training_id = ? AND status = 'active'", a.user_id, a.training_id) : null;
  res.render('result', {
    courseTotal, cert,
    title: `My AI Literacy Score: ${a.score}/100`,
    a, t, pre, post, person, global, batch,
    recs: recommendations(a.dimensions, 3),
    isNew: req.query.new === '1',
  });
});

module.exports = router;
