/**
 * Smoke modo Auto v0.9.14 — recompra vs última + lucro por custo + reentrada vs exit
 * + abort de sell-all parcial + gate margem em retry + lucro mín. venda total
 * + helpers ATA close (Token/Token-2022 ix) + rent no custoOp (contábil)
 * + AUTO_SINGLE_ROUND default false (rodada única)
 * + TRADE_USD_MAX default $2 (teto hard configurável; sem override fixo).
 * + rebuy drop fill→fill (probeFillUsd; mid barato NÃO dispara falso −24%)
 * + sell-only quando allowRebuys=false (seed saldo / Permitir recompras)
 * + absorb compra manual → inventário + custoOp
 * + flat recovery: initialBuyDone=true sem fatia → buy_initial (não hold eterno)
 * + seed custoOp pro-rata se tok+ parcial (0.9.18)
 * + seed trust / HOLD se incerto + finalize max/pad (0.9.19)
 * + cobertura completa: custo=txs (não mid×pad) (0.9.20 / LMEOW)
 * Uso: npm run smoke:auto-gold
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.MODE = "paper";
process.env.STRATEGY = "auto";
process.env.AUTO_BUY_SOL_MIN = "0.01";
process.env.AUTO_BUY_SOL_MAX = "0.02";
process.env.AUTO_DROP_PCT_MIN = "3";
process.env.AUTO_DROP_PCT_MAX = "8";
process.env.AUTO_MAX_SOL = "0.05";
process.env.AUTO_REBUY_COOLDOWN_MS = "5000";
process.env.AUTO_SOL_RESERVE = "0.005";
process.env.AUTO_PAPER_SOL_START = "0.1";
process.env.SOL_PRICE_USD = "150";
process.env.USE_JUPITER_GATE = "false";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const {
  evaluateAuto,
  autoBuySolForDrop,
  operationWouldProfit,
  operationProfitGate,
  autoSellRetryMarginGate,
  goldRuleWouldProfit,
  effectiveMinProfitSol,
  shouldAbortPartialSellAll,
  AUTO_MIN_NET_PCT_OF_COST,
  AUTO_SELL_ABORT_AFTER_SLICES,
  lerp,
  pickInRange,
  freeSolForBuy,
  remainingOpBudget,
  validateAutoRanges,
} = await import(pathToFileURL(resolve(ROOT, "src/signals/auto.ts")).href);
const { emptyInventory, pushSlice, totalCostSol, sliceCount } = await import(
  pathToFileURL(resolve(ROOT, "src/risk/inventory.ts")).href
);
const {
  absorbExternalTokens,
  buildExternalBuyFill,
  inventoryClaimedRaw,
  scaleSolCostForPartialCoverage,
  finalizeExternalSolCost,
  SEED_TRUST_COVERAGE_RATIO,
} = await import(
  pathToFileURL(resolve(ROOT, "src/risk/external-inventory.ts")).href
);
const { simulatePaperFill } = await import(
  pathToFileURL(resolve(ROOT, "src/execution/paper.ts")).href
);
const { appConfig, autoSolToNotionalUsd, autoEffectiveBuySol } = await import(
  pathToFileURL(resolve(ROOT, "src/config.ts")).href
);
const {
  resetPaperSol,
  applyPaperSolDelta,
  getPaperSol,
  usesSimulatedSolWallet,
  lamportsToSol,
  readSolBalance,
} = await import(pathToFileURL(resolve(ROOT, "src/sol-balance.ts")).href);
const { validateAutoKnobs, DEFAULT_KNOBS } = await import(
  pathToFileURL(resolve(ROOT, "ui/knobs.ts")).href
);
const {
  buildCloseAccountIx,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} = await import(
  pathToFileURL(resolve(ROOT, "src/execution/ata-close.ts")).href
);
const { PublicKey } = await import("@solana/web3.js");

assert.equal(appConfig.strategy, "auto");
assert.equal(appConfig.autoMaxSol, 0.05);
assert.equal(appConfig.autoSingleRound, false);
assert.equal(appConfig.autoAllowRebuys, false);
assert.equal(DEFAULT_KNOBS.AUTO_SINGLE_ROUND, "false");
assert.equal(DEFAULT_KNOBS.AUTO_ALLOW_REBUYS, "false");
assert.equal(usesSimulatedSolWallet(), true);

// lerp / pickInRange / sizing legado
assert.equal(lerp(10, 20, 0), 10);
assert.equal(lerp(10, 20, 1), 20);
assert.equal(lerp(10, 20, 0.5), 15);
assert.equal(pickInRange(3, 8, () => 0), 3);
assert.equal(pickInRange(3, 8, () => 1), 8);
assert.ok(Math.abs(pickInRange(3, 8, () => 0.5) - 5.5) < 1e-9);

assert.equal(autoBuySolForDrop(2, 3, 8, 0.01, 0.02), null);
const mid = autoBuySolForDrop(5.5, 3, 8, 0.01, 0.02);
assert.ok(mid != null && Math.abs(mid - 0.015) < 1e-9);

assert.equal(freeSolForBuy(0.1, 0.005), 0.095);
assert.ok(Math.abs(remainingOpBudget(0.02, 0.05) - 0.03) < 1e-12);
assert.equal(remainingOpBudget(0.05, 0.05), 0);

// Ranges + AUTO_MAX_SOL
assert.deepEqual(
  validateAutoRanges({
    buySolMin: 0.01,
    buySolMax: 0.02,
    dropPctMin: 3,
    dropPctMax: 8,
    maxSolOp: 0.05,
  }),
  []
);
assert.ok(
  validateAutoRanges({
    buySolMin: 0.01,
    buySolMax: 0.02,
    dropPctMin: 3,
    dropPctMax: 8,
    maxSolOp: 0.005,
  }).some((e) => /AUTO_MAX_SOL/.test(e))
);
assert.ok(
  validateAutoKnobs({
    STRATEGY: "auto",
    AUTO_BUY_SOL_MIN: "0.05",
    AUTO_BUY_SOL_MAX: "0.01",
  }).length > 0
);
assert.ok(
  validateAutoKnobs({
    STRATEGY: "auto",
    AUTO_BUY_SOL_MIN: "0.01",
    AUTO_BUY_SOL_MAX: "0.02",
    AUTO_MAX_SOL: "0.005",
  }).some((e) => /AUTO_MAX_SOL/.test(e))
);

// Lucro por custo da operação COM margem (não carteira; não basta quote > custo)
assert.equal(operationWouldProfit(0.025, 0.02), true);
assert.equal(operationWouldProfit(0.015, 0.02), false);
assert.equal(operationWouldProfit(0, 0.02), false);
assert.equal(goldRuleWouldProfit(0.99, 0.025, 0.02), true); // saldo ignorado
assert.equal(goldRuleWouldProfit(0.01, 0.015, 0.02), false);

// Caso PEGE-like: quote 0.02017 > custo 0.02000 mas margem fina → NÃO vende
assert.equal(operationWouldProfit(0.02017, 0.02), false);
const pegeGate = operationProfitGate(0.02017, 0.02);
assert.equal(pegeGate.ok, false);
assert.equal(pegeGate.reason, "thin_margin");
assert.match(pegeGate.detail, /margem insuficiente/i);
assert.ok(effectiveMinProfitSol(0.02) >= 0.02 * AUTO_MIN_NET_PCT_OF_COST);

// Barely above cost still blocked by fee buffer / piso
assert.equal(operationWouldProfit(0.02005, 0.02), false);
assert.equal(operationProfitGate(0.02005, 0.02).reason, "below_cost");

// Com MIN_PROFIT_SOL explícito alto
assert.equal(
  operationWouldProfit(0.025, 0.02, { minProfitSol: 0.01, feeBufferSol: 0 }),
  false
);
assert.equal(
  operationWouldProfit(0.031, 0.02, { minProfitSol: 0.01, feeBufferSol: 0 }),
  true
);

assert.ok(Math.abs(lamportsToSol("1000000000") - 1) < 1e-12);
assert.equal(autoSolToNotionalUsd(0.01), 1.5);

resetPaperSol(0.1);
applyPaperSolDelta(-0.010125);
assert.ok(Math.abs(getPaperSol() - 0.089875) < 1e-9);
const balRpc = await readSolBalance();
assert.equal(balRpc, getPaperSol());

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

let operationCostSol = 0;
let solBalance = 0.1;

// 1) buy_initial — sem precisar de âncora de carteira
const inv0 = emptyInventory();
const d0 = evaluateAuto(tick(1.0), inv0, {
  operationCostSol: 0,
  solBalance,
  quoteSellAllSol: 0,
  quoteOk: false,
  initialBuyDone: false,
  nowMs: 10_000,
  lastBuyAtMs: 0,
});
assert.equal(d0.action, "buy_initial");
assert.equal(d0.notionalSol, 0.01);

// 1b) flat recovery — initialBuyDone=true sem fatia / sem exit → retenta L1
const dFlatRetry = evaluateAuto(tick(1.0), emptyInventory(), {
  operationCostSol: 0,
  solBalance,
  quoteSellAllSol: 0,
  quoteOk: false,
  initialBuyDone: true,
  nowMs: 10_000,
  lastBuyAtMs: 0,
  lastExitUsd: 0,
});
assert.equal(dFlatRetry.action, "buy_initial");
assert.match(dFlatRetry.reason, /L1 retry|flat sem fatia/i);

const buyFill = simulatePaperFill({
  side: "buy",
  midUsd: 1.0,
  notionalUsd: 0.01 * 150,
  reason: "auto-test",
});
const inv = emptyInventory();
pushSlice(inv, buyFill, 1);
operationCostSol += buyFill.costSol ?? 0.01;
solBalance -= buyFill.costSol ?? 0.01;
const lastBuyAt = buyFill.ts;
assert.ok(totalCostSol(inv) > 0);

// 2) hold — drop < alvo sorteado (5%)
const dHold = evaluateAuto(tick(0.99), inv, {
  operationCostSol,
  solBalance,
  quoteSellAllSol: 0.005,
  quoteOk: true,
  initialBuyDone: true,
  nowMs: lastBuyAt + 10_000,
  lastBuyAtMs: lastBuyAt,
  nextDropTargetPct: 5,
  nextBuySol: 0.015,
});
assert.equal(dHold.action, "hold");
assert.match(dHold.reason, /alvo 5/);

// 3) rebuy — caiu ≥ alvo vs ÚLTIMA compra (não vs âncora inicial)
const dropPrice = buyFill.fillUsd * (1 - 0.055);
const dRebuy = evaluateAuto(tick(dropPrice), inv, {
  operationCostSol,
  solBalance,
  quoteSellAllSol: 0.005,
  quoteOk: true,
  initialBuyDone: true,
  nowMs: lastBuyAt + 10_000,
  lastBuyAtMs: lastBuyAt,
  nextDropTargetPct: 5,
  nextBuySol: 0.015,
});
assert.equal(dRebuy.action, "rebuy");
assert.ok(Math.abs(dRebuy.notionalSol - 0.015) < 1e-9);
assert.equal(dRebuy.dropTargetPct, 5);

// 3b) após 2ª compra, referência = última; queda vs 1ª NÃO dispara se última não caiu
const buy2 = simulatePaperFill({
  side: "buy",
  midUsd: dropPrice,
  notionalUsd: 0.015 * 150,
  reason: "auto-rebuy",
});
pushSlice(inv, buy2, 2);
operationCostSol += buy2.costSol ?? 0.015;
solBalance -= buy2.costSol ?? 0.015;
const last2 = buy2.ts;
// preço ainda ~ dropPrice (mesmo da 2ª compra) → drop vs última ≈ 0
const dHoldLast = evaluateAuto(tick(dropPrice * 0.99), inv, {
  operationCostSol,
  solBalance,
  quoteSellAllSol: 0.01,
  quoteOk: true,
  initialBuyDone: true,
  nowMs: last2 + 10_000,
  lastBuyAtMs: last2,
  nextDropTargetPct: 3.5,
  nextBuySol: 0.012,
});
assert.equal(dHoldLast.action, "hold");
// caiu 4% da ÚLTIMA → rebuy
const dRebuy2 = evaluateAuto(tick(buy2.fillUsd * (1 - 0.04)), inv, {
  operationCostSol,
  solBalance,
  quoteSellAllSol: 0.01,
  quoteOk: true,
  initialBuyDone: true,
  nowMs: last2 + 10_000,
  lastBuyAtMs: last2,
  nextDropTargetPct: 3.5,
  nextBuySol: 0.012,
});
assert.equal(dRebuy2.action, "rebuy");

// 4) cooldown (queda ok vs última fatia, mas dentro do cooldown)
const cdPrice = buy2.fillUsd * (1 - 0.05);
const dCd = evaluateAuto(tick(cdPrice), inv, {
  operationCostSol,
  solBalance,
  quoteSellAllSol: 0.005,
  quoteOk: true,
  initialBuyDone: true,
  nowMs: last2 + 1_000,
  lastBuyAtMs: last2,
  nextDropTargetPct: 3,
  nextBuySol: 0.01,
});
assert.equal(dCd.action, "hold");
assert.match(dCd.reason, /cooldown/i);

// 5) sell_all por lucro COM margem vs custo (não carteira)
const tokens = inv.slices.reduce((s, x) => s + x.tokens, 0);
const sellFill = simulatePaperFill({
  side: "sell",
  midUsd: buyFill.fillUsd * 1.4,
  notionalUsd: 0,
  tokens,
  reason: "auto-quote",
});
const quoteSol = sellFill.costSol ?? 0;
assert.ok(operationWouldProfit(quoteSol, operationCostSol));

const dSell = evaluateAuto(tick(buyFill.fillUsd * 1.4), inv, {
  operationCostSol,
  solBalance,
  quoteSellAllSol: quoteSol,
  quoteOk: true,
  initialBuyDone: true,
  nowMs: last2 + 20_000,
  lastBuyAtMs: last2,
  nextDropTargetPct: 4,
  nextBuySol: 0.01,
});
assert.equal(dSell.action, "sell_all");
assert.match(dSell.reason, /lucro op OK|net /i);

// 5b) quote > custo mas margem insuficiente → hold (não sell_all)
const thinQuote = operationCostSol + 0.00017; // PEGE-like
assert.ok(thinQuote > operationCostSol);
assert.equal(operationWouldProfit(thinQuote, operationCostSol), false);
const dThin = evaluateAuto(tick(buyFill.fillUsd * 1.05), inv, {
  operationCostSol,
  solBalance: 99,
  quoteSellAllSol: thinQuote,
  quoteOk: true,
  initialBuyDone: true,
  nowMs: last2 + 20_000,
  lastBuyAtMs: last2,
  nextDropTargetPct: 4,
  nextBuySol: 0.01,
});
assert.notEqual(dThin.action, "sell_all");
assert.equal(dThin.action, "hold");
assert.match(dThin.reason, /margem insuficiente/i);

// 6) NÃO vende se quote ≤ custo
const dNoSell = evaluateAuto(tick(buyFill.fillUsd * 1.4), inv, {
  operationCostSol,
  solBalance: 99, // carteira cheia NÃO libera venda
  quoteSellAllSol: operationCostSol * 0.5,
  quoteOk: true,
  initialBuyDone: true,
  nowMs: last2 + 20_000,
  lastBuyAtMs: last2,
  nextDropTargetPct: 4,
  nextBuySol: 0.01,
});
assert.notEqual(dNoSell.action, "sell_all");
assert.match(dNoSell.reason, /sem lucro|margem insuficiente/i);

// 7) AUTO_MAX_SOL — para de comprar
const dMax = evaluateAuto(tick(buy2.fillUsd * 0.9), inv, {
  operationCostSol: 0.05,
  solBalance: 1,
  quoteSellAllSol: 0.01,
  quoteOk: true,
  initialBuyDone: true,
  nowMs: last2 + 20_000,
  lastBuyAtMs: last2,
  nextDropTargetPct: 3,
  nextBuySol: 0.01,
});
assert.equal(dMax.action, "hold");
assert.match(dMax.reason, /AUTO_MAX_SOL|teto/i);

// 8) Flat + initialBuyDone true sem fatias → buy_initial (0.9.13: nunca hold eterno)
const dStuck = evaluateAuto(tick(1.0), emptyInventory(), {
  operationCostSol: 0,
  solBalance: 0.09,
  quoteSellAllSol: 0,
  quoteOk: false,
  initialBuyDone: true,
});
assert.equal(dStuck.action, "buy_initial");
assert.match(dStuck.reason, /L1 retry|flat sem fatia/i);

// 9) Pós-saída: NÃO recompra no topo — aguarda drop no range vs exit
const exitPx = 1.4;
const dAwaitReentry = evaluateAuto(tick(exitPx), emptyInventory(), {
  operationCostSol: 0,
  solBalance: 0.09,
  quoteSellAllSol: 0,
  quoteOk: false,
  initialBuyDone: false,
  lastExitUsd: exitPx,
  nextDropTargetPct: 5,
  nowMs: 50_000,
});
assert.equal(dAwaitReentry.action, "hold");
assert.match(dAwaitReentry.reason, /aguarda reentrada/i);
assert.match(dAwaitReentry.reason, /vs exit/i);

// drop 2% < alvo 5% → ainda hold
const dAwait2 = evaluateAuto(tick(exitPx * 0.98), emptyInventory(), {
  operationCostSol: 0,
  solBalance: 0.09,
  quoteSellAllSol: 0,
  quoteOk: false,
  initialBuyDone: false,
  lastExitUsd: exitPx,
  nextDropTargetPct: 5,
  nowMs: 50_000,
});
assert.equal(dAwait2.action, "hold");
assert.match(dAwait2.reason, /aguarda reentrada/i);

// drop 5.5% ≥ alvo 5% → buy_initial (reentrada)
const dReenter = evaluateAuto(tick(exitPx * (1 - 0.055)), emptyInventory(), {
  operationCostSol: 0,
  solBalance: 0.09,
  quoteSellAllSol: 0,
  quoteOk: false,
  initialBuyDone: false,
  lastExitUsd: exitPx,
  nextDropTargetPct: 5,
  nowMs: 50_000,
});
assert.equal(dReenter.action, "buy_initial");
assert.match(dReenter.reason, /reentrada/i);
assert.equal(dReenter.notionalSol, 0.01);

// Miss / reinício sem lucro: mesma regra (não reentrar no topo)
const dMissHold = evaluateAuto(tick(exitPx * 0.99), emptyInventory(), {
  operationCostSol: 0,
  solBalance: 0.09,
  quoteSellAllSol: 0,
  quoteOk: false,
  initialBuyDone: false,
  lastExitUsd: exitPx,
  nextDropTargetPct: 4,
  nowMs: 50_000,
});
assert.equal(dMissHold.action, "hold");
assert.match(dMissHold.reason, /aguarda reentrada/i);

// 10) custoOp efetivo: em paper (sem clamp) planned ≈ efetivo
const planned = 0.028169;
const eff = autoEffectiveBuySol(planned);
assert.ok(Math.abs(eff - planned) < 1e-9);
assert.ok(Math.abs(autoSolToNotionalUsd(planned) / 150 - eff) < 1e-9);
// Default TRADE_USD_MAX=$2 (seguro). Live clampa a esse teto (não mais hard fixo).
assert.equal(appConfig.tradeUsdMax, 2);
// Fallback de custo NÃO deve ser o planned quando clamp cortaria:
// live TRADE_USD_MAX=2 → 0.028169 SOL * $150 ≈ $4.23 → efetivo $2 / 150 ≈ 0.013333
// Com TRADE_USD_MAX=4 e SOL≈$70: 0.04 SOL ≈ $2.8 ≤ 4 → passa sem corte.
assert.ok(0.04 * 70 <= 4);
assert.ok(0.04 * 70 > 2); // default $2 ainda cortaria 0.04 SOL @ $70
const liveClampedSol = appConfig.tradeUsdMax / 150;
assert.ok(liveClampedSol < planned);
assert.ok(Math.abs(liveClampedSol - 0.013333333) < 1e-6);

// 11) Sell-all estrutural (caso live Adriano): gate passou com quote total,
// mas fatia-a-fatia somou menos que o custo → LUCRO FALHOU.
// Helper: após N fatias, SOL acum + quote fresco do resto deve cobrir custo+margem
// ou ABORTAR (nunca reusar o quoteSellAll inicial 0.104773 em cada fatia).
assert.equal(AUTO_SELL_ABORT_AFTER_SLICES, 2);
const costLive = 0.1032;
const quoteGatePass = 0.104773; // gate do tick (stale / total)
const solOutSlices = 0.100444; // soma real L4→L1
assert.ok(operationWouldProfit(quoteGatePass, costLive)); // gate inicial enganoso
assert.equal(operationWouldProfit(solOutSlices, costLive), false); // fill real falhou

// Após 2 fatias com acum baixo e quote resto fresco insuficiente → abort
const abortBad = shouldAbortPartialSellAll({
  slicesSold: 2,
  solAccumulated: 0.05,
  operationCostAtStart: costLive,
  remainingQuoteSol: 0.05, // fresco do resto — proj 0.10 < custo+margem
});
assert.equal(abortBad.abort, true);
assert.match(abortBad.reason, /ABORT sell-all/i);

// Ainda na 1ª fatia → não aborta por esta regra
const noAbortEarly = shouldAbortPartialSellAll({
  slicesSold: 1,
  solAccumulated: 0.05,
  operationCostAtStart: costLive,
  remainingQuoteSol: 0.05,
});
assert.equal(noAbortEarly.abort, false);

// Projeção ainda cobre (quote fresco bom) → segue
const keepGoing = shouldAbortPartialSellAll({
  slicesSold: 2,
  solAccumulated: 0.04,
  operationCostAtStart: costLive,
  remainingQuoteSol: 0.08, // proj 0.12 > custo+margem
});
assert.equal(keepGoing.abort, false);

// Quote degradado vs custo (simula revalidação pré-send) → hold, não sell_all
const degraded = operationProfitGate(0.100444, costLive);
assert.equal(degraded.ok, false);
assert.match(degraded.detail, /sem lucro|margem insuficiente/i);

// SICLA: gate pré-send ok (0.020505), retry ~35s com solOut 0.016957 < custo 0.02 → abort
const siclaCost = 0.02;
const siclaPre = autoSellRetryMarginGate(0.020505, siclaCost, 1, {
  feeBufferSol: 0,
  minProfitSol: 0,
  minNetPctOfCost: 0, // isola “cobre custo”; piso Auto real ainda exige margem
});
// Com piso Auto default, 0.020505 pode falhar thin_margin — checa below_cost vs OK custo
const siclaPreCostOnly = operationProfitGate(0.020505, siclaCost, {
  feeBufferSol: 0,
  minProfitSol: 0,
  minNetPctOfCost: 0,
});
assert.equal(siclaPreCostOnly.ok, true); // quote > custo
const siclaRetry = autoSellRetryMarginGate(0.016957, siclaCost, 3, {
  feeBufferSol: 0,
  minProfitSol: 0,
  minNetPctOfCost: 0,
});
assert.equal(siclaRetry.ok, false);
assert.match(siclaRetry.detail, /ABORT retry sell attempt=3/i);
assert.match(siclaRetry.detail, /0\.016957/);
void siclaPre; // attempt=1 usa o mesmo helper; ok depende do piso

// 12) Lucro mínimo p/ venda do total (MIN_PROFIT_SOL) — não só piso 1%
const costWithRent = 0.028169 + 0.00151384; // swap + rent ATA Token-2022 (IFO)
const quoteBarelyAboveSwap = 0.028169 + 0.0005; // cobre swap+piso fino, NÃO rent
assert.equal(
  operationWouldProfit(quoteBarelyAboveSwap, costWithRent, {
    feeBufferSol: 0.0001,
    minProfitSol: 0,
  }),
  false,
  "gate com rent no custo deve bloquear quote que só cobre swap"
);
const quoteCoversRent = costWithRent + 0.0001 + costWithRent * 0.01 + 0.00001;
assert.equal(
  operationWouldProfit(quoteCoversRent, costWithRent, {
    feeBufferSol: 0.0001,
    minProfitSol: 0,
  }),
  true
);
// MIN_PROFIT_SOL explícito (lucro mín. venda total) > piso 1%
assert.equal(
  operationWouldProfit(costWithRent + 0.0005, costWithRent, {
    feeBufferSol: 0,
    minProfitSol: 0.001,
  }),
  false
);
assert.equal(
  operationWouldProfit(costWithRent + 0.0015, costWithRent, {
    feeBufferSol: 0,
    minProfitSol: 0.001,
  }),
  true
);
// evaluateAuto usa appConfig.MIN_PROFIT_* — quote só +0.0002 sobre custo+rent
// fica abaixo do piso Auto 1% → hold (não sell_all)
const dMinProfitHold = evaluateAuto(tick(1.2), inv, {
  operationCostSol: costWithRent,
  solBalance: 1,
  quoteSellAllSol: costWithRent + 0.0002,
  quoteOk: true,
  initialBuyDone: true,
  nowMs: last2 + 20_000,
  lastBuyAtMs: last2,
  nextDropTargetPct: 99,
  nextBuySol: 0.01,
});
assert.notEqual(dMinProfitHold.action, "sell_all");
assert.equal(dMinProfitHold.action, "hold");

// 13) CloseAccount ix Token + Token-2022 (sem RPC)
const owner = new PublicKey("BuK6L1ULGYhKGBZFuA55D6G177h863D6o8bse7kQ9V4Q");
const ataPk = PublicKey.unique();
const ixClassic = buildCloseAccountIx({
  tokenAccount: ataPk,
  destination: owner,
  owner,
  programId: TOKEN_PROGRAM_ID,
});
assert.equal(ixClassic.programId.equals(TOKEN_PROGRAM_ID), true);
assert.equal(ixClassic.data[0], 9);
assert.equal(ixClassic.keys.length, 3);
const ixT22 = buildCloseAccountIx({
  tokenAccount: ataPk,
  destination: owner,
  owner,
  programId: TOKEN_2022_PROGRAM_ID,
});
assert.equal(ixT22.programId.equals(TOKEN_2022_PROGRAM_ID), true);
assert.equal(ixT22.data[0], 9);
assert.ok(appConfig.minProfitSol >= 0);
assert.ok(appConfig.minProfitUsd >= 0);

// 14) SI bug: mid ≪ fill NÃO pode disparar rebuy (−24% falso). Drop = fill→fill.
{
  const lastFillSi = 3.6663e-5;
  const midCheap = 2.758e-5; // ~−24.8% vs fill (falso positivo antigo)
  const probeAlmostFlat = lastFillSi * (1 - 0.008); // −0.8% fill→fill real
  const invSi = emptyInventory();
  const fillSi = simulatePaperFill({
    side: "buy",
    midUsd: lastFillSi / (1 + appConfig.modelSlipPct / 100),
    notionalUsd: 0.04 * 150,
    reason: "si-l1",
  });
  // Força âncora = fill SI
  fillSi.fillUsd = lastFillSi;
  pushSlice(invSi, fillSi, 1);
  const dMidTrap = evaluateAuto(tick(midCheap), invSi, {
    operationCostSol: 0.02,
    solBalance: 0.1,
    quoteSellAllSol: 0.01,
    quoteOk: true,
    initialBuyDone: true,
    nowMs: 20_000,
    lastBuyAtMs: 1_000,
    nextDropTargetPct: 6.33,
    nextBuySol: 0.015,
    // mid barato sozinho daria −24%; com probe flat → hold
    probeFillUsd: probeAlmostFlat,
  });
  assert.equal(dMidTrap.action, "hold");
  assert.match(dMidTrap.reason, /fill→fill|probeFill/i);
  assert.ok((dMidTrap.dropPct ?? 0) < 3);

  // probe com queda real ≥ alvo → rebuy (mesmo mid barato)
  const probeRealDrop = lastFillSi * (1 - 0.065);
  const dFillOk = evaluateAuto(tick(midCheap), invSi, {
    operationCostSol: 0.02,
    solBalance: 0.1,
    quoteSellAllSol: 0.01,
    quoteOk: true,
    initialBuyDone: true,
    nowMs: 20_000,
    lastBuyAtMs: 1_000,
    nextDropTargetPct: 6.33,
    nextBuySol: 0.015,
    probeFillUsd: probeRealDrop,
  });
  assert.equal(dFillOk.action, "rebuy");
  assert.match(dFillOk.reason, /fill→fill/i);
}

// 15) sell-only (seed saldo / Permitir recompras OFF)
{
  const dSellOnly = evaluateAuto(tick(buy2.fillUsd * 0.9), inv, {
    operationCostSol,
    solBalance: 1,
    quoteSellAllSol: 0.01,
    quoteOk: true,
    initialBuyDone: true,
    nowMs: last2 + 20_000,
    lastBuyAtMs: last2,
    nextDropTargetPct: 3,
    nextBuySol: 0.01,
    probeFillUsd: buy2.fillUsd * 0.9,
    allowRebuys: false,
  });
  assert.equal(dSellOnly.action, "hold");
  assert.match(dSellOnly.reason, /sell-only|Permitir recompras/i);
}

// 16) absorb compra manual → inventário + custo
{
  const invM = emptyInventory();
  const fill1 = simulatePaperFill({
    side: "buy",
    midUsd: 1,
    notionalUsd: 1.5,
    reason: "bot-l1",
  });
  fill1.tokensRaw = "1000000";
  pushSlice(invM, fill1, 1);
  const claimed = inventoryClaimedRaw(invM);
  const bal = claimed + 500000n;
  const ext = buildExternalBuyFill({
    tokensRaw: 500000n,
    costSol: 0.02,
    midUsd: 0.95,
    reason: "manual_buy:wallet_delta",
  });
  const abs = absorbExternalTokens(invM, bal, ext);
  assert.equal(abs.absorbed, true);
  assert.equal(sliceCount(invM), 2);
  assert.ok(Math.abs(totalCostSol(invM) - ((fill1.costSol ?? 0) + 0.02)) < 1e-9);
  assert.equal(inventoryClaimedRaw(invM), bal);
}

// 17) seed custo parcial (QI): tok+ < tokensRaw → pro-rata + BLOCK sell
{
  const tokensRaw = 6316797215n;
  const tokPlus = 4660490897n;
  const solSum = 0.106804;
  const adj = scaleSolCostForPartialCoverage({
    costSol: solSum,
    coveredRaw: tokPlus,
    targetRaw: tokensRaw,
  });
  assert.equal(adj.scaled, true);
  const expected = solSum * (Number(tokensRaw) / Number(tokPlus));
  assert.ok(Math.abs(adj.costSol - expected) < 1e-12);

  // 0.9.19 finalize: QI cobertura ~74% → untrusted + block mesmo com pro-rata
  const finQi = finalizeExternalSolCost({
    txSolSum: solSum,
    coveredRaw: tokPlus,
    targetRaw: tokensRaw,
    midUsd: 0.0000025,
    solPriceUsd: 150,
    midPad: 1.25,
  });
  assert.equal(finQi.trust, "untrusted");
  assert.equal(finQi.blockProfitSell, true);
  assert.ok(finQi.costSol >= expected * 0.99, "custo ≥ pro-rata");
  assert.ok(finQi.coverageRatio < SEED_TRUST_COVERAGE_RATIO);

  // evaluateAuto HOLD com externalCostBlocksSell mesmo quote >> custo
  const invQi = emptyInventory();
  const fillQi = buildExternalBuyFill({
    tokensRaw,
    costSol: finQi.costSol,
    midUsd: 1e-6,
    reason: "seed_test",
  });
  absorbExternalTokens(invQi, tokensRaw, fillQi);
  const dBlock = evaluateAuto(tick(1e-6), invQi, {
    operationCostSol: finQi.costSol + 0.00151384,
    solBalance: 1,
    quoteSellAllSol: 0.120511,
    quoteOk: true,
    initialBuyDone: true,
    nowMs: 20_000,
    lastBuyAtMs: 1_000,
    allowRebuys: false,
    externalCostBlocksSell: true,
  });
  assert.equal(dBlock.action, "hold");
  assert.match(dBlock.reason, /INCERTO|SEED_COST/i);

  // Unlock via SEED_COST_SOL no finalize
  const finManual = finalizeExternalSolCost({
    txSolSum: solSum,
    coveredRaw: tokPlus,
    targetRaw: tokensRaw,
    midUsd: 1e-6,
    solPriceUsd: 150,
    manualCostSol: 0.15,
  });
  assert.equal(finManual.trust, "trusted");
  assert.equal(finManual.blockProfitSell, false);
  assert.ok(finManual.costSol >= 0.15);

  // Cobertura completa → trusted; custo = txs (não mid×pad)
  const finFull = finalizeExternalSolCost({
    txSolSum: 0.05,
    coveredRaw: 1000n,
    targetRaw: 1000n,
    midUsd: 10,
    solPriceUsd: 150,
    midPad: 1.25,
  });
  assert.equal(finFull.trust, "trusted");
  assert.equal(finFull.blockProfitSell, false);
  assert.equal(finFull.costSol, 0.05);

  // LMEOW session-20261203-160214: cov 100%, txs 0.108398, mid×pad~0.152 → usa txs
  const tokLmeow = 40887527148n;
  const midUsdLmeow =
    (0.152452 * 150) / (Number(tokLmeow) / 1e6) / 1.25;
  const finLmeow = finalizeExternalSolCost({
    txSolSum: 0.108398,
    coveredRaw: tokLmeow,
    targetRaw: tokLmeow,
    midUsd: midUsdLmeow,
    solPriceUsd: 150,
    midPad: 1.25,
  });
  assert.equal(finLmeow.trust, "trusted");
  assert.equal(finLmeow.blockProfitSell, false);
  assert.ok(
    Math.abs(finLmeow.costSol - 0.108398) < 1e-9,
    `LMEOW deve usar txs 0.108398, got ${finLmeow.costSol}`
  );
  assert.ok(finLmeow.costSol < 0.12, "não inflar com mid×pad");
  // Com rent ATA típico ~0.00157 → custoOp ~0.110; quote 0.13–0.14 passaria
  assert.ok(0.13 > finLmeow.costSol + 0.00157);

  // Só mid (sem txs) → untrusted + mid×pad
  const finMid = finalizeExternalSolCost({
    txSolSum: 0,
    coveredRaw: 0n,
    targetRaw: 1_000_000n,
    midUsd: 0.15,
    solPriceUsd: 150,
    midPad: 1.25,
  });
  assert.equal(finMid.trust, "untrusted");
  assert.equal(finMid.blockProfitSell, true);
  // tokens = 1.0 (6 decimals), mid 0.15 → 0.15/150 = 0.001; ×1.25 = 0.00125
  assert.ok(Math.abs(finMid.costSol - 0.00125) < 1e-9);

  // Accept estimate libera
  const finAccept = finalizeExternalSolCost({
    txSolSum: solSum,
    coveredRaw: tokPlus,
    targetRaw: tokensRaw,
    midUsd: 1e-6,
    solPriceUsd: 150,
    acceptEstimate: true,
  });
  assert.equal(finAccept.trust, "trusted");
  assert.equal(finAccept.blockProfitSell, false);

  // Cobertura fraca (<10%): sem pro-rata puro; mid gap pad
  const weak = scaleSolCostForPartialCoverage({
    costSol: 0.01,
    coveredRaw: 50n,
    targetRaw: 1000n,
  });
  assert.equal(weak.scaled, false);
  const finWeak = finalizeExternalSolCost({
    txSolSum: 0.01,
    coveredRaw: 50n,
    targetRaw: 1000n,
    midUsd: 1.5,
    solPriceUsd: 150,
    midPad: 1.25,
  });
  assert.equal(finWeak.blockProfitSell, true);
  assert.ok(finWeak.costSol > 0.01);
}

console.log("smoke:auto-gold OK", {
  buyInitial: d0.notionalSol,
  rebuySol: dRebuy.notionalSol,
  lastBuyRef: true,
  opProfitSell: true,
  blockedLossy: dNoSell.action,
  maxSolHold: dMax.action,
  reentryHold: dAwaitReentry.action,
  reentryBuy: dReenter.action,
  effectiveSolPaper: eff,
  paperSync: getPaperSol(),
  autoMaxSol: appConfig.autoMaxSol,
  sellAllAbort: abortBad.abort,
  sellAllDegradedHold: !degraded.ok,
  siclaRetryAbort: !siclaRetry.ok,
  rentInCostBlocks: true,
  minProfitSellAll: true,
  closeAtaIx: true,
  autoSingleRound: appConfig.autoSingleRound,
  autoAllowRebuys: appConfig.autoAllowRebuys,
  fillVsFillGate: true,
  sellOnlyGate: true,
  manualAbsorb: true,
  flatL1Retry: dFlatRetry.action,
  tradeUsdMaxDefault: appConfig.tradeUsdMax,
  seedPartialProRata: true,
  seedTrustBlock: true,
  seedFullCoverageTxs: true,
  version: "0.9.20",
});
