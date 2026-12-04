'use strict';
const path = require('node:path');
const fs = require('node:fs');

// Minimal .env loader (no extra dependency)
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const app = require('./src/app');

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => {
  console.log(`AI Literacy Meter running on http://localhost:${PORT}`);
});
