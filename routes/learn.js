'use strict';
/** Participant course player: view-only materials + quizzes, unlocked after the pre-assessment. */
const express = require('express');
const { one, all, run, insert, logActivity } = require('../src/db');
const storage = require('../src/storage');
const { learnAccess, curriculum, fmtSize, KIND_ICON, gradeQuiz } = require('../src/course');

const router = express.Router();

/** Who is viewing: a participant with access, or an admin previewing. */
async function viewer(req, res, trainingId) {
  if (res.locals.admin) {
    const t = await one('SELECT * FROM trainings WHERE id = ?', trainingId);
    return t ? { t, preview: true } : { error: 'Training not found.' };
  }
  if (!res.locals.user) return { login: true };
  return learnAccess(res.locals.user.id, trainingId);
}

function deny(req, res, v) {
  if (v.login) {
    req.session.returnTo = req.originalUrl;
    req.flash('info', 'Please log in to open your course materials.');
    return res.redirect('/login');
  }
  req.flash(v.locked ? 'info' : 'error', v.error);
  if (v.locked === 'pre' && v.t) return res.redirect(`/assess/${v.t.id}/pre`);
  return res.redirect('/me');
}

router.get('/learn/:tid', async (req, res) => {
  const v = await viewer(req, res, Number(req.params.tid));
  if (v.error || v.login) return deny(req, res, v);
  const { t, preview } = v;
  const uid = preview ? null : res.locals.user.id;
  const course = await curriculum(t.id, { userId: uid, includeHidden: Boolean(preview) });
  const flat = course.flat;
  let idx = flat.findIndex((i) => i.key === req.query.item);
  if (idx < 0) idx = Math.max(0, flat.findIndex((i) => !i.done));
  const item = flat[idx] || null;

  let quiz = null;
  if (item && item.type === 'quiz') {
    const questions = (await all('SELECT id, question, options, correct, explanation FROM quiz_questions WHERE quiz_id = ? ORDER BY position, id', item.id))
      .map((q) => ({ ...q, options: JSON.parse(q.options) }));
    let attempt = null;
    if (uid && req.query.attempt) {
      attempt = await one('SELECT * FROM quiz_attempts WHERE id = ? AND user_id = ? AND quiz_id = ?', Number(req.query.attempt), uid, item.id);
      if (attempt) attempt.answers = JSON.parse(attempt.answers);
    }
    const history = uid ? await all('SELECT id, score, total, pct, passed, created_at FROM quiz_attempts WHERE quiz_id = ? AND user_id = ? ORDER BY id DESC LIMIT 5', item.id, uid) : [];
    // Correct answers are only sent to the page together with a submitted attempt.
    quiz = { questions: attempt ? questions : questions.map(({ correct, explanation, ...q }) => q), attempt, history };
  }
  if (uid && item) {
    await logActivity({ actorType: 'user', actorId: uid, actorLabel: res.locals.user.email, action: 'course_view', detail: `${item.type === 'quiz' ? 'Quiz' : item.kind.toUpperCase()}: ${item.title}`, trainingId: t.id, ip: req.ip });
  }
  res.render('learn', {
    title: `${item ? item.title + ' · ' : ''}${t.title}`,
    t, course, item, idx, prev: flat[idx - 1] || null, next: flat[idx + 1] || null, quiz, preview: Boolean(preview),
    embed: item && item.kind === 'link' ? storage.embedUrl(item.url) : null,
    watermark: preview ? `PREVIEW · ${res.locals.admin.email}` : `${res.locals.user.name} · ${res.locals.user.email}`,
    fmtSize, KIND_ICON,
  });
});

// Recently granted (viewer, material) pairs, so the many range requests of one video/PDF don't each
// repeat the access queries. Short-lived, and keyed by the session's password version so a password
// change (which logs other devices out) also ends cached access.
const grants = new Map();
const GRANT_MS = 60 * 1000;
function grantKey(req, res, id) {
  if (res.locals.admin) return `a${res.locals.admin.id}:${req.session.av}:${id}`;
  if (res.locals.user) return `u${res.locals.user.id}:${req.session.uv}:${id}`;
  return null;
}

/** One query: the material plus whether this participant may view it. */
async function mediaFor(req, res, id) {
  if (res.locals.admin) return one('SELECT * FROM materials WHERE id = ?', id);
  if (!res.locals.user) return null;
  const uid = res.locals.user.id;
  return one(
    `SELECT m.* FROM materials m JOIN trainings t ON t.id = m.training_id
      WHERE m.id = ? AND m.published = 1 AND t.status <> 'draft'
        AND EXISTS (SELECT 1 FROM enrollments e WHERE e.user_id = ? AND e.training_id = t.id)
        AND EXISTS (SELECT 1 FROM assessments a WHERE a.user_id = ? AND a.training_id = t.id AND a.phase = 'pre')`,
    id, uid, uid);
}

