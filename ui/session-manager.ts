/**
 * Orquestra start/stop do motor via spawn (tsx src/index.ts).
 * MODE paper|live conforme pedido. PRIVATE_KEY NÃO vem do form — só do .env
 * do host (dotenv no server). Stop = SIGINT sem flatten lossy.
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  getAllConfig,
  getDbPath,
  getRunningSession,
  getSession,
  insertSession,
  listRecentSessions,
  updateSession,
  upsertConfig,
  type SessionStatus,
} from "./db.js";
import {
  assertPoolMatchesMint,
  formatPoolMintCheck,
  formatResolvedPool,
  resolveBestSolPool,
} from "../src/market/resolve-pool.js";
import { validateMintKnob } from "./knobs.js";

export type SessionMode = "paper" | "live";

export type RuntimeState = {
  sessionId: string | null;
  mode: SessionMode | null;
  child: ChildProcess | null;
  /** Só a sessão atual (limpo no start). */
  logs: string[];
  startedAt: string | null;
  /** Última sessão encerrada (p/ copiar log). */
  lastSessionId: string | null;
};

const runtime: RuntimeState = {
  sessionId: null,
  mode: null,
  child: null,
  logs: [],
  startedAt: null,
  lastSessionId: null,
};

const MAX_LOGS = 2000;

