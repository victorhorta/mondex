// Contas e sessões: senha com scrypt + sal; token de sessão aleatório (só o hash dele fica no banco).
import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';

const SESSION_DAYS = 30;
export const COOKIE = 'mdx_session';

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  const [alg, saltB64, hashB64] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const got = scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length);
  return timingSafeEqual(expected, got);
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function validateCredentials(username, password) {
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_.-]{3,24}$/.test(username))
    return 'Nome de usuário: 3 a 24 caracteres (letras, números, ponto, hífen ou _).';
  if (typeof password !== 'string' || password.length < 6 || password.length > 200)
    return 'A senha precisa ter pelo menos 6 caracteres.';
  return null;
}

export function createSession(db, userId) {
  const token = randomBytes(32).toString('base64url');
  const expires = Date.now() + SESSION_DAYS * 864e5;
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, expires);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  return { token, maxAge: SESSION_DAYS * 86400 };
}

export function userFromToken(db, token) {
  if (!token) return null;
  return db.prepare(`SELECT u.id, u.username, u.display_name FROM sessions s JOIN users u ON u.id = s.user_id
                     WHERE s.token_hash = ? AND s.expires_at > ?`).get(sha256(token), Date.now()) ?? null;
}

export function destroySession(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

// Limite simples de tentativas de login erradas por IP+usuário (em memória, janela de 15 min).
const attempts = new Map();
const WINDOW = 15 * 60e3, MAX_FAILS = 10;
function recent(key) {
  const now = Date.now();
  const list = (attempts.get(key) || []).filter((t) => now - t < WINDOW);
  attempts.set(key, list);
  return list;
}
export const loginAllowed = (key) => recent(key).length < MAX_FAILS;
export const loginFailed = (key) => recent(key).push(Date.now());
export const loginOk = (key) => attempts.delete(key);
