'use strict';
const { one, all } = require('./db');

/**
 * Can this participant open the course materials of a training?
 * Rule: registered for the training AND the pre-training assessment is completed.
 */
async function learnAccess(userId, trainingId) {
  const t = await one('SELECT * FROM trainings WHERE id = ?', trainingId);
  if (!t || t.status === 'draft') return { error: 'Training not found.' };
  const enrolled = await one('SELECT 1 FROM enrollments WHERE user_id = ? AND training_id = ?', userId, t.id);
  if (!enrolled) return { t, error: 'Course materials are available only to participants registered for this training.' };
  const pre = await one("SELECT id FROM assessments WHERE user_id = ? AND training_id = ? AND phase = 'pre'", userId, t.id);
  if (!pre) return { t, locked: 'pre', error: 'Complete the pre-training assessment to unlock the course materials.' };
  return { t };
}

/**
 * Curriculum of a training: [{ id, title, description, items: [{type:'material'|'quiz', ...}] }]
 * Items without a topic go into a leading "Course materials" section.
 */
async function curriculum(trainingId, { includeHidden = false, userId = null } = {}) {
  const topics = await all('SELECT * FROM course_topics WHERE training_id = ? ORDER BY position, id', trainingId);
  const mats = await all(
    `SELECT * FROM materials WHERE training_id = ? ${includeHidden ? '' : 'AND published = 1'} ORDER BY position, id`, trainingId);
  const quizzes = await all(
    `SELECT q.*, (SELECT COUNT(*) FROM quiz_questions qq WHERE qq.quiz_id = q.id) AS qcount
       FROM quizzes q WHERE q.training_id = ? ${includeHidden ? '' : 'AND q.published = 1'} ORDER BY position, id`, trainingId);
  let done = new Set();
  let best = new Map();
  if (userId) {
    done = new Set((await all(
      'SELECT p.material_id FROM material_progress p JOIN materials m ON m.id = p.material_id WHERE p.user_id = ? AND m.training_id = ?', userId, trainingId))
      .map((r) => r.material_id));
    for (const r of await all(
      `SELECT a.quiz_id, MAX(a.pct) AS best, MAX(a.passed) AS passed, COUNT(*) AS attempts FROM quiz_attempts a JOIN quizzes q ON q.id = a.quiz_id
        WHERE a.user_id = ? AND q.training_id = ? GROUP BY a.quiz_id`, userId, trainingId)) best.set(r.quiz_id, r);
  }
  const items = [
    ...mats.map((m) => ({ ...m, type: 'material', key: `m${m.id}`, done: done.has(m.id) })),
    ...quizzes.filter((q) => includeHidden || q.qcount > 0).map((q) => {
      const b = best.get(q.id);
      return { ...q, type: 'quiz', kind: 'quiz', key: `q${q.id}`, best: b ? b.best : null, attempts: b ? b.attempts : 0, done: Boolean(b && b.passed) };
    }),
  ].sort((a, b) => a.position - b.position || (a.type === b.type ? a.id - b.id : a.type === 'material' ? -1 : 1));

  const sections = [];
  const general = items.filter((i) => !i.topic_id || !topics.some((t) => t.id === i.topic_id));
  if (general.length || !topics.length) sections.push({ id: null, title: 'Course materials', items: general });
  for (const t of topics) sections.push({ ...t, items: items.filter((i) => i.topic_id === t.id) });
  const flat = sections.flatMap((s) => s.items);
  const completed = flat.filter((i) => i.done).length;
  return { topics, sections, flat, total: flat.length, completed, pct: flat.length ? Math.round((completed / flat.length) * 100) : 0 };
}

function fmtSize(n) {
  n = Number(n) || 0;
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

const KIND_ICON = { pdf: '📄', video: '🎬', link: '▶️', quiz: '📝' };

/** Grade a quiz submission. answers: { [questionId]: optionIndex } */
function gradeQuiz(questions, body) {
  const answers = {};
  let score = 0;
  for (const q of questions) {
    const v = body[`q_${q.id}`];
    const idx = v === undefined || v === '' ? null : Number(v);
    answers[q.id] = Number.isInteger(idx) ? idx : null;
    if (answers[q.id] === q.correct) score++;
  }
  const total = questions.length;
  return { answers, score, total, pct: total ? Math.round((score / total) * 100) : 0 };
}

module.exports = { learnAccess, curriculum, fmtSize, KIND_ICON, gradeQuiz };
