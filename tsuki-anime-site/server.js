'use strict';
/*
 * Tsuki Anime: a self-hosted anime library.
 * No dependencies. Needs Node.js 18 or newer.
 *
 *   node server.js
 *
 * Settings (environment variables):
 *   ADMIN_PASSWORD  password for uploading and deleting (change it!)
 *   PORT            default 3000
 *   HOST            default 0.0.0.0 (reachable from other devices on your network)
 *   MAX_UPLOAD_GB   largest single file you can upload, default 20
 *   DATA_DIR        where videos and the library list are stored, default ./data
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pipeline, Transform } = require('stream');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'changeme';
const MAX_UPLOAD_GB = Number(process.env.MAX_UPLOAD_GB) || 20;
const MAX_VIDEO_BYTES = MAX_UPLOAD_GB * 1024 * 1024 * 1024;
const MAX_COVER_BYTES = 25 * 1024 * 1024;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const DB_FILE = path.join(DATA_DIR, 'library.json');
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');

const VIDEO_TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime' };
const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const MEDIA_TYPES = Object.assign({}, VIDEO_TYPES, IMAGE_TYPES);
const FILE_RE = /^[a-f0-9]{24}\.[a-z0-9]{2,4}$/;

fs.mkdirSync(MEDIA_DIR, { recursive: true });

/* ---------- Library storage (one JSON file) ---------- */
let library = [];
try {
  library = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
} catch (e) {
  if (e.code !== 'ENOENT') {
    console.error('Could not read ' + DB_FILE + ': ' + e.message);
    process.exit(1);
  }
}
function saveLibrary() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(library, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
function referencedFiles() {
  const set = new Set();
  library.forEach((a) => {
    if (a.coverFile) set.add(a.coverFile);
    (a.episodes || []).forEach((e) => set.add(e.file));
  });
  return set;
}
/* Tidy up: half-finished uploads, and files uploaded more than a day ago that no title uses. */
(function cleanup() {
  const used = referencedFiles();
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  fs.readdirSync(MEDIA_DIR).forEach((name) => {
    const full = path.join(MEDIA_DIR, name);
    try {
      if (name.endsWith('.part')) return fs.unlinkSync(full);
      if (!used.has(name) && fs.statSync(full).mtimeMs < dayAgo) fs.unlinkSync(full);
    } catch (e) { /* ignore */ }
  });
})();

/* ---------- Helpers ---------- */
const newId = () => crypto.randomBytes(12).toString('hex');

function sendJson(res, code, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  }, extra || {}));
  res.end(body);
}
function notFound(res) { sendJson(res, 404, { error: 'not_found' }); }

