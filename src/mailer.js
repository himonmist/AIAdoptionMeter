'use strict';
const nodemailer = require('nodemailer');
const { run, one } = require('./db');
const { DIMENSIONS, levelFor } = require('./questions');
const { BADGES, recommendations } = require('./scoring');

let transporter = null;
function smtpConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}
/** Human-readable reason why email is not being sent, or null when SMTP is fully configured. */
function smtpProblem() {
  if (!process.env.SMTP_HOST) return 'SMTP_HOST is not set';
  if (!process.env.SMTP_USER) return 'SMTP_USER is not set';
  if (!process.env.SMTP_PASS) return 'SMTP_PASS (Gmail App Password) is not set';
  return null;
}
function getTransporter() {
  if (!smtpConfigured()) return null;
  if (!transporter) {
    const port = Number(process.env.SMTP_PORT || 587);
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465,
      // Gmail App Passwords are shown with spaces ("abcd efgh ijkl mnop"); strip them.
      auth: { user: process.env.SMTP_USER.trim(), pass: String(process.env.SMTP_PASS).replace(/\s+/g, '') },
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 10000,
    });
  }
  return transporter;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Send (or, without SMTP, log to the outbox) an email. Always records it in the `emails` table. */
async function sendMail({ to, subject, html, assessmentId = null, attachments = undefined }) {
  const t = getTransporter();
  let status = 'logged';
  let error = t ? null : smtpProblem();
  if (t) {
    try {
      await t.sendMail({
        from: process.env.MAIL_FROM || process.env.SMTP_USER || 'AI Literacy Meter <no-reply@localhost>',
        to,
        subject,
        html,
        attachments,
      });
      status = 'sent';
    } catch (e) {
      status = 'failed';
      error = /Invalid login|BadCredentials|535/i.test(e.message)
        ? 'Gmail rejected the login: check SMTP_USER and that SMTP_PASS is a valid 16-character Google App Password (2-Step Verification must be on). ' + e.message
        : e.message;
      console.error('Email failed:', e.message);
    }
  }
  await run('INSERT INTO emails (to_email, subject, html, status, error, assessment_id) VALUES (?,?,?,?,?,?)', to, subject, html, status, error, assessmentId);
  if (assessmentId) await run('UPDATE assessments SET email_status = ? WHERE id = ?', status, assessmentId);
  return { status, error };
}

function bar(label, value, color, prev) {
  const v = Math.max(0, Math.min(100, value || 0));
  const delta = prev !== undefined && prev !== null ? value - prev : null;
  return `<tr><td style="padding:6px 0;font:14px Arial,sans-serif;color:#334155;width:46%">${esc(label)}</td>
  <td style="padding:6px 0"><div style="background:#e2e8f0;border-radius:6px;height:10px;width:100%"><div style="background:${color};border-radius:6px;height:10px;width:${v}%"></div></div></td>
  <td style="padding:6px 0 6px 10px;font:bold 14px Arial,sans-serif;color:#0f172a;white-space:nowrap;text-align:right">${v}%${delta !== null ? ` <span style="color:${delta >= 0 ? '#059669' : '#dc2626'};font-weight:normal">(${delta >= 0 ? '+' : ''}${delta})</span>` : ''}</td></tr>`;
}

