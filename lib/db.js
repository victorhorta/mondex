// Banco Postgres (Supabase em produção; qualquer Postgres local para desenvolvimento).
// As tabelas ficam no schema "mondex", que NÃO é exposto pela API pública do Supabase,
// e ainda têm RLS ligado sem políticas: só o servidor (conexão direta) consegue ler/escrever.
import postgres from 'postgres';

const SCHEMA = `
SELECT pg_advisory_xact_lock(727001);
-- só cria se faltar: em produção o schema já existe e o usuário do app não pode criar schemas no banco
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'mondex') THEN CREATE SCHEMA mondex; END IF;
END $$;
CREATE TABLE IF NOT EXISTS mondex.users (
  id           BIGSERIAL PRIMARY KEY,
  username     TEXT NOT NULL,
  display_name TEXT NOT NULL,
  pass_hash    TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username ON mondex.users (lower(username));
CREATE TABLE IF NOT EXISTS mondex.sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES mondex.users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS mondex.login_failures (
  key TEXT NOT NULL,
  at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_failures_key ON mondex.login_failures (key, at);
CREATE TABLE IF NOT EXISTS mondex.captures (
  id         UUID PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES mondex.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  dex_number INT,
  match_kind TEXT NOT NULL,
  confidence REAL,
  result     JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS captures_user ON mondex.captures (user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS mondex.photos (
  capture_id UUID PRIMARY KEY REFERENCES mondex.captures(id) ON DELETE CASCADE,
  jpeg       BYTEA NOT NULL
);
CREATE TABLE IF NOT EXISTS mondex.scan_log (
  id      BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES mondex.users(id) ON DELETE CASCADE,
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scan_log_user ON mondex.scan_log (user_id, at);
CREATE INDEX IF NOT EXISTS scan_log_at ON mondex.scan_log (at);
CREATE TABLE IF NOT EXISTS mondex.catalog_cache (
  id         INT PRIMARY KEY,
  data       JSONB NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE mondex.users          ENABLE ROW LEVEL SECURITY;
ALTER TABLE mondex.sessions       ENABLE ROW LEVEL SECURITY;
ALTER TABLE mondex.login_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE mondex.captures       ENABLE ROW LEVEL SECURITY;
ALTER TABLE mondex.photos         ENABLE ROW LEVEL SECURITY;
ALTER TABLE mondex.scan_log       ENABLE ROW LEVEL SECURITY;
ALTER TABLE mondex.catalog_cache  ENABLE ROW LEVEL SECURITY;
-- confirmação pela criança: null = ainda não respondeu, true = confirmou (ou escolheu outra)
ALTER TABLE mondex.captures ADD COLUMN IF NOT EXISTS confirmed BOOLEAN;

-- Início do "hoje" no fuso informado.
CREATE OR REPLACE FUNCTION mondex.day_start(p_tz TEXT) RETURNS TIMESTAMPTZ
LANGUAGE sql STABLE AS $$ SELECT date_trunc('day', now() AT TIME ZONE p_tz) AT TIME ZONE p_tz $$;

-- Reserva uma análise respeitando o limite diário (por usuário e total). Trava curta evita corrida.
CREATE OR REPLACE FUNCTION mondex.reserve_scan(p_user BIGINT, p_limit INT, p_total INT, p_tz TEXT)
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE since TIMESTAMPTZ := mondex.day_start(p_tz); n INT;
BEGIN
  PERFORM pg_advisory_xact_lock(727002);
  SELECT count(*) INTO n FROM mondex.scan_log WHERE user_id = p_user AND at >= since;
  IF p_limit > 0 AND n >= p_limit THEN RETURN 'user'; END IF;
  SELECT count(*) INTO n FROM mondex.scan_log WHERE at >= since;
  IF p_total > 0 AND n >= p_total THEN RETURN 'total'; END IF;
  INSERT INTO mondex.scan_log (user_id) VALUES (p_user);
  RETURN 'ok';
END $$;
`;

let sql;
let ready;

export function getSql() {
  if (!sql) {
    const url = process.env.DATABASE_URL;
    if (!url) throw Object.assign(new Error('DATABASE_URL não configurada no servidor.'), { status: 503, expose: true });
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
    sql = postgres(url, {
      max: Number(process.env.DB_POOL_MAX || 3),
      prepare: false,            // obrigatório com o pooler do Supabase (modo transação)
      idle_timeout: 20,
      connect_timeout: 15,
      ssl: local ? false : 'require',
      onnotice: () => {},
    });
  }
  return sql;
}

// Cria/atualiza as tabelas uma vez por instância (idempotente).
export async function db() {
  const s = getSql();
  ready ??= s.begin((tx) => tx.unsafe(SCHEMA).simple()).catch((err) => { ready = null; throw err; });
  await ready;
  return s;
}

export async function closeDb() {
  if (sql) await sql.end({ timeout: 5 });
  sql = null; ready = null;
}
