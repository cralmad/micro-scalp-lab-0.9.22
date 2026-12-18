/**
 * Smoke: após vender a última fatia, hold acima de −REENTRY%; buy após −REENTRY%.
 * Uso: npm run smoke:rules-reentry
 */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

process.env.REENTRY_DROP_PCT = "4";
process.env.INITIAL_BUY_USD = "1.5";
process.env.MODE = "paper";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { evaluateGrid, reentryTriggerPrice } = await import(
  pathToFileURL(resolve(ROOT, "src/signals/rules.ts")).href
);
const { emptyInventory } = await import(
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

const exitFill = 0.5;
const trigger = reentryTriggerPrice(exitFill, 4);
assert.ok(Math.abs(trigger - 0.48) < 1e-12, `trigger 0.48 got ${trigger}`);

const inv = emptyInventory();

// Start: compra imediata
const d0 = evaluateGrid(tick(0.5), inv, false, 0, 0);
assert.equal(d0.action, "buy_initial");

// Flat sem âncora → hold
const dFlatNoAnchor = evaluateGrid(tick(0.4), inv, true, 0, 0);
assert.equal(dFlatNoAnchor.action, "hold");
assert.match(dFlatNoAnchor.reason, /sem fatias/);

// Flat com âncora, preço ainda alto (−2%) → hold aguardando
const dWait = evaluateGrid(tick(0.49), inv, true, 0, exitFill);
assert.equal(dWait.action, "hold");
assert.match(dWait.reason, /aguardando reentrada/);

// −4% exato → reentry
const dRe = evaluateGrid(tick(0.48), inv, true, 0, exitFill);
assert.equal(dRe.action, "reentry");
assert.equal(dRe.level, 1);
assert.equal(dRe.notionalUsd, 1.5);
assert.match(dRe.reason, /reentrada/);

// Abaixo de −4% → reentry
const dDeep = evaluateGrid(tick(0.45), inv, true, 0, exitFill);
assert.equal(dDeep.action, "reentry");

console.log("smoke:rules-reentry OK", {
  trigger,
  waitAt: 0.49,
  reentryAt: 0.48,
});
