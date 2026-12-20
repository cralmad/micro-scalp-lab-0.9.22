/**
 * Padrão VENCEDOR (análise on-chain 10d, 65 episódios — ver ANALISE-10d):
 * oscilação viva + dip + saída curta.
 *
 * Entrada (hard gates): volume 10m ≥ OPP_MIN_VOL10_USD, tendência 10m > -5%
 * (não comprar faca), dip ≥5% abaixo do topo de 10m (não chasing).
 * Burst (antecipação, score): aceleração de volume/txns, buy pressure m5,
 * higher-lows/green streak — fluxo chegando antes do preço refletir tudo.
 * Saída: TP líquido, trailing, proteção breakeven, hard stop, time-stop.
 * Token pode ser lixo; o que não pode é virar bag.
 */

export interface Candle1m {
  ts: number; // epoch seconds (início do candle)
  open: number;
  high: number;
  low: number;
  close: number;
  volumeUsd: number;
}

export interface DexFlowStats {
  volumeM5Usd: number | null;
  volumeH1Usd: number | null;
  buysM5: number | null;
  sellsM5: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  priceChangeM5Pct: number | null;
  priceChangeH1Pct: number | null;
  liquidityUsd: number | null;
}

export interface OpportunityConfig {
  minVol10Usd: number;
  minTrend10Pct: number;
  minDipPct: number;
  maxDipPct: number;
  minScore: number;
  strongScore: number;
  /** Burst mínimo: volAccel1m ≥ isto OU buyPressureM5 ≥ minBurstBuyPressure. */
  minBurstVolAccel: number;
  minBurstBuyPressure: number;
  /** Score mínimo quando burst é só buy pressure (sem aceleração de volume). */
  weakBurstMinScore: number;
  /** true: burst exige aceleração de volume; buy pressure não resgata. */
  requireVolAccelBurst: boolean;
  /** V2 (reanálise carteira): gates físicos, repetição frenética, sem score. */
  v2: boolean;
  minAmplitudePct: number;
  minMicroDipPct: number;
  maxMicroDipPct: number;
  maxPosInRange: number;
}

