/**
 * Smoke unitário do wrapper sql.js (sem browser / sem UI server).
 * Uso: npm run smoke:db
 */
import { existsSync, unlinkSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DB_PATH = resolve(ROOT, "data", "lab-db-smoke.sqlite");

for (const p of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
  if (existsSync(p)) unlinkSync(p);
}
mkdirSync(dirname(DB_PATH), { recursive: true });

const { SqlJsFileDb } = await import(
  pathToFileURL(resolve(ROOT, "src/ledger/sqljs-db.ts")).href
);

const db = SqlJsFileDb.open(DB_PATH);
db.pragma("foreign_keys = ON");
db.exec(`
  CREATE TABLE IF NOT EXISTS config (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    mint TEXT NOT NULL,
    started_at TEXT NOT NULL
  );
`);

const now = new Date().toISOString();
const upsert = db.prepare(
  `INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?)
   ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
);
const tx = db.transaction(() => {
  upsert.run("MINT", "So11111111111111111111111111111111111111112", now);
  upsert.run("MODE", "paper", now);
});
tx();

db.prepare(
  `INSERT INTO sessions (id, mode, status, mint, started_at) VALUES (@id, @mode, @status, @mint, @started_at)`
).run({
  id: "session-smoke",
  mode: "paper",
  status: "running",
  mint: "So11111111111111111111111111111111111111112",
  started_at: now,
});

const cfg = db.prepare(`SELECT value FROM config WHERE key = ?`).get("MINT");
const sessions = db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get();
db.close();

if (!existsSync(DB_PATH)) throw new Error("arquivo não persistiu");
if (cfg?.value !== "So11111111111111111111111111111111111111112") {
  throw new Error(`config MINT inesperado: ${cfg?.value}`);
}
if (!sessions?.c) throw new Error("sessions vazia");

// Reabre (simula outro processo) e confere
const db2 = SqlJsFileDb.open(DB_PATH);
const again = db2.prepare(`SELECT status FROM sessions WHERE id = ?`).get(
  "session-smoke"
);
db2.close();
if (again?.status !== "running") throw new Error("reload falhou");

console.log("smoke:db OK", { path: DB_PATH, sessions: sessions.c });
