# Deploying on Hostinger (ai-literacy-meter.hasanmahfuz.site)

The same app runs on Vercel and on a Hostinger web or cloud hosting plan. Hostinger supports Node.js 22 / Express apps on Web Single, Web Premium, Business and Cloud plans.

Both copies use the **same Neon database** and the **same private Vercel Blob file store**. Participants, trainings, results, course materials and quizzes are therefore identical on both addresses.

## 1. Free up the subdomain

The subdomain currently shows Hostinger's "Coming soon" page. In **hPanel → Websites**, find `ai-literacy-meter.hasanmahfuz.site`:
- If it is listed as an empty website, delete that website first, so the domain can be given to the Node.js app.
- DNS needs no changes; the domain already uses Hostinger's nameservers.

## 2. Create the Node.js web app

1. Go to **hPanel → Websites → Create site → Web App**.
2. Domain: choose **ai-literacy-meter.hasanmahfuz.site**.
3. Code source, either:
   - **Import your Git repository** (recommended): connect GitHub, choose `himonmist/AIAdoptionMeter`, branch `claude/beautiful-pascal-s47crl`. Every push then redeploys automatically.
   - **Upload your files**: upload `ai-literacy-meter-hostinger.zip`.
4. Build settings:

   | Setting | Value |
   |---|---|
   | Framework preset | **Express** (or *Other*) |
   | Node version | **22.x** |
   | Runtime | Node.js |
   | Package manager | npm |
   | Build command | *none* |
   | Entry file | `server.js` |

## 3. Environment variables (Build settings → Environment Variables → Add)

| Name | Value |
|---|---|
| `DATABASE_URL` | Neon **pooled** connection string. Copy it from Vercel → Project → Settings → Environment Variables, or from Neon → Connect. |
| `BLOB_READ_WRITE_TOKEN` | Copy it from Vercel → Storage → **ai-literacy-materials** → `.env.local` tab. It is required for course files. |
| `SESSION_SECRET` | A new long random string (40+ characters from a password generator). |
| `SMTP_PASS` | The Gmail App Password (the same one used on Vercel). |
| `APP_URL` | `https://ai-literacy-meter.hasanmahfuz.site` |
| `COOKIE_SECURE` | `true` |
| `NODE_ENV` | `production` |
| `APP_TIMEZONE` | `Asia/Dhaka` |
| `SMTP_HOST` | `smtp.gmail.com` |
| `SMTP_PORT` | `465` |
| `SMTP_SECURE` | `true` |
| `SMTP_USER` | `mahfuz.mncrop@gmail.com` |
| `MAIL_FROM` | `AI Literacy Meter <mahfuz.mncrop@gmail.com>` |

The first four values are secrets. Paste them only into hPanel, never into chat or email.

You do not need `ADMIN_EMAIL` or `ADMIN_PASSWORD`: the admin account already exists in the shared database, so use the same admin login as on Vercel.

Click **Deploy**. Hostinger installs the packages, starts `server.js` and issues the SSL certificate.

## 4. Check it

1. Open `https://ai-literacy-meter.hasanmahfuz.site/healthz`. It should show `{"ok":true,"db":"up"}`.
2. Log in at `/admin`, open **Settings → Server diagnostics** and check each row:
   - **Database:** Postgres (Neon).
   - **File storage:** Vercel Blob (private).
   - **HTTPS detected:** yes.
   - **Your IP as seen by the app:** should be your real public IP. If it shows a server or proxy address, add `TRUST_PROXY=2` and redeploy.
3. Still in **Settings**, use **Send test** to send a test email. If Gmail is blocked from Hostinger, use a Hostinger mailbox instead: `SMTP_HOST=smtp.hostinger.com`, `SMTP_USER`/`SMTP_PASS` of that mailbox, port 465.
4. Open a course page and play a material.

## Troubleshooting

- **The deployment fails:** open **Deployments → Build logs** in hPanel.
- **`/healthz` shows `db: down`:** check `DATABASE_URL`. It must be the full Neon string including `?sslmode=require`.
- **Uploads say "File storage is not configured":** `BLOB_READ_WRITE_TOKEN` is missing.
