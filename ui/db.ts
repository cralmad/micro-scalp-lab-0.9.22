/**
 * SQLite local (sql.js WASM) — config / sessions / trades / slices.
 * Sem secrets. Arquivo default: data/lab.sqlite
 * Sem compile nativo (Windows Node 20–26 ok).
 */

import { resolve } from "node:path";
import { resolveProjectPath } from "../src/fs-path.js";
import { SqlJsFileDb } from "../src/ledger/sqljs-db.js";
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_KNOBS,
  SAFETY_KNOB_FLOOR,
  SAFETY_KNOB_KEYS,
  SCHEMA_VERSION_KEY,
  type AllowedKnob,
} from "./knobs.js";

export type SessionStatus = "running" | "stopped" | "killed" | "error";

let db: SqlJsFileDb | null = null;

export function getDbPath(): string {
  const fromEnv = process.env.UI_SQLITE_PATH || process.env.SQLITE_PATH;
  if (fromEnv) return resolveProjectPath(fromEnv);
  return resolve(process.cwd(), "data", "lab.sqlite");
}

export function openDb(dbPath = getDbPath()): SqlJsFileDb {
  if (db) return db;
  db = SqlJsFileDb.open(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  seedConfigDefaults(db);
  migrateSafetyKnobs(db);
  return db;
}

function migrate(database: SqlJsFileDb): void {
  database.exec(`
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
      pool_address TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      pid INTEGER,
      ledger_jsonl TEXT,
      ledger_csv TEXT,
      pnl_usd REAL DEFAULT 0,
      trades_count INTEGER DEFAULT 0,
      kill_reason TEXT,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS trades (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      closed_at TEXT NOT NULL,
      mint TEXT NOT NULL,
      slice_level INTEGER NOT NULL,
      entry_mid REAL NOT NULL,
      entry_fill REAL NOT NULL,
      exit_mid REAL NOT NULL,
      exit_fill REAL NOT NULL,
      notional_usd REAL NOT NULL,
      tokens REAL NOT NULL,
      fee_entry_usd REAL NOT NULL,
      fee_exit_usd REAL NOT NULL,
      pnl_usd REAL NOT NULL,
      pnl_pct REAL NOT NULL,
      hold_ms INTEGER NOT NULL,
      exit_reason TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id)
    );

    CREATE TABLE IF NOT EXISTS slices (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      level INTEGER NOT NULL,
      buy_price_usd REAL NOT NULL,
      tokens REAL NOT NULL,
      tokens_raw TEXT,
      cost_usd REAL NOT NULL,
      cost_sol REAL NOT NULL,
      sell_rise_pct REAL NOT NULL,
      entry_ts INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      closed_at TEXT,
      trade_id TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id)
    );

    CREATE INDEX IF NOT EXISTS idx_trades_session ON trades(session_id);
    CREATE INDEX IF NOT EXISTS idx_slices_session_status ON slices(session_id, status);
    CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
  `);
}

function seedConfigDefaults(database: SqlJsFileDb): void {
  const now = new Date().toISOString();
  const insert = database.prepare(
    `INSERT OR IGNORE INTO config (key, value, updated_at) VALUES (?, ?, ?)`
  );
  const tx = database.transaction(() => {
    for (const [key, value] of Object.entries(DEFAULT_KNOBS)) {
      insert.run(key, value, now);
    }
  });
  tx();
}

function readConfigMap(database: SqlJsFileDb): Record<string, string> {
  const rows = database.prepare(`SELECT key, value FROM config`).all() as Array<{
    key: string;
    value: string;
  }>;
  const out: Record<string, string> = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

function getSchemaVersion(database: SqlJsFileDb): number {
  const row = database
    .prepare(`SELECT value FROM config WHERE key = ?`)
    .get(SCHEMA_VERSION_KEY) as { value: string } | undefined;
  if (!row?.value) return 0;
  const n = Number(row.value);
  return Number.isFinite(n) ? n : 0;
}

function setSchemaVersion(database: SqlJsFileDb, version: number): void {
  const now = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(SCHEMA_VERSION_KEY, String(version), now);
}

/**
 * Upsert knobs de safety (mínimos v0.7+). Não mexe em mint/pool/tickets.
 * Retorna lista de mudanças legíveis p/ log.
 */
export function applySafetyKnobUpserts(
  database: SqlJsFileDb,
  opts: { forceAll?: boolean } = {}
): string[] {
  const now = new Date().toISOString();
  const current = readConfigMap(database);
  const upsert = database.prepare(
    `INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  );
  const changes: string[] = [];

  const tx = database.transaction(() => {
    for (const key of SAFETY_KNOB_KEYS) {
      const rule = SAFETY_KNOB_FLOOR[key];
      if (!rule) continue;
      const prev = current[key];
      let next = rule.fill;

      if (prev !== undefined && prev !== "" && !opts.forceAll) {
        if (rule.min !== undefined) {
          const n = Number(prev);
          if (Number.isFinite(n) && n >= rule.min) {
            continue; // user já está no mínimo ou acima
          }
          if (Number.isFinite(n) && n < rule.min) {
            next = rule.fill;
          } else {
            next = rule.fill;
          }
        } else {
          // sem piso numérico: só preenche se ausente (já coberto) — não sobrescreve
          continue;
        }
      } else if (prev !== undefined && prev !== "" && opts.forceAll) {
        next = rule.fill;
      } else if (prev === undefined || prev === "") {
        next = rule.fill;
      }

      if (prev === next) continue;
      upsert.run(key, next, now);
      changes.push(
        prev === undefined || prev === ""
          ? `${key} (ausente)→${next}`
          : `${key} ${prev}→${next}`
      );
      current[key] = next;
    }
  });
  tx();
  return changes;
}

/**
 * Migração automática no openDb: se schema_version < CONFIG_SCHEMA_VERSION,
 * força mínimos de safety (SELL&lt;8→8, MIN_LIQ&lt;8000→8000, knobs novos se ausentes).
 */
function migrateSafetyKnobs(database: SqlJsFileDb): void {
  const ver = getSchemaVersion(database);
  if (ver >= CONFIG_SCHEMA_VERSION) return;

  const changes = applySafetyKnobUpserts(database, { forceAll: false });
  setSchemaVersion(database, CONFIG_SCHEMA_VERSION);

  if (changes.length > 0) {
    console.log(`[ui] migrou knobs safety (schema ${ver}→${CONFIG_SCHEMA_VERSION}): ${changes.join(", ")}`);
  } else {
    console.log(
      `[ui] schema_version ${ver}→${CONFIG_SCHEMA_VERSION} (safety knobs já ok)`
    );
  }
}

/**
 * Reset manual dos knobs de safety para defaults v0.7+ (UI botão).
 * Não apaga mint/pool/INITIAL/REBUY USD etc.
 */
export function resetSafetyDefaults(): {
  ok: true;
  changes: string[];
  config: Record<string, string>;
} {
  const database = openDb();
  const changes = applySafetyKnobUpserts(database, { forceAll: true });
  setSchemaVersion(database, CONFIG_SCHEMA_VERSION);
  if (changes.length > 0) {
    console.log(`[ui] reset safety defaults: ${changes.join(", ")}`);
  }
  return { ok: true, changes, config: getAllConfig() };
}

export function getAllConfig(): Record<string, string> {
  const database = openDb();
  const rows = database.prepare(`SELECT key, value FROM config`).all() as Array<{
    key: string;
    value: string;
  }>;
  const out: Record<string, string> = { ...DEFAULT_KNOBS };
  for (const r of rows) {
    if (r.key === SCHEMA_VERSION_KEY) continue;
    out[r.key] = r.value;
  }
  const mode = String(out.MODE || "paper").toLowerCase();
  out.MODE = mode === "live" ? "live" : "paper";
  return out;
}

export function upsertConfig(knobs: Record<string, string>): void {
  const database = openDb();
  const now = new Date().toISOString();
  const stmt = database.prepare(
    `INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  );
  const tx = database.transaction(() => {
    for (const [key, value] of Object.entries(knobs)) {
      stmt.run(key, value, now);
    }
  });
  tx();
}

export function getConfigValue(key: AllowedKnob | string): string | undefined {
  const database = openDb();
  const row = database
    .prepare(`SELECT value FROM config WHERE key = ?`)
    .get(key) as { value: string } | undefined;
  return row?.value;
}

export function insertSession(row: {
  id: string;
  mode: string;
  status: SessionStatus;
  mint: string;
  pool_address?: string;
  started_at: string;
  pid?: number | null;
  ledger_jsonl?: string | null;
  ledger_csv?: string | null;
}): void {
  openDb()
    .prepare(
      `INSERT INTO sessions (
        id, mode, status, mint, pool_address, started_at, pid, ledger_jsonl, ledger_csv
      ) VALUES (
        @id, @mode, @status, @mint, @pool_address, @started_at, @pid, @ledger_jsonl, @ledger_csv
      )`
    )
    .run({
      id: row.id,
      mode: row.mode,
      status: row.status,
      mint: row.mint,
      pool_address: row.pool_address ?? null,
      started_at: row.started_at,
      pid: row.pid ?? null,
      ledger_jsonl: row.ledger_jsonl ?? null,
      ledger_csv: row.ledger_csv ?? null,
    });
}

export function updateSession(
  id: string,
  patch: Partial<{
    status: SessionStatus;
    ended_at: string;
    pid: number | null;
    pnl_usd: number;
    trades_count: number;
    kill_reason: string | null;
    notes: string | null;
    ledger_jsonl: string | null;
    ledger_csv: string | null;
  }>
): void {
  const cols: string[] = [];
  const params: Record<string, unknown> = { id };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    cols.push(`${k} = @${k}`);
    params[k] = v;
  }
  if (cols.length === 0) return;
  openDb()
    .prepare(`UPDATE sessions SET ${cols.join(", ")} WHERE id = @id`)
    .run(params as Record<string, string | number | null>);
}

export function getRunningSession(): Record<string, unknown> | null {
  const row = openDb()
    .prepare(
      `SELECT * FROM sessions WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`
    )
    .get();
  return row ?? null;
}

export function getSession(id: string): Record<string, unknown> | null {
  const row = openDb()
    .prepare(`SELECT * FROM sessions WHERE id = ?`)
    .get(id);
  return row ?? null;
}

export function listRecentSessions(limit = 20): Record<string, unknown>[] {
  return openDb()
    .prepare(`SELECT * FROM sessions ORDER BY started_at DESC LIMIT ?`)
    .all(limit);
}

export function listTrades(sessionId?: string, limit = 100): Record<string, unknown>[] {
  const database = openDb();
  if (sessionId) {
    return database
      .prepare(
        `SELECT * FROM trades WHERE session_id = ? ORDER BY closed_at DESC LIMIT ?`
      )
      .all(sessionId, limit);
  }
  return database
    .prepare(`SELECT * FROM trades ORDER BY closed_at DESC LIMIT ?`)
    .all(limit);
}

export function listOpenSlices(sessionId: string): Record<string, unknown>[] {
  return openDb()
    .prepare(
      `SELECT * FROM slices WHERE session_id = ? AND status = 'open' ORDER BY entry_ts ASC`
    )
    .all(sessionId);
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
