#!/usr/bin/env node
'use strict';

/**
 * 好奇迷云盘 · 服务端
 * ------------------------------------------------------------
 * 零依赖（只用 Node.js 原生模块），提供：
 *   - 静态页面（public/）
 *   - 真实文件上传 / 下载 / 在线预览（磁盘存储，支持 Range 断点与视频拖动）
 *   - 管理员登录（HttpOnly Cookie 会话）
 *   - 取件码服务端校验，校验通过才下发一次性下载令牌
 *   - 元数据（文件夹 / 文件 / 回收站 / 快捷访问）持久化到 data/db.json
 *
 * 启动：node server.js          默认 http://haoqimi.com:3000
 * 环境变量：PORT / HOST / ADMIN_PASSWORD / MAX_UPLOAD_MB / DATA_DIR
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const FILES_DIR = path.join(DATA_DIR, 'files');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SEED_DIR = path.join(ROOT, 'seed');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const MAX_UPLOAD = Math.max(1, Number(process.env.MAX_UPLOAD_MB || 2048)) * 1024 * 1024;
const MAX_JSON = 8 * 1024 * 1024;
const STORAGE_CAP = Math.max(1, Number(process.env.STORAGE_CAP_GB || 5)) * 1024 * 1024 * 1024;
const SESSION_TTL = 12 * 60 * 60 * 1000;     // 管理员会话 12 小时
const TOKEN_TTL = 30 * 60 * 1000;            // 取件码下载令牌 30 分钟
const COOKIE_NAME = 'aisou_sid';
const ROOT_ID = 'root';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.torrent': 'application/x-bittorrent'
};

const FILE_TYPE_KEYS = ['zip', 'pdf', 'image', 'video', 'audio', 'doc', 'torrent', 'other'];

/* ------------------------------------------------------------
   基础工具
   ------------------------------------------------------------ */
function log(...args) {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(`[${t}]`, ...args);
}

function ensureDirs() {
  fs.mkdirSync(FILES_DIR, { recursive: true });
}

function json(res, code, body, headers = {}) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(buf);
}

