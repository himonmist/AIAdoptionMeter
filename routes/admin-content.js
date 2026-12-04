'use strict';
/** Admin: course content (training materials + quizzes). Mounted under /admin after requireAdmin. */
const express = require('express');
const { one, all, run, insert, tx, logActivity } = require('../src/db');
const storage = require('../src/storage');
const { curriculum, fmtSize, KIND_ICON } = require('../src/course');

const router = express.Router();
const log = (req, action, detail, trainingId = null) =>
  logActivity({ actorType: 'admin', actorId: req.session.aid, actorLabel: req.adminEmail || null, action, detail, trainingId, ip: req.ip });

router.use('/content', (req, res, next) => {
  res.locals.fmtSize = fmtSize;
  res.locals.KIND_ICON = KIND_ICON;
  res.locals.storageMode = storage.mode();
  next();
});

const str = (v, n) => String(v ?? '').trim().slice(0, n);
const intOrNull = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const wantsJson = (req) => /json/.test(req.get('accept') || '');

async function nextPosition(trainingId, topicId) {
  if (!trainingId) return 0;
  const r = await one(
    `SELECT GREATEST(
       COALESCE((SELECT MAX(position) FROM materials WHERE training_id = ? AND topic_id IS NOT DISTINCT FROM ?), -1),
       COALESCE((SELECT MAX(position) FROM quizzes WHERE training_id = ? AND topic_id IS NOT DISTINCT FROM ?), -1)) AS p`,
    trainingId, topicId, trainingId, topicId);
  return (r ? r.p : -1) + 1;
}

/** Resolve training + topic from a form (optionally creating a new topic). */
async function placement(body) {
  const tid = intOrNull(body.training_id);
  if (!tid) return { tid: null, topicId: null };
  const t = await one('SELECT id FROM trainings WHERE id = ?', tid);
  if (!t) return { tid: null, topicId: null };
  let topicId = intOrNull(body.topic_id);
  const newTopic = str(body.new_topic, 160);
  if (body.topic_id === 'new' && newTopic) {
    const pos = (await one('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM course_topics WHERE training_id = ?', tid)).p;
    topicId = await insert('INSERT INTO course_topics (training_id, title, position) VALUES (?,?,?)', tid, newTopic, pos);
  } else if (topicId && !(await one('SELECT 1 FROM course_topics WHERE id = ? AND training_id = ?', topicId, tid))) {
    topicId = null;
  }
  return { tid, topicId };
}

async function trainingsWithTopics() {
  const trainings = await all("SELECT id, title, start_date, status FROM trainings WHERE status <> 'archived' OR id IN (SELECT training_id FROM materials) ORDER BY start_date DESC, id DESC");
  const topics = await all('SELECT id, training_id, title FROM course_topics ORDER BY position, id');
  return trainings.map((t) => ({ ...t, topics: topics.filter((x) => x.training_id === t.id).map((x) => ({ id: x.id, title: x.title })) }));
}

// ---- Overview --------------------------------------------------------------------
router.get('/content', async (req, res) => {
  const trainings = await all(
    `SELECT t.id, t.title, t.status, t.start_date, t.end_date,
       (SELECT COUNT(*) FROM course_topics c WHERE c.training_id = t.id) AS topics,
       (SELECT COUNT(*) FROM materials m WHERE m.training_id = t.id) AS materials,
       (SELECT COUNT(*) FROM materials m WHERE m.training_id = t.id AND m.kind = 'pdf') AS pdfs,
       (SELECT COUNT(*) FROM materials m WHERE m.training_id = t.id AND m.kind IN ('video','link')) AS videos,
       (SELECT COUNT(*) FROM quizzes q WHERE q.training_id = t.id) AS quizzes,
       (SELECT COUNT(*) FROM enrollments e WHERE e.training_id = t.id) AS enrolled
     FROM trainings t ORDER BY t.start_date DESC, t.id DESC`);
  const library = await all('SELECT * FROM materials WHERE training_id IS NULL ORDER BY id DESC');
  const totals = await one("SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes),0) AS bytes FROM materials");
  res.render('admin/content', { title: 'Course content', trainings, library, totals });
});

