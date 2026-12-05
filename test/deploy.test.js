'use strict';
/** Behaviour that matters when the app runs on a plain Node.js host (e.g. Hostinger) behind a proxy. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.COOKIE_SECURE = 'true';
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;

const app = require('../src/app');
const storage = require('../src/storage');
let server;
let BASE;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  BASE = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('health check reports the database', async () => {
  const r = await fetch(BASE + '/healthz');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, db: 'up' });
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('secure cookies: set with Secure behind an HTTPS proxy, and no crash if the proxy omits the header', async () => {
  const viaProxy = await fetch(BASE + '/login', { headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(viaProxy.status, 200);
  const c1 = viaProxy.headers.getSetCookie().join('\n');
  assert.match(c1, /alm_session=.*;.*secure/i);
  assert.match(c1, /httponly/i);
  assert.match(c1, /samesite=lax/i);
  assert.match(viaProxy.headers.get('strict-transport-security') || '', /max-age=31536000/);

  const noHeader = await fetch(BASE + '/login');
  assert.equal(noHeader.status, 200, 'page still works');
  assert.ok(noHeader.headers.getSetCookie().some((c) => c.startsWith('alm_session=')));
});

test('storage: uploads are disabled (not silently stored on local disk) for a shared production database without a Blob token', () => {
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://example/db';
  try {
    assert.equal(storage.mode(), 'none');
    process.env.STORAGE = 'local';
    assert.equal(storage.mode(), 'local');
  } finally {
    delete process.env.STORAGE;
    if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved;
  }
  assert.equal(storage.mode(), 'local', 'local development without a database URL');
});
