/**
 * Smoke da UI: paper OK; live exige confirm + env; dry-run curto se possível.
 * Uso: npm run smoke:ui
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8791;
const HOST = "127.0.0.1";
const BASE = `http://${HOST}:${PORT}`;
const SQLITE = resolve(ROOT, "data", "lab-smoke.sqlite");

function cleanDb() {
  for (const p of [SQLITE, `${SQLITE}-wal`, `${SQLITE}-shm`, `${SQLITE}.bak`, `${SQLITE}.lock`]) {
    if (existsSync(p)) unlinkSync(p);
  }
}

async function waitHealth(ms = 15000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      /* retry */
    }
    await sleep(300);
  }
  throw new Error("UI não respondeu /api/health a tempo");
}

cleanDb();

const child = spawn(
  process.execPath,
  [resolve(ROOT, "node_modules/tsx/dist/cli.mjs"), resolve(ROOT, "ui/server.ts")],
  {
    cwd: ROOT,
    env: {
      ...process.env,
      UI_PORT: String(PORT),
      UI_HOST: HOST,
      UI_SQLITE_PATH: SQLITE,
      SQLITE_PATH: SQLITE,
      // Sem key/helius reais no smoke padrão — live deve falhar com msg clara
      HELIUS_RPC_URL: "",
      PRIVATE_KEY: "",
      SOLANA_PRIVATE_KEY: "",
      LIVE_DRY_RUN: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }
);

let out = "";
child.stdout.on("data", (b) => {
  out += b.toString();
});
child.stderr.on("data", (b) => {
  out += b.toString();
});

let failed = false;
try {
  await waitHealth();

  // P0: POST sem header CSRF → 403; Host inválido → 403.
  const noCsrf = await fetch(`${BASE}/api/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (noCsrf.status !== 403) {
    throw new Error(`POST sem CSRF deveria ser 403, veio ${noCsrf.status}`);
  }
  const { request } = await import("node:http");
  const badHostStatus = await new Promise((resolveStatus, reject) => {
    const req = request(
      { host: HOST, port: PORT, path: "/api/health", headers: { Host: "evil.example" } },
      (res) => {
        res.resume();
        resolveStatus(res.statusCode);
      }
    );
    req.on("error", reject);
    req.end();
  });
  if (badHostStatus !== 403) {
    throw new Error(`Host inválido deveria ser 403, veio ${badHostStatus}`);
  }

  const cfgRes = await fetch(`${BASE}/api/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": "1" },
    body: JSON.stringify({
      MINT: "9CpKSjqL3dgfoZoiWKLo3cJZdAEHTHVL2m1XsSqxsbXd",
      INITIAL_BUY_USD: "1.5",
      SESSION_MAX_MS: "25000",
      POLL_INTERVAL_MS: "4000",
      USE_JUPITER_GATE: "false",
      MIN_LIQ_USD: "1",
      LIQ_DROP_PCT: "99",
      PRIVATE_KEY: "SHOULD_BE_IGNORED",
    }),
  });
  const cfgJson = await cfgRes.json();
  if (!cfgJson.ok) throw new Error("config save falhou");
  if (cfgJson.config.PRIVATE_KEY) {
    throw new Error("PRIVATE_KEY vazou para config — falha de segurança");
  }

  // Live sem confirmação → 400
  const noAck = await fetch(`${BASE}/api/session/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": "1" },
    body: JSON.stringify({ mode: "live" }),
  });
  if (noAck.status !== 400) {
    throw new Error(`live sem confirm deveria ser 400, veio ${noAck.status}`);
  }
  const noAckJson = await noAck.json();
  if (!/confirma/i.test(String(noAckJson.error || ""))) {
    throw new Error(`live sem confirm msg inesperada: ${JSON.stringify(noAckJson)}`);
  }

  // Live com confirm mas sem HELIUS/key → 400 claro
  const noEnv = await fetch(`${BASE}/api/session/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": "1" },
    body: JSON.stringify({ mode: "live", confirmLive: true }),
  });
  if (noEnv.status !== 400) {
    throw new Error(`live sem env deveria ser 400, veio ${noEnv.status}`);
  }
  const noEnvJson = await noEnv.json();
  if (!/HELIUS|PRIVATE_KEY|LIVE_DRY_RUN/i.test(String(noEnvJson.error || ""))) {
    throw new Error(`live sem env msg inesperada: ${JSON.stringify(noEnvJson)}`);
  }

  const startRes = await fetch(`${BASE}/api/session/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": "1" },
    body: JSON.stringify({ mode: "paper" }),
  });
  const startJson = await startRes.json();
  if (!startJson.ok) throw new Error(`start paper falhou: ${JSON.stringify(startJson)}`);

  await sleep(12000);

  const stopRes = await fetch(`${BASE}/api/session/stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": "1" },
    body: "{}",
  });
  const stopJson = await stopRes.json();
  if (!stopJson.ok) throw new Error(`stop falhou: ${JSON.stringify(stopJson)}`);

  await sleep(1500);

  const lastLogRes = await fetch(`${BASE}/api/session/last-log`);
  const lastLog = await lastLogRes.json();
  if (!lastLog.ok || !lastLog.sessionId || !String(lastLog.text || "").trim()) {
    throw new Error(`last-log falhou: ${JSON.stringify(lastLog)}`);
  }
  if (lastLog.sessionId !== startJson.sessionId) {
    throw new Error(
      `last-log sessionId mismatch: ${lastLog.sessionId} ≠ ${startJson.sessionId}`
    );
  }

  if (!existsSync(SQLITE)) throw new Error("SQLite não criado");

  const { openSqlJsReadonly } = await import(
    pathToFileURL(resolve(ROOT, "src/ledger/sqljs-db.ts")).href
  );
  const db = openSqlJsReadonly(SQLITE);
  const sessions = db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get();
  const configRows = db.prepare(`SELECT COUNT(*) AS c FROM config`).get();
  db.close();
  if (!sessions?.c) throw new Error("nenhuma sessão no SQLite");
  if (!configRows?.c) throw new Error("config vazia");

  console.log("smoke:ui OK", {
    sessions: sessions.c,
    configRows: configRows.c,
    sessionId: startJson.sessionId,
    lastLogSource: lastLog.source,
    lastLogBytes: String(lastLog.text).length,
    liveBlockedWithoutAck: true,
    liveBlockedWithoutEnv: true,
  });
} catch (err) {
  failed = true;
  console.error("smoke:ui FALHOU:", err);
  console.error("--- server output ---\n", out.slice(-4000));
} finally {
  child.kill("SIGTERM");
  await sleep(500);
  try {
    child.kill("SIGKILL");
  } catch {
    /* ignore */
  }
  process.exit(failed ? 1 : 0);
}
