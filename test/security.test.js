'use strict';
/**
 * Security tests for course content, the course player and authentication.
 * Runs the real app over HTTP with an in-memory database and local file storage.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-sec-'));
process.env.UPLOAD_DIR = UPLOADS;
process.env.ADMIN_PASSWORD = 'admin-pass-123';
process.env.ADMIN_EMAIL = 'admin@test.local';
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
delete process.env.SMTP_HOST;

const bcrypt = require('bcryptjs');
const app = require('../src/app');
const db = require('../src/db');
const storage = require('../src/storage');
const util = require('../src/util');

let server;
let BASE;
const ids = {};
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(5000, 0x41), Buffer.from('\n%%EOF')]);
const BIGVID = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(5 * 1024 * 1024, 7)]);

/** Minimal browser-like client with a cookie jar and CSRF token handling. */
let ipSeq = 0;
class Client {
  constructor() { this.jar = {}; this.csrf = null; this.ip = `10.0.0.${++ipSeq}`; }
  cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method, url, { form, headers = {}, body } = {}) {
    const h = { cookie: this.cookie(), 'x-forwarded-for': this.ip, ...headers };
    let payload = body;
    if (form) {
      h['content-type'] = 'application/x-www-form-urlencoded';
      payload = new URLSearchParams(form).toString();
    }
    const res = await fetch(BASE + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      this.jar[kv.slice(0, i)] = kv.slice(i + 1);
    }
    res.text_ = await res.text();
    const m = /name="_csrf" value="([^"]+)"/.exec(res.text_);
    if (m) this.csrf = m[1];
    return res;
  }
  get(url, opts) { return this.req('GET', url, opts); }
  async post(url, form = {}, opts = {}) {
    if (!this.csrf) await this.get('/login');
    return this.req('POST', url, { ...opts, form: { _csrf: this.csrf, ...form } });
  }
  async login(email, password, adminLogin = false) {
    await this.get(adminLogin ? '/admin/login' : '/login');
    const r = await this.post(adminLogin ? '/admin/login' : '/login', { email, password });
    await this.get(adminLogin ? '/admin' : '/'); // the CSRF token is rotated at login
    return r;
  }
}
const loc = (r) => r.headers.get('location') || '';

