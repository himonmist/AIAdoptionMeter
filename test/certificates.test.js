'use strict';
/**
 * Certificates: automatic issue + email after the post-assessment, admin manual participants,
 * public verification, and access control. A tiny in-process SMTP server captures the emails.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

process.env.ADMIN_PASSWORD = 'admin-pass-123';
process.env.ADMIN_EMAIL = 'admin@test.local';
process.env.SMTP_USER = 'sender@test.local';
process.env.SMTP_PASS = 'x';
process.env.SMTP_SECURE = 'false';
delete process.env.VERCEL;
delete process.env.APP_URL;

// ---- fake SMTP server -------------------------------------------------------------------------
const mails = [];
const smtp = net.createServer((sock) => {
  let data = false;
  let buf = '';
  let msg = '';
  sock.write('220 test ESMTP\r\n');
  sock.on('data', (chunk) => {
    buf += chunk.toString('latin1');
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (data) {
        if (line === '.') { data = false; mails.push(msg); msg = ''; sock.write('250 OK\r\n'); } else msg += line + '\n';
        continue;
      }
      const cmd = line.slice(0, 4).toUpperCase();
      if (cmd === 'EHLO') sock.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
      else if (cmd === 'AUTH') sock.write('235 OK\r\n');
      else if (cmd === 'DATA') { data = true; sock.write('354 go\r\n'); } else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); } else sock.write('250 OK\r\n');
    }
  });
  sock.on('error', () => {});
});

const bcrypt = require('bcryptjs');
let app;
let db;
let server;
let BASE;
const ids = {};

let ipSeq = 50;
class Client {
  constructor() { this.jar = {}; this.csrf = null; this.ip = `10.0.1.${++ipSeq}`; }
  cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method, url, { form, headers = {} } = {}) {
    const h = { cookie: this.cookie(), 'x-forwarded-for': this.ip, ...headers };
    let body;
    if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
    const res = await fetch(BASE + url, { method, headers: h, body, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      this.jar[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const ct = res.headers.get('content-type') || '';
    res.buf_ = Buffer.from(await res.arrayBuffer());
    res.text_ = /pdf/.test(ct) ? '' : res.buf_.toString('utf8');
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
    await this.get(adminLogin ? '/admin' : '/');
    return r;
  }
}
const loc = (r) => r.headers.get('location') || '';
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function answers() {
  const { QUESTIONS, AI_TOOLS } = require('../src/questions');
  const f = {};
  for (const q of QUESTIONS) f[q.id] = q.type === 'multi' ? AI_TOOLS[0].value : 'no';
  return f;
}

before(async () => {
  await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtp.address().port);
  app = require('../src/app');
  db = require('../src/db');
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  await fetch(BASE + '/');
  ids.T = await db.insert("INSERT INTO trainings (title, slug, start_date, end_date, status, reg_mode, post_open, venue, organizer) VALUES ('AI for Procurement', 'cert-t', '2026-12-04', '2026-12-05', 'published', 'open', 1, 'NAPD, Dhaka', 'NAPD')");
  ids.T2 = await db.insert("INSERT INTO trainings (title, slug, start_date, end_date, status, reg_mode, post_open) VALUES ('No template', 'cert-t2', '2026-12-04', '2026-12-04', 'published', 'open', 1)");
  const u = (name, email) => db.insert('INSERT INTO users (name, email, password_hash) VALUES (?,?,?)', name, email, bcrypt.hashSync('secret123', 4));
  ids.amy = await u('Amy Rahman', 'amy@test.local');
  ids.ben = await u('Ben Khan', 'ben@test.local');
  ids.eve = await u('Eve Other', 'eve@test.local');
  for (const x of [ids.amy, ids.ben]) {
    await db.run('INSERT INTO enrollments (user_id, training_id) VALUES (?,?)', x, ids.T);
    await db.run(`INSERT INTO assessments (user_id, training_id, phase, answers, per_question, dimensions, score, level) VALUES (?,?, 'pre', '{}', '{}', '{}', 40, 'explorer')`, x, ids.T);
  }
  await db.run('INSERT INTO enrollments (user_id, training_id) VALUES (?,?)', ids.eve, ids.T2);
  await db.run(`INSERT INTO assessments (user_id, training_id, phase, answers, per_question, dimensions, score, level) VALUES (?,?, 'pre', '{}', '{}', '{}', 40, 'explorer')`, ids.eve, ids.T2);
});
after(() => { server.close(); smtp.close(); });

const admin = new Client();

test('admin creates a trainer signature and a template, and selects it for the training', async () => {
  await admin.login('admin@test.local', 'admin-pass-123', true);
  let r = await admin.post('/admin/certificates/signatories', { name: 'MD Hasan Mahfuz', title: 'Chief Trainer', signature: SIG });
  assert.equal(r.status, 302);
  const sig = await db.one('SELECT * FROM cert_signatories');
  assert.equal(sig.name, 'MD Hasan Mahfuz');
  assert.match(sig.signature, /^data:image\/png;base64,/);

  // a non-image "signature" is refused
  r = await admin.post('/admin/certificates/signatories', { name: 'X', signature: 'data:image/png;base64,' + Buffer.from('<html>').toString('base64') });
  assert.equal(r.status, 400);
  // importing from an arbitrary host is refused (no server-side requests to internal addresses)
  r = await admin.post('/admin/certificates/signatories', { name: 'X', signature_url: 'https://169.254.169.254/latest/meta-data' });
  assert.equal(r.status, 400);
  assert.match(r.text_, /QR Certificate app/);

  r = await admin.post('/admin/certificates/templates', { name: 'NAPD template', design: 'logo_left', issued_by: 'AI Literacy Meter', organized_by: '', id_prefix: 'alm', signatory_id: String(sig.id), logo: SIG });
  assert.equal(r.status, 302);
  const tpl = await db.one('SELECT * FROM cert_templates');
  assert.equal(tpl.id_prefix, 'ALM');
  assert.equal(tpl.design, 'logo_left');
  ids.tpl = tpl.id;

  r = await admin.get(`/admin/certificates/templates/${tpl.id}/preview.pdf`);
  assert.equal(r.status, 200);
  assert.equal(r.buf_.subarray(0, 5).toString(), '%PDF-');

  r = await admin.post(`/admin/certificates/t/${ids.T}/settings`, { cert_template_id: String(tpl.id), cert_auto: '1' });
  assert.equal(r.status, 302);
  assert.equal((await db.one('SELECT cert_template_id FROM trainings WHERE id = ?', ids.T)).cert_template_id, tpl.id);
});

test('submitting the post-assessment issues the certificate and emails it as a PDF', async () => {
  const amy = new Client();
  await amy.login('amy@test.local', 'secret123');
  await amy.get(`/assess/${ids.T}/post`);
  mails.length = 0;
  const r = await amy.post(`/assess/${ids.T}/post`, { ...answers(), startedAt: String(Date.now() - 60000) });
  assert.equal(r.status, 302);
  const cert = await db.one('SELECT * FROM certificates WHERE user_id = ? AND training_id = ?', ids.amy, ids.T);
  assert.ok(cert, 'certificate issued');
  assert.equal(cert.uid, `ALM-2026-T${ids.T}-000001`);
  assert.equal(cert.source, 'auto');
  assert.equal(cert.email_status, 'sent');
  const snap = JSON.parse(cert.snapshot);
  assert.equal(snap.participant_name, 'Amy Rahman');
  assert.equal(snap.organized_by, 'NAPD', 'blank template value falls back to the training organiser');
  ids.amyUid = cert.uid;

  const certMail = mails.find((m) => /Your certificate/.test(m));
  assert.ok(certMail, 'certificate email sent');
  assert.match(certMail, /To: amy@test\.local/);
  assert.match(certMail, new RegExp(`Certificate-${cert.uid}\\.pdf`));
  assert.match(certMail, /Content-Type: application\/pdf/);
  // links use the permanent certificate address, not the address of the server that sent the email
  assert.match(certMail.replace(/=\r?\n/g, '').replace(/=3D/g, '='), new RegExp(`https://ai-literacy-meter\\.hasanmahfuz\\.site/verify/${cert.uid}`));
  assert.doesNotMatch(certMail, /127\.0\.0\.1/);
  assert.equal(mails.filter((m) => /To: amy@test\.local/.test(m)).length, 2, 'result email still sent too');

  // result page + dashboard offer the download
  const res = await amy.get(loc(r));
  assert.match(res.text_, new RegExp(`/certificates/${cert.uid}\\.pdf`));
  const me = await amy.get('/me');
  assert.match(me.text_, /Your certificate is ready/);
  const pdf = await amy.get(`/certificates/${cert.uid}.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.buf_.subarray(0, 5).toString(), '%PDF-');
  assert.match(pdf.headers.get('content-disposition'), /attachment/);
});

test('no certificate without a template, or when automatic issuing is off', async () => {
  const eve = new Client();
  await eve.login('eve@test.local', 'secret123');
  await eve.get(`/assess/${ids.T2}/post`);
  const r = await eve.post(`/assess/${ids.T2}/post`, answers());
  assert.equal(r.status, 302);
  assert.equal(await db.one('SELECT 1 AS x FROM certificates WHERE user_id = ?', ids.eve), undefined);
});

test('certificates are private: others cannot download, guests are sent to log in', async () => {
  const ben = new Client();
  await ben.login('ben@test.local', 'secret123');
  const r = await ben.get(`/certificates/${ids.amyUid}.pdf`);
  assert.equal(r.status, 404);
  const guest = new Client();
  const g = await guest.get(`/certificates/${ids.amyUid}.pdf`);
  assert.equal(g.status, 302);
  assert.match(loc(g), /\/login/);
  const bad = await guest.get('/certificates/..%2F..%2Fetc%2Fpasswd.pdf');
  assert.notEqual(bad.status, 200);
});

test('public verification shows valid, revoked and unknown certificates', async () => {
  const guest = new Client();
  let r = await guest.get(`/verify/${ids.amyUid}`);
  assert.equal(r.status, 200);
  assert.match(r.text_, /Valid certificate/);
  assert.match(r.text_, /Amy Rahman/);
  r = await guest.get('/verify/ALM-2026-T999-000001');
  assert.equal(r.status, 404);
  assert.match(r.text_, /No certificate found/);
  r = await guest.get('/verify/%3Cscript%3E');
  assert.equal(r.status, 404);
  assert.doesNotMatch(r.text_, /<script>alert/);

  r = await admin.post(`/admin/certificates/c/${ids.amyUid}/revoke`, { reason: 'Issued by mistake' });
  assert.equal(r.status, 302);
  r = await guest.get(`/verify/${ids.amyUid}`);
  assert.match(r.text_, /has been revoked/);
  assert.match(r.text_, /Issued by mistake/);
  const amy = new Client();
  await amy.login('amy@test.local', 'secret123');
  assert.equal((await amy.get(`/certificates/${ids.amyUid}.pdf`)).status, 404, 'a revoked certificate cannot be downloaded');

  r = await admin.post(`/admin/certificates/c/${ids.amyUid}/regenerate`);
  assert.equal(r.status, 302);
  r = await guest.get(`/verify/${ids.amyUid}`);
  assert.match(r.text_, /Valid certificate/);
});

test('admin can add a participant who could not register and issue + email the certificate', async () => {
  mails.length = 0;
  const r = await admin.post(`/admin/certificates/t/${ids.T}/add`, { name: 'Walk-in Person', email: 'Walkin@Test.local', organization: 'MoF', issue_now: '1' });
  assert.equal(r.status, 302);
  const u = await db.one("SELECT * FROM users WHERE email = 'walkin@test.local'");
  assert.ok(u);
  const e = await db.one('SELECT source FROM enrollments WHERE user_id = ? AND training_id = ?', u.id, ids.T);
  assert.equal(e.source, 'admin');
  const c = await db.one('SELECT * FROM certificates WHERE user_id = ?', u.id);
  assert.equal(c.uid, `ALM-2026-T${ids.T}-000002`);
  assert.equal(c.source, 'admin');
  assert.equal(c.email_status, 'sent');
  assert.ok(mails.some((m) => /To: walkin@test\.local/.test(m) && /application\/pdf/.test(m)));

  // adding the same email again does not duplicate the user, enrollment or certificate
  await admin.post(`/admin/certificates/t/${ids.T}/add`, { name: 'Walk-in Person', email: 'walkin@test.local', issue_now: '1' });
  assert.equal((await db.one("SELECT COUNT(*) AS n FROM users WHERE email = 'walkin@test.local'")).n, 1);
  assert.equal((await db.one('SELECT COUNT(*) AS n FROM certificates WHERE user_id = ?', u.id)).n, 1);
});

test('admin bypass: issue for a participant who has not done the post-assessment (JSON bulk endpoint)', async () => {
  const r = await admin.req('POST', `/admin/certificates/t/${ids.T}/issue`, {
    form: { _csrf: admin.csrf, user_id: String(ids.ben), email: '1' }, headers: { accept: 'application/json' },
  });
  const j = JSON.parse(r.text_);
  assert.equal(j.ok, true);
  assert.equal(j.uid, `ALM-2026-T${ids.T}-000003`);
  assert.equal(j.email, 'sent');
  // someone not registered for the training cannot get a certificate for it
  const r2 = await admin.req('POST', `/admin/certificates/t/${ids.T}/issue`, {
    form: { _csrf: admin.csrf, user_id: String(ids.eve) }, headers: { accept: 'application/json' },
  });
  assert.equal(JSON.parse(r2.text_).ok, false);
  const page = await admin.get(`/admin/certificates/t/${ids.T}`);
  assert.equal(page.status, 200);
  assert.match(page.text_, /Walk-in Person/);
  assert.match(page.text_, /added by admin/);
});

test('certificate admin pages require an admin and a CSRF token', async () => {
  const amy = new Client();
  await amy.login('amy@test.local', 'secret123');
  for (const url of ['/admin/certificates', `/admin/certificates/t/${ids.T}`, `/admin/certificates/templates/${ids.tpl}/preview.pdf`]) {
    const r = await amy.get(url);
    assert.equal(r.status, 302, url);
    assert.match(loc(r), /\/admin\/login/);
  }
  const r = await admin.req('POST', `/admin/certificates/t/${ids.T}/add`, { form: { name: 'No Csrf', email: 'nocsrf@test.local' } });
  assert.equal(r.status, 403);
  assert.equal(await db.one("SELECT 1 AS x FROM users WHERE email = 'nocsrf@test.local'"), undefined);
  const ov = await admin.get('/admin/certificates');
  assert.equal(ov.status, 200);
  assert.match(ov.text_, /NAPD template/);
});
