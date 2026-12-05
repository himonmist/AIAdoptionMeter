'use strict';
/** Admin: certificate templates, trainer signatures, issuing/emailing certificates, manual participants. */
const express = require('express');
const bcrypt = require('bcryptjs');
const { one, all, run, insert, logActivity } = require('../src/db');
const util = require('../src/util');
const { DESIGNS, isDesign, renderCertificatePdf } = require('../src/certificate-pdf');
const certs = require('../src/certificates');

const router = express.Router();
const log = (req, action, detail, trainingId = null) =>
  logActivity({ actorType: 'admin', actorId: req.session.aid, actorLabel: req.adminEmail || null, action, detail, trainingId, ip: req.ip });
const str = (v, n) => String(v ?? '').trim().slice(0, n);
const wantsJson = (req) => /json/.test(req.get('accept') || '');

router.use('/certificates', (req, res, next) => {
  res.locals.DESIGNS = DESIGNS;
  next();
});

// ---- Images (signatures, logos) -------------------------------------------------------------
const MAX_IMAGE = 1.5 * 1024 * 1024;
const isPng = (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const isJpg = (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

/** Validates a browser-supplied data: URL; returns a clean data URL, '' for none, or { error }. */
function cleanDataUrl(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const m = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=]+)$/.exec(s);
  if (!m) return { error: 'The image must be a PNG or JPG file.' };
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_IMAGE) return { error: 'The image is too large (max 1.5 MB).' };
  if (isPng(buf)) return `data:image/png;base64,${buf.toString('base64')}`;
  if (isJpg(buf)) return `data:image/jpeg;base64,${buf.toString('base64')}`;
  return { error: 'The file is not a valid PNG or JPG image.' };
}

// Importing an image by link is limited to the hosts the QR Certificate apps store their images on.
const IMPORT_HOSTS = [/\.public\.blob\.vercel-storage\.com$/i, /^(www\.)?(qr-certificate|lvqrcertificate)\.vercel\.app$/i, /^raw\.githubusercontent\.com$/i];
async function importImage(link) {
  let u;
  try {
    u = new URL(String(link).trim());
  } catch {
    return { error: 'The image link is not a valid URL.' };
  }
  if (u.protocol !== 'https:' || !IMPORT_HOSTS.some((re) => re.test(u.hostname))) {
    return { error: 'Image links must point to the QR Certificate app or its Vercel Blob storage (https://…public.blob.vercel-storage.com/…). Otherwise download the image and upload the file.' };
  }
  try {
    const r = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!r.ok) return { error: `Could not download the image (${r.status}).` };
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_IMAGE) return { error: 'The image is too large (max 1.5 MB).' };
    if (isPng(buf)) return `data:image/png;base64,${buf.toString('base64')}`;
    if (isJpg(buf)) return `data:image/jpeg;base64,${buf.toString('base64')}`;
    return { error: 'The link is not a PNG or JPG image.' };
  } catch (e) {
    return { error: 'Could not download the image: ' + e.message };
  }
}

/** Resolves an image field: uploaded data URL, imported link, removal, or the existing value. */
async function imageField(body, name, current) {
  if (body[`${name}_remove`] === '1') return null;
  if (body[`${name}_url`] && String(body[`${name}_url`]).trim()) return importImage(body[`${name}_url`]);
  const v = cleanDataUrl(body[name]);
  if (v && v.error) return v;
  return v || current || null;
}

// ---- Overview ------------------------------------------------------------------------------
router.get('/certificates', async (req, res) => {
  const templates = await all(
    `SELECT ct.id, ct.name, ct.design, ct.issued_by, ct.id_prefix, (ct.logo IS NOT NULL) AS has_logo, s.name AS signatory_name,
            (SELECT COUNT(*) FROM trainings t WHERE t.cert_template_id = ct.id) AS trainings
       FROM cert_templates ct LEFT JOIN cert_signatories s ON s.id = ct.signatory_id ORDER BY ct.id`);
  const signatories = await all('SELECT id, name, title, signature FROM cert_signatories ORDER BY id');
  const trainings = await all(
    `SELECT t.id, t.title, t.start_date, t.end_date, t.cert_template_id, t.cert_auto, ct.name AS template_name,
            (SELECT COUNT(*) FROM enrollments e WHERE e.training_id = t.id) AS enrolled,
            (SELECT COUNT(*) FROM certificates c WHERE c.training_id = t.id AND c.status = 'active') AS issued
       FROM trainings t LEFT JOIN cert_templates ct ON ct.id = t.cert_template_id
      WHERE t.status <> 'archived' ORDER BY t.start_date DESC LIMIT 50`);
  const recent = await all(
    `SELECT c.uid, c.status, c.issued_at, c.email_status, c.source, u.name, u.email, t.title, t.id AS training_id
       FROM certificates c JOIN users u ON u.id = c.user_id JOIN trainings t ON t.id = c.training_id ORDER BY c.id DESC LIMIT 15`);
  const total = (await one("SELECT COUNT(*) AS n FROM certificates WHERE status = 'active'")).n;
  res.render('admin/certificates', { title: 'Certificates', templates, signatories, trainings, recent, total });
});

