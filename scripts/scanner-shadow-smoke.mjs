// Smoke offline do scanner shadow: parsers, ranking, rotação, gate, budget.
import assert from "node:assert";
import {
  RateBudget,
  alternativeProfile,
  assessRisk,
  nascimentoProfile,
  candidatesFromDexPairs,
  candidatesFromGeckoPools,
  candlesFromGecko,
  classifyWatchState,
  evictionReason,
  lastSwapFromGecko,
  lastSwapGate,
  shouldReplace,
  slByAmplitude,
  trapVeto,
  cheapScore,
  rentEstSolForMint,
  fixedCostWithAtaCloseSol,
  shouldCloseAtaAfterSell,
  ataClosePnlAdjustmentSol,
  resolveSignalProfile,
  fluxoExitReason,
  pickCandleSide,
  candlesMatchSpot,
} from "../src/scanner/shadow-core.ts";
import { evaluateOpportunity } from "../src/signals/opportunity.ts";
import { profitFloor, slippageBpsForFloor } from "../src/manual/manual-core.ts";

const now = 1_700_000_000_000;
const pair = (over = {}) => ({
  chainId: "solana",
  pairAddress: "poolA",
  baseToken: { address: "mintA", symbol: "AAA" },
  quoteToken: { symbol: "SOL" },
  priceUsd: "0.001",
  liquidity: { usd: 40_000 },
  volume: { m5: 9_000, h1: 80_000 },
  txns: { m5: { buys: 60, sells: 40 }, h1: { buys: 500, sells: 400 } },
  priceChange: { m5: 5, h1: 20 },
  ...over,
});

// Discovery: melhor pool por mint, quote SOL, filtros baratos.
const cands = candidatesFromDexPairs(
  [
    pair(),
    pair({ pairAddress: "poolB", liquidity: { usd: 90_000 } }),
    pair({ baseToken: { address: "mintB", symbol: "BBB" }, pairAddress: "poolC", volume: { m5: 100, h1: 1_000 } }),
    pair({ baseToken: { address: "mintC", symbol: "CCC" }, pairAddress: "poolD", quoteToken: { symbol: "USDC" } }),
    pair({ baseToken: { address: "mintD", symbol: "DDD" }, pairAddress: "poolE", chainId: "ethereum" }),
  ],
  { minLiquidityUsd: 5_000, minVolumeM5Usd: 1_500, nowMs: now }
);
assert.equal(cands.length, 1);
assert.equal(cands[0].pool, "poolB", "melhor pool = maior liquidez");
assert.equal(cands[0].source, "dex");
// Pool canônico é o mais ATIVO, não o de maior liquidez (pool morto).
const byVolume = candidatesFromDexPairs(
  [
    pair({ pairAddress: "poolMorto", liquidity: { usd: 90_000 }, volume: { m5: 100, h1: 1_000 } }),
    pair({ pairAddress: "poolVivo", liquidity: { usd: 20_000 }, volume: { m5: 30_000, h1: 200_000 } }),
  ],
  { minLiquidityUsd: 5_000, minVolumeM5Usd: 0, nowMs: now }
);
assert.equal(byVolume[0].pool, "poolVivo");
assert.ok(cands[0].cheapScore > 0);

// Estado: pass = HOT; um fail com oscilação viva = HOT; cooldown manda.
const verdict = (pass, fails, m = {}) => ({
  pass, fails,
  metrics: { vol10Usd: 30_000, amplitudePct: 8, efficiency3: 0.5, ...m },
});
assert.equal(classifyWatchState(verdict(true, []), now, 0), "HOT");
assert.equal(classifyWatchState(verdict(false, ["micro-dip"]), now, 0), "HOT");
assert.equal(classifyWatchState(verdict(false, ["a", "b"]), now, 0), "WATCH");
assert.equal(classifyWatchState(verdict(true, []), now, now + 1_000), "COOLDOWN");
assert.equal(classifyWatchState(null, now, 0), "WATCH");

