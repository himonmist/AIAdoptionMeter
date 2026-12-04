'use strict';
const { all, one } = require('./db');
const { DIMENSIONS, QUESTIONS } = require('./questions');
const { percentileRank } = require('./scoring');

function mean(a) {
  return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
}
function sd(a) {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
}
// two-sided 95% t critical values for small samples (df -> t)
const T95 = { 1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262, 10: 2.228, 12: 2.179, 15: 2.131, 20: 2.086, 25: 2.06, 30: 2.042, 40: 2.021, 60: 2.0, 120: 1.98 };
function tCrit(df) {
  if (df <= 0) return null;
  const keys = Object.keys(T95).map(Number).sort((a, b) => a - b);
  for (const k of keys) if (df <= k) return T95[k];
  return 1.96;
}
const r1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x === null || x === undefined ? null : Math.round(x * 100) / 100);

function parseRow(a) {
  if (!a) return null;
  return {
    ...a,
    answers: JSON.parse(a.answers),
    per_question: JSON.parse(a.per_question),
    dimensions: JSON.parse(a.dimensions),
    badges: JSON.parse(a.badges || '[]'),
  };
}

/** Global percentile (across every participant on the platform) for a phase. */
async function globalPercentile(score, phase) {
  const scores = (await all('SELECT score FROM assessments WHERE phase = ?', phase)).map((r) => r.score);
  return { percentile: percentileRank(score, scores), n: scores.length };
}
async function batchPercentile(score, trainingId, phase) {
  const scores = (await all('SELECT score FROM assessments WHERE training_id = ? AND phase = ?', trainingId, phase)).map((r) => r.score);
  return { percentile: percentileRank(score, scores), n: scores.length };
}

function effectLabel(d) {
  if (d === null) return '—';
  const a = Math.abs(d);
  if (a < 0.2) return 'negligible';
  if (a < 0.5) return 'small';
  if (a < 0.8) return 'medium';
  return 'large';
}

