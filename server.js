// Servidor do MonDex: contas, análise de fotos (IA), limite diário e histórico.
// Uso: npm start  (IA real)  |  npm run mock  (sem IA, para testar)
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { readFileSync, existsSync, mkdirSync, writeFileSync, unlinkSync, createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { openDb } from './lib/db.js';
import * as auth from './lib/auth.js';
import * as limits from './lib/limits.js';
import { identify, identifierMode, IdentifyError } from './lib/identify.js';
import { resolveCreature, getCreature, MAX_DEX, MEDIA_ORIGIN } from './lib/catalog.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const PHOTOS = path.join(DATA, 'photos');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PHOTO = 8 * 1024 * 1024;
const ALLOW_SIGNUP = process.env.ALLOW_SIGNUP !== '0';

mkdirSync(PHOTOS, { recursive: true });
const db = openDb(DATA);

// ---------------- utilidades HTTP ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

const SECURITY_HEADERS = {
  'Content-Security-Policy': `default-src 'self'; img-src 'self' blob: data: ${MEDIA_ORIGIN}; ` +
    `media-src 'self' ${MEDIA_ORIGIN}; connect-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; ` +
    "object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
};

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store',
    ...(isJson ? { 'Content-Type': 'application/json; charset=utf-8' } : {}), ...headers });
  res.end(isJson ? JSON.stringify(body) : body);
}
const fail = (res, status, message, extra = {}) => send(res, status, { error: message, ...extra });

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Arquivo grande demais'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req, 64 * 1024);
  try { return JSON.parse(buf.toString('utf8') || '{}'); } catch { throw Object.assign(new Error('JSON inválido'), { status: 400 }); }
}

function getCookie(req, name) {
  const m = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
const isSecure = (req) => !!req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === '1';
const sessionCookie = (req, token, maxAge) =>
  `${auth.COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isSecure(req) ? '; Secure' : ''}`;
// Proteção CSRF: chamadas que alteram dados precisam vir do próprio site.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return req.headers['x-requested-with'] === 'mondex';
  try { return new URL(origin).host === (req.headers['x-forwarded-host'] || req.headers.host); } catch { return false; }
}
const clientIp = (req) => req.socket.remoteAddress || '?';

function serveStatic(req, res, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath); } catch { return fail(res, 400, 'URL inválida'); }
  if (rel === '/' || !path.extname(rel)) rel = '/index.html'; // app de página única
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep) || !existsSync(file) || !statSync(file).isFile()) return fail(res, 404, 'Não encontrado');
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': rel === '/sw.js' || rel === '/index.html' ? 'no-cache' : 'public, max-age=300' });
  createReadStream(file).pipe(res);
}

// ---------------- capturas ----------------
const photoPath = (userId, file) => path.join(PHOTOS, String(userId), file);

function captureView(row) {
  return { id: row.id, created_at: row.created_at, photo_url: `/api/captures/${row.id}/photo`, ...JSON.parse(row.result_json) };
}
const quota = (userId) => { const u = limits.usage(db, userId); return { used: u.used, limit: u.limit, remaining: u.remaining }; };