function stampSessionId(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `session-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

function scrubLogLine(line: string): string {
  return line.replace(
    /\b(PRIVATE_KEY|SOLANA_PRIVATE_KEY)\s*[=:]\s*\S+/gi,
    "$1=***"
  );
}

function sessionLogPath(sessionId: string): string {
  return join(botRoot(), "data", `${sessionId}.log`);
}

function ensureDataDir(): void {
  const dir = join(botRoot(), "data");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function pushLog(line: string): void {
  const safe = scrubLogLine(line);
  runtime.logs.push(safe);
  if (runtime.logs.length > MAX_LOGS) {
    runtime.logs.splice(0, runtime.logs.length - MAX_LOGS);
  }
  const sid = runtime.sessionId;
  if (!sid) return;
  try {
    ensureDataDir();
    appendFileSync(sessionLogPath(sid), safe + "\n", "utf8");
  } catch {
    /* disco cheio / path — UI segue com buffer */
  }
}

function botRoot(): string {
  return process.cwd();
}

function heliusConfigured(): boolean {
  const url = (process.env.HELIUS_RPC_URL || "").trim();
  return !!url && !url.includes("COLE_SUA_KEY");
}

function hasPrivateKey(): boolean {
  return !!(
    process.env.PRIVATE_KEY?.trim() || process.env.SOLANA_PRIVATE_KEY?.trim()
  );
}

function liveDryRun(): boolean {
  return /^(1|true|yes|on)$/i.test(String(process.env.LIVE_DRY_RUN || ""));
}

/** Pré-checagem live: key/.env + Helius. Nunca lê key do body. */
export function validateLiveEnv(): { ok: true } | { ok: false; error: string } {
  if (!heliusConfigured()) {
    return {
      ok: false,
      error:
        "MODE=live exige HELIUS_RPC_URL real no .env do servidor (não no formulário). Edite .env e reinicie npm run ui.",
    };
  }
  if (!hasPrivateKey() && !liveDryRun()) {
    return {
      ok: false,
      error:
        "MODE=live exige PRIVATE_KEY (ou SOLANA_PRIVATE_KEY) no .env do servidor — nunca no formulário. Alternativa: LIVE_DRY_RUN=true no .env (sem assinar/enviar).",
    };
  }
  return { ok: true };
}

export function getRuntimeSnapshot(): {
  running: boolean;
  mode: SessionMode | null;
  strategy: string | null;
  sessionId: string | null;
  lastSessionId: string | null;
  startedAt: string | null;
  pid: number | null;
  logs: string[];
  dbSession: Record<string, unknown> | null;
  liveEnv: {
    heliusConfigured: boolean;
    hasPrivateKey: boolean;
    liveDryRun: boolean;
  };
} {
  const dbSession = getRunningSession();
  const cfg = getAllConfig();
  const strategy =
    runtime.child && runtime.child.exitCode === null
      ? (cfg.STRATEGY || "grid").toLowerCase()
      : null;
  return {
    running: runtime.child !== null && runtime.child.exitCode === null,
    mode: runtime.mode,
    strategy,
    sessionId: runtime.sessionId,
    lastSessionId: runtime.lastSessionId,
    startedAt: runtime.startedAt,
    pid: runtime.child?.pid ?? (dbSession?.pid as number | null) ?? null,
    // Console ao vivo: só a sessão atual (já limpa no start).
    logs: runtime.logs.slice(-120),
    dbSession,
    liveEnv: {
      heliusConfigured: heliusConfigured(),
      hasPrivateKey: hasPrivateKey(),
      liveDryRun: liveDryRun(),
    },
  };
}

/**
 * Resolve o id da “última sessão” p/ copiar log:
 * 1) sessão running atual; 2) lastSessionId em memória; 3) SQLite mais recente.
 */
export function resolveLastSessionId(): string | null {
  if (runtime.sessionId) return runtime.sessionId;
  if (runtime.lastSessionId) return runtime.lastSessionId;
  const recent = listRecentSessions(1);
  const id = recent[0]?.id;
  return typeof id === "string" && id ? id : null;
}

/**
 * Log só da última sessão — arquivo `data/<sessionId>.log` (stdout capturado)
 * ou fallback: events jsonl / buffer em memória se for a sessão atual.
 */
export function readLastSessionLog(): {
  ok: boolean;
  sessionId: string | null;
  source: "log" | "events" | "memory" | "empty";
  text: string;
  error?: string;
} {
  const sessionId = resolveLastSessionId();
  if (!sessionId) {
    return {
      ok: false,
      sessionId: null,
      source: "empty",
      text: "",
      error: "Nenhuma sessão encontrada (rode Start ao menos uma vez).",
    };
  }

  const logPath = sessionLogPath(sessionId);
  if (existsSync(logPath)) {
    try {
      const text = readFileSync(logPath, "utf8");
      if (text.trim()) {
        return { ok: true, sessionId, source: "log", text };
      }
    } catch (err) {
      return {
        ok: false,
        sessionId,
        source: "log",
        text: "",
        error: `Falha ao ler ${logPath}: ${String(err)}`,
      };
    }
  }

  // Sessão atual ainda em buffer (arquivo vazio / race)
  if (runtime.sessionId === sessionId && runtime.logs.length > 0) {
    return {
      ok: true,
      sessionId,
      source: "memory",
      text: runtime.logs.join("\n") + "\n",
    };
  }

  // Fallback ledger events (jsonl) — útil se UI reiniciou sem .log
  const row = getSession(sessionId);
  const jsonlRel =
    (typeof row?.ledger_jsonl === "string" && row.ledger_jsonl) ||
    join("data", `${sessionId}.jsonl`);
  const eventsPath = join(
    botRoot(),
    "data",
    `${sessionId}-events.jsonl`
  );
  // Prefer events; se só trades jsonl existir, inclui header + conteúdo
  for (const [source, path] of [
    ["events", eventsPath],
    [
      "events",
      join(botRoot(), jsonlRel.replace(/\.jsonl$/i, "-events.jsonl")),
    ],
  ] as const) {
    if (existsSync(path)) {
      try {
        const text = readFileSync(path, "utf8");
        if (text.trim()) {
          return {
            ok: true,
            sessionId,
            source,
            text:
              `# session=${sessionId} (fallback ${source}: ${path})\n` + text,
          };
        }
      } catch {
        /* tenta próximo */
      }
    }
  }

  const tradesPath = join(botRoot(), "data", `${sessionId}.jsonl`);
  if (existsSync(tradesPath)) {
    try {
      const text = readFileSync(tradesPath, "utf8");
      if (text.trim()) {
        return {
          ok: true,
          sessionId,
          source: "events",
          text: `# session=${sessionId} (fallback trades jsonl)\n` + text,
        };
      }
    } catch {
      /* empty */
    }
  }

  return {
    ok: false,
    sessionId,
    source: "empty",
    text: "",
    error: `Sem log/events para ${sessionId} (arquivo data\\${sessionId}.log ausente).`,
  };
}

