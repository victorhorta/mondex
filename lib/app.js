// API do MonDex no formato Web (Request -> Response): roda igual na Vercel e no servidor local.
import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import * as auth from './auth.js';
import * as limits from './limits.js';
import { identify, identifierMode, IdentifyError } from './identify.js';
import { resolveCreature, getCreature, MAX_DEX, MEDIA_ORIGIN } from './catalog.js';

const MAX_PHOTO = 4 * 1024 * 1024; // a Vercel aceita até ~4,5 MB por requisição; o app manda ~150 KB
const ALLOW_SIGNUP = () => process.env.ALLOW_SIGNUP !== '0';

export const SECURITY_HEADERS = {
  'Content-Security-Policy': `default-src 'self'; img-src 'self' blob: data: ${MEDIA_ORIGIN}; ` +
    `media-src 'self' ${MEDIA_ORIGIN}; connect-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; ` +
    "object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
};

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
});
const fail = (status, message, extra = {}) => json(status, { error: message, ...extra });

function getCookie(req, name) {
  const m = (req.headers.get('cookie') || '').split(/;\s*/).find((c) => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
function isSecure(req) {
  return new URL(req.url).protocol === 'https:' || req.headers.get('x-forwarded-proto') === 'https' || process.env.COOKIE_SECURE === '1';
}
const sessionCookie = (req, token, maxAge) =>
  `${auth.COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isSecure(req) ? '; Secure' : ''}`;

// Proteção CSRF: chamadas que alteram dados precisam vir do próprio site.
function sameOrigin(req) {
  const origin = req.headers.get('origin');
  if (!origin) return req.headers.get('x-requested-with') === 'mondex';
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  try { return new URL(origin).host === host; } catch { return false; }
}
const clientIp = (req) => (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || req.headers.get('x-real-ip') || '?';

async function readJson(req) {
  const text = await req.text();
  if (text.length > 64 * 1024) throw new HttpError(413, 'Requisição grande demais');
  try { return JSON.parse(text || '{}'); } catch { throw new HttpError(400, 'JSON inválido'); }
}

const captureView = (row) => ({
  id: row.id, created_at: new Date(row.created_at).getTime(), photo_url: `/api/captures/${row.id}/photo`,
  confirmed: row.confirmed === true, ...row.result,
});
// versão curta de uma ficha, para as opções "É outro?"
const brief = (c) => ({ id: c.id, name: c.name, sprite: c.sprite, artwork: c.artwork, types: c.types });

async function resolveAlternatives(sql, list, mainId) {
  const out = [];
  for (const a of (list || []).slice(0, 3)) {
    try {
      const c = await resolveCreature(sql, a.dex_number, a.species_name);
      if (c.id !== mainId && !out.some((o) => o.id === c.id)) out.push(brief(c));
    } catch { /* opção inválida: ignora */ }
  }
  return out;
}

// ---------------- análise ----------------
async function handleScan(req, sql, user) {
  const declared = Number(req.headers.get('content-length') || 0);
  if (declared > MAX_PHOTO) return fail(413, 'Foto grande demais.');
  const jpeg = Buffer.from(await req.arrayBuffer());
  if (jpeg.length > MAX_PHOTO) return fail(413, 'Foto grande demais.');
  if (jpeg.length < 100 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) return fail(415, 'Envie uma foto JPEG.');

  const blocked = await limits.reserveScan(sql, user.id);
  if (blocked) return fail(429, blocked, { quota: await limits.quota(sql, user.id), limit_reached: true });

  let result;
  try {
    result = await identify(jpeg);
  } catch (err) {
    if (!err.charged) await limits.releaseScan(sql, user.id); // a IA nem processou: não gasta a cota
    throw err;
  }
  let creature = null;
  if (result.match_kind !== 'nenhum') {
    try { creature = await resolveCreature(sql, result.dex_number, result.species_name); }
    catch (err) { console.warn('Catálogo:', err.message); }
  }
  const alternatives = await resolveAlternatives(sql, result.alternatives, creature?.id);
  const stored = {
    alternatives,
    match_kind: creature ? result.match_kind : 'nenhum',
    confidence: result.confidence,
    what_i_see: result.what_i_see,
    dex_entry: result.dex_entry,
    ai_guess: { dex_number: result.dex_number, name: result.species_name, model: result.model },
    creature,
  };
  const id = randomUUID();
  const [row] = await sql.begin(async (tx) => {
    const r = await tx`INSERT INTO mondex.captures (id, user_id, dex_number, match_kind, confidence, result)
      VALUES (${id}, ${user.id}, ${creature?.id ?? null}, ${stored.match_kind}, ${stored.confidence}, ${tx.json(stored)})
      RETURNING *`;
    await tx`INSERT INTO mondex.photos (capture_id, jpeg) VALUES (${id}, ${jpeg})`;
    return r;
  });
  return json(201, { capture: captureView(row), quota: await limits.quota(sql, user.id) });
}

// ---------------- rotas ----------------
async function route(req) {
  const url = new URL(req.url);
  // na Vercel, /api/* é reescrito para /api/index?path=*
  const p = url.pathname === '/api/index' && url.searchParams.has('path') ? `/api/${url.searchParams.get('path')}` : url.pathname;
  const method = req.method;

  if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req)) return fail(403, 'Origem não permitida');
  if (p === '/api/config' && method === 'GET')
    return json(200, { identifier: identifierMode(), allow_signup: ALLOW_SIGNUP() });

  const sql = await db();
  const token = getCookie(req, auth.COOKIE);

  if (p === '/api/register' && method === 'POST') {
    if (!ALLOW_SIGNUP()) return fail(403, 'Cadastro desativado neste servidor.');
    const { username, password, display_name } = await readJson(req);
    const problem = auth.validateCredentials(username, password);
    if (problem) return fail(400, problem);
    const name = String(display_name || username).trim().slice(0, 40) || username;
    const [created] = await sql`INSERT INTO mondex.users (username, display_name, pass_hash)
      VALUES (${username}, ${name}, ${await auth.hashPassword(password)})
      ON CONFLICT ((lower(username))) DO NOTHING RETURNING id`;
    if (!created) return fail(409, 'Esse nome de usuário já existe.');
    const t = await auth.createSession(sql, Number(created.id));
    return json(201, { user: { username, display_name: name } }, { 'Set-Cookie': sessionCookie(req, t, auth.SESSION_MAX_AGE) });
  }

  if (p === '/api/login' && method === 'POST') {
    const { username, password } = await readJson(req);
    const key = `${clientIp(req)}|${String(username).toLowerCase()}`;
    if (!(await auth.loginAllowed(sql, key))) return fail(429, 'Muitas tentativas. Espere 15 minutos.');
    const [row] = typeof username === 'string' ? await sql`SELECT * FROM mondex.users WHERE lower(username) = lower(${username})` : [];
    if (!row || typeof password !== 'string' || !(await auth.verifyPassword(password, row.pass_hash))) {
      await auth.loginFailed(sql, key);
      return fail(401, 'Usuário ou senha incorretos.');
    }
    await auth.loginOk(sql, key);
    const t = await auth.createSession(sql, Number(row.id));
    return json(200, { user: { username: row.username, display_name: row.display_name } },
      { 'Set-Cookie': sessionCookie(req, t, auth.SESSION_MAX_AGE) });
  }

  if (p === '/api/logout' && method === 'POST') {
    await auth.destroySession(sql, token);
    return json(200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  // --- daqui para baixo, só logado ---
  const user = await auth.userFromToken(sql, token);
  if (!user) return fail(401, 'Faça login.');

  if (p === '/api/me' && method === 'GET') {
    const [{ n }] = await sql`SELECT count(DISTINCT dex_number)::int AS n FROM mondex.captures WHERE user_id = ${user.id} AND dex_number IS NOT NULL AND confirmed`;
    return json(200, { user: { username: user.username, display_name: user.display_name }, seen: n, total: MAX_DEX, quota: await limits.quota(sql, user.id) });
  }

  if (p === '/api/scan' && method === 'POST') return handleScan(req, sql, user);

  if (p === '/api/captures' && method === 'GET') {
    const rows = await sql`SELECT * FROM mondex.captures WHERE user_id = ${user.id} ORDER BY created_at DESC LIMIT 200`;
    return json(200, { captures: rows.map(captureView) });
  }

  let m = p.match(/^\/api\/captures\/([0-9a-f-]{36})(\/photo)?$/);
  if (m) {
    const [row] = await sql`SELECT * FROM mondex.captures WHERE id = ${m[1]} AND user_id = ${user.id}`;
    if (!row) return fail(404, 'Captura não encontrada');
    if (m[2] && method === 'GET') {
      const [ph] = await sql`SELECT jpeg FROM mondex.photos WHERE capture_id = ${row.id}`;
      if (!ph) return fail(404, 'Foto não encontrada');
      return new Response(ph.jpeg, { status: 200, headers: { ...SECURITY_HEADERS, 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' } });
    }
    if (!m[2] && method === 'GET') return json(200, { capture: captureView(row) });
    if (!m[2] && method === 'PATCH') {
      // Jornada de confirmação: { action: 'confirm' | 'choose' (dex_number) | 'reject' }
      const { action, dex_number } = await readJson(req);
      const r = row.result;
      if (action === 'confirm') {
        if (!r.creature) return fail(400, 'Não há criatura para confirmar.');
      } else if (action === 'choose') {
        const n = Number(dex_number);
        const opts = [r.creature, ...(r.alternatives || [])].filter(Boolean);
        if (!opts.some((o) => o.id === n)) return fail(400, 'Escolha uma das opções mostradas.');
        const chosen = await getCreature(sql, n);
        const prev = r.creature ? brief(r.creature) : null;
        r.alternatives = [prev, ...(r.alternatives || [])].filter((o) => o && o.id !== n).slice(0, 3);
        Object.assign(r, { creature: chosen, match_kind: 'exato', chosen_by_user: true,
          dex_entry: `Você escolheu: ${chosen.name}!`, confidence: 1 });
      } else if (action === 'reject') {
        r.alternatives = [r.creature && brief(r.creature), ...(r.alternatives || [])].filter(Boolean).slice(0, 3);
        Object.assign(r, { creature: null, match_kind: 'nenhum', dex_entry: 'Ok! Tente outra foto, mais de perto e com uma criatura só.' });
      } else return fail(400, 'Ação inválida.');
      const [upd] = await sql`UPDATE mondex.captures SET result = ${sql.json(r)}, dex_number = ${r.creature?.id ?? null},
        match_kind = ${r.match_kind}, confidence = ${r.confidence}, confirmed = ${action !== 'reject'}
        WHERE id = ${row.id} RETURNING *`;
      return json(200, { capture: captureView(upd) });
    }
    if (!m[2] && method === 'DELETE') {
      await sql`DELETE FROM mondex.captures WHERE id = ${row.id}`; // a foto vai junto (ON DELETE CASCADE)
      return json(200, { ok: true });
    }
  }

  m = p.match(/^\/api\/creature\/(\d{1,4})$/);
  if (m && method === 'GET') {
    const n = Number(m[1]);
    if (n < 1 || n > MAX_DEX) return fail(404, 'Número fora da Dex');
    return json(200, { creature: await getCreature(sql, n) });
  }

  return fail(404, 'Rota não encontrada');
}

export async function handle(req) {
  try {
    return await route(req);
  } catch (err) {
    const known = err instanceof IdentifyError || err instanceof HttpError || err.expose;
    if (!known) console.error(err);
    return fail(known ? err.status || 500 : 500, known ? err.message : 'Erro interno', err.extra || {});
  }
}