async function handleScan(req, res, user) {
  const jpeg = await readBody(req, MAX_PHOTO);
  if (jpeg.length < 100 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) return fail(res, 415, 'Envie uma foto JPEG.');

  const blocked = limits.reserveScan(db, user.id);
  if (blocked) return fail(res, 429, blocked, { quota: quota(user.id), limit_reached: true });

  let result;
  try {
    result = await identify(jpeg);
  } catch (err) {
    if (!err.charged) limits.releaseScan(db, user.id); // a IA nem processou: não gasta a cota
    throw err;
  }
  let creature = null;
  if (result.match_kind !== 'nenhum') {
    try { creature = await resolveCreature(db, result.dex_number, result.species_name); }
    catch (err) { console.warn('Catálogo:', err.message); }
  }
  const id = randomUUID();
  const file = `${id}.jpg`;
  mkdirSync(path.join(PHOTOS, String(user.id)), { recursive: true });
  writeFileSync(photoPath(user.id, file), jpeg);

  const stored = {
    match_kind: creature ? result.match_kind : 'nenhum',
    confidence: result.confidence,
    what_i_see: result.what_i_see,
    dex_entry: result.dex_entry,
    ai_guess: { dex_number: result.dex_number, name: result.species_name, model: result.model },
    creature,
  };
  db.prepare(`INSERT INTO captures (id, user_id, created_at, photo_file, dex_number, match_kind, confidence, result_json)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, user.id, Date.now(), file, creature?.id ?? null, stored.match_kind, stored.confidence, JSON.stringify(stored));
  const row = db.prepare('SELECT * FROM captures WHERE id = ?').get(id);
  return send(res, 201, { capture: captureView(row), quota: quota(user.id) });
}

// ---------------- rotas ----------------
async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const method = req.method;

  if (!p.startsWith('/api/')) {
    if (method !== 'GET' && method !== 'HEAD') return fail(res, 405, 'Método não permitido');
    return serveStatic(req, res, p);
  }
  if (method !== 'GET' && !sameOrigin(req)) return fail(res, 403, 'Origem não permitida');

  const token = getCookie(req, auth.COOKIE);
  const user = auth.userFromToken(db, token);

  if (p === '/api/config' && method === 'GET')
    return send(res, 200, { identifier: identifierMode(), allow_signup: ALLOW_SIGNUP });

  if (p === '/api/register' && method === 'POST') {
    if (!ALLOW_SIGNUP) return fail(res, 403, 'Cadastro desativado neste servidor.');
    const { username, password, display_name } = await readJson(req);
    const problem = auth.validateCredentials(username, password);
    if (problem) return fail(res, 400, problem);
    const name = String(display_name || username).trim().slice(0, 40) || username;
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) return fail(res, 409, 'Esse nome de usuário já existe.');
    const { lastInsertRowid } = db.prepare('INSERT INTO users (username, display_name, pass_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(username, name, auth.hashPassword(password), Date.now());
    const s = auth.createSession(db, Number(lastInsertRowid));
    return send(res, 201, { user: { username, display_name: name } }, { 'Set-Cookie': sessionCookie(req, s.token, s.maxAge) });
  }

  if (p === '/api/login' && method === 'POST') {
    const { username, password } = await readJson(req);
    const key = `${clientIp(req)}|${String(username).toLowerCase()}`;
    if (!auth.loginAllowed(key)) return fail(res, 429, 'Muitas tentativas. Espere 15 minutos.');
    const row = typeof username === 'string' && db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!row || typeof password !== 'string' || !auth.verifyPassword(password, row.pass_hash)) {
      auth.loginFailed(key);
      return fail(res, 401, 'Usuário ou senha incorretos.');
    }
    auth.loginOk(key);
    const s = auth.createSession(db, row.id);
    return send(res, 200, { user: { username: row.username, display_name: row.display_name } },
      { 'Set-Cookie': sessionCookie(req, s.token, s.maxAge) });
  }

  if (p === '/api/logout' && method === 'POST') {
    auth.destroySession(db, token);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  // --- daqui para baixo, só logado ---
  if (!user) return fail(res, 401, 'Faça login.');

  if (p === '/api/me' && method === 'GET') {
    const { n } = db.prepare('SELECT COUNT(DISTINCT dex_number) AS n FROM captures WHERE user_id = ? AND dex_number IS NOT NULL').get(user.id);
    return send(res, 200, { user: { username: user.username, display_name: user.display_name }, seen: n, total: MAX_DEX, quota: quota(user.id) });
  }

  if (p === '/api/scan' && method === 'POST') return handleScan(req, res, user);

  if (p === '/api/captures' && method === 'GET') {
    const rows = db.prepare('SELECT * FROM captures WHERE user_id = ? ORDER BY created_at DESC LIMIT 200').all(user.id);
    return send(res, 200, { captures: rows.map(captureView) });
  }

  let m = p.match(/^\/api\/captures\/([0-9a-f-]{36})(\/photo)?$/);
  if (m) {
    const row = db.prepare('SELECT * FROM captures WHERE id = ? AND user_id = ?').get(m[1], user.id);
    if (!row) return fail(res, 404, 'Captura não encontrada');
    if (m[2] && method === 'GET') {
      const f = photoPath(user.id, row.photo_file);
      if (!existsSync(f)) return fail(res, 404, 'Foto não encontrada');
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
      return createReadStream(f).pipe(res);
    }
    if (!m[2] && method === 'GET') return send(res, 200, { capture: captureView(row) });
    if (!m[2] && method === 'DELETE') {
      db.prepare('DELETE FROM captures WHERE id = ?').run(row.id);
      try { unlinkSync(photoPath(user.id, row.photo_file)); } catch { /* já não existia */ }
      return send(res, 200, { ok: true });
    }
  }

  m = p.match(/^\/api\/creature\/(\d{1,4})$/);
  if (m && method === 'GET') {
    const n = Number(m[1]);
    if (n < 1 || n > MAX_DEX) return fail(res, 404, 'Número fora da Dex');
    return send(res, 200, { creature: await getCreature(db, n) });
  }

  return fail(res, 404, 'Rota não encontrada');
}

async function handler(req, res) {
  try {
    await route(req, res);
  } catch (err) {
    const known = err instanceof IdentifyError || (err.status && err.status < 500);
    const status = err.status || 500;
    if (!known) console.error(err);
    if (!res.headersSent) fail(res, status, known ? err.message : 'Erro interno');
  }
}

// HTTPS opcional (o navegador do celular só libera a câmera ao vivo em https ou localhost)
const tls = process.env.TLS_KEY && process.env.TLS_CERT
  ? { key: readFileSync(process.env.TLS_KEY), cert: readFileSync(process.env.TLS_CERT) } : null;
const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
server.requestTimeout = 120_000;
server.listen(PORT, HOST, () => {
  const scheme = tls ? 'https' : 'http';
  const lan = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
  console.log(`MonDex em ${scheme}://localhost:${PORT}  (identificador: ${identifierMode()}, limite: ${limits.PER_USER || '∞'} fotos/dia por usuário)`);
  for (const ip of lan) console.log(`  na rede de casa: ${scheme}://${ip}:${PORT}`);
});