const failures = new Map(); // ip -> { count, until }
function passwordOk(req) {
  const a = crypto.createHash('sha256').update(String(req.headers['x-admin-password'] || '')).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
function requireAdmin(req, res) {
  const ip = req.socket.remoteAddress || '?';
  const f = failures.get(ip);
  if (f && f.until > Date.now()) {
    sendJson(res, 429, { error: 'blocked', message: 'Too many wrong passwords. Try again later.' }, { connection: 'close' });
    req.resume();
    return false;
  }
  if (passwordOk(req)) { failures.delete(ip); return true; }
  const n = ((f && f.count) || 0) + 1;
  failures.set(ip, { count: n, until: n >= 8 ? Date.now() + 10 * 60 * 1000 : 0 });
  sendJson(res, 401, { error: 'unauthorized', message: 'Wrong admin password.' }, { connection: 'close' });
  req.resume();
  return false;
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > (limit || 1 << 20)) {
        reject(Object.assign(new Error('too big'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
const clean = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const extOf = (name) => String(name).split('.').pop().toLowerCase();

function checkFile(name, types) {
  if (typeof name !== 'string' || !FILE_RE.test(name)) return false;
  if (!types[extOf(name)]) return false;
  return fs.existsSync(path.join(MEDIA_DIR, name));
}
function removeFile(name) {
  if (typeof name === 'string' && FILE_RE.test(name)) fs.unlink(path.join(MEDIA_DIR, name), () => {});
}

/* ---------- Upload: streams straight to disk, so any size works ---------- */
function handleUpload(req, res, url) {
  if (!requireAdmin(req, res)) return;
  const kind = url.searchParams.get('kind');
  const ext = extOf(url.searchParams.get('name') || '');
  const types = kind === 'video' ? VIDEO_TYPES : kind === 'cover' ? IMAGE_TYPES : null;
  const early = (code, error, message) => {
    sendJson(res, code, { error, message }, { connection: 'close' });
    req.resume();
  };
  if (!types) return early(400, 'bad_request', 'kind must be video or cover');
  if (!types[ext]) return early(415, 'unsupported_type', 'Unsupported file type: .' + ext);
  const limit = kind === 'cover' ? MAX_COVER_BYTES : MAX_VIDEO_BYTES;
  const declared = Number(req.headers['content-length']);
  if (declared > limit) return early(413, 'too_large', 'File is larger than the ' + (kind === 'cover' ? '25 MB' : MAX_UPLOAD_GB + ' GB') + ' limit.');

  const file = newId() + '.' + ext;
  const tmp = path.join(MEDIA_DIR, file + '.part');
  const finalPath = path.join(MEDIA_DIR, file);
  let size = 0;
  const counter = new Transform({
    transform(chunk, enc, cb) {
      size += chunk.length;
      if (size > limit) return cb(new Error('too_large'));
      cb(null, chunk);
    }
  });
  pipeline(req, counter, fs.createWriteStream(tmp), (err) => {
    if (err) {
      fs.unlink(tmp, () => {});
      if (!res.headersSent && !res.destroyed) {
        const tooLarge = err.message === 'too_large';
        sendJson(res, tooLarge ? 413 : 500, { error: tooLarge ? 'too_large' : 'upload_failed' }, { connection: 'close' });
      }
      return;
    }
    if (size === 0) {
      fs.unlink(tmp, () => {});
      return sendJson(res, 400, { error: 'empty_file', message: 'The file is empty.' });
    }
    fs.rename(tmp, finalPath, (e) => {
      if (e) { fs.unlink(tmp, () => {}); return sendJson(res, 500, { error: 'upload_failed' }); }
      sendJson(res, 200, { file, size });
    });
  });
}

/* ---------- Serving videos with Range support (seeking in long movies) ---------- */
function serveMedia(req, res, name) {
  if (!FILE_RE.test(name)) return notFound(res);
  const type = MEDIA_TYPES[extOf(name)];
  if (!type) return notFound(res);
  const file = path.join(MEDIA_DIR, name);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return notFound(res);
    const size = st.size;
    const headers = {
      'content-type': type,
      'accept-ranges': 'bytes',
      'cache-control': 'public, max-age=86400',
      'last-modified': st.mtime.toUTCString(),
      'x-content-type-options': 'nosniff'
    };
    let start = 0, end = size - 1, code = 200;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (!m || (m[1] === '' && m[2] === '')) {
        res.writeHead(416, { 'content-range': 'bytes */' + size });
        return res.end();
      }
      if (m[1] === '') {
        start = Math.max(0, size - Number(m[2]));
      } else {
        start = Number(m[1]);
        if (m[2] !== '') end = Math.min(end, Number(m[2]));
      }
      if (start > end || start >= size) {
        res.writeHead(416, { 'content-range': 'bytes */' + size });
        return res.end();
      }
      code = 206;
      headers['content-range'] = 'bytes ' + start + '-' + end + '/' + size;
    }
    headers['content-length'] = end - start + 1;
    res.writeHead(code, headers);
    if (req.method === 'HEAD') return res.end();
    const rs = fs.createReadStream(file, { start, end });
    rs.on('error', () => res.destroy());
    res.on('close', () => rs.destroy());
    rs.pipe(res);
  });
}

/* ---------- Routes ---------- */
async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const m = req.method;

  if ((m === 'GET' || m === 'HEAD') && (p === '/' || p === '/index.html')) {
    return fs.readFile(INDEX_FILE, (err, buf) => {
      if (err) return sendJson(res, 500, { error: 'index_missing' });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'content-length': buf.length });
      res.end(m === 'HEAD' ? undefined : buf);
    });
  }
  if ((m === 'GET' || m === 'HEAD') && p.startsWith('/media/')) return serveMedia(req, res, p.slice(7));

  if (m === 'GET' && p === '/api/library') {
    return sendJson(res, 200, library.slice().sort((a, b) => b.createdAt - a.createdAt));
  }
  if (m === 'POST' && p === '/api/login') {
    if (!requireAdmin(req, res)) return;
    return sendJson(res, 200, { ok: true });
  }
  if (m === 'PUT' && p === '/api/upload') return handleUpload(req, res, url);

  if (m === 'POST' && p === '/api/anime') {
    if (!requireAdmin(req, res)) return;
    const b = await readJson(req);
    const title = clean(b.title, 120);
    if (!title) return sendJson(res, 400, { error: 'bad_request', message: 'Title is required.' });
    const item = {
      id: newId(),
      title,
      genre: clean(b.genre, 40),
      year: Number(b.year) > 1900 && Number(b.year) < 2200 ? Math.round(Number(b.year)) : null,
      description: clean(b.description, 1500),
      coverFile: null,
      episodes: [],
      createdAt: Date.now()
    };
    if (b.coverFile) {
      if (!checkFile(b.coverFile, IMAGE_TYPES)) return sendJson(res, 400, { error: 'bad_request', message: 'Cover file not found.' });
      item.coverFile = b.coverFile;
    }
    if (b.videoFile) {
      if (!checkFile(b.videoFile, VIDEO_TYPES)) return sendJson(res, 400, { error: 'bad_request', message: 'Video file not found.' });
      item.episodes.push({
        n: 1,
        title: clean(b.videoTitle, 120) || 'Episode 1',
        file: b.videoFile,
        size: fs.statSync(path.join(MEDIA_DIR, b.videoFile)).size
      });
    }
    library.push(item);
    saveLibrary();
    return sendJson(res, 201, item);
  }

  const epMatch = /^\/api\/anime\/([a-f0-9]{24})\/episodes$/.exec(p);
  if (m === 'POST' && epMatch) {
    if (!requireAdmin(req, res)) return;
    const item = library.find((a) => a.id === epMatch[1]);
    if (!item) return notFound(res);
    const b = await readJson(req);
    if (!checkFile(b.file, VIDEO_TYPES)) return sendJson(res, 400, { error: 'bad_request', message: 'Video file not found.' });
    const n = (item.episodes || []).reduce((mx, e) => Math.max(mx, e.n), 0) + 1;
    item.episodes.push({
      n,
      title: clean(b.title, 120) || 'Episode ' + n,
      file: b.file,
      size: fs.statSync(path.join(MEDIA_DIR, b.file)).size
    });
    saveLibrary();
    return sendJson(res, 201, item);
  }

  const delMatch = /^\/api\/anime\/([a-f0-9]{24})$/.exec(p);
  if (m === 'DELETE' && delMatch) {
    if (!requireAdmin(req, res)) return;
    const i = library.findIndex((a) => a.id === delMatch[1]);
    if (i < 0) return notFound(res);
    const [item] = library.splice(i, 1);
    saveLibrary();
    removeFile(item.coverFile);
    (item.episodes || []).forEach((e) => removeFile(e.file));
    return sendJson(res, 200, { deleted: true });
  }

  notFound(res);
}

