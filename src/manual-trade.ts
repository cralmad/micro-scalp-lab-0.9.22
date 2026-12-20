/**
 * CLI do trade manual (entrada manual de oportunidade + dossiê).
 * Uso: npm run manual -- --mode paper|live-dry|live
 * Normalmente iniciado pela UI (aba Manual). Compartilha o scanner.lock
 * com o automático: os dois NUNCA rodam ao mesmo tempo (mesma carteira).
 * Parar (SIGINT/stop-request) para de monitorar e NÃO vende.
 */
import {
  closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync,
  rmSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";

loadEnv();

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const modeArg = process.argv[process.argv.indexOf("--mode") + 1] || "paper";
if (!["paper", "live-dry", "live"].includes(modeArg)) {
  console.error(`[manual] --mode inválido: ${modeArg} (paper|live-dry|live)`);
  process.exit(1);
}
const mode = modeArg as "paper" | "live-dry" | "live";

// Env ANTES de importar runtime/config (appConfig congela no boot).
if (mode === "paper") {
  process.env.MODE = "paper";
  process.env.LIVE_DRY_RUN = "true";
} else {
  process.env.MODE = "live";
  process.env.SCANNER_LIVE_CONFIRM = "1";
  process.env.LIVE_DRY_RUN = mode === "live-dry" ? "true" : "false";
}
if (mode === "live" && !process.env.PRIVATE_KEY && !process.env.SOLANA_PRIVATE_KEY) {
  console.error("[manual] LIVE REAL exige PRIVATE_KEY no .env local");
  process.exit(1);
}

// Mesmo lock atômico do scanner automático (src/scanner-shadow.ts).
const lockDir = process.env.SCANNER_DATA_DIR || join(root, "data-scanner-shadow");
mkdirSync(lockDir, { recursive: true });
const lockPath = join(lockDir, "scanner.lock");
function pidAlive(pid: number): boolean {
  if (!(pid > 0) || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
for (let attempt = 0; ; attempt++) {
  try {
    const fd = openSync(lockPath, "wx");
    writeFileSync(fd, String(process.pid)); closeSync(fd);
    break;
  } catch (err: any) {
    if (err?.code !== "EEXIST" || attempt >= 10) throw err;
  }
  let pid = NaN;
  try { pid = Number(readFileSync(lockPath, "utf8")); } catch { continue; }
  if (pidAlive(pid)) {
    console.error(`[manual] outro executor rodando (pid ${pid}) — manual e automático não rodam juntos`);
    process.exit(1);
  }
  const trash = `${lockPath}.stale-${process.pid}-${attempt}`;
  try { renameSync(lockPath, trash); } catch { continue; }
  let removedPid = NaN;
  try { removedPid = Number(readFileSync(trash, "utf8")); } catch {}
  if (removedPid !== pid && pidAlive(removedPid)) {
    try { linkSync(trash, lockPath); } catch {}
    try { rmSync(trash, { force: true }); } catch {}
    console.error(`[manual] outro executor rodando (pid ${removedPid})`);
    process.exit(1);
  }
  try { rmSync(trash, { force: true }); } catch {}
}
process.on("exit", () => {
  try {
    if (Number(readFileSync(lockPath, "utf8")) === process.pid)
      writeFileSync(lockPath, "0");
  } catch {}
});

// Reafirma o modo depois do .env (o .env não pode rebaixar um LIVE
// confirmado na UI nem promover paper a live).
if (mode === "paper") { process.env.MODE = "paper"; process.env.LIVE_DRY_RUN = "true"; }
else {
  process.env.MODE = "live";
  process.env.SCANNER_LIVE_CONFIRM = "1";
  process.env.LIVE_DRY_RUN = mode === "live-dry" ? "true" : "false";
}

const { runManual } = await import("./manual/runtime.js");
const dataDir = process.env.MANUAL_DATA_DIR || join(root, "data-manual");
await runManual({ dataDir, mode });