export async function startSession(mode: SessionMode): Promise<{
  ok: boolean;
  sessionId?: string;
  error?: string;
  poolAddress?: string;
  poolResolvedAuto?: boolean;
}> {
  if (mode !== "paper" && mode !== "live") {
    return { ok: false, error: "MODE inválido (use paper|live)." };
  }

  if (runtime.child && runtime.child.exitCode === null) {
    return {
      ok: false,
      error: `Já existe sessão ${runtime.mode ?? "paper"} em execução.`,
    };
  }

  if (mode === "live") {
    const liveCheck = validateLiveEnv();
    if (!liveCheck.ok) return liveCheck;
  }

  const existing = getRunningSession();
  if (existing) {
    updateSession(String(existing.id), {
      status: "error",
      ended_at: new Date().toISOString(),
      notes: "marcada stale no start (processo UI reiniciou)",
    });
  }

  const cfg = getAllConfig();
  const mintErrs = validateMintKnob(cfg);
  if (mintErrs.length > 0) {
    return { ok: false, error: mintErrs.join("; ") };
  }

  const mint = (cfg.MINT || "").trim();
  let pool = (cfg.POOL_ADDRESS || "").trim();
  let poolResolvedAuto = false;
  let poolResolveDetail: string | null = null;

  // Resolve / valida ANTES do spawn — não inicia com pool de outro mint.
  if (!pool) {
    try {
      const resolved = await resolveBestSolPool(mint);
      pool = resolved.poolAddress;
      poolResolvedAuto = true;
      poolResolveDetail = formatResolvedPool(resolved);
      upsertConfig({ POOL_ADDRESS: pool });
      cfg.POOL_ADDRESS = pool;
    } catch (err) {
      return {
        ok: false,
        error: `Pool SOL não encontrado — sessão NÃO iniciada. ${String(err)}`,
      };
    }
  } else {
    try {
      const check = await assertPoolMatchesMint(pool, mint);
      poolResolveDetail = formatPoolMintCheck(check);
    } catch (err) {
      return {
        ok: false,
        error: `POOL↔MINT inconsistente — sessão NÃO iniciada. ${String(err)}`,
      };
    }
  }

  const sessionId = stampSessionId();
  const cwd = botRoot();
  const indexPath = join(cwd, "src", "index.ts");
  if (!existsSync(indexPath)) {
    return {
      ok: false,
      error: `Motor não encontrado: ${indexPath}. Rode npm run ui a partir de bot-esqueleto/.`,
    };
  }

  const sqlitePath = getDbPath();
  // DATA_DIR relativo — evita join(cwd, abs) duplicar path no Windows.
  // SQLITE_PATH pode ser absoluto; store/sqljs usam resolveProjectPath.

  // Knobs SQLite + MODE do pedido. Live NÃO força paper.
  // npm_lifecycle_event alinha com config.ts (paper/live scripts).
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...cfg,
    MODE: mode,
    SESSION_ID: sessionId,
    SQLITE_PATH: sqlitePath,
    DATA_DIR: "data",
    POOL_ADDRESS: pool,
    npm_lifecycle_event: mode === "live" ? "live" : "paper",
  };

  const tsxCli = join(cwd, "node_modules", "tsx", "dist", "cli.mjs");
  const spawnArgs = existsSync(tsxCli)
    ? [tsxCli, indexPath]
    : ["--import", "tsx", indexPath];

  const strategy = (cfg.STRATEGY || "grid").toLowerCase() === "auto" ? "auto" : "grid";

  // Sessão nova = buffer limpo (não misturar console anterior).
  runtime.logs = [];
  runtime.child = null;
  runtime.sessionId = sessionId;
  runtime.mode = mode;
  runtime.startedAt = new Date().toISOString();
  runtime.lastSessionId = sessionId;

  try {
    ensureDataDir();
    writeFileSync(sessionLogPath(sessionId), "", "utf8");
  } catch {
    /* segue sem persistência em disco */
  }

  pushLog(
    `[ui] starting ${mode} STRATEGY=${strategy} session ${sessionId}`
  );
  pushLog(
    `[ui] MINT=${mint} | POOL=${pool}${poolResolvedAuto ? " (auto)" : " (manual)"}`
  );
  if (poolResolvedAuto && poolResolveDetail) {
    pushLog(`[ui] pool auto-resolvido: ${poolResolveDetail}`);
  } else if (!poolResolvedAuto && poolResolveDetail) {
    pushLog(`[ui] pool manual validado: ${poolResolveDetail}`);
  }
  if (mode === "live") {
    pushLog(
      liveDryRun() || !hasPrivateKey()
        ? "[ui] LIVE (dry-run / sem key) — nenhuma tx assinada/enviada"
        : "[ui] LIVE — DINHEIRO REAL · key só do .env"
    );
  }
  if (strategy === "auto") {
    pushLog(
      `[ui] Auto: SOL por compra ${cfg.AUTO_BUY_SOL_MIN}–${cfg.AUTO_BUY_SOL_MAX} | drop ${cfg.AUTO_DROP_PCT_MIN}–${cfg.AUTO_DROP_PCT_MAX}% | máx op ${cfg.AUTO_MAX_SOL ?? "0.05"} SOL | lucro mín. venda ${cfg.MIN_PROFIT_SOL ?? "0"} SOL` +
        (Number(cfg.MIN_PROFIT_USD) > 0 ? ` / $${cfg.MIN_PROFIT_USD}` : "") +
        ` | rodada única=${(cfg.AUTO_SINGLE_ROUND ?? "false").toLowerCase() === "true" ? "ON" : "OFF"}` +
        ` | permitir recompras=${(cfg.AUTO_ALLOW_REBUYS ?? "false").toLowerCase() === "true" ? "ON" : "OFF"}`
    );
  }

  const child = spawn(process.execPath, spawnArgs, {
    cwd,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  runtime.child = child;

  insertSession({
    id: sessionId,
    mode,
    status: "running",
    mint,
    pool_address: pool,
    started_at: runtime.startedAt,
    pid: child.pid ?? null,
    ledger_jsonl: join("data", `${sessionId}.jsonl`),
    ledger_csv: join("data", `${sessionId}-trades.csv`),
  });

  const onData = (buf: Buffer) => {
    const text = buf.toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) pushLog(line);
    }
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);

  child.on("exit", (code, signal) => {
    pushLog(`[ui] session exit code=${code} signal=${signal}`);
    const status: SessionStatus =
      signal === "SIGINT" || signal === "SIGTERM"
        ? "stopped"
        : code === 0
          ? "stopped"
          : "error";
    if (runtime.sessionId === sessionId) {
      updateSession(sessionId, {
        status,
        ended_at: new Date().toISOString(),
        pid: null,
        notes: `exit code=${code} signal=${signal}`,
      });
      runtime.child = null;
      runtime.mode = null;
      runtime.lastSessionId = sessionId;
      // Mantém sessionId + logs até o próximo Start (p/ copiar última sessão).
    }
  });

  child.on("error", (err) => {
    pushLog(`[ui] spawn error: ${String(err)}`);
    updateSession(sessionId, {
      status: "error",
      ended_at: new Date().toISOString(),
      notes: String(err),
    });
    runtime.child = null;
    runtime.mode = null;
    runtime.lastSessionId = sessionId;
  });

  return { ok: true, sessionId, poolAddress: pool, poolResolvedAuto };
}