const server = http.createServer((req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  route(req, res).catch((err) => {
    if (err && err.status) {
      if (!res.headersSent) sendJson(res, err.status, { error: err.status === 413 ? 'too_large' : 'bad_request' }, { connection: 'close' });
      return;
    }
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'server_error' });
    else res.destroy();
  });
});
/* Multi-gigabyte uploads take a long time: switch off Node's default request timeouts. */
server.requestTimeout = 0;
server.timeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  Tsuki Anime is running');
  console.log('  On this computer:  http://localhost:' + PORT);
  Object.values(os.networkInterfaces()).flat().forEach((i) => {
    if (i && i.family === 'IPv4' && !i.internal) console.log('  On your network:   http://' + i.address + ':' + PORT);
  });
  console.log('  Files are stored in: ' + DATA_DIR);
  console.log('  Largest upload allowed: ' + MAX_UPLOAD_GB + ' GB');
  if (ADMIN_PASSWORD === 'changeme') {
    console.log('');
    console.log('  WARNING: the admin password is still "changeme".');
    console.log('  Set your own before sharing the site, for example:');
    console.log('    Windows:  set ADMIN_PASSWORD=my-secret-password');
    console.log('    Mac/Linux: export ADMIN_PASSWORD=my-secret-password');
  }
  console.log('');
});
