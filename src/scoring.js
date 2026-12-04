'use strict';
const { DIMENSIONS, QUESTIONS, AI_TOOLS, POINTS_PER_QUESTION, levelFor } = require('./questions');

const TOOL_VALUES = new Set(AI_TOOLS.map((t) => t.value));

/** Points for Q1 by number of distinct AI tools used (breadth of the tool landscape). */
function toolBreadthPoints(count) {
  if (count <= 0) return 0;
  if (count === 1) return 2;
  if (count === 2) return 3;
  if (count === 3) return 4;
  return 5;
}

function clean(str, max = 200) {
  return String(str || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

/**
 * Parse and validate raw form input into a normalised answers object.
 * Returns { answers, errors } where errors lists question ids that are missing.
 */
function parseAnswers(body) {
  const answers = {};
  const errors = [];
  for (const q of QUESTIONS) {
    if (q.type === 'multi') {
      let raw = body[q.id];
      if (raw === undefined) raw = body[q.id + '[]'];
      const list = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String).filter((v) => TOOL_VALUES.has(v));
      const tools = [...new Set(list)];
      const other = clean(body[q.id + '_other'], 120);
      answers[q.id] = { tools, other: tools.includes('other') ? other : '' };
      if (tools.length === 0) errors.push(q.id);
    } else {
      const v = String(body[q.id] || '').toLowerCase();
      if (v !== 'yes' && v !== 'no') {
        errors.push(q.id);
        continue;
      }
      const a = { value: v };
      if (q.type === 'yesnoText') {
        a.text = v === 'yes' ? clean(body[q.id + '_text'], 160) : '';
        if (v === 'yes' && !a.text) errors.push(q.id + '_text');
      }
      answers[q.id] = a;
    }
  }
  return { answers, errors };
}

/** Number of distinct tools counted for Q1 ("Else" with names counts each named tool, max 3 extra). */
function countTools(a) {
  if (!a || !Array.isArray(a.tools)) return 0;
  let n = a.tools.filter((t) => t !== 'other').length;
  if (a.tools.includes('other')) {
    const extra = (a.other || '').split(/[,;/]|\band\b/i).map((s) => s.trim()).filter(Boolean).length;
    n += Math.max(1, Math.min(3, extra));
  }
  return n;
}

function questionPoints(q, a) {
  if (!a) return 0;
  if (q.type === 'multi') return toolBreadthPoints(countTools(a));
  return a.value === 'yes' ? POINTS_PER_QUESTION : 0;
}

/**
 * Score a set of answers.
 * score     = sum of question points (max 100)  -> "AI Literacy Score"
 * dimensions = percentage of available points earned in each dimension (0-100)
 */
function scoreAnswers(answers) {
  const perQuestion = {};
  const dimEarned = {};
  const dimMax = {};
  for (const d of DIMENSIONS) {
    dimEarned[d.key] = 0;
    dimMax[d.key] = 0;
  }
  let total = 0;
  for (const q of QUESTIONS) {
    const pts = questionPoints(q, answers[q.id]);
    perQuestion[q.id] = pts;
    total += pts;
    dimEarned[q.dimension] += pts;
    dimMax[q.dimension] += POINTS_PER_QUESTION;
  }
  const dimensions = {};
  for (const d of DIMENSIONS) {
    dimensions[d.key] = dimMax[d.key] ? Math.round((dimEarned[d.key] / dimMax[d.key]) * 100) : 0;
  }
  const score = Math.round(total);
  return { score, dimensions, perQuestion, level: levelFor(score) };
}

/**
 * Mid-rank percentile: share of other scores below this one, counting ties as half.
 * `scores` should include the participant's own score.
 */
function percentileRank(score, scores) {
  if (!scores || scores.length === 0) return null;
  if (scores.length === 1) return 50;
  let below = 0;
  let equal = 0;
  for (const s of scores) {
    if (s < score) below++;
    else if (s === score) equal++;
  }
  const p = ((below + 0.5 * equal) / scores.length) * 100;
  return Math.max(1, Math.min(99, Math.round(p)));
}

const BADGES = {
  toolExplorer: { emoji: '🧰', name: 'Tool Explorer', desc: 'Uses 5 or more AI tools' },
  promptPro: { emoji: '✍️', name: 'Prompt Pro', desc: 'Full marks in Prompt Engineering' },
  dataWizard: { emoji: '📊', name: 'Data Wizard', desc: 'Analyses data and builds dashboards with AI' },
  factChecker: { emoji: '🔍', name: 'Fact Checker', desc: 'Verifies AI output with references' },
  ethicsGuardian: { emoji: '🛡️', name: 'Ethics Guardian', desc: 'Full marks in Responsible AI' },
  automationNinja: { emoji: '⚡', name: 'Automation Ninja', desc: 'Connects apps to AI for automation' },
  creator: { emoji: '🎬', name: 'AI Creator', desc: 'Creates slides, videos and infographics with AI' },
  bigLeap: { emoji: '🦘', name: 'Big Leap', desc: 'Improved by 30+ points after training' },
  levelUp: { emoji: '⬆️', name: 'Level Up', desc: 'Moved up at least one AI literacy level' },
  perfect: { emoji: '💯', name: 'Perfect 100', desc: 'Scored 100 / 100' },
};

function badgesFor(answers, result, pre) {
  const out = [];
  const yes = (id) => answers[id] && answers[id].value === 'yes';
  if (countTools(answers.q1) >= 5) out.push('toolExplorer');
  if (result.dimensions.prompting === 100) out.push('promptPro');
  if (yes('q7') && yes('q8')) out.push('dataWizard');
  if (yes('q15') && yes('q6')) out.push('factChecker');
  if (result.dimensions.ethics === 100) out.push('ethicsGuardian');
  if (yes('q20')) out.push('automationNinja');
  if (yes('q5') && yes('q9') && yes('q14')) out.push('creator');
  if (pre) {
    if (result.score - pre.score >= 30) out.push('bigLeap');
    if (levelFor(result.score).min > levelFor(pre.score).min) out.push('levelUp');
  }
  if (result.score === 100) out.push('perfect');
  return out;
}

/** Weakest dimensions first, for personalised recommendations. */
function recommendations(dimensions, limit = 3) {
  return DIMENSIONS.map((d) => ({ ...d, value: dimensions[d.key] ?? 0 }))
    .filter((d) => d.value < 100)
    .sort((a, b) => a.value - b.value)
    .slice(0, limit);
}

module.exports = {
  parseAnswers,
  scoreAnswers,
  percentileRank,
  badgesFor,
  recommendations,
  countTools,
  toolBreadthPoints,
  BADGES,
};
