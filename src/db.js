'use strict';
/**
 * Postgres data layer.
 *  - Production (Vercel): DATABASE_URL points to Neon Postgres (use the pooled connection string).
 *  - Local dev / tests without DATABASE_URL: an embedded Postgres (PGlite) stored in ./data/pglite
 *    (or in memory when PGLITE_DIR=memory).
 *
 * Queries use `?` placeholders, converted to $1..$n.
 */
const path = require('node:path');
const fs = require('node:fs');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS admins (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT,
  organization TEXT,
  designation TEXT,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ,
  reset_token TEXT,
  reset_expires BIGINT
);
CREATE TABLE IF NOT EXISTS trainings (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT,
  organizer TEXT,
  venue TEXT,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  reg_mode TEXT NOT NULL DEFAULT 'auto',
  pre_open INTEGER NOT NULL DEFAULT 1,
  post_open INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS enrollments (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  training_id INTEGER NOT NULL REFERENCES trainings(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id, training_id)
);
CREATE TABLE IF NOT EXISTS assessments (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  training_id INTEGER NOT NULL REFERENCES trainings(id) ON DELETE CASCADE,
  phase TEXT NOT NULL,
  answers TEXT NOT NULL,
  per_question TEXT NOT NULL,
  dimensions TEXT NOT NULL,
  score INTEGER NOT NULL,
  level TEXT NOT NULL,
  badges TEXT NOT NULL DEFAULT '[]',
  duration_sec INTEGER,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  email_status TEXT,
  UNIQUE(user_id, training_id, phase)
);
CREATE TABLE IF NOT EXISTS activities (
  id SERIAL PRIMARY KEY,
  actor_type TEXT NOT NULL,
  actor_id INTEGER,
  actor_label TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  training_id INTEGER,
  ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS emails (
  id SERIAL PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  html TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  assessment_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS course_topics (
  id SERIAL PRIMARY KEY,
  training_id INTEGER NOT NULL REFERENCES trainings(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS materials (
  id SERIAL PRIMARY KEY,
  training_id INTEGER REFERENCES trainings(id) ON DELETE SET NULL,
  topic_id INTEGER REFERENCES course_topics(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT,
  kind TEXT NOT NULL,
  storage TEXT NOT NULL,
  file_key TEXT,
  url TEXT,
  mime TEXT,
  size_bytes BIGINT,
  original_name TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  published INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS material_progress (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id, material_id)
);
CREATE TABLE IF NOT EXISTS quizzes (
  id SERIAL PRIMARY KEY,
  training_id INTEGER NOT NULL REFERENCES trainings(id) ON DELETE CASCADE,
  topic_id INTEGER REFERENCES course_topics(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT,
  pass_pct INTEGER NOT NULL DEFAULT 60,
  position INTEGER NOT NULL DEFAULT 0,
  published INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS quiz_questions (
  id SERIAL PRIMARY KEY,
  quiz_id INTEGER NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  options TEXT NOT NULL,
  correct INTEGER NOT NULL,
  explanation TEXT,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS quiz_attempts (
  id SERIAL PRIMARY KEY,
  quiz_id INTEGER NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  answers TEXT NOT NULL,
  score INTEGER NOT NULL,
  total INTEGER NOT NULL,
  pct INTEGER NOT NULL,
  passed INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cert_signatories (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT 'Chief Trainer',
  signature TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cert_templates (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  design TEXT NOT NULL DEFAULT 'classic',
  issued_by TEXT,
  organized_by TEXT,
  logo TEXT,
  organizer_logo TEXT,
  signatory_id INTEGER REFERENCES cert_signatories(id) ON DELETE SET NULL,
  id_prefix TEXT NOT NULL DEFAULT 'ALM',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS certificates (
  id SERIAL PRIMARY KEY,
  uid TEXT NOT NULL UNIQUE,
  training_id INTEGER NOT NULL REFERENCES trainings(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  template_id INTEGER REFERENCES cert_templates(id) ON DELETE SET NULL,
  snapshot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  revoke_reason TEXT,
  source TEXT NOT NULL DEFAULT 'auto',
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  emailed_at TIMESTAMPTZ,
  email_status TEXT,
  email_error TEXT,
  UNIQUE(training_id, user_id)
);
ALTER TABLE trainings ADD COLUMN IF NOT EXISTS cert_template_id INTEGER REFERENCES cert_templates(id) ON DELETE SET NULL;
ALTER TABLE trainings ADD COLUMN IF NOT EXISTS cert_auto INTEGER NOT NULL DEFAULT 1;
ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'self';
CREATE INDEX IF NOT EXISTS idx_certs_training ON certificates(training_id);
CREATE INDEX IF NOT EXISTS idx_certs_user ON certificates(user_id);
CREATE INDEX IF NOT EXISTS idx_materials_training ON materials(training_id);
CREATE INDEX IF NOT EXISTS idx_quizzes_training ON quizzes(training_id);
CREATE INDEX IF NOT EXISTS idx_attempts_quiz ON quiz_attempts(quiz_id, user_id);
CREATE INDEX IF NOT EXISTS idx_assess_training ON assessments(training_id, phase);
CREATE INDEX IF NOT EXISTS idx_activities_created ON activities(created_at);
CREATE INDEX IF NOT EXISTS idx_activities_action ON activities(action, created_at);
CREATE INDEX IF NOT EXISTS idx_enroll_training ON enrollments(training_id);
`;

const toPg = (sql) => {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
};

let driverPromise = null;

/** Returns { query(text, params) -> {rows, rowCount}, transaction(fn), kind } */
function driver() {
  if (driverPromise) return driverPromise;
  driverPromise = (async () => {
    if (process.env.DATABASE_URL) {
      const { Pool, types } = require('pg');
      types.setTypeParser(20, (v) => parseInt(v, 10)); // int8 (COUNT)
      types.setTypeParser(1700, (v) => parseFloat(v)); // numeric (ROUND/AVG)
      const pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        max: Number(process.env.PG_POOL_MAX || 3),
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis: 15000,
        ssl: /sslmode=disable/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
      });
      pool.on('error', (e) => console.error('pg pool error', e.message));
      return {
        kind: 'postgres',
        query: (text, params) => pool.query(text, params),
        async transaction(fn) {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            const r = await fn({ query: (t, p) => client.query(t, p) });
            await client.query('COMMIT');
            return r;
          } catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            throw e;
          } finally {
            client.release();
          }
        },
      };
    }
    const { PGlite } = await import('@electric-sql/pglite');
    const dir = process.env.PGLITE_DIR || path.join(__dirname, '..', 'data', 'pglite');
    if (dir !== 'memory') fs.mkdirSync(dir, { recursive: true });
    const pg = new PGlite(dir === 'memory' ? undefined : dir, {
      parsers: { 20: (v) => parseInt(v, 10), 1700: (v) => parseFloat(v) },
    });
    await pg.waitReady;
    const wrap = (q) => async (text, params) => {
      const r = await q.query(text, params || []);
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
    };
    return {
      kind: 'pglite',
      query: wrap(pg),
      transaction: (fn) => pg.transaction((tx) => fn({ query: wrap(tx) })),
    };
  })();
  return driverPromise;
}

let readyPromise = null;
/** Creates tables once per process (advisory lock guards concurrent cold starts). */
function ready() {
  if (!readyPromise) {
    readyPromise = (async () => {
      const d = await driver();
      await d.transaction(async (c) => {
        await c.query('SELECT pg_advisory_xact_lock(7314001)');
        for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) await c.query(stmt);
      });
    })().catch((e) => {
      readyPromise = null;
      throw e;
    });
  }
  return readyPromise;
}

function api(q) {
  return {
    async one(sql, ...params) {
      const r = await q(toPg(sql), params);
      return r.rows[0];
    },
    async all(sql, ...params) {
      return (await q(toPg(sql), params)).rows;
    },
    /** Runs a statement; returns { changes, rows } */
    async run(sql, ...params) {
      const r = await q(toPg(sql), params);
      return { changes: r.rowCount, rows: r.rows };
    },
    /** INSERT ... and return the new row id */
    async insert(sql, ...params) {
      const r = await q(toPg(sql) + ' RETURNING id', params);
      return r.rows[0] ? Number(r.rows[0].id) : null;
    },
  };
}

const rootQuery = async (text, params) => {
  await ready();
  const d = await driver();
  return d.query(text, params);
};
const root = api(rootQuery);

/** Runs fn(t) inside a transaction; t has one/all/run/insert. */
async function tx(fn) {
  await ready();
  const d = await driver();
  return d.transaction((c) => fn(api(c.query)));
}

async function logActivity({ actorType, actorId = null, actorLabel = null, action, detail = null, trainingId = null, ip = null }) {
  try {
    await root.run(
      'INSERT INTO activities (actor_type, actor_id, actor_label, action, detail, training_id, ip) VALUES (?,?,?,?,?,?,?)',
      actorType, actorId, actorLabel, action, detail, trainingId, ip
    );
  } catch (e) {
    console.error('activity log failed', e.message);
  }
}

module.exports = { ...root, tx, ready, logActivity, driver };
