/**
 * Smoke anti-cascata: cooldown + MAX_REBUYS_PER_DUMP; âncora = fill.
 * Uso: npm run smoke:rules-cascade
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.MODE = "paper";
process.env.REBUY_COOLDOWN_MS = "15000";
process.env.MAX_REBUYS_PER_DUMP = "1";
process.env.DUMP_RECOVERY_PCT = "2";
process.env.SELL_1_RISE_PCT = "8";
process.env.SELL_2_RISE_PCT = "8";
process.env.INITIAL_BUY_USD = "1.5";
process.env.REBUY_1_DROP_PCT = "4";
process.env.REBUY_1_USD = "1.5";
process.env.REBUY_2_DROP_PCT = "6";
process.env.REBUY_2_USD = "2";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { evaluateGrid, rebuyTriggerPrice } = await import(
  pathToFileURL(resolve(ROOT, "src/signals/rules.ts")).href
);
const { emptyInventory, pushSlice } = await import(
  pathToFileURL(resolve(ROOT, "src/risk/inventory.ts")).href
);

function tick(priceUsd) {
  return {
    ts: Date.now(),
    priceUsd,
    liquidityUsd: 50_000,
    quoteReserveSol: 100,
    volumeH1Usd: null,
    pairAddress: null,
    source: "dexscreener",
  };
}

function fakeFill(fillUsd, midUsd = fillUsd) {
  return {
    id: `f-${fillUsd}`,
    ts: Date.now() - 1000,
    side: "buy",
    midUsd,
    fillUsd,
    notionalUsd: 1.5,
    feePct: 0.0125,
    feeUsd: 0.02,
    slipPct: 0.004,
    tokens: 1000,
    reason: "test",
  };
}

const inv = emptyInventory();
// Fill pior que mid — âncora de rebuy deve ser FILL 0.50, não mid 0.48
pushSlice(inv, fakeFill(0.5, 0.48), 1);

const fillAnchor = 0.5;
const trigger4 = rebuyTriggerPrice(fillAnchor, 4);
assert.ok(Math.abs(trigger4 - 0.48) < 1e-12);

// Dump suficiente para REBUY_1, mas cooldown ativo
const dCd = evaluateGrid(tick(0.47), inv, true, 0, {
  nowMs: 10_000,
  lastBuyAtMs: 0, // buy há 10s? wait lastBuyAtMs=0 means no cooldown if 0
  rebuysSinceLastSell: 0,
});
// lastBuyAtMs=0 → cooldown skipped (no prior buy ts). Set recent buy:
const dCd2 = evaluateGrid(tick(0.47), inv, true, 0, {
  nowMs: 10_000,
  lastBuyAtMs: 5_000, // 5s ago, cd=15s
  rebuysSinceLastSell: 0,
});
assert.equal(dCd2.action, "hold");
assert.match(dCd2.reason, /cooldown/i);

// Cooldown ok → rebuy
const dRebuy = evaluateGrid(tick(0.47), inv, true, 0, {
  nowMs: 20_000,
  lastBuyAtMs: 1_000,
  rebuysSinceLastSell: 0,
});
assert.equal(dRebuy.action, "rebuy");
assert.equal(dRebuy.level, 2);

// Já 1 rebuy no dump → bloqueia L3 mesmo com preço mais baixo
const inv2 = emptyInventory();
pushSlice(inv2, fakeFill(0.5), 1);
pushSlice(inv2, fakeFill(0.47), 2);
const dMax = evaluateGrid(tick(0.43), inv2, true, 0, {
  nowMs: 60_000,
  lastBuyAtMs: 1_000,
  rebuysSinceLastSell: 1,
});
assert.equal(dMax.action, "hold");
assert.match(dMax.reason, /MAX_REBUYS_PER_DUMP/);

// Trigger usa fill 0.5, não mid 0.48: preço 0.485 não deve rebuy (drop desde fill ~3%)
const dMidTrap = evaluateGrid(tick(0.485), inv, true, 0, {
  nowMs: 60_000,
  lastBuyAtMs: 1_000,
  rebuysSinceLastSell: 0,
});
assert.equal(dMidTrap.action, "hold");
assert.match(dMidTrap.reason, /fill=/);

console.log("smoke:rules-cascade OK", {
  trigger4,
  cooldownBlocked: true,
  maxRebuysBlocked: true,
  fillAnchorNotMid: true,
});
