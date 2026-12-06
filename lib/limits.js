// Limite de fotos analisadas pela IA: por usuário por dia e total do servidor por dia.
// O "dia" segue o fuso do servidor (defina TZ, ex.: TZ=America/Sao_Paulo).

const num = (v, def) => (v === undefined || v === '' ? def : Math.max(0, Number(v) || 0));
export const PER_USER = num(process.env.DAILY_SCAN_LIMIT, 30);      // 0 = sem limite
export const SERVER_TOTAL = num(process.env.DAILY_SCAN_LIMIT_TOTAL, 300); // 0 = sem limite

export function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function usage(db, userId) {
  const since = startOfToday();
  const mine = db.prepare('SELECT COUNT(*) AS n FROM scan_log WHERE user_id = ? AND at >= ?').get(userId, since).n;
  const all = db.prepare('SELECT COUNT(*) AS n FROM scan_log WHERE at >= ?').get(since).n;
  return { used: mine, limit: PER_USER, remaining: PER_USER ? Math.max(0, PER_USER - mine) : null, serverUsed: all };
}

// Reserva uma análise. Devolve null se pode seguir, ou a mensagem de bloqueio.
// Verificação + registro na mesma transação para dois envios simultâneos não furarem o limite.
export function reserveScan(db, userId) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const u = usage(db, userId);
    if (PER_USER && u.used >= PER_USER) {
      db.exec('ROLLBACK');
      return `Você já usou suas ${PER_USER} fotos de hoje. Amanhã tem mais!`;
    }
    if (SERVER_TOTAL && u.serverUsed >= SERVER_TOTAL) {
      db.exec('ROLLBACK');
      return 'O limite de fotos de hoje do servidor acabou. Tente amanhã.';
    }
    db.prepare('INSERT INTO scan_log (user_id, at) VALUES (?, ?)').run(userId, Date.now());
    db.exec('COMMIT');
    return null;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Se a análise nem chegou a acontecer por erro nosso/da rede, devolve a vaga.
export function releaseScan(db, userId) {
  db.prepare('DELETE FROM scan_log WHERE id = (SELECT MAX(id) FROM scan_log WHERE user_id = ?)').run(userId);
}