/** Full analytics for one training batch (Kirkpatrick Level 2 – Learning). */
async function trainingAnalytics(trainingId) {
  const rows = await all(
    `SELECT u.id AS user_id, u.name, u.email, u.phone, u.organization, u.designation, e.created_at AS enrolled_at
       FROM enrollments e JOIN users u ON u.id = e.user_id
      WHERE e.training_id = ? ORDER BY lower(u.name)`,
    trainingId
  );
  const assess = (await all('SELECT * FROM assessments WHERE training_id = ?', trainingId)).map(parseRow);
  const byUser = {};
  for (const a of assess) {
    byUser[a.user_id] = byUser[a.user_id] || {};
    byUser[a.user_id][a.phase] = a;
  }
  const participants = rows.map((r) => {
    const pre = byUser[r.user_id]?.pre || null;
    const post = byUser[r.user_id]?.post || null;
    return { ...r, pre, post, gain: pre && post ? post.score - pre.score : null };
  });

  const preScores = participants.filter((p) => p.pre).map((p) => p.pre.score);
  const postScores = participants.filter((p) => p.post).map((p) => p.post.score);
  const paired = participants.filter((p) => p.pre && p.post);
  const gains = paired.map((p) => p.gain);
  const gMean = mean(gains);
  const gSd = sd(gains);
  let ci = null;
  if (gains.length >= 2 && gSd !== null) {
    const t = tCrit(gains.length - 1);
    const half = (t * gSd) / Math.sqrt(gains.length);
    ci = [r1(gMean - half), r1(gMean + half)];
  }
  const cohenDz = gSd ? gMean / gSd : null;

  const dims = DIMENSIONS.map((d) => {
    const pre = mean(participants.filter((p) => p.pre).map((p) => p.pre.dimensions[d.key]));
    const post = mean(participants.filter((p) => p.post).map((p) => p.post.dimensions[d.key]));
    const pairedGain = mean(paired.map((p) => p.post.dimensions[d.key] - p.pre.dimensions[d.key]));
    return { ...d, pre: r1(pre), post: r1(post), gain: r1(pairedGain) };
  });

  const questions = QUESTIONS.map((q) => {
    const rate = (phase) => {
      const list = participants.filter((p) => p[phase]).map((p) => p[phase]);
      if (!list.length) return null;
      if (q.type === 'multi') return r1(mean(list.map((a) => (a.per_question[q.id] / 5) * 100)));
      return r1((list.filter((a) => a.answers[q.id]?.value === 'yes').length / list.length) * 100);
    };
    const pre = rate('pre');
    const post = rate('post');
    return { ...q, pre, post, change: pre !== null && post !== null ? r1(post - pre) : null };
  });

  // AI tool usage (Q1) pre vs post
  const toolUsage = {};
  for (const phase of ['pre', 'post']) {
    const list = participants.filter((p) => p[phase]).map((p) => p[phase]);
    toolUsage[phase] = { n: list.length, counts: {} };
    for (const a of list) for (const t of a.answers.q1?.tools || []) toolUsage[phase].counts[t] = (toolUsage[phase].counts[t] || 0) + 1;
  }

  const sortedByGain = [...paired].sort((a, b) => b.gain - a.gain);
  const dimsWithGain = dims.filter((d) => d.gain !== null);
  return {
    participants,
    summary: {
      enrolled: participants.length,
      preDone: preScores.length,
      postDone: postScores.length,
      paired: paired.length,
      preAvg: r1(mean(preScores)),
      postAvg: r1(mean(postScores)),
      pairedPreAvg: r1(mean(paired.map((p) => p.pre.score))),
      pairedPostAvg: r1(mean(paired.map((p) => p.post.score))),
      gainAvg: r1(gMean),
      gainSd: r1(gSd),
      gainCi: ci,
      cohenDz: r2(cohenDz),
      effect: effectLabel(cohenDz),
      maxGain: gains.length ? Math.max(...gains) : null,
      minGain: gains.length ? Math.min(...gains) : null,
      improved: gains.filter((g) => g > 0).length,
      belowBaseline: paired.filter((p) => p.gain < 0),
      topImprovers: sortedByGain.slice(0, 5),
      needSupport: participants
        .filter((p) => p.post || p.pre)
        .map((p) => ({ ...p, latest: (p.post || p.pre).score }))
        .filter((p) => p.latest <= 40)
        .sort((a, b) => a.latest - b.latest)
        .slice(0, 10),
      strongestDim: dimsWithGain.length ? [...dimsWithGain].sort((a, b) => b.gain - a.gain)[0] : null,
      weakestDim: dims.some((d) => d.post !== null)
        ? [...dims].filter((d) => d.post !== null).sort((a, b) => a.post - b.post)[0]
        : dims.some((d) => d.pre !== null)
          ? [...dims].filter((d) => d.pre !== null).sort((a, b) => a.pre - b.pre)[0]
          : null,
    },
    dims,
    questions,
    toolUsage,
  };
}

async function platformStats() {
  const s = await one(
    `SELECT (SELECT COUNT(*) FROM users) AS users,
            (SELECT COUNT(*) FROM trainings WHERE status = 'published') AS trainings,
            (SELECT COUNT(*) FROM assessments) AS assessments,
            (SELECT ROUND(AVG(score)::numeric,1) FROM assessments WHERE phase='pre') AS pre_avg,
            (SELECT ROUND(AVG(score)::numeric,1) FROM assessments WHERE phase='post') AS post_avg`
  );
  const g = await one(
    `SELECT ROUND(AVG(b.score - a.score)::numeric,1) AS gain, COUNT(*) AS n
       FROM assessments a JOIN assessments b
         ON a.user_id = b.user_id AND a.training_id = b.training_id AND a.phase='pre' AND b.phase='post'`
  );
  return { ...s, gain: g.gain, paired: g.n };
}

module.exports = { trainingAnalytics, platformStats, globalPercentile, batchPercentile, parseRow, mean, sd, effectLabel };