/** Streams a file to the course player only. There is no public URL and no download response. */
router.get('/learn/media/:id', async (req, res) => {
  const id = Number(req.params.id);
  // Opening the file address directly in a browser tab is refused; it only loads inside the player.
  if (req.get('sec-fetch-dest') === 'document' || req.get('sec-fetch-site') === 'cross-site') {
    return res.status(403).type('text').send('This material can only be viewed inside the AI Literacy Meter course player.');
  }
  const key = grantKey(req, res, id);
  if (!key) return res.status(403).end();
  let g = grants.get(key);
  if (!g || g.until < Date.now()) {
    const m = await mediaFor(req, res, id);
    if (!m) return res.status(res.locals.admin || !(await one('SELECT 1 AS x FROM materials WHERE id = ?', id)) ? 404 : 403).end();
    if (m.kind === 'link' || !m.file_key) return res.status(404).end();
    g = { m, until: Date.now() + GRANT_MS };
    grants.set(key, g);
    if (grants.size > 5000) grants.clear();
  }
  await storage.stream(g.m, req, res);
});

router.post('/learn/progress', async (req, res) => {
  if (!res.locals.user) return res.status(401).json({ error: 'login' });
  const m = await one('SELECT id, training_id, title FROM materials WHERE id = ? AND published = 1', Number(req.body.material_id));
  if (!m || !m.training_id) return res.status(404).json({ error: 'not found' });
  const v = await learnAccess(res.locals.user.id, m.training_id);
  if (v.error) return res.status(403).json({ error: v.error });
  const uid = res.locals.user.id;
  if (req.body.done === '0') {
    await run('DELETE FROM material_progress WHERE user_id = ? AND material_id = ?', uid, m.id);
  } else {
    const r = await run('INSERT INTO material_progress (user_id, material_id) VALUES (?,?) ON CONFLICT DO NOTHING', uid, m.id);
    if (r.changes) await logActivity({ actorType: 'user', actorId: uid, actorLabel: res.locals.user.email, action: 'material_complete', detail: m.title, trainingId: m.training_id, ip: req.ip });
  }
  const course = await curriculum(m.training_id, { userId: uid });
  if (/json/.test(req.get('accept') || '')) return res.json({ ok: true, pct: course.pct, completed: course.completed, total: course.total });
  res.redirect(`/learn/${m.training_id}?item=m${m.id}`);
});

router.post('/learn/quiz/:id', async (req, res) => {
  const q = await one('SELECT * FROM quizzes WHERE id = ?', Number(req.params.id));
  if (!q || (!q.published && !res.locals.admin)) return res.redirect('/me');
  if (res.locals.admin && !res.locals.user) {
    req.flash('info', 'Preview mode: quiz answers are not saved for admins.');
    return res.redirect(`/learn/${q.training_id}?item=q${q.id}`);
  }
  const v = await viewer(req, res, q.training_id);
  if (v.error || v.login) return deny(req, res, v);
  const uid = res.locals.user.id;
  const questions = await all('SELECT id, correct FROM quiz_questions WHERE quiz_id = ? ORDER BY position, id', q.id);
  if (!questions.length) return res.redirect(`/learn/${q.training_id}`);
  const g = gradeQuiz(questions, req.body);
  const unanswered = Object.values(g.answers).filter((a) => a === null).length;
  if (unanswered) {
    req.flash('error', `Please answer all questions (${unanswered} left).`);
    return res.redirect(`/learn/${q.training_id}?item=q${q.id}`);
  }
  const passed = g.pct >= q.pass_pct ? 1 : 0;
  const id = await insert('INSERT INTO quiz_attempts (quiz_id, user_id, answers, score, total, pct, passed) VALUES (?,?,?,?,?,?,?)',
    q.id, uid, JSON.stringify(g.answers), g.score, g.total, g.pct, passed);
  await logActivity({ actorType: 'user', actorId: uid, actorLabel: res.locals.user.email, action: 'quiz_attempt', detail: `"${q.title}": ${g.score}/${g.total} (${g.pct}%)${passed ? ' passed' : ''}`, trainingId: q.training_id, ip: req.ip });
  res.redirect(`/learn/${q.training_id}?item=q${q.id}&attempt=${id}`);
});

module.exports = router;