// Expulsão: morte evidente ignora dwell; resto espera 3min; HOT fica.
const base = {
  nowMs: now, enteredWatchAtMs: now - 60_000, everHot: false,
  liquidityUsd: 40_000, peakLiquidityUsd: 40_000, lowVolChecks: 0,
  lateralSinceMs: null, verdict: null, state: "WATCH",
  candles: Array.from({length:10},()=>({volumeUsd:1000})),
};
assert.equal(evictionReason({ ...base, liquidityUsd: 10_000 }), "liq_drop_75pct");
assert.equal(evictionReason({ ...base, lowVolChecks: 5 }), null, "dwell mínimo");
assert.equal(
  evictionReason({ ...base, enteredWatchAtMs: now - 200_000, lowVolChecks: 2 }),
  "vol10_baixo_2_checks"
);
assert.equal(
  evictionReason({ ...base, enteredWatchAtMs: now - 700_000 }),
  "5min_sem_hot"
);
// Regressão PEPEMAS/KIN3TIQ: cheapScore alto + candles insuficientes
// (vol10=0 é ausência de dado) nunca expulso por vol10; decaimento do
// cheapScore atual não derruba proteção de quem entrou >=80.
assert.equal(evictionReason({ ...base, enteredWatchAtMs: now - 200_000,
  lowVolChecks: 2, cheapScore: 83.7, peakCheapScore: 83.7,
  candles: [{volumeUsd:0},{volumeUsd:0},{volumeUsd:0}] }), null, "PEPEMAS");
assert.equal(evictionReason({ ...base, enteredWatchAtMs: now - 191_000,
  lowVolChecks: 2, cheapScore: 72, peakCheapScore: 81.1,
  candles: Array.from({length:6},()=>({volumeUsd:0})) }), null, "KIN3TIQ decay");
assert.equal(evictionReason({ ...base, enteredWatchAtMs: now - 200_000,
  lowVolChecks: 2, cheapScore: 60, peakCheapScore: 65 }), "vol10_baixo_2_checks");
assert.equal(
  evictionReason({ ...base, enteredWatchAtMs: now - 700_000, state: "HOT" }),
  null
);

// Substituição por mérito: margem + dwell + nunca HOT.
const worst = { cheapScore: 40, enteredWatchAtMs: now - 200_000, state: "WATCH" };
assert.equal(shouldReplace(worst, { cheapScore: 45 }, now), false);
assert.equal(shouldReplace(worst, { cheapScore: 46 }, now), true);
assert.equal(shouldReplace({ ...worst, state: "HOT" }, { cheapScore: 99 }, now), false);
assert.equal(
  shouldReplace({ ...worst, enteredWatchAtMs: now - 60_000 }, { cheapScore: 99 }, now),
  false
);

// Gate último swap: ok / divergência / velho / sem swap (fail-closed).
assert.equal(lastSwapGate({ decisionPriceUsd: 1.01, swap: { tsMs: now - 5_000, priceUsd: 1, volumeUsd: 500 }, nowMs: now }).pass, true);
assert.equal(lastSwapGate({ decisionPriceUsd: 1.08, swap: { tsMs: now - 5_000, priceUsd: 1, volumeUsd: 500 }, nowMs: now }).pass, false);
assert.equal(lastSwapGate({ decisionPriceUsd: 1, swap: { tsMs: now - 90_000, priceUsd: 1, volumeUsd: 500 }, nowMs: now }).pass, false);
assert.equal(lastSwapGate({ decisionPriceUsd: 1, swap: null, nowMs: now }).pass, false);

// Rate budget: janela deslizante + circuit breaker em 429.
const budget = new RateBudget(3, 60_000);
assert.equal(budget.tryAcquire(now).ok, true);
assert.equal(budget.tryAcquire(now + 1_000).ok, true);
assert.equal(budget.tryAcquire(now + 2_000).ok, true);
const blocked = budget.tryAcquire(now + 3_000);
assert.equal(blocked.ok, false);
assert.ok(blocked.waitMs > 50_000);
assert.equal(budget.tryAcquire(now + 61_000).ok, true, "janela deslizou");
budget.trip(now + 62_000, 60_000);
assert.equal(budget.tryAcquire(now + 63_000).ok, false, "circuit breaker");
assert.equal(budget.rateLimited, 1);
const paced = new RateBudget(12, 60_000, 4_000);
assert.equal(paced.tryAcquire(now).ok, true);
assert.equal(paced.tryAcquire(now + 1_000).ok, false, "anti-burst");
assert.equal(paced.tryAcquire(now + 4_000).ok, true);

