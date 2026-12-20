/**
 * CLI do scanner shadow rotativo (sem execução, nem paper).
 *
 * Uso:
 *   npm run scanner:shadow
 *   npm run scanner:shadow -- --duration-ms 180000 --watchlist 12
 *
 * Env: SCAN_DURATION_MS, SCAN_WATCHLIST, SCAN_DISCOVERY_MS, SCAN_DEX_POLL_MS,
 * SCAN_CANDLE_MS, SCAN_GECKO_BUDGET_PER_MIN, SCAN_DEX_BUDGET_PER_MIN,
 * SCAN_MIN_LIQ_USD, SCAN_MIN_VOL_M5_USD, SCAN_JOURNAL + OPP_* da strategy.
 */
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runScannerShadow } from "./scanner/shadow.js";

const lockDir = join(dirname(fileURLToPath(import.meta.url)), "..", "data-scanner-shadow");
mkdirSync(lockDir, { recursive: true });
const lockPath = join(lockDir, "scanner.lock");
// Lock atômico: criação exclusiva (wx) é a única porta de entrada.
// Lock stale é removido via rename p/ nome único e conferência do PID
// removido — nunca sobrescrever lock de outro executor (corrida entre
// dois starts simultâneos = compra dobrada na mesma carteira).
function pidAlive(pid: number): boolean {
  if (!(pid > 0) || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
for (let attempt = 0; ; attempt++) {
  try {
    const fd = openSync(lockPath, "wx");
    writeFileSync(fd, String(process.pid)); closeSync(fd);
    break; // lock nosso
  } catch (err: any) {
    if (err?.code !== "EEXIST" || attempt >= 10) throw err;
  }
  let pid = NaN;
  try { pid = Number(readFileSync(lockPath, "utf8")); } catch { continue; }
  if (pidAlive(pid)) {
    console.error(`[scanner] já rodando (pid ${pid}) — recusando segundo executor`);
    process.exit(1);
  }
  // Stale: reivindica removendo atomicamente; se o conteúdo removido
  // não é o PID stale lido, era lock novo de outro — restaura e retenta.
  const trash = `${lockPath}.stale-${process.pid}-${attempt}`;
  try { renameSync(lockPath, trash); } catch { continue; }
  let removedPid = NaN;
  try { removedPid = Number(readFileSync(trash, "utf8")); } catch {}
  if (removedPid !== pid && pidAlive(removedPid)) {
    try { linkSync(trash, lockPath); } catch { /* outro já assumiu */ }
    try { rmSync(trash, { force: true }); } catch {}
    console.error(`[scanner] já rodando (pid ${removedPid}) — recusando segundo executor`);
    process.exit(1);
  }
  try { rmSync(trash, { force: true }); } catch {}
}
// Exit só limpa se o lock ainda é nosso (outro pode ter assumido).
process.on("exit", () => {
  try {
    if (Number(readFileSync(lockPath, "utf8")) === process.pid)
      writeFileSync(lockPath, "0");
  } catch {}
});

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function num(name: string, fallback: number, cli?: string): number {
  const raw = cli ?? process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} inválido: ${raw}`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.toLowerCase();
  if (raw === undefined) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return fallback;
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const durationMs = Math.min(
  240 * 60_000,
  Math.max(10_000, num("SCAN_DURATION_MS", 45 * 60_000, arg("--duration-ms")))
);

const summary = await runScannerShadow({
  durationMs,
  watchlistSize: Math.min(
    20,
    Math.max(1, Math.floor(num("SCAN_WATCHLIST", 12, arg("--watchlist"))))
  ),
  discoveryMs: Math.max(15_000, num("SCAN_DISCOVERY_MS", 120_000)),
  dexPollMs: Math.max(5_000, num("SCAN_DEX_POLL_MS", 5_000)), // 5s: preço de slot/decisão 2x fresco; orçamento Dex 30/min comporta (poll 12/min + discovery ~3/min)
  candleMs: Math.max(20_000, num("SCAN_CANDLE_MS", 150_000)),
  hotCandleMs: Math.max(15_000, num("SCAN_HOT_CANDLE_MS", 45_000)),
  geckoBudgetPerMin: Math.max(1, num("SCAN_GECKO_BUDGET_PER_MIN", 10)),
  dexBudgetPerMin: Math.max(1, num("SCAN_DEX_BUDGET_PER_MIN", 30)),
  minLiquidityUsd: Math.max(0, num("SCAN_MIN_LIQ_USD", 5_000)),
  minVolumeM5Usd: Math.max(0, num("SCAN_MIN_VOL_M5_USD", 1_500)),
  geckoDiscoveryPages: Math.min(
    5,
    Math.max(0, Math.floor(num("SCAN_GECKO_DISCOVERY_PAGES", 2)))
  ),
  profitTargetSol: num("SCAN_PROFIT_TARGET_SOL", 0, arg("--profit-target-sol")),
  baseLotSol: Math.min(5, Math.max(0.01, num("SCAN_BASE_LOT_SOL", 0.10, arg("--base-lot-sol")))),
  endPolicy: (["sell-all", "hold", "continue"].includes(arg("--end-policy") ?? "")
    ? arg("--end-policy") : "sell-all") as "sell-all" | "hold" | "continue",
  allowedProfiles: (arg("--profiles") ?? process.env.SCAN_PROFILES ?? "fluxo").split(",").map((x) => x.trim()).filter(Boolean),
  paper: process.argv.includes("--paper") || process.argv.includes("--live"),
  live: process.argv.includes("--live"),
  journalPath:
    arg("--journal") ??
    (process.env.SCAN_JOURNAL || undefined) ??
    `data-scanner-shadow/shadow-${stamp}.jsonl`,
  opportunity: {
    minVol10Usd: num("OPP_MIN_VOL10_USD", 15_000),
    minTrend10Pct: num("OPP_MIN_TREND10_PCT", -5),
    minDipPct: num("OPP_MIN_DIP_PCT", 5),
    maxDipPct: num("OPP_MAX_DIP_PCT", 45),
    minScore: num("OPP_MIN_SCORE", 60),
    strongScore: num("OPP_STRONG_SCORE", 75),
    minBurstVolAccel: num("OPP_MIN_BURST_VOL_ACCEL", 0.8),
    minBurstBuyPressure: num("OPP_MIN_BURST_BUY_PRESSURE", 0.55),
    weakBurstMinScore: num("OPP_WEAK_BURST_MIN_SCORE", 65),
    requireVolAccelBurst: bool("OPP_REQUIRE_VOL_ACCEL_BURST", true),
    v2: bool("OPP_V2", true),
    minAmplitudePct: num("OPP_MIN_AMPLITUDE_PCT", 4),
    minMicroDipPct: num("OPP_MIN_MICRO_DIP_PCT", 12),
    maxMicroDipPct: num("OPP_MAX_MICRO_DIP_PCT", 35),
    maxPosInRange: num("OPP_MAX_POS_IN_RANGE", 0.6),
  },
});

console.log("[shadow] resumo", JSON.stringify(summary, null, 2));