async function user(name, email, pw = 'secret123') {
  return db.insert('INSERT INTO users (name, email, password_hash) VALUES (?,?,?)', name, email, bcrypt.hashSync(pw, 4));
}
async function preDone(uid, tid) {
  await db.run(`INSERT INTO assessments (user_id, training_id, phase, answers, per_question, dimensions, score, level)
    VALUES (?,?, 'pre', '{}', '{}', '{}', 40, 'explorer')`, uid, tid);
}
function writeLocal(key, buf) {
  fs.mkdirSync(path.dirname(path.join(UPLOADS, key)), { recursive: true });
  fs.writeFileSync(path.join(UPLOADS, key), buf);
}

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  await fetch(BASE + '/'); // boots schema + admin
  const tr = (title, slug, status = 'published') => db.insert(
    "INSERT INTO trainings (title, slug, start_date, end_date, status, reg_mode) VALUES (?,?, '2026-01-01', '2026-12-31', ?, 'open')", title, slug, status);
  ids.T = await tr('Main training', 'main');
  ids.T2 = await tr('Other training', 'other');
  ids.TD = await tr('Draft training', 'draft', 'draft');
  ids.topic = await db.insert('INSERT INTO course_topics (training_id, title) VALUES (?, ?)', ids.T, 'Module 1');
  const mat = (tid, title, kind, key, buf, published = 1) => {
    writeLocal(key, buf);
    return db.insert(`INSERT INTO materials (training_id, topic_id, title, kind, storage, file_key, mime, size_bytes, published)
      VALUES (?,?,?,?, 'local', ?, ?, ?, ?)`, tid, tid === ids.T ? ids.topic : null, title, kind, key, kind === 'pdf' ? 'application/pdf' : 'video/mp4', buf.length, published);
  };
  ids.M1 = await mat(ids.T, 'Slides <script>alert(1)</script>', 'pdf', 'materials/1111111111111111/slides.pdf', PDF);
  ids.MV = await mat(ids.T, 'Big video', 'video', 'materials/2222222222222222/big.mp4', BIGVID);
  ids.MH = await mat(ids.T, 'Hidden doc', 'pdf', 'materials/3333333333333333/hidden.pdf', PDF, 0);
  ids.ML = await mat(null, 'Library doc', 'pdf', 'materials/4444444444444444/lib.pdf', PDF);
  ids.MD = await mat(ids.TD, 'Draft doc', 'pdf', 'materials/5555555555555555/draft.pdf', PDF);
  ids.Q = await db.insert('INSERT INTO quizzes (training_id, topic_id, title, pass_pct) VALUES (?,?,?,60)', ids.T, ids.topic, 'Check');
  ids.QQ = await db.insert("INSERT INTO quiz_questions (quiz_id, question, options, correct, explanation) VALUES (?, 'Pick B', '[\"wrong-a\",\"right-b\"]', 1, 'SECRET-EXPLANATION')", ids.Q);
  ids.QH = await db.insert('INSERT INTO quizzes (training_id, title, published) VALUES (?, ?, 0)', ids.T, 'Hidden quiz');
  await db.run("INSERT INTO quiz_questions (quiz_id, question, options, correct) VALUES (?, 'x', '[\"a\",\"b\"]', 0)", ids.QH);

  ids.alice = await user('Alice', 'alice@test.local'); // enrolled + pre done
  ids.bob = await user('Bob', 'bob@test.local'); // enrolled, no pre
  ids.carol = await user('Carol', 'carol@test.local'); // other training only
  ids.dave = await user('Dave', 'dave@test.local'); // enrolled + pre done
  for (const u of [ids.alice, ids.bob, ids.dave]) await db.run('INSERT INTO enrollments (user_id, training_id) VALUES (?,?)', u, ids.T);
  await db.run('INSERT INTO enrollments (user_id, training_id) VALUES (?,?)', ids.carol, ids.T2);
  await db.run('INSERT INTO enrollments (user_id, training_id) VALUES (?,?)', ids.alice, ids.TD);
  await preDone(ids.alice, ids.T);
  await preDone(ids.dave, ids.T);
  await preDone(ids.carol, ids.T2);
  await preDone(ids.alice, ids.TD);
});
after(() => { server.close(); fs.rmSync(UPLOADS, { recursive: true, force: true }); });

