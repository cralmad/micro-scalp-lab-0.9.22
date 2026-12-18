/**
 * SQLite via sql.js (WASM) — sem compile nativo (Windows Node 20–26 ok).
 * Persistência em arquivo; reload se outro processo (UI↔sink) alterou o mtime.
 *
 * Endurecimento (P0):
 * - escrita atômica: temp no mesmo diretório + fsync + rename (+fsync dir);
 * - backup rotativo `.bak` da versão anterior antes de sobrescrever;
 * - lock interprocesso `<arquivo>.lock` (wx) ao redor de persist/transação,
 *   com timeout (SQLJS_LOCK_TIMEOUT_MS, default 5s) e stale
 *   (SQLJS_LOCK_STALE_MS, default 30s — lock velho é removido);
 * - dirty tracking: close/rollback sem escrita local NÃO sobrescreve
 *   snapshot velho por cima de escrita externa;
 * - RESÍDUO conhecido: sql.js é snapshot em memória por processo. Se dois
 *   processos carregam a mesma base e ambos escrevem (o segundo já dirty
 *   quando o primeiro grava), o último persist ainda pode apagar a escrita
 *   do outro (lost update) — o lock serializa a gravação, não faz merge.
 *   Correção completa exige escritor único/SQLite nativo (fora deste PR);
 *   o `.bak` preserva a versão anterior p/ recuperação manual.
 */

import initSqlJs, {
  type Database as SqlJsRawDb,
  type SqlJsStatic,
  type Statement as SqlJsStatement,
  type SqlValue,
} from "sql.js";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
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

function lockTimeoutMs(): number {
  const n = Number(process.env.SQLJS_LOCK_TIMEOUT_MS ?? 5_000);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 5_000;
}
function lockStaleMs(): number {
  const n = Number(process.env.SQLJS_LOCK_STALE_MS ?? 30_000);
  return Number.isFinite(n) && n >= 1_000 ? Math.floor(n) : 30_000;
}
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* Windows/filesystem sem fsync de diretório — rename já é atômico */
  }
}

export class SqlJsFileDb {
  private raw: SqlJsRawDb;
  private filePath: string;
  private loadedMtimeMs = 0;
  private loadedSize = -1;
  private deferPersist = 0;
  private closed = false;
  /** Há escrita local ainda não persistida. */
  private dirty = false;
  private lockDepth = 0;
  private lockToken: string | null = null;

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
    if (this.dirty) return; // não descartar escrita local não persistida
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
    this.dirty = false;
  }

  private lockPath(): string {
    return `${this.filePath}.lock`;
  }

  /** Adquire lock interprocesso (reentrante neste processo/instância). */
  private acquireLock(): void {
    if (this.lockDepth > 0) {
      this.lockDepth += 1;
      return;
    }
    const lock = this.lockPath();
    const token = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + lockTimeoutMs();
    for (;;) {
      try {
        writeFileSync(lock, token, { flag: "wx" });
        this.lockToken = token;
        this.lockDepth = 1;
        return;
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== "EEXIST") throw err;
        // Stale: dono morreu sem liberar.
        try {
          const st = statSync(lock);
          if (Date.now() - st.mtimeMs > lockStaleMs()) {
            unlinkSync(lock);
            continue;
          }
        } catch {
          continue; // lock sumiu — tenta de novo
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `sql.js: timeout aguardando lock ${lock} (${lockTimeoutMs()}ms) — outro processo gravando?`
          );
        }
        sleepSync(25);
      }
    }
  }

  private releaseLock(): void {
    if (this.lockDepth > 1) {
      this.lockDepth -= 1;
      return;
    }
    this.lockDepth = 0;
    const token = this.lockToken;
    this.lockToken = null;
    if (!token) return;
    try {
      if (readFileSync(this.lockPath(), "utf8") === token) {
        unlinkSync(this.lockPath());
      }
    } catch {
      /* lock já removido/stale */
    }
  }

  private externalChanged(): boolean {
    if (!existsSync(this.filePath)) return this.loadedSize !== -1;
    const st = statSync(this.filePath);
    return st.mtimeMs !== this.loadedMtimeMs || st.size !== this.loadedSize;
  }

  persist(): void {
    if (this.closed) return;
    if (this.deferPersist > 0) return;
    this.acquireLock();
    try {
      // Sem escrita local e arquivo mudou fora: recarrega em vez de
      // sobrescrever snapshot velho (close/pragma não apagam o outro).
      if (!this.dirty) {
        if (this.externalChanged()) this.reloadIfStale();
        return;
      }
      const dir = dirname(this.filePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      // Backup rotativo da versão anterior (recuperação manual).
      if (existsSync(this.filePath)) {
        try {
          copyFileSync(this.filePath, `${this.filePath}.bak`);
        } catch {
          /* backup best effort — não bloquear a escrita */
        }
      }
      const data = Buffer.from(this.raw.export());
      const tmp = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`;
      try {
        const fd = openSync(tmp, "w");
        try {
          writeFileSync(fd, data);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, this.filePath);
        fsyncDirBestEffort(dir);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          /* ignore */
        }
        throw err;
      }
      const st = statSync(this.filePath);
      this.loadedMtimeMs = st.mtimeMs;
      this.loadedSize = st.size;
      this.dirty = false;
    } finally {
      this.releaseLock();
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
    this.dirty = true;
    this.persist();
  }

  prepare(sql: string): SqlJsStmt {
    return new SqlJsStmt(this, sql);
  }

  transaction<T>(fn: () => T): () => T {
    return () => {
      this.reloadIfStale();
      const wasDirty = this.dirty;
      this.acquireLock();
      this.deferPersist += 1;
      let committed = false;
      try {
        this.raw.run("BEGIN");
        try {
          const result = fn();
          this.raw.run("COMMIT");
          committed = true;
          return result;
        } catch (err) {
          try {
            this.raw.run("ROLLBACK");
          } catch {
            /* ignore */
          }
          // Rollback NÃO persiste: restaura dirty pré-transação.
          this.dirty = wasDirty;
          throw err;
        }
      } finally {
        this.deferPersist -= 1;
        try {
          if (committed) this.persist();
        } finally {
          this.releaseLock();
        }
      }
    };
  }

  close(): void {
    if (this.closed) return;
    try {
      // Sem dirty: não sobrescrever escrita externa com snapshot velho.
      if (this.dirty) this.persist();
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
      this.dirty = true;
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
