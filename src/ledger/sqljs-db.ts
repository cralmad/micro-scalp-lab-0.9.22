/**
 * SQLite via sql.js (WASM) — sem compile nativo (Windows Node 20–26 ok).
 * Persistência em arquivo; reload se outro processo (UI↔sink) alterou o mtime.
 */

import initSqlJs, {
  type Database as SqlJsRawDb,
  type SqlJsStatic,
  type Statement as SqlJsStatement,
  type SqlValue,
} from "sql.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";

const require = createRequire(import.meta.url);

let SQL: SqlJsStatic | null = null;
let engineReady: Promise<void> | null = null;

export async function ensureSqlEngine(): Promise<void> {
  if (SQL) return;
  if (!engineReady) {
    engineReady = (async () => {
      const wasmPath = require.resolve("sql.js/dist/sql-wasm.wasm");
      SQL = await initSqlJs({
        locateFile: (file: string) =>
          file.endsWith(".wasm") ? wasmPath : file,
      });
    })();
  }
  await engineReady;
}

/** Top-level await: módulos que importam este arquivo esperam o WASM. */
await ensureSqlEngine();

function getSQL(): SqlJsStatic {
  if (!SQL) throw new Error("sql.js engine não inicializado");
  return SQL;
}

type BindParam = SqlValue | Record<string, SqlValue | null | undefined>;

function toNamedBind(
  obj: Record<string, SqlValue | null | undefined>
): Record<string, SqlValue | null> {
  const out: Record<string, SqlValue | null> = {};
  for (const [k, v] of Object.entries(obj)) {
    const val = v === undefined ? null : v;
    if (k.startsWith("@") || k.startsWith(":") || k.startsWith("$")) {
      out[k] = val;
    } else {
      out[`@${k}`] = val;
    }
  }
  return out;
}

function bindStatement(stmt: SqlJsStatement, params: BindParam[]): void {
  if (params.length === 0) return;
  if (
    params.length === 1 &&
    params[0] !== null &&
    typeof params[0] === "object" &&
    !ArrayBuffer.isView(params[0]) &&
    !Array.isArray(params[0])
  ) {
    stmt.bind(
      toNamedBind(params[0] as Record<string, SqlValue | null | undefined>)
    );
    return;
  }
  stmt.bind(params as SqlValue[]);
}

export class SqlJsFileDb {
  private raw: SqlJsRawDb;
  private filePath: string;
  private loadedMtimeMs = 0;
  private loadedSize = -1;
  private deferPersist = 0;
  private closed = false;

  private constructor(filePath: string, raw: SqlJsRawDb, mtimeMs: number, size: number) {
    this.filePath = filePath;
    this.raw = raw;
    this.loadedMtimeMs = mtimeMs;
    this.loadedSize = size;
  }

  static open(filePath: string): SqlJsFileDb {
    const dir = dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    let raw: SqlJsRawDb;
    let mtimeMs = 0;
    let size = -1;
    if (existsSync(filePath)) {
      const buf = readFileSync(filePath);
      const st = statSync(filePath);
      mtimeMs = st.mtimeMs;
      size = st.size;
      raw = new (getSQL()).Database(buf);
    } else {
      raw = new (getSQL()).Database();
    }
    return new SqlJsFileDb(filePath, raw, mtimeMs, size);
  }

  /** Lê arquivo de novo se outro processo gravou (UI ↔ child sink). */
  reloadIfStale(): void {
    if (this.closed) throw new Error("database closed");
    if (this.deferPersist > 0) return;
    if (!existsSync(this.filePath)) return;
    const st = statSync(this.filePath);
    if (st.mtimeMs === this.loadedMtimeMs && st.size === this.loadedSize) {
      return;
    }
    const buf = readFileSync(this.filePath);
    this.raw.close();
    this.raw = new (getSQL()).Database(buf);
    this.loadedMtimeMs = st.mtimeMs;
    this.loadedSize = st.size;
  }

  persist(): void {
    if (this.closed) return;
    if (this.deferPersist > 0) return;
    const data = this.raw.export();
    writeFileSync(this.filePath, Buffer.from(data));
    if (existsSync(this.filePath)) {
      const st = statSync(this.filePath);
      this.loadedMtimeMs = st.mtimeMs;
      this.loadedSize = st.size;
    }
  }