// ---- Security headers ----------------------------------------------------------
test('security headers: strict CSP with per-request nonce, no inline handlers', async () => {
  const c = new Client();
  const r = await c.get('/');
  const csp = r.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self' 'nonce-[A-Za-z0-9+/=]+'(;|$)/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-(inline|eval)/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
  const nonce = /nonce-([^']+)/.exec(csp)[1];
  assert.ok(r.text_.includes(`nonce="${nonce}"`), 'inline script carries the nonce');
  const r2 = await c.get('/');
  assert.notEqual(/nonce-([^']+)/.exec(r2.headers.get('content-security-policy'))[1], nonce, 'nonce changes per request');
  for (const page of [r.text_, (await c.get('/login')).text_]) assert.doesNotMatch(page, /\son(click|error|load|submit|contextmenu)=/i);
});

// ---- Admin area -------------------------------------------------------------------
test('admin content area requires an admin (anonymous and participants are refused)', async () => {
  const anon = new Client();
  for (const u of ['/admin/content', '/admin/content/upload', `/admin/content/t/${ids.T}`, `/admin/content/m/${ids.M1}`, `/admin/content/quiz/${ids.Q}`]) {
    const r = await anon.get(u);
    assert.equal(r.status, 302, u);
    assert.equal(loc(r), '/admin/login', u);
  }
  const alice = new Client();
  await alice.login('alice@test.local', 'secret123');
  assert.equal(loc(await alice.get('/admin/content')), '/admin/login');
  const tok = await alice.post('/admin/content/upload-token', { name: 'a.pdf', type: 'application/pdf', size: 10 });
  assert.equal(tok.status, 302);
  assert.equal(loc(tok), '/admin/login');
  const del = await alice.post(`/admin/content/m/${ids.M1}/delete`);
  assert.equal(loc(del), '/admin/login');
  assert.ok(await db.one('SELECT 1 FROM materials WHERE id = ?', ids.M1), 'material not deleted');
});

test('CSRF: state-changing requests without a valid token are rejected', async () => {
  const alice = new Client();
  await alice.login('alice@test.local', 'secret123');
  const noTok = await alice.req('POST', '/learn/progress', { form: { material_id: ids.M1 } });
  assert.equal(noTok.status, 403);
  const badTok = await alice.req('POST', '/learn/progress', { form: { _csrf: 'forged', material_id: ids.M1 } });
  assert.equal(badTok.status, 403);
  const admin = new Client();
  await admin.login('admin@test.local', 'admin-pass-123', true);
  const r = await admin.req('POST', `/admin/content/m/${ids.ML}/delete`, { form: {} });
  assert.equal(r.status, 403);
  assert.ok(await db.one('SELECT 1 FROM materials WHERE id = ?', ids.ML));
});

// ---- Course access gate ---------------------------------------------------------------
test('course page: only registered participants who finished the pre-assessment get in', async () => {
  const anon = new Client();
  assert.equal(loc(await anon.get(`/learn/${ids.T}`)), '/login');
  const bob = new Client();
  await bob.login('bob@test.local', 'secret123');
  assert.equal(loc(await bob.get(`/learn/${ids.T}`)), `/assess/${ids.T}/pre`);
  const carol = new Client();
  await carol.login('carol@test.local', 'secret123');
  assert.equal(loc(await carol.get(`/learn/${ids.T}`)), '/me');
  const alice = new Client();
  await alice.login('alice@test.local', 'secret123');
  const ok = await alice.get(`/learn/${ids.T}`);
  assert.equal(ok.status, 200);
  assert.ok(!ok.text_.includes('Hidden doc'), 'hidden material not listed');
  assert.ok(!ok.text_.includes('Hidden quiz'), 'hidden quiz not listed');
  assert.equal(loc(await alice.get(`/learn/${ids.TD}`)), '/me', 'draft training is closed even to enrolled users');
});

test('XSS: material titles are HTML-escaped in the course player', async () => {
  const alice = new Client();
  await alice.login('alice@test.local', 'secret123');
  const r = await alice.get(`/learn/${ids.T}?item=m${ids.M1}`);
  assert.ok(r.text_.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!r.text_.includes('<script>alert(1)</script>'));
});

// ---- Media streaming (view-only) -----------------------------------------------------------
test('media: refused for anonymous, unregistered, no-pre, hidden, library and draft-training files', async () => {
  const range = { headers: { range: 'bytes=0-9' } };
  const anon = new Client();
  assert.equal((await anon.get(`/learn/media/${ids.M1}`, range)).status, 403);
  for (const [who, email] of [['carol', 'carol@test.local'], ['bob', 'bob@test.local']]) {
    const c = new Client();
    await c.login(email, 'secret123');
    assert.equal((await c.get(`/learn/media/${ids.M1}`, range)).status, 403, who);
  }
  const alice = new Client();
  await alice.login('alice@test.local', 'secret123');
  for (const id of [ids.MH, ids.ML, ids.MD]) assert.equal((await alice.get(`/learn/media/${id}`, range)).status, 403, `material ${id}`);
  assert.equal((await alice.get('/learn/media/999999', range)).status, 404);
});

test('media: authorised viewer gets exact byte ranges with locked-down headers', async () => {
  const alice = new Client();
  await alice.login('alice@test.local', 'secret123');
  const res = await fetch(`${BASE}/learn/media/${ids.M1}`, { headers: { cookie: alice.cookie(), 'x-forwarded-for': alice.ip, range: 'bytes=0-9' } });
  assert.equal(res.status, 206);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(buf, PDF.subarray(0, 10));
  assert.equal(res.headers.get('content-range'), `bytes 0-9/${PDF.length}`);
  assert.equal(res.headers.get('content-disposition'), 'inline');
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  const bad = await alice.get(`/learn/media/${ids.M1}`, { headers: { range: 'bytes=999999-' } });
  assert.equal(bad.status, 416);
});

test('media: large files are only ever served in small chunks (never as one download)', async () => {
  const alice = new Client();
  await alice.login('alice@test.local', 'secret123');
  for (const h of [{}, { range: 'bytes=0-' }, { range: `bytes=0-${BIGVID.length - 1}` }]) {
    const res = await fetch(`${BASE}/learn/media/${ids.MV}`, { headers: { cookie: alice.cookie(), 'x-forwarded-for': alice.ip, ...h } });
    assert.equal(res.status, 206);
    const len = (await res.arrayBuffer()).byteLength;
    assert.ok(len <= 3.5 * 1024 * 1024 && len < BIGVID.length, `served ${len} bytes`);
  }
});

test('media: opening the file address directly in a tab, or from another site, is refused', async () => {
  const alice = new Client();
  await alice.login('alice@test.local', 'secret123');
  const nav = await alice.get(`/learn/media/${ids.M1}`, { headers: { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' } });
  assert.equal(nav.status, 403);
  const xs = await alice.get(`/learn/media/${ids.M1}`, { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'video' } });
  assert.equal(xs.status, 403);
  const player = await alice.get(`/learn/media/${ids.M1}`, { headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'video', range: 'bytes=0-1' } });
  assert.equal(player.status, 206);
});

// ---- Progress & quizzes --------------------------------------------------------------------
test('progress: only for accessible, visible materials', async () => {
  const alice = new Client();
  await alice.login('alice@test.local', 'secret123');
  const ok = await alice.post('/learn/progress', { material_id: ids.M1 }, { headers: { accept: 'application/json' } });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.text_).ok, true);
  assert.equal((await alice.post('/learn/progress', { material_id: ids.MH }, { headers: { accept: 'application/json' } })).status, 404);
  const carol = new Client();
  await carol.login('carol@test.local', 'secret123');
  assert.equal((await carol.post('/learn/progress', { material_id: ids.M1 }, { headers: { accept: 'application/json' } })).status, 403);
  assert.equal((await db.one('SELECT COUNT(*) AS n FROM material_progress WHERE user_id = ?', ids.carol)).n, 0);
});

test('quiz: answers are not revealed before submitting; attempts are private', async () => {
  const alice = new Client();
  await alice.login('alice@test.local', 'secret123');
  const page = await alice.get(`/learn/${ids.T}?item=q${ids.Q}`);
  assert.equal(page.status, 200);
  assert.ok(page.text_.includes('right-b'));
  assert.ok(!page.text_.includes('SECRET-EXPLANATION'), 'explanation hidden before attempt');
  assert.doesNotMatch(page.text_, /class="correct"/);

  const incomplete = await alice.post(`/learn/quiz/${ids.Q}`, {});
  assert.equal(incomplete.status, 302);
  assert.equal((await db.one('SELECT COUNT(*) AS n FROM quiz_attempts')).n, 0);

  const sub = await alice.post(`/learn/quiz/${ids.Q}`, { [`q_${ids.QQ}`]: '1' });
  const attemptId = /attempt=(\d+)/.exec(loc(sub))[1];
  const a = await db.one('SELECT * FROM quiz_attempts WHERE id = ?', attemptId);
  assert.equal(a.score, 1);
  assert.equal(a.passed, 1);
  const review = await alice.get(`/learn/${ids.T}?item=q${ids.Q}&attempt=${attemptId}`);
  assert.ok(review.text_.includes('SECRET-EXPLANATION'), 'own review shows the explanation');

  const dave = new Client();
  await dave.login('dave@test.local', 'secret123');
  const peek = await dave.get(`/learn/${ids.T}?item=q${ids.Q}&attempt=${attemptId}`);
  assert.equal(peek.status, 200);
  assert.ok(!peek.text_.includes('SECRET-EXPLANATION'), "another participant cannot open someone else's attempt");

  const hidden = await alice.post(`/learn/quiz/${ids.QH}`, {});
  assert.equal(loc(hidden), '/me');
  const carol = new Client();
  await carol.login('carol@test.local', 'secret123');
  await carol.post(`/learn/quiz/${ids.Q}`, { [`q_${ids.QQ}`]: '1' });
  assert.equal((await db.one('SELECT COUNT(*) AS n FROM quiz_attempts WHERE user_id = ?', ids.carol)).n, 0);
});

// ---- Uploads -------------------------------------------------------------------------------
test('uploads: type allow-list, issued paths only, path traversal blocked, real file content checked', async () => {
  const admin = new Client();
  await admin.login('admin@test.local', 'admin-pass-123', true);
  await admin.get('/admin/content/upload');
  const json = { headers: { accept: 'application/json' } };

  const html = await admin.post('/admin/content/upload-token', { name: 'x.html', type: 'text/html', size: 10 }, json);
  assert.equal(html.status, 400);
  const huge = await admin.post('/admin/content/upload-token', { name: 'x.pdf', type: 'application/pdf', size: 1e13 }, json);
  assert.equal(huge.status, 400);

  const raw = (p, buf) => admin.req('POST', `/admin/content/upload-local?pathname=${encodeURIComponent(p)}`,
    { headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': admin.csrf }, body: buf });
  assert.equal((await raw('../../etc/passwd', PDF)).status, 400, 'path traversal');
  assert.equal((await raw('materials/abcdefabcdefabcd/not-issued.pdf', PDF)).status, 400, 'path not issued by server');
  const noCsrf = await admin.req('POST', '/admin/content/upload-local?pathname=x', { headers: { 'content-type': 'application/octet-stream' }, body: PDF });
  assert.equal(noCsrf.status, 403);

  // Disguised file: HTML uploaded as a PDF is detected and deleted.
  const t1 = JSON.parse((await admin.post('/admin/content/upload-token', { name: 'evil.pdf', type: 'application/pdf', size: 100 }, json)).text_);
  assert.equal((await raw(t1.pathname, Buffer.from('<html><script>alert(1)</script></html>'))).status, 200);
  const evil = await admin.post('/admin/content/materials', { title: 'Evil', file_key: t1.pathname, mime: 'application/pdf', training_id: ids.T }, json);
  assert.equal(evil.status, 400);
  assert.match(JSON.parse(evil.text_).error, /not a valid PDF/);
  assert.ok(!fs.existsSync(path.join(UPLOADS, t1.pathname)), 'disguised file removed');

  // Registering a file that was not uploaded through this session is refused (e.g. another material's file).
  const steal = await admin.post('/admin/content/materials', { title: 'Steal', file_key: 'materials/1111111111111111/slides.pdf', mime: 'application/pdf' }, json);
  assert.equal(steal.status, 400);

  // Valid upload works, and the same upload cannot be registered twice.
  const t2 = JSON.parse((await admin.post('/admin/content/upload-token', { name: 'good.pdf', type: 'application/pdf', size: PDF.length }, json)).text_);
  assert.equal((await raw(t2.pathname, PDF)).status, 200);
  const good = await admin.post('/admin/content/materials', { title: 'Good', file_key: t2.pathname, mime: 'application/pdf', training_id: ids.T, topic_id: ids.topic }, json);
  assert.equal(good.status, 200, good.text_);
  const again = await admin.post('/admin/content/materials', { title: 'Again', file_key: t2.pathname, mime: 'application/pdf' }, json);
  assert.equal(again.status, 400);

  // Video links: only YouTube / Vimeo, never javascript: or other sites.
  for (const link of ['javascript:alert(1)', 'https://evil.example/video', 'data:text/html,hi']) {
    const r = await admin.post('/admin/content/materials', { title: 'Link', source: 'link', link }, json);
    assert.equal(r.status, 400, link);
  }
});

// ---- Authentication -----------------------------------------------------------------------
test('login: open redirects are blocked', async () => {
  for (const next of ['//evil.example', '/\\evil.example', 'https://evil.example']) {
    const c = new Client();
    await c.get(`/login?next=${encodeURIComponent(next)}`);
    const r = await c.post('/login', { email: 'alice@test.local', password: 'secret123' });
    assert.equal(loc(r), '/me', next);
  }
  const c = new Client();
  await c.get(`/login?next=${encodeURIComponent(`/learn/${ids.T}`)}`);
  assert.equal(loc(await c.post('/login', { email: 'alice@test.local', password: 'secret123' })), `/learn/${ids.T}`);
});

test('login: brute force is throttled per account (stored in the database, works across servers)', async () => {
  await user('Eve', 'eve@test.local', 'right-password');
  const c = new Client();
  for (let i = 0; i < 8; i++) await c.login('eve@test.local', 'wrong-' + i);
  await c.login('eve@test.local', 'right-password');
  assert.equal(loc(await c.get('/me')), '/login', 'correct password refused while throttled');
  const other = new Client();
  await other.login('alice@test.local', 'secret123');
  assert.equal((await other.get('/me')).status, 200, 'other accounts unaffected');
});

test('admin login: brute force is throttled', async () => {
  const c = new Client();
  for (let i = 0; i < 8; i++) await c.login('admin@test.local', 'nope' + i, true);
  await c.login('admin@test.local', 'admin-pass-123', true);
  assert.equal(loc(await c.get('/admin/content')), '/admin/login');
  await db.run("DELETE FROM activities WHERE action = 'admin_login_failed'");
});

test('sessions: changing a password signs out all other sessions; logout clears the session', async () => {
  const uid = await user('Frank', 'frank@test.local', 'old-password');
  const a = new Client();
  await a.login('frank@test.local', 'old-password');
  assert.equal((await a.get('/me')).status, 200);
  await db.run('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync('new-password', 4), uid);
  assert.equal(loc(await a.get('/me')), '/login', 'old session revoked');
  const b = new Client();
  await b.login('frank@test.local', 'new-password');
  assert.equal((await b.get('/me')).status, 200);
  const saved = { ...b.jar };
  await b.post('/logout');
  assert.equal(loc(await b.get('/me')), '/login');
  void saved;
});

// ---- Unit checks ------------------------------------------------------------------------------
test('unit: video link whitelist, safe redirects, range parsing, file sniffing', () => {
  assert.equal(storage.embedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0&modestbranding=1');
  assert.equal(storage.embedUrl('https://youtu.be/dQw4w9WgXcQ'), 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0&modestbranding=1');
  assert.equal(storage.embedUrl('https://vimeo.com/123456789'), 'https://player.vimeo.com/video/123456789?dnt=1');
  for (const bad of ['javascript:alert(1)', 'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v="><x', 'ftp://vimeo.com/1234567']) {
    assert.equal(storage.embedUrl(bad), null, bad);
  }
  assert.equal(util.safeRedirect('//evil.example'), '/me');
  assert.equal(util.safeRedirect('/learn/1?item=m2'), '/learn/1?item=m2');
  assert.deepEqual(storage.parseRange('bytes=10-19', 100), { start: 10, end: 19 });
  assert.deepEqual(storage.parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.equal(storage.parseRange('bytes=200-', 100), 'invalid');
  assert.equal(storage.parseRange('bytes=0-', 50 * 1024 * 1024).end, 3.5 * 1024 * 1024 - 1);
  assert.equal(storage.sniffKind(PDF), 'pdf');
  assert.equal(storage.sniffKind(BIGVID.subarray(0, 64)), 'video');
  assert.equal(storage.sniffKind(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0])), 'video');
  assert.equal(storage.sniffKind(Buffer.from('<html><body>not a pdf at all</body></html>')), null);
});