// ---- Upload ------------------------------------------------------------------------
router.get('/content/upload', async (req, res) => {
  res.render('admin/content-upload', {
    title: 'Add training material',
    trainings: await trainingsWithTopics(),
    pre: { training_id: intOrNull(req.query.tid), topic_id: intOrNull(req.query.topic) },
    maxMb: Math.round(storage.MAX_BYTES / 1024 / 1024),
  });
});

/** Step 1 (browser): ask where to upload. Returns a short-lived direct-upload token for Vercel Blob. */
router.post('/content/upload-token', async (req, res) => {
  const name = str(req.body.name, 200);
  const type = str(req.body.type, 100);
  const size = Number(req.body.size) || 0;
  if (!storage.kindForMime(type)) return res.status(400).json({ error: 'Only PDF and video files (MP4, WebM, MOV) can be uploaded.' });
  if (size > storage.MAX_BYTES) return res.status(400).json({ error: `File is larger than ${Math.round(storage.MAX_BYTES / 1048576)} MB.` });
  const mode = storage.mode();
  if (mode === 'none') return res.status(503).json({ error: 'File storage is not configured. Connect a Vercel Blob store to this project (BLOB_READ_WRITE_TOKEN).' });
  const pathname = storage.newPathname(name, type);
  // Remember the upload slots issued to this admin; only these can be registered as materials.
  req.session.pendingUploads = [...(req.session.pendingUploads || []), { p: pathname, t: Date.now() }]
    .filter((u) => Date.now() - u.t < 60 * 60 * 1000).slice(-8);
  if (mode === 'local') return res.json({ mode, pathname });
  res.json({ mode, pathname, token: await storage.clientToken(pathname, size) });
});

