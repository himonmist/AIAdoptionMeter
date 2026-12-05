'use strict';
/**
 * Certificates: issue (snapshot frozen at issue time), render to PDF on demand, email to the participant.
 * A participant has at most one certificate per training. Its verification page is /verify/<uid>.
 */
const { one, all, run, tx, logActivity } = require('./db');
const { renderCertificatePdf, isDesign } = require('./certificate-pdf');
const { sendMail } = require('./mailer');
const util = require('./util');

// Certificate links (QR code, verification link, emails) always use one permanent address, whichever
// deployment (Vercel or Hostinger) issues or emails the certificate. Override with CERT_BASE_URL.
const DEFAULT_CERT_BASE = 'https://ai-literacy-meter.hasanmahfuz.site';
const certBase = () => String(process.env.CERT_BASE_URL || DEFAULT_CERT_BASE).trim().replace(/\/+$/, '');

const UID_RE = /^[A-Z0-9]{1,10}-\d{4}-T\d{1,9}-\d{6,}$/;
const isUid = (s) => typeof s === 'string' && UID_RE.test(s);
const cleanPrefix = (p) => String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'ALM';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The template a training uses (with its signatory), or null. */
async function templateFor(training) {
  if (!training || !training.cert_template_id) return null;
  return one(
    `SELECT ct.*, s.name AS signatory_name, s.title AS signatory_title, s.signature AS signatory_signature
       FROM cert_templates ct LEFT JOIN cert_signatories s ON s.id = ct.signatory_id WHERE ct.id = ?`,
    training.cert_template_id
  );
}

function buildSnapshot(training, user, tpl) {
  return {
    participant_name: user.name,
    program_title: training.title,
    training_date: util.fmtRange(training.start_date, training.end_date),
    location: training.venue || '',
    organized_by: (tpl && tpl.organized_by) || training.organizer || '',
    issued_by: (tpl && tpl.issued_by) || 'AI Literacy Meter',
    trainer_name: (tpl && tpl.signatory_name) || '',
    trainer_title: (tpl && tpl.signatory_title) || 'Chief Trainer',
    design: tpl && isDesign(tpl.design) ? tpl.design : 'classic',
  };
}

/**
 * Issues (or returns the existing) certificate for a participant of a training.
 * With { refresh: true } an existing certificate keeps its id but gets current names/dates
 * (used by "Regenerate" after correcting a participant's name).
 */
async function issueCertificate(trainingId, userId, { source = 'auto', refresh = false } = {}) {
  const training = await one('SELECT * FROM trainings WHERE id = ?', trainingId);
  if (!training) return { error: 'Training not found.' };
  const user = await one('SELECT id, name, email FROM users WHERE id = ?', userId);
  if (!user) return { error: 'Participant not found.' };
  if (!(await one('SELECT 1 FROM enrollments WHERE user_id = ? AND training_id = ?', userId, trainingId))) {
    return { error: 'This person is not registered for the training.' };
  }
  const tpl = await templateFor(training);
  if (!tpl) return { error: 'Select a certificate template for this training first.' };
  const snapshot = JSON.stringify(buildSnapshot(training, user, tpl));
  const year = String(training.start_date || '').slice(0, 4) || String(new Date().getFullYear());
  const prefix = `${cleanPrefix(tpl.id_prefix)}-${year}-T${training.id}-`;

  const result = await tx(async (t) => {
    await t.run('SELECT pg_advisory_xact_lock(?)', 7314100 + training.id);
    const existing = await t.one('SELECT * FROM certificates WHERE training_id = ? AND user_id = ?', training.id, user.id);
    if (existing) {
      if (refresh || existing.status !== 'active') {
        await t.run("UPDATE certificates SET snapshot = ?, template_id = ?, status = 'active', revoke_reason = NULL WHERE id = ?", snapshot, tpl.id, existing.id);
        return { cert: await t.one('SELECT * FROM certificates WHERE id = ?', existing.id), created: false, refreshed: true };
      }
      return { cert: existing, created: false };
    }
    const last = await t.one("SELECT uid FROM certificates WHERE uid LIKE ? ORDER BY length(uid) DESC, uid DESC LIMIT 1", prefix + '%');
    const seq = last ? Number(last.uid.slice(prefix.length)) + 1 : 1;
    const uid = prefix + String(seq).padStart(6, '0');
    await t.run('INSERT INTO certificates (uid, training_id, user_id, template_id, snapshot, source) VALUES (?,?,?,?,?,?)',
      uid, training.id, user.id, tpl.id, snapshot, source);
    return { cert: await t.one('SELECT * FROM certificates WHERE uid = ?', uid), created: true };
  });
  return { ...result, training, user };
}

