/**
 * Smoke 0.9.14 — fill sanity + rpc_stale soft-pause holding.
 * npm run smoke:fill-sanity
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.MODE = "paper";
process.env.FILL_SANITY_MAX_RATIO = "10";
process.env.RPC_STALE_MS = "1000";
process.env.RPC_STALE_HOLD_MULTIPLIER = "3";
// kill-switch só avalia rpc_stale se HELIUS_RPC_URL real (não placeholder).
process.env.HELIUS_RPC_URL = "https://mainnet.helius-rpc.com/?api-key=smoke-test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const {
  sanitizeFillAgainstMid,
  isImpossibleFill,
} = await import(
  pathToFileURL(resolve(ROOT, "src/execution/fill-sanity.ts")).href
);
const { evaluateKillSwitch } = await import(
  pathToFileURL(resolve(ROOT, "src/risk/kill-switch.ts")).href
);
const { emptyInventory, pushSlice, lastSlice } = await import(
  pathToFileURL(resolve(ROOT, "src/risk/inventory.ts")).href
);
const { isTransientQuoteError } = await import(
  pathToFileURL(resolve(ROOT, "src/market/jupiter-quote.ts")).href
);
const { isRetryableHttpError } = await import(
  pathToFileURL(resolve(ROOT, "src/market/http-retry.ts")).href
);

const mid = 1e-5;
const okFill = {
  id: "ok",
  ts: Date.now(),
  side: "buy",
  midUsd: mid,
  fillUsd: mid * 1.3,
  notionalUsd: 2,
  feePct: 0,
  feeUsd: 0,
  slipPct: 0,
  tokens: 100,
  reason: "t",
  mode: "paper",
};
const badFill = {
  ...okFill,
  id: "bad",
  fillUsd: mid * 40, // 40× mid — impossível (sessão 134021)
};

assert.equal(isImpossibleFill(badFill.fillUsd, mid, 10), true);
assert.equal(isImpossibleFill(okFill.fillUsd, mid, 10), false);

const sOk = sanitizeFillAgainstMid(okFill, mid);
assert.equal(sOk.ok, true);
assert.equal(sOk.corrected, false);

const sBad = sanitizeFillAgainstMid(badFill, mid);
assert.equal(sBad.ok, false);
assert.equal(sBad.corrected, true);
assert.ok(Math.abs(sBad.fill.fillUsd - mid) < mid * 1e-9);
assert.ok((sBad.ratio ?? 0) > 10);

// pushSlice corrige âncora
const inv = emptyInventory();
pushSlice(inv, badFill, 2);
const top = lastSlice(inv);
assert.ok(top);
assert.ok(Math.abs(top.buyPriceUsd - mid) < mid * 1e-9);

// Transient quote
assert.equal(isTransientQuoteError("jupiter sell-all fail: fetch failed"), true);
assert.equal(isTransientQuoteError("TypeError: fetch failed"), true);
assert.equal(isRetryableHttpError(new Error("fetch failed")), true);
assert.equal(isTransientQuoteError("tokenAmountRaw obrigatório no sell"), false);

// rpc_stale: FLAT → kill; holding → soft-pause
const tick = {
  ts: Date.now(),
  priceUsd: mid,
  liquidityUsd: 50_000,
  quoteReserveSol: 100,
  volumeH1Usd: null,
  pairAddress: null,
  source: "dexscreener",
};
const base = {
  tick,
  sessionStartedAt: Date.now() - 5_000,
  pnlUsd: 0,
  lossesStreak: 0,
  liqHistory: [],
  lastRpcOkAt: Date.now() - 60_000, // bem stale
  jupiterFailStreak: 0,
  lastImpactPct: null,
};

const flatKill = evaluateKillSwitch({ ...base, hasOpenInventory: false });
assert.equal(flatKill.kill, true);
assert.equal(flatKill.reason, "rpc_stale");

const holdPause = evaluateKillSwitch({ ...base, hasOpenInventory: true });
assert.equal(holdPause.kill, false);
assert.equal(holdPause.softPause, true);
assert.equal(holdPause.reason, "rpc_stale");

console.log("fill-sanity-smoke OK");