// ---- Templates -----------------------------------------------------------------------------
async function templateForm(req, res, tpl, errors = {}, status = 200) {
  const signatories = await all('SELECT id, name, title FROM cert_signatories ORDER BY id');
  res.status(status).render('admin/certificate-template', { title: tpl.id ? 'Edit certificate template' : 'New certificate template', tpl, signatories, errors });
}

router.get('/certificates/templates/new', async (req, res) => {
  const sig = await one('SELECT id FROM cert_signatories ORDER BY id LIMIT 1');
  await templateForm(req, res, { design: 'classic', id_prefix: 'ALM', issued_by: 'AI Literacy Meter', signatory_id: sig ? sig.id : null });
});

router.get('/certificates/templates/:id', async (req, res) => {
  const tpl = await one('SELECT * FROM cert_templates WHERE id = ?', Number(req.params.id));
  if (!tpl) return res.redirect('/admin/certificates');
  await templateForm(req, res, tpl);
});

async function saveTemplate(req, res, existing) {
  const b = req.body;
  const f = {
    ...(existing || {}),
    name: str(b.name, 120),
    design: isDesign(b.design) ? b.design : 'classic',
    issued_by: str(b.issued_by, 160),
    organized_by: str(b.organized_by, 160),
    id_prefix: certs.cleanPrefix(b.id_prefix),
    signatory_id: Number(b.signatory_id) || null,
  };
  const errors = {};
  if (!f.name) errors.name = 'Give the template a name.';
  if (f.signatory_id && !(await one('SELECT 1 FROM cert_signatories WHERE id = ?', f.signatory_id))) f.signatory_id = null;
  const logo = await imageField(b, 'logo', existing && existing.logo);
  const orgLogo = await imageField(b, 'organizer_logo', existing && existing.organizer_logo);
  if (logo && logo.error) errors.logo = logo.error; else f.logo = logo;
  if (orgLogo && orgLogo.error) errors.organizer_logo = orgLogo.error; else f.organizer_logo = orgLogo;
  if (Object.keys(errors).length) return templateForm(req, res, f, errors, 400);
  let id = existing && existing.id;
  if (id) {
    await run('UPDATE cert_templates SET name=?, design=?, issued_by=?, organized_by=?, id_prefix=?, signatory_id=?, logo=?, organizer_logo=? WHERE id=?',
      f.name, f.design, f.issued_by || null, f.organized_by || null, f.id_prefix, f.signatory_id, f.logo || null, f.organizer_logo || null, id);
    await log(req, 'cert_template_update', f.name);
  } else {
    id = await insert('INSERT INTO cert_templates (name, design, issued_by, organized_by, id_prefix, signatory_id, logo, organizer_logo) VALUES (?,?,?,?,?,?,?,?)',
      f.name, f.design, f.issued_by || null, f.organized_by || null, f.id_prefix, f.signatory_id, f.logo || null, f.organizer_logo || null);
    await log(req, 'cert_template_create', f.name);
  }
  req.flash('success', 'Certificate template saved. Use “Preview PDF” to check it.');
  res.redirect(`/admin/certificates/templates/${id}`);
}

router.post('/certificates/templates', (req, res) => saveTemplate(req, res, null));
router.post('/certificates/templates/:id', async (req, res) => {
  const tpl = await one('SELECT * FROM cert_templates WHERE id = ?', Number(req.params.id));
  if (!tpl) return res.redirect('/admin/certificates');
  await saveTemplate(req, res, tpl);
});

router.post('/certificates/templates/:id/delete', async (req, res) => {
  const tpl = await one('SELECT id, name FROM cert_templates WHERE id = ?', Number(req.params.id));
  if (tpl) {
    const used = (await one('SELECT COUNT(*) AS n FROM certificates WHERE template_id = ?', tpl.id)).n;
    if (used) {
      req.flash('error', `This template is used by ${used} issued certificate${used === 1 ? '' : 's'} and cannot be deleted (their PDFs use its logos and signature).`);
      return res.redirect(`/admin/certificates/templates/${tpl.id}`);
    }
    await run('DELETE FROM cert_templates WHERE id = ?', tpl.id);
    await log(req, 'cert_template_delete', tpl.name);
    req.flash('success', 'Template deleted.');
  }
  res.redirect('/admin/certificates');
});

