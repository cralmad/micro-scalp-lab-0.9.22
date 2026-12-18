/**
 * Smoke UI live dry-run: HELIUS fake (não placeholder) + LIVE_DRY_RUN, sem key.
 * Uso: npm run smoke:ui-live-dry
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8792;
const HOST = "127.0.0.1";
const BASE = `http://${HOST}:${PORT}`;
const SQLITE = resolve(ROOT, "data", "lab-live-dry-smoke.sqlite");

function cleanDb() {
  for (const p of [SQLITE, `${SQLITE}-wal`, `${SQLITE}-shm`]) {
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
      // URL “real” o bastante para passar heliusConfigured (sem COLE_SUA_KEY)
      HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=smoke-ui-live-dry",
      PRIVATE_KEY: "",
      SOLANA_PRIVATE_KEY: "",
      LIVE_DRY_RUN: "true",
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

  await fetch(`${BASE}/api/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      MINT: "9CpKSjqL3dgfoZoiWKLo3cJZdAEHTHVL2m1XsSqxsbXd",
      INITIAL_BUY_USD: "1.5",
      SESSION_MAX_MS: "20000",
      POLL_INTERVAL_MS: "4000",
      USE_JUPITER_GATE: "false",
      MIN_LIQ_USD: "1",
      LIQ_DROP_PCT: "99",
      MODE: "live",
    }),
  });

  const startRes = await fetch(`${BASE}/api/session/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "live", confirmLive: true }),
  });
  const startJson = await startRes.json();
  if (!startJson.ok) {
    throw new Error(`start live dry falhou: ${JSON.stringify(startJson)}`);
  }
  if (startJson.mode !== "live") {
    throw new Error(`mode esperado live, veio ${startJson.mode}`);
  }

  await sleep(8000);

  const stopRes = await fetch(`${BASE}/api/session/stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const stopJson = await stopRes.json();
  if (!stopJson.ok) throw new Error(`stop falhou: ${JSON.stringify(stopJson)}`);

  console.log("smoke:ui-live-dry OK", {
    sessionId: startJson.sessionId,
    liveDryRun: startJson.liveEnv?.liveDryRun,
  });
} catch (err) {
  failed = true;
  console.error("smoke:ui-live-dry FALHOU:", err);
  console.error("--- server output ---\n", out.slice(-5000));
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