function resultEmail({ user, training, assessment, pre, percentile, resultUrl }) {
  const level = levelFor(assessment.score);
  const isPost = assessment.phase === 'post';
  const gain = isPost && pre ? assessment.score - pre.score : null;
  const recs = recommendations(assessment.dimensions, 2);
  const badges = (assessment.badges || []).map((b) => BADGES[b]).filter(Boolean);
  const subject = isPost
    ? `Your post-training AI Literacy Score: ${assessment.score}/100${gain !== null ? ` (${gain >= 0 ? '+' : ''}${gain})` : ''} – ${training.title}`
    : `Your AI Literacy Score: ${assessment.score}/100 – ${training.title}`;

  const html = `<!doctype html><html><body style="margin:0;background:#f1f5f9;padding:24px 12px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
<table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="background:linear-gradient(135deg,#4f46e5,#06b6d4);background-color:#4f46e5;padding:28px 32px;color:#fff">
  <div style="font:bold 13px Arial,sans-serif;letter-spacing:2px;text-transform:uppercase;opacity:.85">AI Literacy Meter</div>
  <div style="font:bold 24px Arial,sans-serif;margin-top:6px">${isPost ? 'Post-training' : 'Pre-training'} assessment result</div>
  <div style="font:14px Arial,sans-serif;margin-top:6px;opacity:.9">${esc(training.title)}</div>
</td></tr>
<tr><td style="padding:28px 32px;font:15px Arial,sans-serif;color:#334155">
  <p style="margin:0 0 16px">Dear ${esc(user.name)},</p>
  <p style="margin:0 0 20px">Thank you for completing the ${isPost ? 'post-training' : 'pre-training'} AI Literacy assessment. Here is your result:</p>
  <table role="presentation" width="100%" style="background:#f8fafc;border-radius:12px"><tr>
    <td align="center" style="padding:20px">
      <div style="font:bold 52px Arial,sans-serif;color:#4f46e5;line-height:1">${assessment.score}<span style="font-size:20px;color:#64748b">/100</span></div>
      <div style="font:bold 18px Arial,sans-serif;color:#0f172a;margin-top:8px">${level.emoji} ${esc(level.name)}</div>
      ${percentile !== null && percentile !== undefined ? `<div style="font:14px Arial,sans-serif;color:#475569;margin-top:6px">You scored higher than <b>${percentile}%</b> of AI Literacy Meter participants</div>` : ''}
      ${gain !== null ? `<div style="font:bold 16px Arial,sans-serif;color:${gain >= 0 ? '#059669' : '#dc2626'};margin-top:10px">Before ${pre.score} → After ${assessment.score} &nbsp; (${gain >= 0 ? '+' : ''}${gain} points)</div>` : ''}
    </td></tr></table>
  <p style="margin:20px 0 8px">${esc(level.blurb)}</p>
  <h3 style="font:bold 16px Arial,sans-serif;color:#0f172a;margin:24px 0 8px">Your competency profile</h3>
  <table role="presentation" width="100%">${DIMENSIONS.map((d) => bar(d.name, assessment.dimensions[d.key], d.color, isPost && pre ? pre.dimensions[d.key] : undefined)).join('')}</table>
  ${badges.length ? `<h3 style="font:bold 16px Arial,sans-serif;color:#0f172a;margin:24px 0 8px">Badges earned</h3><p style="margin:0">${badges.map((b) => `<span style="display:inline-block;background:#eef2ff;color:#3730a3;border-radius:20px;padding:6px 12px;margin:0 6px 6px 0;font:13px Arial,sans-serif">${b.emoji} ${esc(b.name)}</span>`).join('')}</p>` : ''}
  ${recs.length ? `<h3 style="font:bold 16px Arial,sans-serif;color:#0f172a;margin:24px 0 8px">Your next steps</h3>${recs.map((r) => `<p style="margin:0 0 10px"><b>${r.icon} ${esc(r.name)} (${r.value}%)</b><br>${esc(r.tip)}</p>`).join('')}` : ''}
  <p style="margin:24px 0" align="center"><a href="${esc(resultUrl)}" style="background:#4f46e5;color:#fff;text-decoration:none;padding:12px 24px;border-radius:10px;font:bold 15px Arial,sans-serif;display:inline-block">View my full report</a></p>
  <p style="margin:0;font-size:12px;color:#94a3b8">This score is an AI Literacy Knowledge Score based on your self-reported answers to 20 questions across five research-based competency dimensions. It is not a certification of complete AI proficiency.</p>
</td></tr>
<tr><td style="background:#0f172a;color:#94a3b8;padding:18px 32px;font:12px Arial,sans-serif">AI Literacy Meter · Trainer: MD Hasan Mahfuz · <a href="https://www.hasanmahfuz.site" style="color:#67e8f9">hasanmahfuz.site</a></td></tr>
</table></td></tr></table></body></html>`;
  return { subject, html };
}

async function sendResultEmail(assessmentId, baseUrl, extra = {}) {
  const { parseRow, globalPercentile } = require('./stats');
  const a = parseRow(await one('SELECT * FROM assessments WHERE id = ?', assessmentId));
  if (!a) return null;
  const user = await one('SELECT * FROM users WHERE id = ?', a.user_id);
  const training = await one('SELECT * FROM trainings WHERE id = ?', a.training_id);
  const pre = a.phase === 'post' ? parseRow(await one("SELECT * FROM assessments WHERE user_id = ? AND training_id = ? AND phase = 'pre'", a.user_id, a.training_id)) : null;
  const { percentile } = await globalPercentile(a.score, a.phase);
  const { subject, html } = resultEmail({ user, training, assessment: a, pre, percentile, resultUrl: `${baseUrl}/result/${a.id}`, ...extra });
  return sendMail({ to: user.email, subject, html, assessmentId: a.id });
}

module.exports = { sendMail, sendResultEmail, resultEmail, smtpConfigured, smtpProblem };