/** Sample certificate with the template's current design, logos and signature. */
router.get('/certificates/templates/:id/preview.pdf', async (req, res) => {
  const tpl = await one(
    `SELECT ct.*, s.name AS signatory_name, s.title AS signatory_title, s.signature FROM cert_templates ct
       LEFT JOIN cert_signatories s ON s.id = ct.signatory_id WHERE ct.id = ?`, Number(req.params.id));
  if (!tpl) return res.status(404).end();
  const t = req.query.tid ? await one('SELECT * FROM trainings WHERE id = ?', Number(req.query.tid)) : null;
  const year = t ? String(t.start_date).slice(0, 4) : String(new Date().getFullYear());
  const pdf = await renderCertificatePdf({
    participant_name: 'Participant Name',
    program_title: t ? t.title : 'AI for Procurement Management',
    training_date: t ? util.fmtRange(t.start_date, t.end_date) : util.fmtDate(util.today()),
    location: t ? t.venue || '' : 'Dhaka',
    organized_by: tpl.organized_by || (t && t.organizer) || 'Organizing institution',
    issued_by: tpl.issued_by || 'AI Literacy Meter',
    trainer_name: tpl.signatory_name || '',
    trainer_title: tpl.signatory_title || 'Chief Trainer',
    certificate_id: `${tpl.id_prefix}-${year}-T${t ? t.id : 0}-000000`,
  }, { design: tpl.design, verifyUrl: `${util.baseUrl(req)}/verify`, signature: tpl.signature, logo: tpl.logo, organizerLogo: tpl.organizer_logo });
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="certificate-preview.pdf"', 'Cache-Control': 'no-store' });
  res.end(pdf);
});

// ---- Trainer signatures --------------------------------------------------------------------
router.get('/certificates/signatories/new', (req, res) => {
  res.render('admin/certificate-signatory', { title: 'Add trainer signature', s: { title: 'Chief Trainer' }, errors: {} });
});
router.get('/certificates/signatories/:id', async (req, res) => {
  const s = await one('SELECT * FROM cert_signatories WHERE id = ?', Number(req.params.id));
  if (!s) return res.redirect('/admin/certificates');
  res.render('admin/certificate-signatory', { title: 'Edit trainer signature', s, errors: {} });
});

async function saveSignatory(req, res, existing) {
  const f = { ...(existing || {}), name: str(req.body.name, 120), title: str(req.body.title, 80) || 'Chief Trainer' };
  const errors = {};
  if (!f.name) errors.name = 'Enter the trainer’s name as it should appear on certificates.';
  const sig = await imageField(req.body, 'signature', existing && existing.signature);
  if (sig && sig.error) errors.signature = sig.error; else f.signature = sig;
  if (Object.keys(errors).length) return res.status(400).render('admin/certificate-signatory', { title: 'Trainer signature', s: f, errors });
  if (existing) {
    await run('UPDATE cert_signatories SET name=?, title=?, signature=? WHERE id=?', f.name, f.title, f.signature || null, existing.id);
  } else {
    await insert('INSERT INTO cert_signatories (name, title, signature) VALUES (?,?,?)', f.name, f.title, f.signature || null);
  }
  await log(req, existing ? 'cert_signatory_update' : 'cert_signatory_create', f.name);
  req.flash('success', 'Trainer signature saved.');
  res.redirect('/admin/certificates');
}
router.post('/certificates/signatories', (req, res) => saveSignatory(req, res, null));
router.post('/certificates/signatories/:id', async (req, res) => {
  const s = await one('SELECT * FROM cert_signatories WHERE id = ?', Number(req.params.id));
  if (!s) return res.redirect('/admin/certificates');
  await saveSignatory(req, res, s);
});
router.post('/certificates/signatories/:id/delete', async (req, res) => {
  const s = await one('SELECT id, name FROM cert_signatories WHERE id = ?', Number(req.params.id));
  if (s) {
    await run('DELETE FROM cert_signatories WHERE id = ?', s.id);
    await log(req, 'cert_signatory_delete', s.name);
    req.flash('success', 'Trainer signature deleted.');
  }
  res.redirect('/admin/certificates');
});