/** @deprecated use startSession("paper") */
export async function startPaperSession(): Promise<{
  ok: boolean;
  sessionId?: string;
  error?: string;
}> {
  return startSession("paper");
}

export async function stopSession(): Promise<{
  ok: boolean;
  error?: string;
}> {
  const child = runtime.child;
  const sessionId = runtime.sessionId;
  if (!child || child.exitCode !== null) {
    const dbRunning = getRunningSession();
    if (dbRunning) {
      updateSession(String(dbRunning.id), {
        status: "stopped",
        ended_at: new Date().toISOString(),
        notes: "stop sem processo vivo (stale)",
      });
    }
    runtime.child = null;
    runtime.mode = null;
    return { ok: true };
  }

  pushLog("[ui] enviando SIGINT (sem flatten lossy — igual Ctrl+C)");
  try {
    child.kill("SIGINT");
  } catch (err) {
    return { ok: false, error: String(err) };
  }

  const exited = await waitForExit(child, 12_000);
  if (!exited) {
    pushLog("[ui] timeout SIGINT — enviando SIGTERM");
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    await waitForExit(child, 5_000);
  }

  if (sessionId) {
    updateSession(sessionId, {
      status: "stopped",
      ended_at: new Date().toISOString(),
      pid: null,
    });
    runtime.lastSessionId = sessionId;
  }
  runtime.child = null;
  runtime.mode = null;
  return { ok: true };
}

/** @deprecated use stopSession */
export const stopPaperSession = stopSession;

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  return new Promise((resolveWait) => {
    if (child.exitCode !== null) {
      resolveWait(true);
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolveWait(false);
    }, ms);
    const onExit = () => {
      cleanup();
      resolveWait(true);
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
    };
    child.on("exit", onExit);
  });
}
