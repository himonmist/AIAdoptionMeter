'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseAnswers, scoreAnswers, percentileRank, toolBreadthPoints } = require('../src/scoring');
const { QUESTIONS } = require('../src/questions');

function body(all) {
  const b = { q1: ['chatgpt', 'claude', 'gemini', 'perplexity'] };
  for (const q of QUESTIONS) if (q.type !== 'multi') { b[q.id] = all; if (q.type === 'yesnoText' && all === 'yes') b[q.id + '_text'] = 'Gamma'; }
  return b;
}

test('all yes + 4 tools = 100', () => {
  const { answers, errors } = parseAnswers(body('yes'));
  assert.deepStrictEqual(errors, []);
  const r = scoreAnswers(answers);
  assert.strictEqual(r.score, 100);
  assert.strictEqual(r.level.key, 'champion');
  for (const v of Object.values(r.dimensions)) assert.strictEqual(v, 100);
});

test('all no + 1 tool = 2', () => {
  const b = body('no'); b.q1 = 'chatgpt';
  const r = scoreAnswers(parseAnswers(b).answers);
  assert.strictEqual(r.score, 2);
  assert.strictEqual(r.level.key, 'curious');
});

test('missing answers and missing tool names are reported', () => {
  const b = body('yes'); delete b.q7; b.q5_text = ''; b.q1 = [];
  const { errors } = parseAnswers(b);
  assert.ok(errors.includes('q7'));
  assert.ok(errors.includes('q5_text'));
  assert.ok(errors.includes('q1'));
});

test('invalid tool values are ignored and duplicates removed', () => {
  const b = body('no'); b.q1 = ['chatgpt', 'chatgpt', 'evil'];
  const { answers } = parseAnswers(b);
  assert.deepStrictEqual(answers.q1.tools, ['chatgpt']);
});

test('tool breadth points', () => {
  assert.deepStrictEqual([0, 1, 2, 3, 4, 9].map(toolBreadthPoints), [0, 2, 3, 4, 5, 5]);
});

test('percentile rank', () => {
  assert.strictEqual(percentileRank(50, [50]), 50);
  assert.strictEqual(percentileRank(90, [10, 20, 30, 90]), 88);
  assert.strictEqual(percentileRank(10, [10, 20, 30, 90]), 13);
});