// ---- Per-training certificates -------------------------------------------------------------
async function getTraining(req, res) {
  const t = await one('SELECT * FROM trainings WHERE id = ?', Number(req.params.tid));
  if (!t) res.status(404).render('error', { title: 'Not found', message: 'Training not found.' });
  return t;
}

router.get('/certificates/t/:tid', async (req, res) => {
  const t = await getTraining(req, res);
  if (!t) return;
  const templates = await all('SELECT id, name, design FROM cert_templates ORDER BY id');
  const people = await all(
    `SELECT u.id, u.name, u.email, u.organization, u.designation, e.source, e.created_at AS enrolled_at,
            (SELECT a.score FROM assessments a WHERE a.user_id = u.id AND a.training_id = e.training_id AND a.phase = 'pre') AS pre,
            (SELECT a.score FROM assessments a WHERE a.user_id = u.id AND a.training_id = e.training_id AND a.phase = 'post') AS post,
            c.uid, c.status AS cert_status, c.email_status, c.email_error, c.emailed_at, c.issued_at, c.source AS cert_source
       FROM enrollments e JOIN users u ON u.id = e.user_id
       LEFT JOIN certificates c ON c.training_id = e.training_id AND c.user_id = u.id
      WHERE e.training_id = ? ORDER BY u.name`, t.id);
  const eligible = people.filter((p) => p.post !== null && !(p.uid && p.cert_status === 'active')).map((p) => p.id);
  res.render('admin/certificates-training', { title: `Certificates · ${t.title}`, t, templates, people, eligible });
});

router.post('/certificates/t/:tid/settings', async (req, res) => {
  const t = await getTraining(req, res);
  if (!t) return;
  const tplId = Number(req.body.cert_template_id) || null;
  if (tplId && !(await one('SELECT 1 FROM cert_templates WHERE id = ?', tplId))) return res.redirect(`/admin/certificates/t/${t.id}`);
  await run('UPDATE trainings SET cert_template_id = ?, cert_auto = ? WHERE id = ?', tplId, req.body.cert_auto === '1' ? 1 : 0, t.id);
  await log(req, 'cert_settings', `Template ${tplId || 'none'}, automatic ${req.body.cert_auto === '1' ? 'on' : 'off'}`, t.id);
  req.flash('success', tplId ? 'Certificate settings saved.' : 'Certificates are switched off for this training (no template selected).');
  res.redirect(`/admin/certificates/t/${t.id}`);
});

/** Issues (and optionally emails) one participant's certificate. JSON for the bulk progress UI. */
router.post('/certificates/t/:tid/issue', async (req, res) => {
  const tid = Number(req.params.tid);
  const userId = Number(req.body.user_id);
  const r = await certs.issueCertificate(tid, userId, { source: 'admin' });
  let mail = null;
  if (!r.error) {
    if (r.created) await log(req, 'certificate_issue', `${r.cert.uid} → ${r.user.email}`, tid);
    if (req.body.email === '1') {
      mail = await certs.emailCertificate(r.cert, util.baseUrl(req));
      await log(req, 'email_certificate', `${mail.status} → ${r.user.email}${mail.error ? ` (${String(mail.error).slice(0, 160)})` : ''}`, tid);
    }
  }
  if (wantsJson(req)) return res.json({ ok: !r.error, error: r.error || null, uid: r.cert ? r.cert.uid : null, created: Boolean(r.created), email: mail ? mail.status : null, emailError: mail ? mail.error || null : null });
  if (r.error) req.flash('error', r.error);
  else req.flash(mail && mail.status !== 'sent' ? 'error' : 'success',
    `${r.created ? 'Certificate issued' : 'Certificate ready'}: ${r.cert.uid}.${mail ? (mail.status === 'sent' ? ` Emailed to ${r.user.email}.` : ` Email ${mail.status}: ${mail.error || ''}`) : ''}`);
  res.redirect(`/admin/certificates/t/${tid}`);
});