// Parsers Gecko: OHLCV ordenado + último swap pelo lado certo do mint.
const candles = candlesFromGecko({
  data: { attributes: { ohlcv_list: [
    [1700000060, 2, 3, 1, 2.5, 100],
    [1700000000, 1, 2, 0.5, 1.5, 50],
    ["x"],
  ] } },
});
assert.equal(candles.length, 2);
assert.equal(candles[0].close, 1.5);
const swap = lastSwapFromGecko(
  { data: [
    { attributes: { from_token_address: "mintA", price_from_in_usd: "0.002", block_timestamp: "2023-11-14T22:13:20Z", kind: "sell", volume_in_usd: "10" } },
    { attributes: { from_token_address: "other", price_to_in_usd: "0.003", block_timestamp: "2023-11-14T22:14:20Z", kind: "buy", volume_in_usd: "20", tx_hash: "sig123" } },
  ] },
  "mintA"
);
assert.equal(swap.priceUsd, 0.003);
assert.equal(swap.kind, "buy");
assert.equal(swap.txHash, "sig123");

// Candles invertidos estilo ETHCH/WETH (2026-12-20): base do Gecko é o
// WETH (~US$1.536), mint é o quote (~US$0,0002 em queda). Normalização =
// lado quote validado contra o spot; tendência do token negativa.
{
  const spot = 0.00016;
  const baseWeth = Array.from({ length: 20 }, (_, i) => {
    const c = 1536 + i * 0.5; // ETH subindo de leve
    return { ts: 1700000000 + i * 60, open: c, high: c * 1.001, low: c * 0.999, close: c, volumeUsd: 3000 };
  });
  const quoteEthch = Array.from({ length: 20 }, (_, i) => {
    const c = 0.0002 * (1 - i * 0.02); // ETHCH caindo 2%/min
    return { ts: 1700000000 + i * 60, open: c * 1.01, high: c * 1.015, low: c * 0.995, close: c, volumeUsd: 3000 };
  });
  assert.equal(candlesMatchSpot(baseWeth, spot), false, "base WETH não bate com spot ETHCH");
  const pick = pickCandleSide(baseWeth, quoteEthch, spot);
  assert.equal(pick.valid, true);
  assert.equal(pick.side, "quote");
  assert.equal(pick.normalized, true);
  assert.ok(pick.ratioBase > 1e6, "ratio base ~milhões registrado");
  const verdict = evaluateOpportunity(pick.candles, {
    volumeM5Usd: 15000, volumeH1Usd: 100000, buysM5: 200, sellsM5: 150,
    buysH1: 1000, sellsH1: 800, priceChangeM5Pct: -9, priceChangeH1Pct: -20,
    liquidityUsd: 32000,
  }, {
    minVol10Usd: 15000, minTrend10Pct: -5, minDipPct: 5, maxDipPct: 45,
    minScore: 60, strongScore: 75, minBurstVolAccel: 0.8,
    minBurstBuyPressure: 0.55, weakBurstMinScore: 65,
    requireVolAccelBurst: true, v2: true, minAmplitudePct: 4,
    minMicroDipPct: 12, maxMicroDipPct: 35, maxPosInRange: 0.6,
  });
  assert.ok(verdict.metrics.trend5Pct < 0, "queda do token = tendência negativa");
  assert.ok(verdict.metrics.trend15Pct < 0, "tendência 15m negativa");
  // Nenhum lado valida: inválido p/ degradação, nunca avalia o outro token.
  const bad = pickCandleSide(baseWeth, baseWeth, spot);
  assert.equal(bad.valid, false, "sem lado válido degrada");
  // Base normal (mint é base) segue sem normalização.
  const okBase = pickCandleSide(quoteEthch, null, spot);
  assert.equal(okBase.valid, true);
  assert.equal(okBase.normalized, false);
  // Sem spot não julga: aceita base (comportamento anterior).
  assert.equal(pickCandleSide(baseWeth, null, null).valid, true);
}

