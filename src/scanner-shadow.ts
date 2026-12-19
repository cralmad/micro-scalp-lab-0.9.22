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
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runScannerShadow } from "./scanner/shadow.js";

const lockDir = join(dirname(fileURLToPath(import.meta.url)), "..", "data-scanner-shadow");
mkdirSync(lockDir, { recursive: true });
const lockPath = join(lockDir, "scanner.lock");
if (existsSync(lockPath)) {
  const pid = Number(readFileSync(lockPath, "utf8"));
  let alive = false;
  try { process.kill(pid, 0); alive = pid > 0 && pid !== process.pid; } catch { alive = false; }
  if (alive) { console.error(`[scanner] já rodando (pid ${pid}) — recusando segundo executor`); process.exit(1); }
}
try { const fd = openSync(lockPath, "wx"); writeFileSync(fd, String(process.pid)); closeSync(fd); }
catch { writeFileSync(lockPath, String(process.pid)); }
process.on("exit", () => { try { writeFileSync(lockPath, "0"); } catch {} });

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
  dexPollMs: Math.max(5_000, num("SCAN_DEX_POLL_MS", 10_000)),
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
