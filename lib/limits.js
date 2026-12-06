// Limite de fotos analisadas pela IA: por usuário por dia e total do servidor por dia.
// O "dia" segue o fuso DAY_TZ (padrão America/Sao_Paulo), não o do servidor (a Vercel roda em UTC).

const num = (v, def) => (v === undefined || v === '' ? def : Math.max(0, Number(v) || 0));
export const PER_USER = num(process.env.DAILY_SCAN_LIMIT, 30);            // 0 = sem limite
export const SERVER_TOTAL = num(process.env.DAILY_SCAN_LIMIT_TOTAL, 300); // 0 = sem limite
export const TZ = process.env.DAY_TZ || 'America/Sao_Paulo';

export async function quota(sql, userId) {
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM mondex.scan_log
                            WHERE user_id = ${userId} AND at >= mondex.day_start(${TZ})`;
  return { used: n, limit: PER_USER, remaining: PER_USER ? Math.max(0, PER_USER - n) : null };
}

// Devolve null se pode seguir, ou a mensagem de bloqueio.
export async function reserveScan(sql, userId) {
  const [{ r }] = await sql`SELECT mondex.reserve_scan(${userId}, ${PER_USER}, ${SERVER_TOTAL}, ${TZ}) AS r`;
  if (r === 'user') return `Você já usou suas ${PER_USER} fotos de hoje. Amanhã tem mais!`;
  if (r === 'total') return 'O limite de fotos de hoje do servidor acabou. Tente amanhã.';
  return null;
}

// Se a IA nem chegou a processar (erro de rede/credencial), devolve a vaga.
export async function releaseScan(sql, userId) {
  await sql`DELETE FROM mondex.scan_log WHERE id = (SELECT max(id) FROM mondex.scan_log WHERE user_id = ${userId})`;
}
