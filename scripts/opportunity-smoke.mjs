// Smoke offline do padrão vencedor: gates de entrada, burst score e saídas.
import assert from "node:assert";
import {
  evaluateOpportunity,
  evaluateOpportunityExit,
} from "../src/signals/opportunity.ts";

const cfg = {
  minVol10Usd: 15_000, minTrend10Pct: -5, minDipPct: 5,
  maxDipPct: 45, minScore: 60, strongScore: 75,
  minBurstVolAccel: 0.8, minBurstBuyPressure: 0.55, weakBurstMinScore: 65, requireVolAccelBurst: true, v2: false,
  minAmplitudePct: 4, minMicroDipPct: 5, maxMicroDipPct: 35, maxPosInRange: 0.6,
};
const exitCfg = {
  takeProfitPct: 5.5, stopLossPct: 8, timeStopMs: 12 * 60_000,
  trailingArmPct: 8, trailingGivebackPp: 4,
  breakevenArmPct: 4, breakevenFloorPct: 0.5,
};
const mk = (closes, vol = 3_000, spread = 0.06) =>
  closes.map((c, i) => ({
    ts: 1_700_000_000 + i * 60,
    open: i === 0 ? c : closes[i - 1],
    high: c * (1 + spread / 2), low: c * (1 - spread / 2),
    close: c, volumeUsd: Array.isArray(vol) ? vol[i] : vol,
  }));
const flow = {
  volumeM5Usd: 20_000, volumeH1Usd: 120_000,
  buysM5: 90, sellsM5: 50, buysH1: 600, sellsH1: 500,
  priceChangeM5Pct: 4, priceChangeH1Pct: 18, liquidityUsd: 40_000,
};

// 1) Oscilação viva + dip: sobe, corrige ~12% do topo, volume acelera.
const winner = mk(
  [100, 108, 118, 126, 132, 128, 122, 118, 117, 118.5],
  [2000, 2500, 3000, 3500, 4000, 3000, 2500, 2800, 4200, 6500]
);
const v1 = evaluateOpportunity(winner, flow, cfg);
assert.equal(v1.pass, true, `padrão vencedor deveria passar: ${v1.detail}`);
assert.ok(v1.score >= 60, v1.detail);

// 2) Chasing no topo: dip <5% → rejeita mesmo com volume.
const chasing = mk([100, 105, 110, 115, 120, 124, 127, 129, 130, 131], 4_000);
const v2 = evaluateOpportunity(chasing, flow, cfg);
assert.equal(v2.pass, false);
assert.ok(v2.fails.some((f) => f.includes("chasing")), v2.detail);

// 3) Faca caindo: tendência 10m << -5% → rejeita.
const knife = mk([130, 124, 118, 112, 106, 100, 95, 91, 88, 86], 4_000);
const v3 = evaluateOpportunity(knife, flow, cfg);
assert.equal(v3.pass, false);
assert.ok(v3.fails.some((f) => f.includes("faca")), v3.detail);

// 4) Sem volume: oscilação morta → rejeita.
const dead = mk([100, 108, 118, 126, 132, 128, 122, 118, 117, 118.5], 300);
const v4 = evaluateOpportunity(dead, flow, cfg);
assert.equal(v4.pass, false);
assert.ok(v4.fails.some((f) => f.includes("vol10")), v4.detail);

// 5) Burst aumenta score vs mesmo preço sem fluxo/aceleração.
const flatVol = mk([100, 108, 118, 126, 132, 128, 122, 118, 117, 118.5], 3_200);
const v5 = evaluateOpportunity(flatVol, null, cfg);
assert.ok(v1.score > v5.score, `burst deveria pontuar mais: ${v1.score} vs ${v5.score}`);

// 6) Burst fraco (caso SAKURA trade 1): volume/tendência/dip ok, mas
// volAccel ~0 e buy pressure 50% → rejeita mesmo com score alto.
const noBurstFlow = { ...flow, buysM5: 50, sellsM5: 50 };
const fadingVol = mk(
  [100, 108, 118, 126, 132, 128, 122, 118, 117, 118.5],
  [5000, 4500, 4000, 3500, 3000, 2500, 2000, 1500, 1000, 500]
);
const v6 = evaluateOpportunity(fadingVol, noBurstFlow, cfg);
assert.equal(v6.pass, false, v6.detail);
assert.ok(v6.fails.some((f) => f.includes("burst")), v6.detail);
// Hipótese snapshots: buy pressure sozinha NÃO resgata (anti-preditiva).
const v7 = evaluateOpportunity(fadingVol, flow, cfg);
assert.equal(v7.pass, false, v7.detail);
assert.ok(v7.fails.some((f) => f.includes("burst fraco")), v7.detail);
// Modo legado (requireVolAccelBurst=false): buy pressure volta a resgatar.
const v8 = evaluateOpportunity(fadingVol, flow, {
  ...cfg, requireVolAccelBurst: false,
});
assert.ok(!v8.fails.some((f) => f.includes("burst fraco")), v8.detail);

// V2: gates físicos, sem score/burst — winner passa; chasing falha.
const cfgV2 = { ...cfg, v2: true };
const v2winner = mk(
  [100, 108, 118, 126, 132, 128, 124, 126, 122, 114],
  [2000, 2500, 3000, 3500, 4000, 3000, 2500, 2800, 4200, 6500]
);
const vv1 = evaluateOpportunity(v2winner, null, cfgV2);
assert.equal(vv1.pass, true, vv1.detail);
const vv2 = evaluateOpportunity(chasing, null, cfgV2);
assert.equal(vv2.pass, false, vv2.detail);
const vv3 = evaluateOpportunity(dead, null, cfgV2);
assert.equal(vv3.pass, false, vv3.detail);

// Saídas
const ex = (netPct, peakNetPct, heldMs) =>
  evaluateOpportunityExit({ netPct, peakNetPct, heldMs, cfg: exitCfg });
assert.equal(ex(5.6, 5.6, 60_000).kind, "take_profit");
assert.equal(ex(-8.1, 0, 60_000).kind, "hard_stop");
assert.equal(ex(-2, 1, 12 * 60_000).kind, "time_stop");
assert.equal(ex(5, 9.5, 300_000).kind, "trailing");
assert.equal(ex(0.2, 4.5, 300_000).kind, "breakeven_protect");
assert.equal(ex(2, 2, 120_000).kind, "hold");
assert.equal(ex(6, 6, 13 * 60_000).kind, "take_profit", "TP antes do time-stop");

console.log("opportunity-smoke OK", { winnerScore: v1.score, noBurstScore: v5.score });