/** Renders a certificate's PDF from its frozen snapshot (images come from the current template). */
async function certificatePdf(cert) {
  const base = certBase();
  const snap = JSON.parse(cert.snapshot);
  const tpl = cert.template_id
    ? await one(`SELECT ct.logo, ct.organizer_logo, s.signature FROM cert_templates ct LEFT JOIN cert_signatories s ON s.id = ct.signatory_id WHERE ct.id = ?`, cert.template_id)
    : null;
  return renderCertificatePdf({ ...snap, certificate_id: cert.uid }, {
    design: snap.design,
    verifyUrl: `${base}/verify/${cert.uid}`,
    signature: tpl && tpl.signature,
    logo: tpl && tpl.logo,
    organizerLogo: tpl && tpl.organizer_logo,
  });
}

function certificateEmailHtml({ name, title, uid, verifyUrl, meUrl }) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:auto;color:#1e293b">
  <div style="background:linear-gradient(135deg,#0d5430,#14804a);color:#fff;padding:22px 24px;border-radius:12px 12px 0 0">
    <div style="font-size:13px;opacity:.85;letter-spacing:.08em">AI LITERACY METER</div>
    <div style="font-size:22px;font-weight:bold;margin-top:4px">🎓 Your certificate is ready</div>
  </div>
  <div style="border:1px solid #e2e8f0;border-top:0;padding:22px 24px;border-radius:0 0 12px 12px">
    <p>Dear ${esc(name)},</p>
    <p>Congratulations on completing <strong>${esc(title)}</strong>. Your certificate of participation is attached to this email as a PDF.</p>
    <p>Anyone can confirm it is genuine by scanning the QR code on the certificate or opening:<br><a href="${esc(verifyUrl)}">${esc(verifyUrl)}</a></p>
    <p>You can also download it any time from <a href="${esc(meUrl)}">your dashboard</a>.</p>
    <p style="color:#64748b;font-size:12px;margin-top:22px">Certificate ID: ${esc(uid)}</p>
  </div></div>`;
}

/** Emails the certificate PDF to the participant's own email address. */
async function emailCertificate(cert) {
  const base = certBase();
  const user = await one('SELECT name, email FROM users WHERE id = ?', cert.user_id);
  const snap = JSON.parse(cert.snapshot);
  if (!user || !user.email) return { status: 'failed', error: 'No email address on file.' };
  let pdf;
  try {
    pdf = await certificatePdf(cert);
  } catch (e) {
    await run("UPDATE certificates SET email_status = 'failed', email_error = ? WHERE id = ?", 'Could not create the PDF: ' + e.message, cert.id);
    return { status: 'failed', error: e.message };
  }
  const r = await sendMail({
    to: user.email,
    subject: `Your certificate – ${snap.program_title}`,
    html: certificateEmailHtml({ name: snap.participant_name, title: snap.program_title, uid: cert.uid, verifyUrl: `${base}/verify/${cert.uid}`, meUrl: `${base}/me` }),
    attachments: [{ filename: `Certificate-${cert.uid}.pdf`, content: pdf, contentType: 'application/pdf' }],
  });
  await run(`UPDATE certificates SET email_status = ?, email_error = ?, emailed_at = ${r.status === 'sent' ? 'now()' : 'emailed_at'} WHERE id = ?`,
    r.status, r.error ? String(r.error).slice(0, 500) : null, cert.id);
  return r;
}

/**
 * Called after a participant submits the post-assessment: issues and emails the certificate when the
 * training has a template selected and automatic certificates switched on. Never throws.
 */
async function autoIssueAfterPost(trainingId, userId) {
  try {
    const t = await one('SELECT id, cert_template_id, cert_auto FROM trainings WHERE id = ?', trainingId);
    if (!t || !t.cert_template_id || !t.cert_auto) return null;
    const r = await issueCertificate(trainingId, userId, { source: 'auto' });
    if (r.error || !r.created) return r;
    await logActivity({ actorType: 'system', action: 'certificate_issue', detail: `${r.cert.uid} → ${r.user.email} (automatic)`, trainingId });
    const m = await Promise.race([emailCertificate(r.cert), new Promise((res) => setTimeout(() => res({ status: 'timeout' }), 12000))]);
    await logActivity({ actorType: 'system', action: 'email_certificate', detail: `${m.status} → ${r.user.email}${m.error ? ` (${String(m.error).slice(0, 160)})` : ''}`, trainingId });
    return r;
  } catch (e) {
    console.error('auto certificate failed', e);
    return null;
  }
}

/** Certificates of a user, newest first (for the participant dashboard). */
async function certificatesForUser(userId) {
  return all("SELECT uid, training_id, status, issued_at FROM certificates WHERE user_id = ? ORDER BY id DESC", userId);
}

module.exports = { certBase, isUid, cleanPrefix, templateFor, issueCertificate, certificatePdf, emailCertificate, autoIssueAfterPost, certificatesForUser };