export interface OpportunityVerdict {
  profile: OpportunityProfile;
  pass: boolean;
  strong: boolean;
  score: number;
  fails: string[];
  metrics: {
    candles: number;
    vol10Usd: number;
    trend10Pct: number;
    dipFromHigh10Pct: number;
    range10Pct: number;
    volAccel1m: number | null;
    volAccel3m: number | null;
    buyPressureM5: number | null;
    txnAccel: number | null;
    greenStreak: number;
    higherLows: boolean;
    velocity5mPct: number | null;
    amplitudePct: number;
    /** Amplitude média dos últimos 3 candles: regime atual p/ SL. */
    amplitude3Pct: number;
    microDip3Pct: number;
    posInRange: number;
    trend1Pct: number;
    trend5Pct: number;
    trend15Pct: number | null;
    efficiency3: number;
  };
  /** Stop calibrado p/ este episódio (amplitude no frenético c/ 15m a favor). */
  stopLossPct: number;
  /** ts (s) do último candle — bloquear reentrada no mesmo candle/cache. */
  candleTs: number;
  /** TP balanceado c/ SL/amplitude (nunca SL largo c/ TP curto). */
  takeProfitPct: number;
  detail: string;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

export function evaluateOpportunity(
  candlesIn: Candle1m[],
  flow: DexFlowStats | null,
  cfg: OpportunityConfig
): OpportunityVerdict {
  const candles = [...candlesIn]
    .filter((c) => c.close > 0 && c.high > 0 && c.low > 0)
    .sort((a, b) => a.ts - b.ts);
  const last10 = candles.slice(-10);
  const fails: string[] = [];

  if (last10.length < 8) {
    return {
      profile: "calmo",
      pass: false,
      strong: false,
      score: 0,
      fails: [`candles insuficientes (${last10.length}/8)`],
      metrics: {
        candles: last10.length, vol10Usd: 0, trend10Pct: 0,
        dipFromHigh10Pct: 0, range10Pct: 0, volAccel1m: null,
        volAccel3m: null, buyPressureM5: null, txnAccel: null,
        greenStreak: 0, higherLows: false, velocity5mPct: null,
        amplitudePct: 0, amplitude3Pct: 0, microDip3Pct: 0, posInRange: 0,
        trend1Pct: 0, trend5Pct: 0, trend15Pct: null, efficiency3: 0,
      },
      stopLossPct: 4,
      candleTs: 0,
      takeProfitPct: 3,
      detail: "sem histórico 1m suficiente p/ padrão vencedor",
    };
  }

  const first = last10[0]!;
  const last = last10[last10.length - 1]!;
  const vol10 = last10.reduce((s, c) => s + Math.max(0, c.volumeUsd), 0);
  const high10 = Math.max(...last10.map((c) => c.high));
  const low10 = Math.min(...last10.map((c) => c.low));
  const trend10Pct = (last.close / first.open - 1) * 100;
  const dipPct = (1 - last.close / high10) * 100;
  const range10Pct = (high10 / low10 - 1) * 100;

  const prev5 = last10.slice(-6, -1);
  const avgPrev5Vol = prev5.length
    ? prev5.reduce((s, c) => s + c.volumeUsd, 0) / prev5.length
    : 0;
  const volAccel1m = avgPrev5Vol > 0 ? last.volumeUsd / avgPrev5Vol : null;
  const last3Vol = last10.slice(-3).reduce((s, c) => s + c.volumeUsd, 0);
  const prev7 = last10.slice(0, -3);
  const avgPrev7Vol = prev7.length
    ? prev7.reduce((s, c) => s + c.volumeUsd, 0) / prev7.length
    : 0;
  const volAccel3m =
    avgPrev7Vol > 0 ? last3Vol / 3 / avgPrev7Vol : null;

  let buyPressureM5: number | null = null;
  let txnAccel: number | null = null;
  if (flow && flow.buysM5 != null && flow.sellsM5 != null) {
    const tot = flow.buysM5 + flow.sellsM5;
    if (tot > 0) buyPressureM5 = flow.buysM5 / tot;
    if (flow.buysH1 != null && flow.sellsH1 != null) {
      const h1Rate = (flow.buysH1 + flow.sellsH1) / 12;
      if (h1Rate > 0) txnAccel = tot / h1Rate;
    }
  }

  let greenStreak = 0;
  for (let i = last10.length - 1; i >= 0; i--) {
    if (last10[i]!.close >= last10[i]!.open) greenStreak++;
    else break;
  }
  const tail3 = last10.slice(-3);
  const higherLows =
    tail3.length === 3 &&
    tail3[1]!.low >= tail3[0]!.low &&
    tail3[2]!.low >= tail3[1]!.low;
  const c5ago = last10[last10.length - 6];
  const velocity5mPct = c5ago ? (last.close / c5ago.close - 1) * 100 : null;

  // Métricas v2 (reanálise 2026-12-18): amplitude média/candle, micro-dip
  // vs topo de 3min, posição no range de 10min — discriminaram win/loss
  // na carteira (amplitude 7,8 vs 6,2; micro-dip −10,1 vs −6,1; pos≤0,4:
  // 65% win). Score/burst/cooldown longo = anti-padrão (repetição é o edge).
  const amplitudePct =
    last10.reduce((s, c) => s + ((c.high - c.low) / c.close) * 100, 0) /
    last10.length;
  // Regime atual: média de 10 dilui explosão recente (DECLAUDE
  // 2026-12-19: candles calmos 2-5%, explosão 14%/candle, SL saiu
  // pelo piso do perfil e stopou dentro do ruído novo).
  const amplitude3Pct =
    tail3.reduce((s, c) => s + ((c.high - c.low) / c.close) * 100, 0) /
    Math.max(1, tail3.length);
  const high3 = Math.max(...last10.slice(-3).map((c) => c.high));
  const microDip3Pct = (1 - last.close / high3) * 100;
  const posInRange =
    high10 > low10 ? (last.close - low10) / (high10 - low10) : 0.5;
  // Tendência 1/5/15min + lateralidade (observações Adriano 2026-12-18;
  // ticks v2.2: eficiência3<0,20 em 4/5 losses vs 1/4 wins; wins AGI com
  // 15m +25..44%; losses BAWK repique c/ 15m -23%).
  const ago = (n: number) => candles[candles.length - 1 - n];
  const trend1Pct = ago(1) ? (last.close / ago(1)!.close - 1) * 100 : 0;
  const trend5Pct = ago(5) ? (last.close / ago(5)!.close - 1) * 100 : trend10Pct;
  const trend15Pct = ago(15) ? (last.close / ago(15)!.close - 1) * 100 : null;
  const tail = candles.slice(-4);
  let path = 0;
  for (let i = 1; i < tail.length; i++)
    path += Math.abs(Math.log(tail[i]!.close / tail[i - 1]!.close));
  const efficiency3 =
    path > 0 ? Math.abs(Math.log(last.close / tail[0]!.close)) / path : 0;

  if (cfg.v2) {
    // Momentum vivo resgata qualquer perfil (PEPEMAS ciclo2 tiro5:
    // oscilante t5 +19,2 t15 +19,6 ampl 7 efic ~1,0 reprovado só por
    // vol10 14.170 < 15.000, margem 5,5%; vol10 é janela atrasada).
    const momentumResgate =
      amplitudePct >= 6 && trend5Pct > 10 && (trend15Pct ?? 0) > 10 &&
      efficiency3 >= 0.5 && vol10 >= cfg.minVol10Usd * 0.7;
    if (vol10 < cfg.minVol10Usd && !momentumResgate)
      fails.push(`vol10 $${vol10.toFixed(0)} < $${cfg.minVol10Usd}`);
    if (amplitudePct < cfg.minAmplitudePct)
      fails.push(
        `amplitude ${amplitudePct.toFixed(1)}% < ${cfg.minAmplitudePct}% (sem oscilação frenética)`
      );
    const profNow = classifyProfile({ amplitudePct, range10Pct, vol10Usd: vol10 });
    // Momentum vivo (padrão Adriano FIDO/FuckDario/e/opt): tendência
    // 15m forte + 5m a favor + amplitude frenética + eficiência alta =
    // entrar na oscilação, não esperar dip de 12% que só vem no
    // colapso. Dip mínimo 2% evita comprar o tick exato do topo;
    // pos até 0,9 porque momentum vive perto do topo por definição.
    const momentumVivo = momentumResgate ||
      (profNow === "frenetico" && vol10 >= cfg.minVol10Usd &&
      amplitudePct >= 6 && (trend15Pct ?? 0) > 20 && trend5Pct > 0 &&
      efficiency3 >= 0.3);
    // Oscilante com trend5 a favor: dip 5% basta (tiro7: micro-dip
    // 12% bloqueou 40/41 verdicts; dip de 12% em oscilante vivo é
    // colapso, não entrada — padrão Adriano realiza 1-2,5% rápido).
    const minDip = momentumVivo ? 2
      : profNow === "frenetico" ? Math.min(cfg.minMicroDipPct, 6)
      : profNow === "oscilante" && trend5Pct >= 0 ? 5
      : cfg.minMicroDipPct;
    if (microDip3Pct < minDip)
      fails.push(
        `micro-dip3 ${microDip3Pct.toFixed(1)}% < ${minDip}% (chasing topo local, perfil ${profNow})`
      );
    if (microDip3Pct > cfg.maxMicroDipPct)
      fails.push(
        `micro-dip3 ${microDip3Pct.toFixed(1)}% > ${cfg.maxMicroDipPct}% (colapso)`
      );
    const maxPos = momentumVivo ? 0.9
      : profNow === "frenetico" && (trend15Pct ?? 0) > 20
        ? Math.max(cfg.maxPosInRange, 0.8)
      : profNow === "oscilante" && trend5Pct >= 0
        ? Math.max(cfg.maxPosInRange, 0.75)
        : cfg.maxPosInRange;
    if (posInRange > maxPos)
      fails.push(
        `posRange ${posInRange.toFixed(2)} > ${maxPos} (perto do topo 10m)`
      );
    if (trend10Pct <= -12)
      fails.push(`tendência10m ${trend10Pct.toFixed(1)}% ≤ -12% (faca)`);
    if (trend5Pct <= -15)
      fails.push(`tendência5m ${trend5Pct.toFixed(1)}% ≤ -15% (colapso curto, aguardar estabilizar)`);
    if (trend15Pct != null && trend15Pct <= -15)
      fails.push(`tendência15m ${trend15Pct.toFixed(1)}% ≤ -15% (repique em queda maior)`);
    // v2.6: excecao lateral frenetico+t15 perdeu; lateral bloqueia sempre.
    if (efficiency3 < 0.2)
      fails.push(`lateral 1m eficiência3=${efficiency3.toFixed(2)} < 0,20 (aguardar direção)`);
  } else {
    // Hard gates v1 (legado).
    if (vol10 < cfg.minVol10Usd)
      fails.push(`vol10 $${vol10.toFixed(0)} < $${cfg.minVol10Usd}`);
    if (trend10Pct <= cfg.minTrend10Pct)
      fails.push(`tendência10m ${trend10Pct.toFixed(1)}% ≤ ${cfg.minTrend10Pct}% (faca)`);
    if (dipPct < cfg.minDipPct)
      fails.push(`dip ${dipPct.toFixed(1)}% < ${cfg.minDipPct}% (chasing topo)`);
    if (dipPct > cfg.maxDipPct)
      fails.push(`dip ${dipPct.toFixed(1)}% > ${cfg.maxDipPct}% (colapso, não dip)`);
  }

  // Score 0–100: qualidade da oscilação + burst de fluxo.
  const volScore = 25 * clamp01(Math.log10(Math.max(vol10, 1) / 1_000) / Math.log10(60));
  const dipScore =
    dipPct >= cfg.minDipPct && dipPct <= 25
      ? 20 * clamp01(1 - Math.abs(dipPct - 12) / 18)
      : 0;
  const trendScore =
    trend10Pct > cfg.minTrend10Pct
      ? 15 * clamp01(1 - Math.abs(trend10Pct - 12) / 45)
      : 0;
  const burstScore =
    10 * clamp01(((volAccel1m ?? 0) - 0.7) / 2.3) +
    5 * clamp01(((volAccel3m ?? 0) - 0.7) / 1.8) +
    5 * clamp01(((txnAccel ?? 0) - 0.8) / 2.2);
  const pressureScore =
    buyPressureM5 == null ? 5 : 10 * clamp01((buyPressureM5 - 0.4) / 0.35);
  const structureScore =
    (higherLows ? 5 : 0) + 5 * clamp01(greenStreak / 3);
  const score = Math.round(
    volScore + dipScore + trendScore + burstScore + pressureScore + structureScore
  );

  if (!cfg.v2 && score < cfg.minScore)
    fails.push(`score ${score} < ${cfg.minScore}`);

  // Burst mínimo (calibração paper SAKURA 2026-12-18): volume/tendência/dip
  // sem fluxo chegando = entrada borderline. Exige aceleração de volume 1m
  // OU pressão compradora m5; sem nenhum dos dois sinais = fail-closed.
  // Hipótese snapshots 2026-12-18: buyPressure≥55% foi anti-preditiva
  // (+2min mediana −3,7%); volAccel≥0,8x, o único discriminador (+4,6%).
  const burstOk = cfg.requireVolAccelBurst
    ? volAccel1m != null && volAccel1m >= cfg.minBurstVolAccel
    : (volAccel1m != null && volAccel1m >= cfg.minBurstVolAccel) ||
      (buyPressureM5 != null && buyPressureM5 >= cfg.minBurstBuyPressure);
  // Calibração 2 (paper LUIGI): buy pressure sozinha pode ser wash/robô;
  // sem aceleração de volume, exige score reforçado. O win do dia tinha
  // volAccel 2,35x; os stops rápidos, 0,15x/0,02x.
  const volumeBurst = volAccel1m != null && volAccel1m >= cfg.minBurstVolAccel;
  if (!cfg.v2 && burstOk && !volumeBurst && score < cfg.weakBurstMinScore)
    fails.push(
      `burst só buy pressure (volAccel=${volAccel1m?.toFixed(2) ?? "—"}x) exige score ≥${cfg.weakBurstMinScore} (atual ${score})`
    );
  if (!cfg.v2 && !burstOk)
    fails.push(
      cfg.requireVolAccelBurst
        ? `burst fraco: volAccel=${volAccel1m?.toFixed(2) ?? "—"}x < ${cfg.minBurstVolAccel}x (buyPress não resgata)`
        : `burst fraco: volAccel=${volAccel1m?.toFixed(2) ?? "—"}x < ${cfg.minBurstVolAccel}x e buyPress=${
            buyPressureM5 != null ? (buyPressureM5 * 100).toFixed(0) + "%" : "—"
          } < ${(cfg.minBurstBuyPressure * 100).toFixed(0)}%`
    );

  const pass = fails.length === 0;
  const metrics = {
    candles: last10.length,
    vol10Usd: vol10,
    trend10Pct,
    dipFromHigh10Pct: dipPct,
    range10Pct,
    volAccel1m,
    volAccel3m,
    buyPressureM5,
    txnAccel,
    greenStreak,
    higherLows,
    velocity5mPct,
    amplitudePct,
    amplitude3Pct,
    microDip3Pct,
    posInRange,
    trend1Pct,
    trend5Pct,
    trend15Pct,
    efficiency3,
  };
  const detail =
    `opp score=${score} vol10=$${vol10.toFixed(0)} trend10=${trend10Pct.toFixed(1)}% ` +
    `dip=-${dipPct.toFixed(1)}% range=${range10Pct.toFixed(0)}% ` +
    `volAccel=${volAccel1m?.toFixed(2) ?? "—"}x txnAccel=${txnAccel?.toFixed(2) ?? "—"}x ` +
    `buyPress=${buyPressureM5 != null ? (buyPressureM5 * 100).toFixed(0) + "%" : "—"} ` +
    `green=${greenStreak} HL=${higherLows ? "sim" : "não"} ` +
    `ampl=${amplitudePct.toFixed(1)}% microDip3=-${microDip3Pct.toFixed(1)}% pos=${posInRange.toFixed(2)} ` +
    `t1=${trend1Pct.toFixed(1)}% t5=${trend5Pct.toFixed(1)}% t15=${trend15Pct?.toFixed(1) ?? "—"}% efic3=${efficiency3.toFixed(2)}` +
    (fails.length ? ` | FAIL: ${fails.join("; ")}` : " | PADRÃO VENCEDOR ✓");
  const profile = classifyProfile({ amplitudePct, range10Pct, vol10Usd: vol10 });
  // Stop por amplitude só no frenético com 15m a favor (clamp 4–9%);
  // demais perfis mantêm o stop do perfil (largo sozinho não salvava loss).
  // Balanceamento revisado (contrafactual ticks v2.4): TP por amplitude
  // piorou (win bate +3-4% e colapsa esperando alvo largo); SL de 9% nao
  // comprou recuperacao, so perda maior. Balanco certo: TP curto do
  // perfil + teto de SL 4% mesmo no frenetico (amplitude so modula 3-4%).
  const stopLossPct =
    profile === "frenetico"
      ? Math.min(4, Math.max(3, amplitudePct * 0.25))
      : PROFILE_PARAMS[profile].stopLossPct;
  const takeProfitPct = PROFILE_PARAMS[profile].takeProfitPct;
  return { profile, pass, strong: pass && score >= cfg.strongScore, score, fails, metrics, stopLossPct, candleTs: last.ts, takeProfitPct, detail: detail + ` perfil=${profile} SL=${stopLossPct.toFixed(1)}% TP=${takeProfitPct.toFixed(1)}%` };
}

export interface OpportunityExitConfig {
  takeProfitPct: number;
  stopLossPct: number;
  timeStopMs: number;
  trailingArmPct: number;
  trailingGivebackPp: number;
  breakevenArmPct: number;
  breakevenFloorPct: number;
}

export type OpportunityExitKind =
  | "take_profit"
  | "hard_stop"
  | "time_stop"
  | "trailing"
  | "breakeven_protect"
  | "hold";

export function evaluateOpportunityExit(input: {
  /** PnL líquido estimado %: (quoteSellAll/custoOp − 1) × 100. */
  netPct: number;
  peakNetPct: number;
  heldMs: number;
  cfg: OpportunityExitConfig;
}): { sell: boolean; kind: OpportunityExitKind; reason: string } {
  const { netPct, peakNetPct, heldMs, cfg } = input;
  if (netPct >= cfg.takeProfitPct)
    return { sell: true, kind: "take_profit", reason: `opp TP líquido ${netPct.toFixed(2)}% ≥ ${cfg.takeProfitPct}%` };
  if (netPct <= -cfg.stopLossPct)
    return { sell: true, kind: "hard_stop", reason: `opp HARD STOP ${netPct.toFixed(2)}% ≤ −${cfg.stopLossPct}% (corta antes da cauda)` };
  if (peakNetPct >= cfg.trailingArmPct && netPct <= peakNetPct - cfg.trailingGivebackPp)
    return { sell: true, kind: "trailing", reason: `opp TRAILING pico ${peakNetPct.toFixed(2)}% → ${netPct.toFixed(2)}% (giveback ≥${cfg.trailingGivebackPp}pp)` };
  if (peakNetPct >= cfg.breakevenArmPct && netPct <= cfg.breakevenFloorPct)
    return { sell: true, kind: "breakeven_protect", reason: `opp BREAKEVEN pico ${peakNetPct.toFixed(2)}% → ${netPct.toFixed(2)}% ≤ ${cfg.breakevenFloorPct}% (não devolve o lucro)` };
  if (cfg.timeStopMs > 0 && heldMs >= cfg.timeStopMs)
    return { sell: true, kind: "time_stop", reason: `opp TIME-STOP ${Math.round(heldMs / 1000)}s ≥ ${Math.round(cfg.timeStopMs / 1000)}s net=${netPct.toFixed(2)}% (oportunidade expirou)` };
  return { sell: false, kind: "hold", reason: `opp hold net=${netPct.toFixed(2)}% pico=${peakNetPct.toFixed(2)}% held=${Math.round(heldMs / 1000)}s` };
}

/**
 * Perfis de oportunidade (trades reais do Adriano 2026-12-18 + carteira):
 * - frenetico (TRD): amplitude/range extremos, volume alto. TP curto,
 *   stop apertado, recompra e lote escalando — repetição é o edge.
 * - oscilante (CLANKER/BAWK): oscilação viva moderada. Trade cirúrgico
 *   único, lucro pequeno e rápido (+1–3%), sem insistir.
 * - calmo: pouca amplitude; só dip fundo, alvo menor, mais tempo.
 * Atribuição automática pelas métricas do snapshot de entrada.
 */
export type OpportunityProfile = "frenetico" | "oscilante" | "calmo";
export interface ProfileParams {
  takeProfitPct: number;
  stopLossPct: number;
  timeStopMs: number;
  allowRebuy: boolean;
  lotScaleOnWin: boolean;
}
export const PROFILE_PARAMS: Record<OpportunityProfile, ProfileParams> = {
  frenetico: { takeProfitPct: 3, stopLossPct: 4, timeStopMs: 90_000, allowRebuy: true, lotScaleOnWin: true },
  oscilante: { takeProfitPct: 2.5, stopLossPct: 3.5, timeStopMs: 150_000, allowRebuy: false, lotScaleOnWin: false },
  calmo: { takeProfitPct: 2, stopLossPct: 3, timeStopMs: 240_000, allowRebuy: false, lotScaleOnWin: false },
};
export function classifyProfile(m: {
  amplitudePct: number; range10Pct: number; vol10Usd: number;
}): OpportunityProfile {
  if ((m.amplitudePct >= 15 || m.range10Pct >= 80) && m.vol10Usd >= 25_000)
    return "frenetico";
  if (m.amplitudePct >= 6) return "oscilante";
  return "calmo";
}
