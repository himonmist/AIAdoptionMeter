'use strict';
// Seeds a demo training with participants and pre/post results so the analytics can be explored.
// Usage: npm run seed:demo
const bcrypt = require('bcryptjs');
const { tx } = require('../src/db');
const { QUESTIONS, AI_TOOLS } = require('../src/questions');
const { scoreAnswers, badgesFor } = require('../src/scoring');
const util = require('../src/util');

const names = ['Ayesha Rahman', 'Tanvir Hasan', 'Nusrat Jahan', 'Mahmudul Karim', 'Farzana Akter', 'Rafiq Islam', 'Sadia Sultana', 'Imran Hossain', 'Shirin Chowdhury', 'Arif Mahmud', 'Lamia Haque', 'Kamrul Ahsan', 'Rumana Begum', 'Sohel Rana', 'Tahmina Khatun', 'Zahid Hasan', 'Nadia Islam', 'Mizanur Rahman', 'Sharmin Nahar', 'Habibur Rahman', 'Jannatul Ferdous', 'Shafiqul Alam', 'Maliha Tabassum', 'Rezaul Karim'];
const orgs = ['Ministry of Planning', 'Dhaka Medical College', 'Renata PLC', 'BRAC', 'Robi Axiata', 'NAPD', 'Bangladesh Bank', 'IDCOL'];

let seed = 42;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

function makeAnswers(p) {
  const a = {};
  for (const q of QUESTIONS) {
    if (q.type === 'multi') {
      const n = Math.max(1, Math.round(p * 7 * (0.6 + rand() * 0.6)));
      const pool = AI_TOOLS.filter((t) => t.value !== 'other').map((t) => t.value).sort(() => rand() - 0.5);
      a[q.id] = { tools: ['chatgpt', ...pool.filter((t) => t !== 'chatgpt')].slice(0, Math.min(n, 8)), other: '' };
    } else {
      const yes = rand() < p;
      a[q.id] = { value: yes ? 'yes' : 'no' };
      if (q.type === 'yesnoText') a[q.id].text = yes ? (q.id === 'q5' ? 'Gamma, Copilot' : 'Perplexity') : '';
    }
  }
  return a;
}

tx(async (db) => {
  const d = util.today();
  const slug = 'demo-ai-for-professionals-' + d;
  if (await db.one('SELECT 1 FROM trainings WHERE slug = ?', slug)) {
    console.log('Demo training already exists:', slug);
    return;
  }
  const tid = await db.insert(
    `INSERT INTO trainings (title, slug, description, organizer, venue, start_date, end_date, status, reg_mode, pre_open, post_open, published_at)
     VALUES (?,?,?,?,?,?,?, 'published', 'open', 1, 1, now())`,
    'Demo: Generative AI for Professionals', slug,
    'Hands-on training on prompting, AI research tools, data analysis, presentations, automation and responsible AI.',
    'Demo Organisation', 'Dhaka, Bangladesh', d, d
  );
  const hash = bcrypt.hashSync('demo1234', 10);
  for (const [i, name] of names.entries()) {
    const email = name.toLowerCase().replace(/[^a-z]+/g, '.') + '@demo.example';
    let u = await db.one('SELECT id FROM users WHERE email = ?', email);
    if (!u) u = { id: await db.insert('INSERT INTO users (name, email, phone, organization, designation, password_hash) VALUES (?,?,?,?,?,?)', name, email, '+8801' + String(700000000 + i * 1234567).slice(0, 9), orgs[i % orgs.length], i % 3 ? 'Officer' : 'Manager', hash) };
    await db.run('INSERT INTO enrollments (user_id, training_id) VALUES (?,?) ON CONFLICT DO NOTHING', u.id, tid);
    const base = 0.15 + rand() * 0.45;
    const preA = makeAnswers(base);
    const preR = scoreAnswers(preA);
    await db.run(`INSERT INTO assessments (user_id, training_id, phase, answers, per_question, dimensions, score, level, badges, duration_sec, email_status) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      u.id, tid, 'pre', JSON.stringify(preA), JSON.stringify(preR.perQuestion), JSON.stringify(preR.dimensions), preR.score, preR.level.key, JSON.stringify(badgesFor(preA, preR, null)), 180 + Math.round(rand() * 200), 'logged');
    if (i < names.length - 3) {
      const postA = makeAnswers(Math.min(0.97, base + 0.2 + rand() * 0.35));
      const postR = scoreAnswers(postA);
      await db.run(`INSERT INTO assessments (user_id, training_id, phase, answers, per_question, dimensions, score, level, badges, duration_sec, email_status) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        u.id, tid, 'post', JSON.stringify(postA), JSON.stringify(postR.perQuestion), JSON.stringify(postR.dimensions), postR.score, postR.level.key, JSON.stringify(badgesFor(postA, postR, preR)), 150 + Math.round(rand() * 150), 'logged');
    }
  }
  await db.run("INSERT INTO activities (actor_type, action, detail, training_id) VALUES ('system','seed_demo',?,?)", `Seeded ${names.length} demo participants`, tid);
  console.log(`Seeded demo training "${slug}" with ${names.length} participants (password: demo1234).`);
}).then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