/** Local development only: raw upload to ./data/uploads */
router.post('/content/upload-local', async (req, res) => {
  if (storage.mode() !== 'local') return res.status(404).json({ error: 'Not available' });
  const pathname = String(req.query.pathname || '');
  if (!/^materials\/[a-f0-9]{16}\/[a-z0-9-]+\.[a-z0-9]{2,5}$/.test(pathname) || !issuedUpload(req, pathname)) return res.status(400).json({ error: 'Bad path' });
  try {
    res.json(await storage.saveLocal(req, pathname));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** Was this storage path handed out to this admin session by /upload-token? */
function issuedUpload(req, pathname) {
  return (req.session.pendingUploads || []).some((u) => u.p === pathname && Date.now() - u.t < 60 * 60 * 1000);
}
/** Storage path of a key: the blob URL's path for Vercel Blob, the key itself locally. */
function keyPath(key, st) {
  if (st !== 'blob') return key;
  try {
    const u = new URL(key);
    if (u.protocol !== 'https:' || !u.hostname.endsWith('.blob.vercel-storage.com')) return null;
    return decodeURIComponent(u.pathname.slice(1));
  } catch {
    return null;
  }
}

/** Step 2: save the material record (file already uploaded, or a video link). */
router.post('/content/materials', async (req, res) => {
  const fail = (msg) => (wantsJson(req) ? res.status(400).json({ error: msg }) : (req.flash('error', msg), res.redirect('/admin/content/upload')));
  const title = str(req.body.title, 200);
  if (title.length < 2) return fail('Please give the material a title.');
  const source = req.body.source === 'link' ? 'link' : 'file';
  let rec;
  if (source === 'link') {
    const url = str(req.body.link, 500);
    if (!storage.embedUrl(url)) return fail('Please paste a valid YouTube or Vimeo link.');
    rec = { kind: 'link', storage: 'link', file_key: null, url, mime: null, size: null, original: null };
  } else {
    const st = storage.mode() === 'blob' ? 'blob' : 'local';
    const key = str(req.body.file_key, 600);
    if (!key) return fail('Please choose a file to upload.');
    const path = keyPath(key, st);
    if (!path || !issuedUpload(req, path)) return fail('This upload was not started from this page. Please upload the file again.');
    if (await one('SELECT 1 FROM materials WHERE file_key = ?', key)) return fail('This file has already been saved.');
    const info = await storage.stat(key, st);
    if (!info) return fail('The uploaded file could not be found. Please upload it again.');
    const mime = str(req.body.mime, 100) || info.mime;
    const kind = storage.kindForMime(mime) || storage.kindForMime(info.mime);
    if (!kind) return fail('Unsupported file type.');
    const real = storage.sniffKind(await storage.readHead(info.key, st));
    if (real !== kind) {
      await storage.remove(info.key, st);
      await log(req, 'material_rejected', `File content does not match its type (${kind}): ${str(req.body.original_name, 120)}`);
      return fail(`This file is not a valid ${kind === 'pdf' ? 'PDF' : 'video'} file. Please check the file and try again.`);
    }
    req.session.pendingUploads = (req.session.pendingUploads || []).filter((u) => u.p !== path);
    rec = { kind, storage: st, file_key: info.key, url: null, mime: info.mime && storage.kindForMime(info.mime) ? info.mime : mime, size: info.size, original: str(req.body.original_name, 200) };
  }
  const { tid, topicId } = await placement(req.body);
  const id = await insert(
    `INSERT INTO materials (training_id, topic_id, title, description, kind, storage, file_key, url, mime, size_bytes, original_name, position)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    tid, topicId, title, str(req.body.description, 2000) || null, rec.kind, rec.storage, rec.file_key, rec.url, rec.mime, rec.size, rec.original,
    await nextPosition(tid, topicId));
  await log(req, 'material_add', `${rec.kind.toUpperCase()} "${title}"${tid ? '' : ' (library)'}`, tid);
  req.flash('success', `"${title}" added${tid ? '' : ' to the library. Assign it to a training program when ready'}.`);
  const redirect = tid ? `/admin/content/t/${tid}#m${id}` : '/admin/content#library';
  return wantsJson(req) ? res.json({ id, redirect }) : res.redirect(redirect);
});

// ---- Course builder for one training -------------------------------------------------
async function loadTraining(req, res) {
  const t = await one('SELECT * FROM trainings WHERE id = ?', Number(req.params.tid));
  if (!t) res.status(404).render('error', { title: 'Not found', message: 'Training not found.' });
  return t;
}

router.get('/content/t/:tid', async (req, res) => {
  const t = await loadTraining(req, res);
  if (!t) return;
  const course = await curriculum(t.id, { includeHidden: true });
  const learners = await one(
    `SELECT COUNT(DISTINCT p.user_id) AS n FROM material_progress p JOIN materials m ON m.id = p.material_id WHERE m.training_id = ?`, t.id);
  const viewers = await all(
    `SELECT m.id, COUNT(p.id) AS n FROM materials m LEFT JOIN material_progress p ON p.material_id = m.id WHERE m.training_id = ? GROUP BY m.id`, t.id);
  const qstats = await all(
    `SELECT q.id, COUNT(a.id) AS attempts, COUNT(DISTINCT a.user_id) AS people, ROUND(AVG(a.pct)::numeric,0) AS avg
       FROM quizzes q LEFT JOIN quiz_attempts a ON a.quiz_id = q.id WHERE q.training_id = ? GROUP BY q.id`, t.id);
  const eligible = await one("SELECT COUNT(*) AS n FROM assessments WHERE training_id = ? AND phase = 'pre'", t.id);
  res.render('admin/content-training', {
    title: `Course content · ${t.title}`, t, course,
    viewers: Object.fromEntries(viewers.map((v) => [v.id, v.n])),
    qstats: Object.fromEntries(qstats.map((q) => [q.id, q])),
    learners: learners.n, eligible: eligible.n,
    library: await all('SELECT id, title, kind FROM materials WHERE training_id IS NULL ORDER BY id DESC'),
  });
});

router.post('/content/t/:tid/topics', async (req, res) => {
  const t = await loadTraining(req, res);
  if (!t) return;
  const title = str(req.body.title, 160);
  if (title.length < 2) {
    req.flash('error', 'Please enter a topic name.');
    return res.redirect(`/admin/content/t/${t.id}`);
  }
  const pos = (await one('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM course_topics WHERE training_id = ?', t.id)).p;
  const id = await insert('INSERT INTO course_topics (training_id, title, description, position) VALUES (?,?,?,?)', t.id, title, str(req.body.description, 1000) || null, pos);
  await log(req, 'topic_add', `Topic "${title}"`, t.id);
  res.redirect(`/admin/content/t/${t.id}#topic${id}`);
});

router.post('/content/t/:tid/attach', async (req, res) => {
  const t = await loadTraining(req, res);
  if (!t) return;
  const m = await one('SELECT * FROM materials WHERE id = ? AND training_id IS NULL', intOrNull(req.body.material_id));
  if (!m) {
    req.flash('error', 'Choose a material from the library.');
    return res.redirect(`/admin/content/t/${t.id}`);
  }
  const { topicId } = await placement({ training_id: t.id, topic_id: req.body.topic_id });
  await run('UPDATE materials SET training_id = ?, topic_id = ?, position = ? WHERE id = ?', t.id, topicId, await nextPosition(t.id, topicId), m.id);
  await log(req, 'material_assign', `"${m.title}" → "${t.title}"`, t.id);
  req.flash('success', `"${m.title}" added to this course.`);
  res.redirect(`/admin/content/t/${t.id}#m${m.id}`);
});

router.post('/content/topics/:id', async (req, res) => {
  const topic = await one('SELECT * FROM course_topics WHERE id = ?', Number(req.params.id));
  if (!topic) return res.redirect('/admin/content');
  const back = `/admin/content/t/${topic.training_id}`;
  const action = req.body.action;
  if (action === 'rename') {
    const title = str(req.body.title, 160);
    if (title.length >= 2) await run('UPDATE course_topics SET title = ?, description = ? WHERE id = ?', title, str(req.body.description, 1000) || null, topic.id);
  } else if (action === 'up' || action === 'down') {
    const list = await all('SELECT id FROM course_topics WHERE training_id = ? ORDER BY position, id', topic.training_id);
    const i = list.findIndex((x) => x.id === topic.id);
    const j = action === 'up' ? i - 1 : i + 1;
    if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
    await tx(async (q) => {
      for (const [p, x] of list.entries()) await q.run('UPDATE course_topics SET position = ? WHERE id = ?', p, x.id);
    });
  } else if (action === 'delete') {
    // Items inside move to the general section rather than being deleted.
    await run('DELETE FROM course_topics WHERE id = ?', topic.id);
    await log(req, 'topic_delete', `Topic "${topic.title}"`, topic.training_id);
    req.flash('success', `Topic "${topic.title}" deleted. Its materials and quizzes were kept under "Course materials".`);
  }
  res.redirect(`${back}#topic${topic.id}`);
});

/** Reorder an item (material or quiz) within its section. */
router.post('/content/item/:key/move', async (req, res) => {
  const m = /^(m|q)(\d+)$/.exec(req.params.key);
  if (!m) return res.redirect('/admin/content');
  const table = m[1] === 'm' ? 'materials' : 'quizzes';
  const item = await one(`SELECT id, training_id, topic_id FROM ${table} WHERE id = ?`, Number(m[2]));
  if (!item || !item.training_id) return res.redirect('/admin/content');
  const course = await curriculum(item.training_id, { includeHidden: true });
  const section = course.sections.find((s) => s.items.some((x) => x.key === req.params.key));
  const list = section.items.slice();
  const i = list.findIndex((x) => x.key === req.params.key);
  const j = req.body.dir === 'up' ? i - 1 : i + 1;
  if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
  await tx(async (q) => {
    for (const [p, x] of list.entries()) await q.run(`UPDATE ${x.type === 'quiz' ? 'quizzes' : 'materials'} SET position = ? WHERE id = ?`, p, x.id);
  });
  res.redirect(`/admin/content/t/${item.training_id}#${req.params.key}`);
});

// ---- Material edit / delete -------------------------------------------------------------
router.get('/content/m/:id', async (req, res) => {
  const m = await one('SELECT * FROM materials WHERE id = ?', Number(req.params.id));
  if (!m) return res.redirect('/admin/content');
  const views = await all(
    `SELECT u.name, u.email, p.completed_at FROM material_progress p JOIN users u ON u.id = p.user_id WHERE p.material_id = ? ORDER BY p.completed_at DESC LIMIT 200`, m.id);
  res.render('admin/content-material', { title: `Edit · ${m.title}`, m, trainings: await trainingsWithTopics(), views, embed: m.kind === 'link' ? storage.embedUrl(m.url) : null });
});

router.post('/content/m/:id', async (req, res) => {
  const m = await one('SELECT * FROM materials WHERE id = ?', Number(req.params.id));
  if (!m) return res.redirect('/admin/content');
  const title = str(req.body.title, 200);
  if (title.length < 2) {
    req.flash('error', 'Title is required.');
    return res.redirect(`/admin/content/m/${m.id}`);
  }
  let url = m.url;
  if (m.kind === 'link') {
    url = str(req.body.link, 500);
    if (!storage.embedUrl(url)) {
      req.flash('error', 'Please paste a valid YouTube or Vimeo link.');
      return res.redirect(`/admin/content/m/${m.id}`);
    }
  }
  const { tid, topicId } = await placement(req.body);
  const moved = tid !== m.training_id || topicId !== m.topic_id;
  await run('UPDATE materials SET title = ?, description = ?, url = ?, training_id = ?, topic_id = ?, published = ?, position = ? WHERE id = ?',
    title, str(req.body.description, 2000) || null, url, tid, topicId, req.body.published ? 1 : 0,
    moved ? await nextPosition(tid, topicId) : m.position, m.id);
  await log(req, 'material_update', `"${title}"`, tid);
  req.flash('success', 'Material saved.');
  res.redirect(tid ? `/admin/content/t/${tid}#m${m.id}` : '/admin/content#library');
});

router.post('/content/m/:id/delete', async (req, res) => {
  const m = await one('SELECT * FROM materials WHERE id = ?', Number(req.params.id));
  if (!m) return res.redirect('/admin/content');
  await storage.remove(m.file_key, m.storage);
  await run('DELETE FROM materials WHERE id = ?', m.id);
  await log(req, 'material_delete', `"${m.title}"`, m.training_id);
  req.flash('success', `"${m.title}" deleted.`);
  res.redirect(m.training_id ? `/admin/content/t/${m.training_id}` : '/admin/content');
});

// ---- Quizzes -------------------------------------------------------------------------------
function parseQuizForm(body) {
  const raw = body.questions ? (Array.isArray(body.questions) ? body.questions : Object.values(body.questions)) : [];
  const questions = [];
  const errors = [];
  raw.forEach((q, i) => {
    if (!q) return;
    const question = str(q.question, 1000);
    const opts = (Array.isArray(q.options) ? q.options : Object.values(q.options || {})).map((o) => str(o, 300));
    if (!question && !opts.some(Boolean)) return; // empty row
    const keep = [];
    let correct = -1;
    opts.forEach((o, k) => {
      if (!o) return;
      if (String(q.correct) === String(k)) correct = keep.length;
      keep.push(o);
    });
    const n = questions.length + 1;
    if (!question) errors.push(`Question ${n}: enter the question text.`);
    if (keep.length < 2) errors.push(`Question ${n}: add at least two answer options.`);
    if (correct < 0) errors.push(`Question ${n}: mark the correct answer.`);
    questions.push({ question, options: keep, correct: Math.max(0, correct), explanation: str(q.explanation, 1000) });
    void i;
  });
  if (!questions.length) errors.push('Add at least one question.');
  if (questions.length > 50) errors.push('A quiz can have at most 50 questions.');
  if (questions.some((q) => q.options.length > 6)) errors.push('Each question can have at most 6 options.');
  return {
    quiz: {
      title: str(body.title, 200),
      description: str(body.description, 1000),
      pass_pct: Math.min(100, Math.max(0, Number(body.pass_pct) || 60)),
      published: body.published ? 1 : 0,
      training_id: intOrNull(body.training_id),
      topic_id: body.topic_id,
      new_topic: body.new_topic,
    },
    questions,
    errors: str(body.title, 200).length < 2 ? ['Quiz title is required.', ...errors] : errors,
  };
}

router.get('/content/quiz/new', async (req, res) => {
  res.render('admin/content-quiz', {
    title: 'New quiz', q: { title: '', description: '', pass_pct: 60, published: 1, training_id: intOrNull(req.query.tid), topic_id: intOrNull(req.query.topic) },
    questions: [{ question: '', options: ['', '', '', ''], correct: 0, explanation: '' }], trainings: await trainingsWithTopics(), errors: [], attempts: [],
  });
});

async function saveQuiz(req, res, existing) {
  const { quiz, questions, errors } = parseQuizForm(req.body);
  if (!quiz.training_id || !(await one('SELECT 1 FROM trainings WHERE id = ?', quiz.training_id))) errors.unshift('Select the training program for this quiz.');
  if (errors.length) {
    return res.status(400).render('admin/content-quiz', {
      title: existing ? 'Edit quiz' : 'New quiz', q: { ...existing, ...quiz, topic_id: intOrNull(quiz.topic_id) }, questions: questions.length ? questions : [{ question: '', options: ['', ''], correct: 0 }],
      trainings: await trainingsWithTopics(), errors, attempts: [],
    });
  }
  const { tid, topicId } = await placement(quiz);
  const moved = !existing || tid !== existing.training_id || topicId !== existing.topic_id;
  const position = moved ? await nextPosition(tid, topicId) : existing.position;
  const id = await tx(async (t) => {
    let qid = existing && existing.id;
    if (qid) {
      await t.run('UPDATE quizzes SET training_id = ?, topic_id = ?, title = ?, description = ?, pass_pct = ?, published = ?, position = ? WHERE id = ?',
        tid, topicId, quiz.title, quiz.description || null, quiz.pass_pct, quiz.published, position, qid);
      await t.run('DELETE FROM quiz_questions WHERE quiz_id = ?', qid);
    } else {
      qid = await t.insert('INSERT INTO quizzes (training_id, topic_id, title, description, pass_pct, published, position) VALUES (?,?,?,?,?,?,?)',
        tid, topicId, quiz.title, quiz.description || null, quiz.pass_pct, quiz.published, position);
    }
    for (const [p, q] of questions.entries()) {
      await t.run('INSERT INTO quiz_questions (quiz_id, question, options, correct, explanation, position) VALUES (?,?,?,?,?,?)',
        qid, q.question, JSON.stringify(q.options), q.correct, q.explanation || null, p);
    }
    return qid;
  });
  await log(req, existing ? 'quiz_update' : 'quiz_add', `Quiz "${quiz.title}" (${questions.length} questions)`, tid);
  req.flash('success', `Quiz "${quiz.title}" saved with ${questions.length} question${questions.length === 1 ? '' : 's'}.`);
  res.redirect(`/admin/content/t/${tid}#q${id}`);
}

router.post('/content/quiz', (req, res) => saveQuiz(req, res, null));

router.get('/content/quiz/:id', async (req, res) => {
  const q = await one('SELECT * FROM quizzes WHERE id = ?', Number(req.params.id));
  if (!q) return res.redirect('/admin/content');
  const questions = (await all('SELECT * FROM quiz_questions WHERE quiz_id = ? ORDER BY position, id', q.id)).map((x) => ({ ...x, options: JSON.parse(x.options) }));
  const attempts = await all(
    `SELECT a.*, u.name, u.email FROM quiz_attempts a JOIN users u ON u.id = a.user_id WHERE a.quiz_id = ? ORDER BY a.id DESC LIMIT 300`, q.id);
  res.render('admin/content-quiz', { title: `Edit quiz · ${q.title}`, q, questions, trainings: await trainingsWithTopics(), errors: [], attempts });
});

router.post('/content/quiz/:id', async (req, res) => {
  const q = await one('SELECT * FROM quizzes WHERE id = ?', Number(req.params.id));
  if (!q) return res.redirect('/admin/content');
  return saveQuiz(req, res, q);
});

router.post('/content/quiz/:id/delete', async (req, res) => {
  const q = await one('SELECT * FROM quizzes WHERE id = ?', Number(req.params.id));
  if (!q) return res.redirect('/admin/content');
  await run('DELETE FROM quizzes WHERE id = ?', q.id);
  await log(req, 'quiz_delete', `Quiz "${q.title}"`, q.training_id);
  req.flash('success', `Quiz "${q.title}" deleted.`);
  res.redirect(`/admin/content/t/${q.training_id}`);
});

module.exports = router;
