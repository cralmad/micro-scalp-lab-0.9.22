/**
 * Smoke: reconcile inventário ↔ saldo on-chain + reserva multi-fatia.
 * npm run smoke:inventory-reconcile
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.MODE = "paper";
process.env.STRATEGY = "grid";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const {
  emptyInventory,
  pushSlice,
  reconcileInventoryToOnChain,
  reservedTokensRawExcept,
  claimedTokensRaw,
  totalCostSol,
  sliceCount,
} = await import(pathToFileURL(resolve(ROOT, "src/risk/inventory.ts")).href);
const { simulatePaperFill } = await import(
  pathToFileURL(resolve(ROOT, "src/execution/paper.ts")).href
);

const inv = emptyInventory();
const fill1 = simulatePaperFill({
  side: "buy",
  midUsd: 1,
  notionalUsd: 1,
  reason: "t1",
});
fill1.tokensRaw = "1000";
fill1.costSol = 0.01;
const s1 = pushSlice(inv, fill1, 1);

const fill2 = simulatePaperFill({
  side: "buy",
  midUsd: 0.9,
  notionalUsd: 1,
  reason: "t2",
});
fill2.tokensRaw = "800";
fill2.costSol = 0.012;
const s2 = pushSlice(inv, fill2, 2);

assert.equal(claimedTokensRaw(inv), 1800n);
assert.equal(reservedTokensRawExcept(inv, s2.id), 1000n);
assert.equal(reservedTokensRawExcept(inv, s1.id), 800n);
assert.ok(Math.abs(totalCostSol(inv) - 0.022) < 1e-12);

// Clamp multi-fatia: topo quer 800, bal=1500, reserve=1000 → available 500
// (simula lógica de live clamp)
function clampSell(wanted, bal, reserve) {
  let available = bal;
  if (reserve > 0n) {
    const afterReserve = bal > reserve ? bal - reserve : 0n;
    if (afterReserve > 0n) available = afterReserve;
    else if (wanted <= bal) available = wanted;
    else available = bal;
  }
  return wanted <= available ? wanted : available;
}
assert.equal(clampSell(800n, 1500n, 1000n), 500n);
assert.equal(clampSell(800n, 2000n, 1000n), 800n);
assert.equal(clampSell(1000n, 800n, 0n), 800n);

// Reconcile: bal=0 → drop all
const invGhost = emptyInventory();
pushSlice(invGhost, { ...fill1, id: "g1", tokensRaw: "100" }, 1);
const r0 = reconcileInventoryToOnChain(invGhost, 0n);
assert.equal(sliceCount(invGhost), 0);
assert.equal(r0.dropped.length, 1);

// Reconcile: claimed 1800, bal 1200 → shrink topo 800→200
const inv2 = emptyInventory();
const a = pushSlice(
  inv2,
  { ...fill1, id: "a", tokensRaw: "1000", costSol: 0.01 },
  1
);
const b = pushSlice(
  inv2,
  { ...fill2, id: "b", tokensRaw: "800", costSol: 0.012 },
  2
);
void a;
const r1 = reconcileInventoryToOnChain(inv2, 1200n);
assert.equal(sliceCount(inv2), 2);
assert.equal(b.tokensRaw, "200");
assert.equal(r1.shrunk.length, 1);
assert.equal(claimedTokensRaw(inv2), 1200n);

// Reconcile: bal 500 → drop topo (800) then shrink L1 1000→500
const inv3 = emptyInventory();
pushSlice(inv3, { ...fill1, id: "c", tokensRaw: "1000" }, 1);
pushSlice(inv3, { ...fill2, id: "d", tokensRaw: "800" }, 2);
const r2 = reconcileInventoryToOnChain(inv3, 500n);
assert.equal(r2.dropped.length, 1);
assert.equal(sliceCount(inv3), 1);
assert.equal(inv3.slices[0].tokensRaw, "500");
assert.equal(claimedTokensRaw(inv3), 500n);

console.log("inventory-reconcile-smoke OK");
