# AI Literacy Meter

Pre- and post-training **AI literacy assessment and training-impact measurement** app for AI trainer **MD Hasan Mahfuz** ([hasanmahfuz.site](https://www.hasanmahfuz.site)).
Built on the *Research Blueprint: AI Literacy Assessment & Training Impact Measurement Application*.

## What it does

**Participants**
1. Open the landing page and click **Participate** on the training that is open today.
2. Register with name, email and an optional mobile number (organisation and designation are optional too), and create a password.
3. Take the **pre-training assessment**: 20 questions, one per screen, with a progress bar and encouragement along the way.
4. Get an instant report: score (0–100), level (🌱 AI Curious → 🏆 AI Champion), percentile among all participants and within the batch, five competency scores, badges and personalised next steps. **The result is emailed to them.**
5. When the trainer opens it after the training, they log in and take the **post-training assessment**. The report then shows before vs after, points gained, level change and the change in each competency, and this result is emailed too.

**Admin** (`/admin`)
- Create a training (name, date(s), venue, organiser, description) and **publish** it. The registration link appears on the landing page **on the training date** (Asia/Dhaka), or you can force registration open or closed.
- Registration link, QR code and a full-screen **Present QR** page for the projector.
- Open or close the pre- and post-assessments.
- **Impact analytics**:
  - average before and after, paired average gain with 95% CI, and Cohen's d<sub>z</sub> effect size
  - before and after for each competency, and the most improved and weakest competency
  - score distribution by level
  - top improvers, and participants below their baseline or scoring 40 or less
  - AI tool usage before and after
  - Yes-rate for each question before and after
- Participant list and profiles: resend a result email, reset an assessment so it can be retaken, remove a participant from a training.
- **CSV export** of every answer, score and competency score.
- **Activity log**: every registration, login, assessment, email and admin action is stored.
- **Email outbox**: every email sent, or only logged when SMTP isn't configured.
- Settings: change password, add admins.

## Scoring (see `src/questions.js`, `src/scoring.js`)
- 20 questions × 5 points = **100**.
- Q1 (AI tools used) rewards breadth: 1 tool = 2 points, 2 = 3, 3 = 4, 4 or more = 5.
- Yes/No questions: Yes = 5, No = 0. For Q5 and Q6, a Yes also needs the names of the AI tools.
- The questions are mapped to the Blueprint's five dimensions:

| Dimension | Questions |
|---|---|
| 🧠 AI Fundamentals & Understanding | Q1, Q2, Q12, Q13 |
| ✍️ Prompt Engineering & Interaction | Q3, Q4, Q18, Q20 |
| 🛠️ AI Tools & Practical Applications | Q5, Q7, Q8, Q9, Q14 |
| 🔍 Critical Thinking & Output Evaluation | Q6, Q15, Q17 |
| 🛡️ Responsible & Ethical AI | Q10, Q11, Q16, Q19 |

- Percentile = mid-rank percentile among AI Literacy Meter participants in the same phase. It is **not** a world-population percentile: the research gives no global benchmark data, so the app doesn't invent one.

> Research note: the 20 questions are self-reported (Yes/No). The Blueprint recommends that Version 2 add knowledge-check items and parallel Form A/B tests for stronger validity.

## Run locally
Requires **Node.js 22+**. Without `DATABASE_URL`, the app uses an embedded Postgres (PGlite) stored in `data/pglite`, so no database server is needed for development.

```bash
npm install
cp .env.example .env   # set ADMIN_EMAIL / ADMIN_PASSWORD / SMTP
npm start              # http://localhost:3000
npm run seed:demo      # optional: demo training with 24 participants
npm test
```
If `ADMIN_PASSWORD` is not set, a random admin password is printed to the console on first start.

## Deploy

### Vercel + Neon (production setup)
- `api/index.js` exports the Express app as a Vercel serverless function. `vercel.json` routes every request to it and serves `public/` from the CDN (region `sin1`, Singapore).
- The database is **Neon Postgres**. Set `DATABASE_URL` to the **pooled** connection string (`...-pooler...neon.tech/neondb?sslmode=require`). Tables are created automatically on first request.
- Vercel environment variables: `DATABASE_URL`, `SESSION_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`, `APP_TIMEZONE=Asia/Dhaka`, `COOKIE_SECURE=true`, optionally `APP_URL` and the `SMTP_*` settings.
- Deploy with `vercel deploy --prod`, or connect the GitHub repo in the Vercel dashboard so every push deploys automatically.
- Result emails are sent before the response returns, because serverless functions stop after responding.

### Other hosts
- **Any Node host or VPS** (e.g. Hostinger VPS, Render, Railway): set the environment variables from `.env.example`, run `npm ci && npm start` with `DATABASE_URL` pointing to Postgres.
- **Docker**: `docker build -t ai-literacy-meter . && docker run -p 3000:3000 --env-file .env ai-literacy-meter`
- Serve over HTTPS and set `COOKIE_SECURE=true`, `APP_URL` and a long `SESSION_SECRET`.

### Email
Results are sent through SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`). For Gmail, use `smtp.gmail.com`, port 465 and an App Password. Without SMTP, emails are saved to **Admin → Email outbox**, where you can view them.

## Security

- **Access control:** course materials and quizzes are only for participants registered for that training who have completed the pre-assessment. Admin pages require an admin session.
- **Files:**
  - Stored in a *private* Vercel Blob store, with no public URLs.
  - Streamed only through the app, after an access check, in chunks of 3.5 MB or less.
  - Media responses are sent with `Content-Disposition: inline`, `no-store`, a sandboxing CSP and `X-Frame-Options: DENY`.
  - Opening a file address directly in a tab or from another site is refused.
- **Uploads:**
  - Only PDF and video types are allowed.
  - The browser uploads directly to Blob using a 15-minute token restricted to one path.
  - The server registers only upload paths it issued to that admin session.
  - It checks the real file content (magic bytes), so a disguised file is rejected and deleted.
- **View-only player:**
  - PDFs are rendered to canvas, with no download or print controls.
  - Videos use `nodownload` and have picture-in-picture disabled.
  - Each participant's name and email is shown as a watermark.
  - Screen recording cannot be prevented by any website.
- **Web security:**
  - Strict Content-Security-Policy (scripts only from this site plus a per-request nonce; no inline handlers).
  - HSTS, `nosniff`, framing protection and Permissions-Policy.
  - CSRF tokens on every POST, rotated at login.
  - SameSite, HttpOnly and Secure cookies.
  - Output escaping everywhere.
- **Accounts:**
  - bcrypt password hashes.
  - Login throttling stored in the database: 8 failures per account or 40 per IP in 15 minutes. It works across serverless instances.
  - Changing a password signs out every other session.
  - Redirect targets are restricted to same-site paths.
- **Tests:** `npm test` runs `test/security.test.js`, which attacks each of these protections over HTTP.

## Certificates

Admin → **🎓 Certificates**:
1. **Add a trainer signature** (upload a PNG/JPG, or paste the image link from the QR Certificate app).
2. **Create a template**: choose the *Classic* (QR Certificate) or *Logo left* (LV QR Certificate) design, the "Issued by"/"Organized by" names and logos, the signature and the certificate ID prefix. Use **Preview PDF** to check it.
3. Open a training → **🎓 Certificates**, select the template and keep *Issue & email automatically* on.

When a participant submits the post-assessment, their certificate (A4 PDF with a QR code) is issued and emailed to them, and appears on their dashboard. The admin can also issue/email certificates in bulk, revoke or update them, and **add participants who could not register** (then issue their certificate directly). Anyone can check a certificate at `/verify/<certificate ID>` (the QR code opens this page).