  pragma(pragmaStr: string): void {
    this.reloadIfStale();
    const normalized = pragmaStr.trim().toLowerCase();
    // WAL não se aplica a persistência via export(); foreign_keys sim.
    if (normalized.startsWith("journal_mode")) return;
    try {
      this.raw.run(`PRAGMA ${pragmaStr}`);
      this.persist();
    } catch {
      /* sql.js / pragma opcional */
    }
  }

  exec(sql: string): void {
    this.reloadIfStale();
    this.raw.exec(sql);
    this.persist();
  }

  prepare(sql: string): SqlJsStmt {
    return new SqlJsStmt(this, sql);
  }

  transaction<T>(fn: () => T): () => T {
    return () => {
      this.reloadIfStale();
      this.deferPersist += 1;
      try {
        this.raw.run("BEGIN");
        try {
          const result = fn();
          this.raw.run("COMMIT");
          return result;
        } catch (err) {
          try {
            this.raw.run("ROLLBACK");
          } catch {
            /* ignore */
          }
          throw err;
        }
      } finally {
        this.deferPersist -= 1;
        this.persist();
      }
    };
  }

  close(): void {
    if (this.closed) return;
    try {
      this.persist();
    } finally {
      this.raw.close();
      this.closed = true;
    }
  }

  /** Uso interno do Statement. */
  _runPrepared(sql: string, params: BindParam[]): number {
    this.reloadIfStale();
    const stmt = this.raw.prepare(sql);
    try {
      bindStatement(stmt, params);
      stmt.step();
      const changes = this.raw.getRowsModified();
      this.persist();
      return changes;
    } finally {
      stmt.free();
    }
  }

  _getPrepared(
    sql: string,
    params: BindParam[]
  ): Record<string, unknown> | undefined {
    this.reloadIfStale();
    const stmt = this.raw.prepare(sql);
    try {
      bindStatement(stmt, params);
      if (!stmt.step()) return undefined;
      return stmt.getAsObject() as Record<string, unknown>;
    } finally {
      stmt.free();
    }
  }

  _allPrepared(sql: string, params: BindParam[]): Record<string, unknown>[] {
    this.reloadIfStale();
    const stmt = this.raw.prepare(sql);
    try {
      bindStatement(stmt, params);
      const rows: Record<string, unknown>[] = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject() as Record<string, unknown>);
      }
      return rows;
    } finally {
      stmt.free();
    }
  }
}

export class SqlJsStmt {
  constructor(
    private readonly db: SqlJsFileDb,
    private readonly sql: string
  ) {}

  run(...params: BindParam[]): { changes: number } {
    const changes = this.db._runPrepared(this.sql, params);
    return { changes };
  }

  get(...params: BindParam[]): Record<string, unknown> | undefined {
    return this.db._getPrepared(this.sql, params);
  }

  all(...params: BindParam[]): Record<string, unknown>[] {
    return this.db._allPrepared(this.sql, params);
  }
}

/** Abre DB somente-leitura para smokes/scripts (sem persist). */
export function openSqlJsReadonly(filePath: string): {
  prepare: (sql: string) => {
    get: (...params: BindParam[]) => Record<string, unknown> | undefined;
    all: (...params: BindParam[]) => Record<string, unknown>[];
  };
  close: () => void;
} {
  if (!existsSync(filePath)) {
    throw new Error(`SQLite não encontrado: ${filePath}`);
  }
  const buf = readFileSync(filePath);
  const raw = new (getSQL()).Database(buf);
  return {
    prepare(sql: string) {
      return {
        get(...params: BindParam[]) {
          const stmt = raw.prepare(sql);
          try {
            bindStatement(stmt, params);
            if (!stmt.step()) return undefined;
            return stmt.getAsObject() as Record<string, unknown>;
          } finally {
            stmt.free();
          }
        },
        all(...params: BindParam[]) {
          const stmt = raw.prepare(sql);
          try {
            bindStatement(stmt, params);
            const rows: Record<string, unknown>[] = [];
            while (stmt.step()) {
              rows.push(stmt.getAsObject() as Record<string, unknown>);
            }
            return rows;
          } finally {
            stmt.free();
          }
        },
      };
    },
    close() {
      raw.close();
    },
  };
}
