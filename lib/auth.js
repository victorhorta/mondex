// Contas e sessões: senha com scrypt + sal; token de sessão aleatório (só o hash dele fica no banco).
import { scrypt as scryptCb, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const SESSION_DAYS = 30;
export const COOKIE = 'mdx_session';
export const SESSION_MAX_AGE = SESSION_DAYS * 86400;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [alg, saltB64, hashB64] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const got = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length);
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

export async function createSession(sql, userId) {
  const token = randomBytes(32).toString('base64url');
  await sql`INSERT INTO mondex.sessions (token_hash, user_id, expires_at)
            VALUES (${sha256(token)}, ${userId}, now() + ${SESSION_DAYS + ' days'}::interval)`;
  await sql`DELETE FROM mondex.sessions WHERE expires_at < now()`;
  return token;
}

export async function userFromToken(sql, token) {
  if (!token) return null;
  const [u] = await sql`SELECT u.id, u.username, u.display_name FROM mondex.sessions s JOIN mondex.users u ON u.id = s.user_id
                        WHERE s.token_hash = ${sha256(token)} AND s.expires_at > now()`;
  return u ? { ...u, id: Number(u.id) } : null;
}

export async function destroySession(sql, token) {
  if (token) await sql`DELETE FROM mondex.sessions WHERE token_hash = ${sha256(token)}`;
}

// Limite de tentativas erradas por IP+usuário: 10 em 15 minutos (guardado no banco: funciona em várias instâncias).
export async function loginAllowed(sql, key) {
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM mondex.login_failures WHERE key = ${key} AND at > now() - interval '15 minutes'`;
  return n < 10;
}
export async function loginFailed(sql, key) {
  await sql`INSERT INTO mondex.login_failures (key) VALUES (${key})`;
  await sql`DELETE FROM mondex.login_failures WHERE at < now() - interval '1 day'`;
}
export async function loginOk(sql, key) {
  await sql`DELETE FROM mondex.login_failures WHERE key = ${key}`;
}