/** Adds a participant who could not register, directly to the training (optionally issuing the certificate). */
router.post('/certificates/t/:tid/add', async (req, res) => {
  const t = await getTraining(req, res);
  if (!t) return;
  const b = req.body;
  const f = {
    name: str(b.name, 120), email: str(b.email, 160).toLowerCase(), phone: str(b.phone, 40),
    organization: str(b.organization, 160), designation: str(b.designation, 120),
  };
  if (!f.name || !util.isEmail(f.email)) {
    req.flash('error', 'Enter the participant’s full name and a valid email address.');
    return res.redirect(`/admin/certificates/t/${t.id}#add`);
  }
  let user = await one('SELECT id, name FROM users WHERE email = ?', f.email);
  if (user) {
    await run(`UPDATE users SET phone = COALESCE(NULLIF(phone, ''), ?), organization = COALESCE(NULLIF(organization, ''), ?), designation = COALESCE(NULLIF(designation, ''), ?) WHERE id = ?`,
      f.phone || null, f.organization || null, f.designation || null, user.id);
  } else {
    // A random password: the participant can set their own with "Forgot password" if they want to log in.
    const hash = bcrypt.hashSync(util.randomToken(18), 10);
    const id = await insert('INSERT INTO users (name, email, phone, organization, designation, password_hash) VALUES (?,?,?,?,?,?)',
      f.name, f.email, f.phone || null, f.organization || null, f.designation || null, hash);
    user = { id, name: f.name };
  }
  const added = await run("INSERT INTO enrollments (user_id, training_id, source) VALUES (?,?,'admin') ON CONFLICT DO NOTHING", user.id, t.id);
  await log(req, 'participant_add_manual', `${f.name} <${f.email}>${added.changes ? '' : ' (already registered)'}`, t.id);
  let msg = added.changes ? `${user.name} added to the training.` : `${user.name} was already registered for this training.`;
  let kind = 'success';
  if (b.issue_now === '1') {
    const r = await certs.issueCertificate(t.id, user.id, { source: 'admin' });
    if (r.error) {
      msg += ` Certificate not issued: ${r.error}`;
      kind = 'error';
    } else {
      if (r.created) await log(req, 'certificate_issue', `${r.cert.uid} → ${f.email}`, t.id);
      const m = await certs.emailCertificate(r.cert, util.baseUrl(req));
      await log(req, 'email_certificate', `${m.status} → ${f.email}${m.error ? ` (${String(m.error).slice(0, 160)})` : ''}`, t.id);
      msg += ` Certificate ${r.cert.uid} issued${m.status === 'sent' ? ' and emailed.' : `, but the email was not sent (${m.error || m.status}).`}`;
      if (m.status !== 'sent') kind = 'error';
    }
  }
  req.flash(kind, msg);
  res.redirect(`/admin/certificates/t/${t.id}`);
});

async function certOr404(req, res) {
  const uid = String(req.params.uid || '').toUpperCase();
  const c = certs.isUid(uid) ? await one('SELECT * FROM certificates WHERE uid = ?', uid) : null;
  if (!c) res.status(404).render('error', { title: 'Not found', message: 'Certificate not found.' });
  return c;
}

router.post('/certificates/c/:uid/email', async (req, res) => {
  const c = await certOr404(req, res);
  if (!c) return;
  if (c.status !== 'active') {
    req.flash('error', 'Restore the certificate before emailing it.');
    return res.redirect(`/admin/certificates/t/${c.training_id}`);
  }
  const m = await certs.emailCertificate(c, util.baseUrl(req));
  const u = await one('SELECT email FROM users WHERE id = ?', c.user_id);
  await log(req, 'email_certificate', `${m.status} → ${u ? u.email : ''}${m.error ? ` (${String(m.error).slice(0, 160)})` : ''}`, c.training_id);
  req.flash(m.status === 'sent' ? 'success' : 'error', m.status === 'sent' ? `Certificate ${c.uid} emailed to ${u.email}.` : `Email ${m.status}: ${m.error || ''}`);
  res.redirect(`/admin/certificates/t/${c.training_id}`);
});

router.post('/certificates/c/:uid/revoke', async (req, res) => {
  const c = await certOr404(req, res);
  if (!c) return;
  const reason = str(req.body.reason, 200) || 'Revoked by the administrator';
  await run("UPDATE certificates SET status = 'revoked', revoke_reason = ? WHERE id = ?", reason, c.id);
  await log(req, 'certificate_revoke', `${c.uid}: ${reason}`, c.training_id);
  req.flash('success', `Certificate ${c.uid} revoked. Its verification page now shows it as revoked.`);
  res.redirect(`/admin/certificates/t/${c.training_id}`);
});

/** Restores a revoked certificate / refreshes the name, title and dates from the current records (same ID). */
router.post('/certificates/c/:uid/regenerate', async (req, res) => {
  const c = await certOr404(req, res);
  if (!c) return;
  const r = await certs.issueCertificate(c.training_id, c.user_id, { source: c.source, refresh: true });
  if (r.error) req.flash('error', r.error);
  else {
    await log(req, 'certificate_regenerate', c.uid, c.training_id);
    req.flash('success', `Certificate ${c.uid} updated with the current participant and training details.`);
  }
  res.redirect(`/admin/certificates/t/${c.training_id}`);
});

module.exports = router;