// Discovery Gecko (trending/pools): quote SOL, filtros, mint do included.
const geckoCands = candidatesFromGeckoPools(
  {
    data: [
      {
        attributes: {
          address: "poolG1", base_token_price_usd: "0.01", reserve_in_usd: "60000",
          volume_usd: { m5: "20000", h1: "200000" },
          transactions: { m5: { buys: 80, sells: 60 }, h1: { buys: 700, sells: 500 } },
          price_change_percentage: { m5: "8", h1: "30" },
        },
        relationships: {
          base_token: { data: { id: "solana_mintG" } },
          quote_token: { data: { id: "solana_wsol" } },
        },
      },
      {
        attributes: {
          address: "poolG2", base_token_price_usd: "1", reserve_in_usd: "90000",
          volume_usd: { m5: "50000", h1: "500000" },
          transactions: { m5: { buys: 10, sells: 10 }, h1: { buys: 100, sells: 100 } },
          price_change_percentage: { m5: "1", h1: "2" },
        },
        relationships: {
          base_token: { data: { id: "solana_mintH" } },
          quote_token: { data: { id: "solana_usdc" } },
        },
      },
    ],
    included: [
      { id: "solana_mintG", attributes: { address: "mintG", symbol: "GGG" } },
      { id: "solana_mintH", attributes: { address: "mintH", symbol: "HHH" } },
      { id: "solana_wsol", attributes: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" } },
      { id: "solana_usdc", attributes: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC" } },
    ],
  },
  { minLiquidityUsd: 5_000, minVolumeM5Usd: 1_500, nowMs: now }
);
// Quote não-SOL aceito no Gecko (POSEIDON/OPENAI): GGG/SOL e HHH/USDC.
assert.equal(geckoCands.length, 2);
assert.ok(geckoCands.some((c) => c.symbol === "GGG" && c.pool === "poolG1" && c.quoteSymbol === "SOL"));
assert.ok(geckoCands.some((c) => c.symbol === "HHH" && c.quoteSymbol === "USDC"));
assert.equal(geckoCands[0].source, "gecko");

console.log("scanner-shadow-smoke OK");

// Perfis alternativos da carteira (2026-12-19): fluxo e capitulação.
const baseMetrics = {
  candles: 10, vol10Usd: 71_000, trend10Pct: 5, dipFromHigh10Pct: 1,
  range10Pct: 8, volAccel1m: 1, volAccel3m: 1, buyPressureM5: 0.57,
  txnAccel: 1, greenStreak: 2, higherLows: true, velocity5mPct: 3,
  amplitudePct: 1.5, microDip3Pct: 0.1, posInRange: 0.9,
  trend1Pct: 1, trend5Pct: 3, trend15Pct: 5, efficiency3: 0.5,
};
assert.equal(alternativeProfile(baseMetrics), "fluxo");
assert.equal(
  alternativeProfile({
    ...baseMetrics, trend5Pct: -30, trend15Pct: -35, amplitudePct: 13,
    microDip3Pct: 30, posInRange: 0.26, volAccel3m: 3.9, vol10Usd: 50_000,
  }),
  "capitulacao"
);
assert.equal(alternativeProfile({ ...baseMetrics, vol10Usd: 5_000 }), null);

// Risco regula, não exclui: mesmo extremo ocupa slot com lote/exposição mínimos.
const safe = assessRisk({ mintAuthorityActive: false, freezeAuthorityActive: false, liquidityUsd: 80_000, vol10Usd: 40_000, amplitudePct: 6, profile: "oscilante", organicScore: 80 });
assert.equal(safe.tier, "baixo");
const folioLike = assessRisk({ mintAuthorityActive: false, freezeAuthorityActive: false, liquidityUsd: 53_000, vol10Usd: 71_000, amplitudePct: 1.5, profile: "fluxo" });
assert.ok(folioLike.factors.includes("fluxo_amplitude_baixa_grind"));
const extreme = assessRisk({ mintAuthorityActive: true, freezeAuthorityActive: true, liquidityUsd: 5_000, vol10Usd: 30_000, amplitudePct: 1.5, profile: "fluxo" });
assert.equal(extreme.tier, "extremo");
assert.ok(extreme.lotSol < safe.lotSol && extreme.maxExposureMin < safe.maxExposureMin);

// SL por amplitude, sem aperto de risco: piso do perfil, teto 6%.
assert.ok(Math.abs(slByAmplitude(3, 15.5) - 5.425) < 1e-9); // SANTABALLS
assert.equal(slByAmplitude(4, 30), 6);
assert.equal(slByAmplitude(3, 4), 3);
assert.equal(slByAmplitude(3, 0), 3);

// Organic zero + volume wash = extremo direto (rodada 2026-12-19 20:43).
const washTrap = assessRisk({ mintAuthorityActive: false, freezeAuthorityActive: false, liquidityUsd: 84_876, vol10Usd: 500_000, amplitudePct: 1.7, profile: "fluxo", organicScore: 0 });
assert.equal(washTrap.tier, "extremo");
assert.ok(washTrap.factors.includes("organic_zero_mais_wash_extremo"));
const organicZeroSemWash = assessRisk({ mintAuthorityActive: false, freezeAuthorityActive: false, liquidityUsd: 80_000, vol10Usd: 40_000, amplitudePct: 6, profile: "oscilante", organicScore: 0 });
assert.notEqual(organicZeroSemWash.tier, "extremo");

// Ratoeiras comprovadas = veto, não regulação.
const vetoBase = { mintAuthorityActive: false, freezeAuthorityActive: false, liquidityUsd: 80_000, vol10Usd: 40_000, profile: "oscilante", organicScore: 80 };
assert.equal(trapVeto(vetoBase), null);
assert.ok(trapVeto({ ...vetoBase, freezeAuthorityActive: true }));
assert.ok(trapVeto({ ...vetoBase, mintAuthorityActive: true }));
assert.ok(trapVeto({ ...vetoBase, jupiterSus: true }));
assert.ok(trapVeto({ ...vetoBase, topHoldersPct: 99 }));
assert.ok(trapVeto({ ...vetoBase, devBalancePct: 25 }));
assert.ok(trapVeto({ ...vetoBase, profile: "fluxo", vol10Usd: 500_000, organicScore: 0 }));
assert.ok(trapVeto({ ...vetoBase, profile: "nascimento", organicScore: null }));
assert.equal(trapVeto({ ...vetoBase, profile: "frenetico", vol10Usd: 500_000, organicScore: 0 }), null);
// Janela rápida FIDO: organic zero+wash em fluxo com amplitude grande
// e volume vivo NÃO veta (exposição de segundos); amplitude pequena
// ou volume decaindo veta (exposição longa em ratoeira).
assert.equal(trapVeto({ ...vetoBase, profile: "fluxo", vol10Usd: 500_000, organicScore: 0, amplitudePct: 18, volAccel3m: 1.2 }), null);
assert.ok(trapVeto({ ...vetoBase, profile: "fluxo", vol10Usd: 500_000, organicScore: 0, amplitudePct: 1.7, volAccel3m: 1.2 }));
assert.ok(trapVeto({ ...vetoBase, profile: "fluxo", vol10Usd: 500_000, organicScore: 0, amplitudePct: 18, volAccel3m: 0.3 }));
// Nascimento sem candles: |chgM5| é proxy de oscilação da janela.
assert.equal(trapVeto({ ...vetoBase, profile: "nascimento", vol10Usd: 500_000, organicScore: 0, amplitudePct: 0, volAccel3m: null, priceChangeM5Pct: -12 }), null);
assert.ok(trapVeto({ ...vetoBase, profile: "nascimento", vol10Usd: 500_000, organicScore: 0, amplitudePct: 0, volAccel3m: null, priceChangeM5Pct: 4 }));
// Wash não ranqueia no topo do Discovery.
assert.ok(cheapScore({ liquidityUsd: 25_000, volumeM5Usd: 100_000, buysM5: 600, sellsM5: 500, priceChangeM5Pct: 5 })
  < cheapScore({ liquidityUsd: 80_000, volumeM5Usd: 40_000, buysM5: 300, sellsM5: 250, priceChangeM5Pct: 5 }));
// Janela rápida FIDO no ranking: wash com oscilação grande + txns
// vivos penaliza menos que wash em escada (chg pequeno).
assert.ok(cheapScore({ liquidityUsd: 11_700, volumeM5Usd: 132_000, buysM5: 1302, sellsM5: 851, priceChangeM5Pct: -8.9 })
  > cheapScore({ liquidityUsd: 11_700, volumeM5Usd: 132_000, buysM5: 1302, sellsM5: 851, priceChangeM5Pct: 2 }) + 15);
// Fluxo sem buyPressure/trend15 não aprova (null não é sinal).
assert.equal(alternativeProfile({ ...baseMetrics, buyPressureM5: null }), null);
assert.equal(alternativeProfile({ ...baseMetrics, trend15Pct: null }), null);

assert.ok(nascimentoProfile({ volumeM5Usd: 52_000, buysM5: 1083, sellsM5: 742, priceChangeM5Pct: -19 }, 16_600, Date.now() - 60_000));
assert.ok(!nascimentoProfile({ volumeM5Usd: 52_000, buysM5: 1083, sellsM5: 742, priceChangeM5Pct: -19 }, 16_600, null), "idade desconhecida fail-closed");
assert.ok(!nascimentoProfile({ volumeM5Usd: 2_000, buysM5: 20, sellsM5: 10, priceChangeM5Pct: 5 }, 16_600));

// Close de ATA (replay 2026-12-20): rent recuperável, não afundado.
assert.equal(rentEstSolForMint("abcPUMP".toLowerCase() + "pump"), 0.000767);
assert.equal(rentEstSolForMint("mintSPL", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), 0.002039);
assert.equal(rentEstSolForMint("mint22", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"), 0.000767);
// Custo fixo do ciclo com close << rent cheio, mas não é grátis.
assert.ok(fixedCostWithAtaCloseSol(0.000767) < 0.0002);
assert.ok(fixedCostWithAtaCloseSol(0.002039) > fixedCostWithAtaCloseSol(0.000767));
// Venda total confirmada fecha; parcial/abandonada/falha não fecha.
assert.equal(shouldCloseAtaAfterSell({ sellOk: true }), true);
assert.equal(shouldCloseAtaAfterSell({ sellOk: true, remainingRaw: 0n }), true);
assert.equal(shouldCloseAtaAfterSell({ sellOk: true, remainingRaw: 5n }), false);
assert.equal(shouldCloseAtaAfterSell({ sellOk: true, abandoned: true }), false);
assert.equal(shouldCloseAtaAfterSell({ sellOk: false }), false);
// PnL: live soma recuperação (rent já no buyCost); dry líquido = -fee
// (rent pago no ciclo e recuperado se cancelam; reentrada recria ATA
// e paga rent de novo — custo por ciclo, não rent grátis).
assert.ok(Math.abs(ataClosePnlAdjustmentSol({ rentRecoveredSol: 0.000767, rentEstSol: 0.000767, dryRun: false }) - 0.000757) < 1e-9);
assert.ok(Math.abs(ataClosePnlAdjustmentSol({ rentRecoveredSol: 0.000767, rentEstSol: 0.000767, dryRun: true }) + 0.00001) < 1e-9);
console.log("ata-close regressao ok");

// Revisão 2026-12-20: precedência fluxo, régua replay, meta sem rent antigo.
assert.equal(resolveSignalProfile({ verdictPass: true, verdictProfile: "oscilante", altProfile: "fluxo", nascimento: false }), "fluxo");
assert.equal(resolveSignalProfile({ verdictPass: false, verdictProfile: "frenetico", altProfile: null, nascimento: true }), null);
assert.equal(fluxoExitReason(60, 2), "take_profit");
assert.equal(fluxoExitReason(60, -3), "stop_loss");
assert.equal(fluxoExitReason(300, 0.5), "timeout_300s");
assert.equal(fluxoExitReason(299, 0.5), null);
assert.ok(Math.abs(ataClosePnlAdjustmentSol({ rentRecoveredSol: 0.004078, rentEstSol: 0.002039, dryRun: false, ataCreatedInCycle: true }) - 0.002029) < 1e-9, "cap rent do ciclo");
assert.ok(Math.abs(ataClosePnlAdjustmentSol({ rentRecoveredSol: 0.002039, rentEstSol: 0.002039, dryRun: false, ataCreatedInCycle: false }) + 0.00001) < 1e-9, "rent antigo fora da meta");
assert.equal(rentEstSolForMint("xypump", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), 0.002039, "programa manda sobre sufixo");
console.log("revisao fluxo-only regressao ok");

// TP automático com piso de lucro no fill (InkLaunch manual 2026-12-20):
// fluxo TP 2% sobre custo real 0,10 SOL -> alvo líquido 0,102 SOL.
{
  const floor = profitFloor({ costBasisSol: 0.1, minProfitPct: 2,
    feeEstSol: 0.00002, rentRecoverySol: 0.000757 });
  assert.ok(Math.abs(floor.targetNetSol - 0.102) < 1e-12, "alvo TP fluxo 2%");
  assert.equal(floor.floorGrossLamports, "101263000", "piso bruto TP");
  assert.equal(slippageBpsForFloor("101000000", floor.floorGrossLamports), null,
    "quote abaixo do piso do TP não envia");
  assert.ok(slippageBpsForFloor("103000000", floor.floorGrossLamports) < 300,
    "slippage apertado p/ threshold cair no piso");
  console.log("tp piso lucro regressao ok");
}

// Seleção de pool anti-wash quote exótico (EIM1/OPENAI live 2026-12-20):
// pool OPENAI liq/vol wash ~US$28k não vence pool SOL real de US$2,25k.
{
  const eim = candidatesFromDexPairs(
    [
      pair({
        pairAddress: "poolOpenaiWash",
        baseToken: { address: "mintEim", symbol: "EIM1" },
        quoteToken: { address: "mintOpenaiFake", symbol: "OPENAI" },
        priceUsd: "0.00011", liquidity: { usd: 28_446 },
        volume: { m5: 27_045, h1: 60_000 },
        txns: { m5: { buys: 300, sells: 280 }, h1: { buys: 900, sells: 850 } },
        priceChange: { m5: -5, h1: 10 },
      }),
      pair({
        pairAddress: "poolSolReal",
        baseToken: { address: "mintEim", symbol: "EIM1" },
        quoteToken: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" },
        priceUsd: "0.000103", liquidity: { usd: 2_250 },
        volume: { m5: 3_028, h1: 3_062 },
        txns: { m5: { buys: 13, sells: 53 }, h1: { buys: 20, sells: 53 } },
        priceChange: { m5: -23, h1: -7 },
      }),
    ],
    { minLiquidityUsd: 0, minVolumeM5Usd: 0, nowMs: now, allowNonSolQuote: true }
  );
  assert.equal(eim.length, 1);
  assert.equal(eim[0].pool, "poolSolReal", "wash exótico não vence pool SOL real");
  assert.equal(eim[0].poolScore.quoteTrust, "major");
  // Piso efetivo: wash sozinho não passa no piso de liquidez do Discovery
  // (28k × 0,1 = 2,8k < 5k) — liq fabricada não é liq real.
  const washOnly = candidatesFromDexPairs(
    [pair({
      pairAddress: "poolOpenaiWash",
      baseToken: { address: "mintEim", symbol: "EIM1" },
      quoteToken: { address: "mintOpenaiFake", symbol: "OPENAI" },
      priceUsd: "0.00011", liquidity: { usd: 28_446 },
      volume: { m5: 27_045, h1: 60_000 },
    })],
    { minLiquidityUsd: 5_000, minVolumeM5Usd: 1_500, nowMs: now, allowNonSolQuote: true }
  );
  assert.equal(washOnly.length, 0, "piso sobre liquidez efetiva barra wash");
  // WETH/USDC legítimos continuam elegíveis e vencem exótico maior.
  const majors = candidatesFromDexPairs(
    [
      pair({
        pairAddress: "poolWeth", baseToken: { address: "mintEthch", symbol: "ETHCH" },
        quoteToken: { address: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", symbol: "WETH" },
        priceUsd: "0.0002", liquidity: { usd: 32_344 },
        volume: { m5: 12_786, h1: 206_891 },
        txns: { m5: { buys: 243, sells: 199 }, h1: { buys: 3406, sells: 2549 } },
      }),
      pair({
        pairAddress: "poolExoticBig", baseToken: { address: "mintEthch", symbol: "ETHCH" },
        quoteToken: { address: "mintExotic", symbol: "EXOTIC" },
        priceUsd: "0.00021", liquidity: { usd: 90_000 },
        volume: { m5: 80_000, h1: 300_000 },
        txns: { m5: { buys: 500, sells: 450 }, h1: { buys: 2000, sells: 1800 } },
      }),
    ],
    { minLiquidityUsd: 5_000, minVolumeM5Usd: 1_500, nowMs: now, allowNonSolQuote: true }
  );
  assert.equal(majors[0].pool, "poolWeth", "WETH legítimo elegível e preferido");
  assert.equal(majors[0].poolScore.quoteTrust, "major");
  console.log("selecao pool anti-wash regressao ok");
}