function fail(res, code, message) {
  json(res, code, { ok: false, error: message });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload_too_large'), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, MAX_JSON);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw Object.assign(new Error('invalid_json'), { code: 400 });
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

function token(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

function nowStr(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function isValidId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

function extOf(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('.');
  return i > 0 ? s.slice(i + 1).toLowerCase() : '';
}

function typeOf(name) {
  const ext = extOf(name);
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2'].includes(ext)) return 'zip';
  if (ext === 'pdf') return 'pdf';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic'].includes(ext)) return 'image';
  if (['mp4', 'mov', 'mkv', 'webm', 'avi', 'flv', 'm4v'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a'].includes(ext)) return 'audio';
  if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv', 'rtf'].includes(ext)) return 'doc';
  if (ext === 'torrent') return 'torrent';
  return 'other';
}

function guessMime(name) {
  const ext = '.' + extOf(name);
  return MIME[ext] || 'application/octet-stream';
}

/* ------------------------------------------------------------
   数据持久化（db.json）
   ------------------------------------------------------------ */
let db = { folders: [], files: [], trash: [], quick: [], seededAt: null };

function writeDB() {
  const tmp = `${DB_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

function defaultState() {
  return {
    folders: [
      { id: 'd-tutorial', name: '教程', parentId: null, updatedAt: nowStr() },
      { id: 'd-design', name: '设计素材', parentId: null, updatedAt: nowStr() },
      { id: 'd-archive', name: '项目归档', parentId: null, updatedAt: nowStr() }
    ],
    files: [],
    trash: [],
    quick: ['d-tutorial', 'd-archive']
  };
}

function seedIfPossible() {
  const seedDb = path.join(SEED_DIR, 'db.json');
  const seedFiles = path.join(SEED_DIR, 'files');
  if (fs.existsSync(seedDb) && fs.existsSync(seedFiles)) {
    const raw = JSON.parse(fs.readFileSync(seedDb, 'utf8'));
    db = {
      folders: Array.isArray(raw.folders) ? raw.folders : [],
      files: Array.isArray(raw.files) ? raw.files : [],
      trash: [],
      quick: Array.isArray(raw.quick) ? raw.quick : [],
      seededAt: nowStr()
    };
    fs.mkdirSync(FILES_DIR, { recursive: true });
    let copied = 0;
    for (const f of db.files) {
      const src = path.join(seedFiles, f.id);
      const dst = path.join(FILES_DIR, f.id);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
        copied++;
      }
    }
    writeDB();
    log(`已从 seed/ 初始化演示数据：${db.folders.length} 个文件夹、${db.files.length} 个文件（复制 ${copied} 个实体）`);
    return;
  }
  db = { ...defaultState(), seededAt: nowStr() };
  writeDB();
}

function loadDB() {
  ensureDirs();
  if (fs.existsSync(DB_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      db = {
        folders: Array.isArray(raw.folders) ? raw.folders : [],
        files: Array.isArray(raw.files) ? raw.files : [],
        trash: Array.isArray(raw.trash) ? raw.trash : [],
        quick: Array.isArray(raw.quick) ? raw.quick : [],
        seededAt: raw.seededAt || null
      };
      return;
    } catch (e) {
      log('db.json 解析失败，尝试从备份恢复：', e.message);
      const bak = `${DB_FILE}.bak`;
      if (fs.existsSync(bak)) {
        db = JSON.parse(fs.readFileSync(bak, 'utf8'));
        return;
      }
      log('备份不可用，重新初始化数据');
    }
  }
  seedIfPossible();
}

function backupDB() {
  try {
    if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, `${DB_FILE}.bak`);
  } catch (e) { /* 忽略备份失败 */ }
}

/* ------------------------------------------------------------
   元数据校验
   ------------------------------------------------------------ */
function cleanName(value, fallback) {
  let name = String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name) return fallback || null;
  if (name.length > 160) name = name.slice(0, 160);
  return name;
}

function cleanTime(value) {
  const s = String(value || '');
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? s : nowStr();
}

function sanitizeState(input) {
  if (!input || typeof input !== 'object') throw Object.assign(new Error('bad_state'), { code: 400 });
  const foldersIn = Array.isArray(input.folders) ? input.folders : null;
  const filesIn = Array.isArray(input.files) ? input.files : null;
  if (!foldersIn || !filesIn) throw Object.assign(new Error('bad_state'), { code: 400 });
  if (foldersIn.length > 5000 || filesIn.length > 50000) throw Object.assign(new Error('too_many_items'), { code: 400 });

  const folders = [];
  const folderIds = new Set();
  for (const f of foldersIn) {
    if (!f || !isValidId(f.id) || folderIds.has(f.id)) continue;
    const name = cleanName(f.name, '未命名文件夹');
    folderIds.add(f.id);
    folders.push({
      id: f.id,
      name,
      parentId: f.parentId && folderIds.has(f.parentId) ? f.parentId : (f.parentId && isValidId(f.parentId) ? f.parentId : null),
      updatedAt: cleanTime(f.updatedAt)
    });
  }
  // 二次修正：父级不存在则挂到根
  for (const f of folders) {
    if (f.parentId && !folderIds.has(f.parentId)) f.parentId = null;
  }

  const seen = new Set();
  const clean = (raw) => {
    if (!raw || !isValidId(raw.id) || seen.has(raw.id)) return null;
    seen.add(raw.id);
    const name = cleanName(raw.name, '未命名文件');
    const code = /^\d{5}$/.test(String(raw.code)) ? String(raw.code) : null;
    const size = Number.isFinite(Number(raw.size)) && Number(raw.size) >= 0 ? Math.round(Number(raw.size)) : 0;
    const type = FILE_TYPE_KEYS.includes(raw.type) ? raw.type : typeOf(name);
    const item = {
      id: raw.id,
      name,
      parentId: raw.parentId && folderIds.has(raw.parentId) ? raw.parentId : null,
      size,
      type,
      code: code || String(Math.floor(10000 + Math.random() * 89999)),
      updatedAt: cleanTime(raw.updatedAt),
      downloads: Number.isFinite(Number(raw.downloads)) ? Math.max(0, Math.round(Number(raw.downloads))) : 0
    };
    if (raw.hidden) item.hidden = true;
    if (raw.deletedAt) item.deletedAt = cleanTime(raw.deletedAt);
    return item;
  };

  const files = filesIn.map(clean).filter(Boolean);
  const trash = (Array.isArray(input.trash) ? input.trash : []).map(clean).filter(Boolean);
  // 同一 id 不应同时存在于文件列表与回收站
  const trashIds = new Set(trash.map(f => f.id));
  const activeFiles = files.filter(f => !trashIds.has(f.id));
  // 取件码唯一，重复的重新分配
  const usedCodes = new Set();
  const uniqueCode = (code) => {
    let c = code;
    while (usedCodes.has(c)) c = String(Math.floor(10000 + Math.random() * 89999));
    usedCodes.add(c);
    return c;
  };
  for (const f of [...activeFiles, ...trash]) f.code = uniqueCode(f.code);
  const quick = (Array.isArray(input.quick) ? input.quick : []).filter(id => folderIds.has(id)).slice(0, 50);

  return { folders, files: activeFiles, trash, quick };
}

function publicState(admin) {
  if (admin) return { folders: db.folders, files: db.files, trash: db.trash, quick: db.quick };
  return {
    folders: db.folders,
    files: db.files.filter(f => !f.hidden).map(f => {
      const { code, ...rest } = f;
      return rest;
    }),
    trash: [],
    quick: db.quick
  };
}

function findFile(id) {
  return db.files.find(f => f.id === id) || db.trash.find(f => f.id === id) || null;
}

function blobPath(id) {
  return path.join(FILES_DIR, id);
}

function blobExists(id) {
  try { return fs.statSync(blobPath(id)).isFile(); } catch (e) { return false; }
}

/* ------------------------------------------------------------
   会话 & 取件令牌
   ------------------------------------------------------------ */
const sessions = new Map();      // sid -> expireAt
const tokens = new Map();        // token -> { fileId, expireAt }
const attempts = new Map();      // ip|id -> { count, firstAt }

function createSession() {
  const sid = token(24);
  sessions.set(sid, Date.now() + SESSION_TTL);
  return sid;
}

function isAdmin(req) {
  const sid = parseCookies(req)[COOKIE_NAME];
  if (!sid) return false;
  const exp = sessions.get(sid);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(sid); return false; }
  return true;
}

function sessionCookie(sid, maxAgeSec) {
  return `${COOKIE_NAME}=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

function issueToken(fileId) {
  const t = token(20);
  tokens.set(t, { fileId, expireAt: Date.now() + TOKEN_TTL });
  return t;
}

function tokenValid(t, fileId) {
  if (!t) return false;
  const rec = tokens.get(t);
  if (!rec) return false;
  if (rec.expireAt < Date.now()) { tokens.delete(t); return false; }
  return rec.fileId === fileId;
}

function sweep() {
  const now = Date.now();
  for (const [k, v] of sessions) if (v < now) sessions.delete(k);
  for (const [k, v] of tokens) if (v.expireAt < now) tokens.delete(k);
  for (const [k, v] of attempts) if (now - v.firstAt > 10 * 60 * 1000) attempts.delete(k);
}
setInterval(sweep, 60 * 1000).unref();

/* ------------------------------------------------------------
   静态文件
   ------------------------------------------------------------ */
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!target.startsWith(PUBLIC_DIR)) return fail(res, 403, 'forbidden');
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(target).toLowerCase();
    const etag = `W/"${st.size}-${Math.round(st.mtimeMs)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      'ETag': etag,
      'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(target).pipe(res);
  });
}

/* ------------------------------------------------------------
   文件下发（支持 Range）
   ------------------------------------------------------------ */
function serveFile(req, res, file, url) {
  const p = blobPath(file.id);
  let st;
  try { st = fs.statSync(p); } catch (e) { return fail(res, 404, '文件实体不存在'); }
  if (!st.isFile()) return fail(res, 404, '文件实体不存在');

  const inline = url.searchParams.get('inline') === '1';
  const risky = ['.html', '.htm', '.xhtml', '.svg', '.xml', '.xsl', '.js', '.mjs', '.css'];
  const isRisky = risky.includes('.' + extOf(file.name));
  const mime = isRisky ? 'text/plain; charset=utf-8' : guessMime(file.name);
  const encoded = encodeURIComponent(file.name);
  const asciiFallback = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const disposition = `${inline && !isRisky ? 'inline' : 'attachment'}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;

  const headers = {
    'Content-Type': mime,
    'Content-Disposition': disposition,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  };

  const range = req.headers.range;
  if (range && /^bytes=\d*-\d*$/.test(range)) {
    const [startStr, endStr] = range.replace('bytes=', '').split('-');
    let start = startStr === '' ? null : Number(startStr);
    let end = endStr === '' ? null : Number(endStr);
    if (start === null && end !== null) { start = Math.max(0, st.size - end); end = st.size - 1; }
    if (start === null) start = 0;
    if (end === null || end >= st.size) end = st.size - 1;
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${st.size}`,
      'Content-Length': end - start + 1
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(p, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(p).pipe(res);
}

/* ------------------------------------------------------------
   上传：二进制流直写磁盘
   ------------------------------------------------------------ */
async function handleUpload(req, res, url) {
  if (!isAdmin(req)) return fail(res, 401, '需要管理员登录');
  const id = url.searchParams.get('id') || '';
  const name = cleanName(url.searchParams.get('name'), '');
  if (!isValidId(id)) return fail(res, 400, '缺少合法的文件 ID');
  if (!name) return fail(res, 400, '缺少文件名');

  const declared = Number(req.headers['content-length'] || 0);
  if (!declared) return fail(res, 411, '缺少 Content-Length');
  if (declared > MAX_UPLOAD) return fail(res, 413, `文件超过上限（${Math.round(MAX_UPLOAD / 1048576)} MB）`);

  const tmp = path.join(FILES_DIR, `.upload-${id}-${process.pid}.part`);
  const out = fs.createWriteStream(tmp);
  const hash = crypto.createHash('sha256');
  let size = 0;

  try {
    await new Promise((resolve, reject) => {
      req.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_UPLOAD) { reject(new Error('too_large')); req.destroy(); return; }
        hash.update(chunk);
      });
      req.on('error', reject);
      out.on('error', reject);
      out.on('finish', resolve);
      req.pipe(out);
    });
  } catch (e) {
    try { out.destroy(); fs.unlinkSync(tmp); } catch (_) {}
    return fail(res, 500, '上传中断，请重试');
  }

  if (size !== declared) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    return fail(res, 400, '上传数据不完整，请重试');
  }

  try {
    fs.renameSync(tmp, blobPath(id));
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    return fail(res, 500, '保存文件失败');
  }

  json(res, 200, { ok: true, id, name, size, sha256: hash.digest('hex') });
}

/* ------------------------------------------------------------
   路由
   ------------------------------------------------------------ */
async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  if (pathname === '/api/health' && method === 'GET') {
    return json(res, 200, {
      ok: true,
      name: 'aisou-cloud',
      version: '2.0.0',
      realFiles: true,
      maxUploadMb: Math.round(MAX_UPLOAD / 1048576),
      defaultPassword: ADMIN_PASSWORD === 'admin123',
      admin: isAdmin(req)
    });
  }

  if (pathname === '/api/state' && method === 'GET') {
    const admin = isAdmin(req);
    let used = 0;
    for (const f of [...db.files, ...db.trash]) used += Number(f.size) || 0;
    return json(res, 200, { ok: true, admin, state: publicState(admin), used, cap: STORAGE_CAP });
  }

  if (pathname === '/api/state' && method === 'POST') {
    if (!isAdmin(req)) return fail(res, 401, '需要管理员登录');
    const body = await readJson(req);
    const next = sanitizeState(body);
    backupDB();
    db = { ...db, ...next, seededAt: db.seededAt };
    writeDB();
    return json(res, 200, { ok: true, savedAt: nowStr() });
  }

  if (pathname === '/api/login' && method === 'POST') {
    const body = await readJson(req);
    const pwd = String(body.password || '');
    if (pwd !== ADMIN_PASSWORD) {
      return json(res, 401, { ok: false, error: '管理密码不正确，请重试' });
    }
    const sid = createSession();
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(sid, Math.floor(SESSION_TTL / 1000)) });
  }

  if (pathname === '/api/logout' && method === 'POST') {
    const sid = parseCookies(req)[COOKIE_NAME];
    if (sid) sessions.delete(sid);
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }

  if (pathname === '/api/upload' && method === 'POST') {
    return handleUpload(req, res, url);
  }

  if (pathname === '/api/verify' && method === 'POST') {
    const body = await readJson(req);
    const id = String(body.id || '');
    const code = String(body.code || '');
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'local';
    const key = `${ip}|${id}`;
    const now = Date.now();
    const rec = attempts.get(key) || { count: 0, firstAt: now };
    if (now - rec.firstAt > 10 * 60 * 1000) { rec.count = 0; rec.firstAt = now; }
    if (rec.count >= 8) {
      const wait = Math.ceil((10 * 60 * 1000 - (now - rec.firstAt)) / 60000);
      return json(res, 429, { ok: false, error: `尝试次数过多，请 ${wait} 分钟后再试` });
    }
    const file = db.files.find(f => f.id === id);
    if (!file || !/^\d{5}$/.test(code) || code !== file.code) {
      rec.count += 1;
      attempts.set(key, rec);
      return json(res, 200, { ok: false, error: '取件码不正确，请核对后重试' });
    }
    attempts.delete(key);
    const t = issueToken(file.id);
    file.downloads = (Number(file.downloads) || 0) + 0;
    return json(res, 200, {
      ok: true,
      token: t,
      expiresIn: Math.floor(TOKEN_TTL / 1000),
      file: { id: file.id, name: file.name, size: file.size, type: file.type, updatedAt: file.updatedAt }
    });
  }

  if (pathname === '/api/purge' && method === 'POST') {
    if (!isAdmin(req)) return fail(res, 401, '需要管理员登录');
    const body = await readJson(req);
    const ids = (Array.isArray(body.ids) ? body.ids : []).filter(isValidId);
    let removed = 0;
    for (const id of ids) {
      if (findFile(id)) continue;          // 元数据里仍存在，说明只是移到回收站，保留实体
      try { fs.unlinkSync(blobPath(id)); removed++; } catch (e) {}
    }
    return json(res, 200, { ok: true, removed });
  }

  if (pathname.startsWith('/api/file/')) {
    const id = decodeURIComponent(pathname.slice('/api/file/'.length));
    if (!isValidId(id)) return fail(res, 400, 'bad_id');
    if (method !== 'GET' && method !== 'HEAD') return fail(res, 405, 'method_not_allowed');
    const file = findFile(id);
    if (!file) return fail(res, 404, '文件不存在或已被删除');
    if (file.hidden && !isAdmin(req)) {
      // 隐藏文件即使有令牌也不对外，只允许管理员
      return fail(res, 403, '无权访问该文件');
    }
    const t = url.searchParams.get('t') || '';
    if (!isAdmin(req) && !tokenValid(t, id)) return fail(res, 403, '需要先通过取件码验证');
    return serveFile(req, res, file, url);
  }

  return fail(res, 404, 'not_found');
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (e) {
    return fail(res, 400, 'bad_request');
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Allow': 'GET,POST,HEAD,OPTIONS' });
    res.end();
    return;
  }

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, url.pathname);
      return;
    }
    fail(res, 405, 'method_not_allowed');
  } catch (e) {
    const code = e && e.code ? Number(e.code) || 500 : 500;
    if (code === 413) return fail(res, 413, '请求内容过大');
    if (code === 400) return fail(res, 400, '请求格式不正确');
    log('请求处理失败：', e && e.stack ? e.stack : e);
    if (!res.headersSent) fail(res, 500, '服务器内部错误');
    else res.end();
  }
});

server.requestTimeout = 0;      // 允许大文件长时间上传
server.headersTimeout = 60 * 1000;
server.keepAliveTimeout = 65 * 1000;

loadDB();
ensureDirs();

server.listen(PORT, HOST, () => {
  const ifaces = require('os').networkInterfaces();
  const lan = [];
  Object.values(ifaces).forEach(list => (list || []).forEach(ni => {
    if (ni.family === 'IPv4' && !ni.internal) lan.push(ni.address);
  }));
  log(`好奇迷云盘已启动：http://localhost:${PORT}`);
  if (lan.length) log(`局域网访问：http://${lan[0]}:${PORT}`);
  log(`数据目录：${DATA_DIR}（文件实体 ${FILES_DIR}）`);
  log(`管理密码：${ADMIN_PASSWORD === 'admin123' ? 'admin123（默认，可用 ADMIN_PASSWORD 环境变量修改）' : '已通过环境变量设置'}`);
});

process.on('SIGINT', () => { try { writeDB(); } catch (e) {} process.exit(0); });
process.on('SIGTERM', () => { try { writeDB(); } catch (e) {} process.exit(0); });
