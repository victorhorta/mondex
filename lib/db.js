// Banco local em SQLite (módulo nativo node:sqlite, sem dependência extra).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export function openDb(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'mondex.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      username     TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      pass_hash    TEXT NOT NULL,
      created_at   INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS captures (
      id          TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at  INTEGER NOT NULL,
      photo_file  TEXT NOT NULL,
      dex_number  INTEGER,
      match_kind  TEXT NOT NULL,
      confidence  REAL,
      result_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS captures_user ON captures(user_id, created_at DESC);
    -- cada chamada à IA fica registrada aqui (não some se a captura for apagada): base do limite diário
    CREATE TABLE IF NOT EXISTS scan_log (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scan_log_user ON scan_log(user_id, at);
    CREATE INDEX IF NOT EXISTS scan_log_at ON scan_log(at);
    CREATE TABLE IF NOT EXISTS catalog_cache (
      id         INTEGER PRIMARY KEY,
      json       TEXT NOT NULL,
      fetched_at INTEGER NOT NULL
    );
  `);
  return db;
}
