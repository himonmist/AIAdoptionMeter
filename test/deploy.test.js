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

test('media cache: Blob files are downloaded once to disk and later ranges are served locally', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alm-cache-'));
  process.env.MEDIA_CACHE_DIR = dir;
  const blobPath = require.resolve('@vercel/blob');
  const realBlob = require.cache[blobPath];
  const data = Buffer.from('%PDF-1.4 ' + 'x'.repeat(5000));
  let fullGets = 0;
  let rangeGets = 0;
  require.cache[blobPath] = { id: blobPath, filename: blobPath, loaded: true, exports: {
    get: async (key, opts) => {
      const range = opts.headers && opts.headers.range;
      let body = data;
      let headers = new Headers();
      if (range) {
        rangeGets++;
        const [, a, b] = /bytes=(\d+)-(\d+)/.exec(range);
        body = data.subarray(Number(a), Number(b) + 1);
        headers = new Headers({ 'content-range': `bytes ${a}-${b}/${data.length}` });
      } else fullGets++;
      return { stream: new Blob([body]).stream(), headers };
    },
  } };
  delete require.cache[require.resolve('../src/storage')];
  const st = require('../src/storage');
  try {
    const m = { storage: 'blob', file_key: 'materials/abc/doc.pdf', size_bytes: data.length, mime: 'application/pdf' };
    const serve = (range) => new Promise((resolve) => {
      const { PassThrough } = require('node:stream');
      const res = new PassThrough();
      const chunks = [];
      res.setHeader = () => {}; res.status = () => res;
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      st.stream(m, { headers: { range }, method: 'GET' }, res);
    });
    assert.deepEqual(await serve('bytes=0-9'), data.subarray(0, 10)); // first view: from Blob + background download
    for (let i = 0; i < 50 && !fs.readdirSync(dir).some((f) => !f.endsWith('.part')); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fullGets, 1, 'whole file downloaded once');
    const before = rangeGets;
    assert.deepEqual(await serve('bytes=100-199'), data.subarray(100, 200));
    assert.equal(rangeGets, before, 'later ranges come from disk, not Blob');
    await st.remove(m.file_key, 'blob').catch(() => {});
    assert.equal(fs.readdirSync(dir).length, 0, 'deleting the material removes the cached copy');
  } finally {
    if (realBlob) require.cache[blobPath] = realBlob; else delete require.cache[blobPath];
    delete require.cache[require.resolve('../src/storage')];
    delete process.env.MEDIA_CACHE_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('browser scripts use .js files: static hosts (Vercel, Hostinger) serve .mjs as text/plain, which browsers refuse to run', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const pub = path.join(__dirname, '..', 'public');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  assert.deepEqual(walk(pub).filter((f) => f.endsWith('.mjs')), []);
  const viewer = fs.readFileSync(path.join(pub, 'js', 'pdf-viewer.js'), 'utf8');
  for (const m of viewer.matchAll(/'(\/vendor\/[^'?]+)/g)) assert.ok(fs.existsSync(path.join(pub, m[1])), m[1]);
});
