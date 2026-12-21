/**
 * Núcleo puro do scanner shadow rotativo (sem rede, sem execução).
 *
 * Shadow = observa, classifica, rotaciona e registra onde TERIA entrado.
 * Não simula posição nem PnL: isso é a etapa paper multi-token, separada.
 * A decisão de entrada reaproveita evaluateOpportunity (v3.2) e o gate
 * pelo último swap (divergência ≤2%, idade ≤60s, fail-closed).
 */
import type {
  Candle1m,
  DexFlowStats,
  OpportunityVerdict,
} from "../signals/opportunity.js";

export type WatchState = "WATCH" | "HOT" | "COOLDOWN" | "DEAD";

export interface Candidate {
  /** Fonte dos números: liquidez Dex ≠ reserve Gecko, não comparar. */
  source: "dex" | "gecko";
  mint: string;
  symbol: string;
  pool: string;
  /** Quote do pool: nem toda oportunidade é /SOL (POSEIDON/OPENAI). */
  quoteSymbol?: string;
  /** Mint do quote (confiança do quote é por mint, símbolo é spoofável). */
  quoteMint?: string | null;
  /** Score de confiança da seleção de pool, decomposto (dossiê/journal). */
  poolScore?: PoolScoreBreakdown;
  priceUsd: number;
  liquidityUsd: number;
  flow: DexFlowStats;
  cheapScore: number;
  /** Criação do pool (Dex pairCreatedAt / Gecko pool_created_at); null = fonte não informou. */
  poolCreatedAtMs?: number | null;
  discoveredAtMs: number;
  lastSeenAtMs: number;
}

export interface WatchToken extends Candidate {
  liquiditySource: "dex" | "gecko";
  state: WatchState;
  enteredWatchAtMs: number;
  peakLiquidityUsd: number;
  /** Maior cheapScore desde a entrada: decaimento não derruba proteção. */
  peakCheapScore: number;
  candles: Candle1m[];
  verdict: OpportunityVerdict | null;
  lastCandleFetchAtMs: number;
  nextCandleAtMs: number;
  lowVolChecks: number;
  lateralSinceMs: number | null;
  everHot: boolean;
  lastGateCandleTs: number;
  lastGateAtMs: number;
  cooldownUntilMs: number;
  signals: number;
  /** Lado do pool no Gecko que devolve candles do mint (base/quote). */
  candleSide?: CandleSide;
  /** candle_pool_invertido já journalado (não repetir a cada poll). */
  candleInvertidoJournaled?: boolean;
}

/** Score barato (só DexScreener) p/ ranking do reservatório/watchlist. */
export function cheapScore(c: {
  liquidityUsd: number;
  volumeM5Usd: number | null;
  buysM5: number | null;
  sellsM5: number | null;
  priceChangeM5Pct: number | null;
}): number {
  const vol = Math.max(0, c.volumeM5Usd ?? 0);
  const txns = Math.max(0, (c.buysM5 ?? 0) + (c.sellsM5 ?? 0));
  const liq = Math.max(0, c.liquidityUsd);
  // Volume/fluxo dominam; liquidez é suporte, não oportunidade.
  let score =
    55 * Math.min(1, Math.log10(1 + vol) / Math.log10(1 + 60_000)) +
    25 * Math.min(1, Math.log10(1 + txns) / Math.log10(1 + 400)) +
    20 * Math.min(1, Math.log10(1 + liq) / Math.log10(1 + 150_000));
  // Movimento m5 extremo costuma ser topo/colapso, não oscilação aproveitável.
  const ch = Math.abs(c.priceChangeM5Pct ?? 0);
  if (ch > 60) score -= Math.min(25, (ch - 60) / 4);
  // Movimento m5 é o produto (oscilação): sem bônus, major calmo com
  // volume (JLP/ORCA/DOGE amplitude 0,2%) ocupava watchlist inteira
  // no tiro5 ciclo2. Bônus p/ faixa aproveitável, penalidade p/ parado.
  if (ch >= 3 && ch <= 35) score += 5 + 10 * Math.min(1, (ch - 3) / 15);
  else if (ch < 1) score -= 12;
  // Volume desproporcional à liquidez = wash: não ranqueia no topo
  // (OSTR/MEMEPLOYED cheapScore 99/96,9 drenaram em 2026-12-19).
  // Exceção janela rápida (FIDO): oscilação m5 grande + txns vivos =
  // oportunidade de segundos, penalidade cheia deixava dinheiro na
  // mesa no ranking. Wash em escada (chg pequeno) mantém penalidade.
  const volLiq = liq > 0 ? vol / liq : 0;
  const fastWindowRank = ch >= 8 && txns >= 500;
  if (volLiq > 2) score -= fastWindowRank ? 12 : 35;
  else if (volLiq > 1) score -= fastWindowRank ? 6 : 18;
  return Math.round(score * 10) / 10;
}

// ------------------------------------------------- seleção de pool anti-wash
/**
 * Quote exótico (token qualquer, ex. OPENAI) fabrica liquidez/volume em
 * USD sem lastro executável: pool EIM1/OPENAI com liq/vol wash ~US$28k
 * venceu o pool SOL real de US$2,25k no score de atividade e o gatilho
 * de recuo disparou sobre preço de fachada (2026-12-20). A seleção do
 * pool MONITORADO (manual + Discovery) pondera liquidez/volume EFETIVOS:
 * major (SOL/USDC/USDT/WETH/WBTC) vale integral; exótico é descontado
 * forte e penalizado — wash não vence pool real só por volume fabricado.
 * Só pool exótico disponível continua elegível, com alerta registrado
 * (nunca bloqueio da ordem manual).
 */
export const MAJOR_QUOTE_MINTS: Record<string, string> = {
  So11111111111111111111111111111111111111112: "SOL",
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs": "WETH",
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": "WBTC",
  cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij: "cbBTC",
};
const MAJOR_QUOTE_SYMBOLS = new Set(["SOL", "USDC", "USDT", "WETH", "ETH", "WBTC", "cbBTC"]);
/** Desconto de liquidez/volume/txns de quote exótico no score efetivo. */
export const EXOTIC_QUOTE_FACTOR = 0.1;
/** Piso de sanidade de liquidez do pool monitorado (alerta, não bloqueio). */
export const POOL_LIQ_SANITY_FLOOR_USD = 1_000;

export type QuoteTrust = "major" | "exotic" | "unknown";

/** Confiança do quote: por MINT quando conhecido (símbolo é spoofável). */
export function quoteTrust(
  quoteMint: string | null | undefined,
  quoteSymbol: string | null | undefined
): QuoteTrust {
  if (quoteMint) return MAJOR_QUOTE_MINTS[quoteMint] ? "major" : "exotic";
  if (quoteSymbol) return MAJOR_QUOTE_SYMBOLS.has(quoteSymbol) ? "major" : "exotic";
  return "unknown";
}

export interface PoolScoreBreakdown {
  score: number;
  quoteTrust: QuoteTrust;
  quoteSymbol: string | null;
  /** Liquidez/volume após desconto de quote exótico (base do score). */
  effectiveLiquidityUsd: number;
  effectiveVolumeM5Usd: number;
  volLiqRatio: number | null;
  /** Desvio % do preço vs mediana de referência (null sem referência). */
  priceDeviationPct: number | null;
  components: { volume: number; txns: number; liquidity: number };
  bonuses: { reason: string; points: number }[];
  penalties: { reason: string; points: number }[];
  alerts: string[];
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Score de seleção do pool monitorado, decomposto p/ dossiê/journal.
 * Mesma base de atividade (vol 55/txns 25/liq 20 em log), mas sobre
 * valores EFETIVOS (exótico descontado), com penalidades de wash
 * (vol/liq), desvio de preço vs mediana e mint como quote.
 */
export function poolSelectionScore(c: {
  liquidityUsd: number;
  volumeM5Usd: number | null;
  buysM5: number | null;
  sellsM5: number | null;
  quoteMint?: string | null;
  quoteSymbol?: string | null;
  mintSide?: "base" | "quote";
  priceUsd?: number | null;
  /** Mediana de preço dos candidatos (majors quando houver). */
  medianPriceUsd?: number | null;
}): PoolScoreBreakdown {
  const trust = quoteTrust(c.quoteMint, c.quoteSymbol);
  const factor = trust === "exotic" ? EXOTIC_QUOTE_FACTOR : 1;
  const liqRaw = Math.max(0, c.liquidityUsd);
  const volRaw = Math.max(0, c.volumeM5Usd ?? 0);
  const txnsRaw = Math.max(0, (c.buysM5 ?? 0) + (c.sellsM5 ?? 0));
  const liq = liqRaw * factor;
  const vol = volRaw * factor;
  const txns = txnsRaw * (trust === "exotic" ? 0.25 : 1);
  const components = {
    volume: r1(55 * Math.min(1, Math.log10(1 + vol) / Math.log10(1 + 60_000))),
    txns: r1(25 * Math.min(1, Math.log10(1 + txns) / Math.log10(1 + 400))),
    liquidity: r1(20 * Math.min(1, Math.log10(1 + liq) / Math.log10(1 + 150_000))),
  };
  let score = components.volume + components.txns + components.liquidity;
  const bonuses: PoolScoreBreakdown["bonuses"] = [];
  const penalties: PoolScoreBreakdown["penalties"] = [];
  const alerts: string[] = [];
  const isSol = c.quoteMint
    ? MAJOR_QUOTE_MINTS[c.quoteMint] === "SOL"
    : c.quoteSymbol === "SOL";
  if (isSol) bonuses.push({ reason: "quote_sol", points: 5 });
  else if (trust === "major") bonuses.push({ reason: "quote_major", points: 2 });
  if (trust === "exotic") {
    penalties.push({ reason: "quote_exotico_desconto_90pct_e_penalidade", points: 12 });
    alerts.push(`quote_exotico_${c.quoteSymbol ?? "desconhecido"}`);
  }
  if (trust === "unknown") penalties.push({ reason: "quote_desconhecido", points: 6 });
  // Volume de 5min maior que a liquidez inteira = wash, não atividade:
  // penaliza em vez de premiar (vale p/ qualquer quote).
  const volLiqRatio = liqRaw > 0 ? volRaw / liqRaw : null;
  if (volLiqRatio != null && volLiqRatio > 1) {
    penalties.push({
      reason: `volume_desproporcional_liquidez_${r1(volLiqRatio)}x`,
      points: r1(Math.min(25, 8 + (volLiqRatio - 1) * 8)),
    });
    alerts.push("volume_desproporcional_liquidez");
  }
  // Sanidade de preço vs mediana dos candidatos/majors.
  let priceDeviationPct: number | null = null;
  if (c.priceUsd && c.priceUsd > 0 && c.medianPriceUsd && c.medianPriceUsd > 0) {
    priceDeviationPct = r1(Math.abs(c.priceUsd / c.medianPriceUsd - 1) * 100);
    if (priceDeviationPct > 25) {
      const ratio = Math.max(c.priceUsd / c.medianPriceUsd, c.medianPriceUsd / c.priceUsd);
      penalties.push({
        reason: `preco_desvia_${priceDeviationPct}pct_da_mediana`,
        points: r1(Math.min(35, 25 * Math.log2(ratio))),
      });
      alerts.push("preco_desvia_mediana_candidatos");
    }
  }
  if (c.mintSide === "quote")
    penalties.push({ reason: "mint_como_quote_preco_invertido", points: 10 });
  if (!(c.priceUsd && c.priceUsd > 0))
    penalties.push({ reason: "sem_preco", points: 50 });
  if (liqRaw > 0 && liqRaw < POOL_LIQ_SANITY_FLOOR_USD)
    alerts.push(`liquidez_abaixo_piso_sanidade_$${Math.round(liqRaw)}`);
  for (const b of bonuses) score += b.points;
  for (const p of penalties) score -= p.points;
  return {
    score: r1(score), quoteTrust: trust, quoteSymbol: c.quoteSymbol ?? null,
    effectiveLiquidityUsd: Math.round(liq), effectiveVolumeM5Usd: Math.round(vol),
    volLiqRatio: volLiqRatio != null ? r1(volLiqRatio) : null,
    priceDeviationPct, components, bonuses, penalties, alerts,
  };
}

/**
 * Mediana de referência p/ sanidade de preço: majors precificados quando
 * houver (preço de fachada não contamina a referência), senão todos.
 */
export function medianReferencePrice(
  cands: { priceUsd: number | null; quoteMint?: string | null; quoteSymbol?: string | null }[]
): number | null {
  const priced = cands.filter((c) => c.priceUsd && c.priceUsd > 0);
  const majors = priced.filter((c) => quoteTrust(c.quoteMint, c.quoteSymbol) === "major");
  const ref = (majors.length ? majors : priced)
    .map((c) => c.priceUsd as number)
    .sort((a, b) => a - b);
  if (!ref.length) return null;
  const mid = Math.floor(ref.length / 2);
  return ref.length % 2 ? ref[mid]! : (ref[mid - 1]! + ref[mid]!) / 2;
}

interface DexPair {
  chainId?: string;
  pairAddress?: string;
  baseToken?: { address?: string; symbol?: string };
  quoteToken?: { address?: string; symbol?: string };
  priceUsd?: string | number;
  liquidity?: { usd?: number };
  volume?: { m5?: number; h1?: number };
  txns?: {
    m5?: { buys?: number; sells?: number };
    h1?: { buys?: number; sells?: number };
  };
  priceChange?: { m5?: number; h1?: number };
  pairCreatedAt?: number;
}

const numOrNull = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Melhor pool por mint pelo score de CONFIANÇA (atividade efetiva):
 * volume cru escolhia pool wash de quote exótico (EIM1/OPENAI) e, antes,
 * liquidez crua escolhia pool morto. Filtros mínimos valem sobre valores
 * EFETIVOS — liq/vol wash de quote exótico não passam no piso como se
 * fossem reais. Pool exótico legítimo grande continua elegível.
 */
function pickBestPoolPerMint(all: Candidate[]): Candidate[] {
  const byMint = new Map<string, Candidate[]>();
  for (const c of all) {
    const arr = byMint.get(c.mint) ?? [];
    arr.push(c);
    byMint.set(c.mint, arr);
  }
  const best: Candidate[] = [];
  for (const cands of byMint.values()) {
    const median = medianReferencePrice(cands);
    for (const c of cands)
      c.poolScore = poolSelectionScore({
        liquidityUsd: c.liquidityUsd,
        volumeM5Usd: c.flow.volumeM5Usd,
        buysM5: c.flow.buysM5, sellsM5: c.flow.sellsM5,
        quoteMint: c.quoteMint, quoteSymbol: c.quoteSymbol,
        priceUsd: c.priceUsd, medianPriceUsd: median,
      });
    cands.sort((a, b) =>
      (b.poolScore?.score ?? 0) - (a.poolScore?.score ?? 0) ||
      b.liquidityUsd - a.liquidityUsd);
    best.push(cands[0]!);
  }
  return best.sort((a, b) => b.cheapScore - a.cheapScore);
}

/** Filtros mínimos sobre liquidez/volume EFETIVOS (anti-wash exótico). */
function passesEffectiveFloors(
  liquidityUsd: number, volumeM5Usd: number | null,
  quoteMint: string | null | undefined, quoteSymbol: string | null | undefined,
  opts: { minLiquidityUsd: number; minVolumeM5Usd: number }
): boolean {
  const factor = quoteTrust(quoteMint, quoteSymbol) === "exotic" ? EXOTIC_QUOTE_FACTOR : 1;
  return liquidityUsd * factor >= opts.minLiquidityUsd &&
    (volumeM5Usd ?? 0) * factor >= opts.minVolumeM5Usd;
}

/**
 * Converte pares DexScreener em candidatos: só Solana/quote SOL, melhor
 * pool por mint pelo score de confiança, filtros baratos efetivos.
 */
export function candidatesFromDexPairs(
  pairs: unknown,
  opts: { minLiquidityUsd: number; minVolumeM5Usd: number; nowMs: number; allowNonSolQuote?: boolean }
): Candidate[] {
  if (!Array.isArray(pairs)) return [];
  const all: Candidate[] = [];
  for (const raw of pairs as DexPair[]) {
    if (raw?.chainId !== "solana") continue;
    // Discovery por boost/profile: só /SOL (par contra mint boostado
    // traria o token errado). Poll de token vigiado aceita quote
    // não-SOL (POSEIDON/OPENAI invisível sem isso, 2026-12-19).
    if (!opts.allowNonSolQuote && raw.quoteToken?.symbol !== "SOL") continue;
    if (!raw.quoteToken?.symbol) continue;
    const mint = raw.baseToken?.address?.trim();
    const pool = raw.pairAddress?.trim();
    const priceUsd = Number(raw.priceUsd);
    const liquidityUsd = Number(raw.liquidity?.usd ?? 0);
    if (!mint || !pool || !(priceUsd > 0)) continue;
    const flow: DexFlowStats = {
      volumeM5Usd: numOrNull(raw.volume?.m5),
      volumeH1Usd: numOrNull(raw.volume?.h1),
      buysM5: numOrNull(raw.txns?.m5?.buys),
      sellsM5: numOrNull(raw.txns?.m5?.sells),
      buysH1: numOrNull(raw.txns?.h1?.buys),
      sellsH1: numOrNull(raw.txns?.h1?.sells),
      priceChangeM5Pct: numOrNull(raw.priceChange?.m5),
      priceChangeH1Pct: numOrNull(raw.priceChange?.h1),
      liquidityUsd,
    };
    if (!passesEffectiveFloors(liquidityUsd, flow.volumeM5Usd,
      raw.quoteToken?.address, raw.quoteToken?.symbol, opts)) continue;
    const cand: Candidate = {
      source: "dex",
      mint,
      symbol: raw.baseToken?.symbol?.trim() || mint.slice(0, 6),
      pool,
      quoteSymbol: raw.quoteToken?.symbol,
      quoteMint: raw.quoteToken?.address ?? null,
      priceUsd,
      liquidityUsd,
      flow,
      cheapScore: cheapScore({
        liquidityUsd,
        volumeM5Usd: flow.volumeM5Usd,
        buysM5: flow.buysM5,
        sellsM5: flow.sellsM5,
        priceChangeM5Pct: flow.priceChangeM5Pct,
      }),
      poolCreatedAtMs: numOrNull(raw.pairCreatedAt),
      discoveredAtMs: opts.nowMs,
      lastSeenAtMs: opts.nowMs,
    };
    all.push(cand);
  }
  return pickBestPoolPerMint(all);
}

interface GeckoPool {
  attributes?: {
    address?: string;
    name?: string;
    base_token_price_usd?: string;
    reserve_in_usd?: string;
    volume_usd?: { m5?: string; h1?: string };
    transactions?: {
      m5?: { buys?: number; sells?: number };
      h1?: { buys?: number; sells?: number };
    };
    price_change_percentage?: { m5?: string; h1?: string };
    pool_created_at?: string;
  };
  relationships?: {
    base_token?: { data?: { id?: string } };
    quote_token?: { data?: { id?: string } };
  };
}

/**
 * Candidatos de trending_pools/pools do GeckoTerminal (include=base_token,
 * quote_token). Boosts/profiles do DexScreener sozinhos renderam só 3
 * candidatos no 1º shadow real — estas fontes enchem o reservatório.
 */
export function candidatesFromGeckoPools(
  body: unknown,
  opts: { minLiquidityUsd: number; minVolumeM5Usd: number; nowMs: number }
): Candidate[] {
  const data = (body as { data?: GeckoPool[] })?.data ?? [];
  const included =
    (body as { included?: { id?: string; attributes?: Record<string, unknown> }[] })
      ?.included ?? [];
  const tokens = new Map(included.map((t) => [t.id, t.attributes ?? {}]));
  const all: Candidate[] = [];
  for (const pool of data) {
    const a = pool.attributes ?? {};
    const base = tokens.get(pool.relationships?.base_token?.data?.id);
    const quote = tokens.get(pool.relationships?.quote_token?.data?.id);
    // Quote não-SOL aceito: pool principal pode ser contra outro token
    // (POSEIDON/OPENAI); preço/liquidez já vêm em USD do Gecko.
    if (!quote?.["symbol"]) continue;
    const mint = String(base?.["address"] ?? "").trim();
    const poolAddress = a.address?.trim();
    const priceUsd = Number(a.base_token_price_usd);
    const liquidityUsd = Number(a.reserve_in_usd ?? 0);
    if (!mint || !poolAddress || !(priceUsd > 0)) continue;
    const flow: DexFlowStats = {
      volumeM5Usd: numOrNull(a.volume_usd?.m5),
      volumeH1Usd: numOrNull(a.volume_usd?.h1),
      buysM5: numOrNull(a.transactions?.m5?.buys),
      sellsM5: numOrNull(a.transactions?.m5?.sells),
      buysH1: numOrNull(a.transactions?.h1?.buys),
      sellsH1: numOrNull(a.transactions?.h1?.sells),
      priceChangeM5Pct: numOrNull(a.price_change_percentage?.m5),
      priceChangeH1Pct: numOrNull(a.price_change_percentage?.h1),
      liquidityUsd,
    };
    const quoteMint = String(quote?.["address"] ?? "").trim() || null;
    const quoteSymbol = String(quote?.["symbol"] ?? "SOL");
    if (!passesEffectiveFloors(liquidityUsd, flow.volumeM5Usd, quoteMint, quoteSymbol, opts))
      continue;
    const cand: Candidate = {
      source: "gecko",
      mint,
      symbol: String(base?.["symbol"] ?? mint.slice(0, 6)),
      pool: poolAddress,
      quoteSymbol,
      quoteMint,
      priceUsd,
      liquidityUsd,
      flow,
      cheapScore: cheapScore({
        liquidityUsd,
        volumeM5Usd: flow.volumeM5Usd,
        buysM5: flow.buysM5,
        sellsM5: flow.sellsM5,
        priceChangeM5Pct: flow.priceChangeM5Pct,
      }),
      poolCreatedAtMs: a.pool_created_at ? Date.parse(a.pool_created_at) || null : null,
      discoveredAtMs: opts.nowMs,
      lastSeenAtMs: opts.nowMs,
    };
    all.push(cand);
  }
  return pickBestPoolPerMint(all);
}

export function toWatchToken(
  c: Candidate,
  nowMs: number,
  nextCandleAtMs: number
): WatchToken {
  return {
    ...c,
    liquiditySource: c.source,
    state: "WATCH",
    enteredWatchAtMs: nowMs,
    peakLiquidityUsd: c.liquidityUsd,
    peakCheapScore: c.cheapScore,
    candles: [],
    verdict: null,
    lastCandleFetchAtMs: 0,
    nextCandleAtMs,
    lowVolChecks: 0,
    lateralSinceMs: null,
    everHot: false,
    lastGateCandleTs: 0,
    lastGateAtMs: 0,
    cooldownUntilMs: 0,
    signals: 0,
  };
}

/** HOT = passou nos gates ou está a um fail de passar com oscilação viva. */
export type AlternativeProfile = "fluxo" | "capitulacao";

/**
 * Perfis alternativos medidos na carteira do Adriano (2026-12-19):
 * - fluxo: vol10 alto + subida constante de amplitude baixa, compra
 *   perto do topo (FOLIO/TENEO: vol10 ~US$71k, amp ~1,5%, pos 0,84–0,90).
 * - capitulacao: queda forte com volume explodindo (WHOSRIGHT:
 *   t5 −30%, volAccel3m 3,9) — repique/DCA, risco de faca, separado.
 * Amplitude/micro-dip são critério por perfil, não gate universal.
 */
export function alternativeProfile(
  m: OpportunityVerdict["metrics"]
): AlternativeProfile | null {
  // Ciclo 0/5 (2026-12-20): fluxo NUNCA entrou (0/29 trades) com vol10>=30k
  // + efficiency>=0,35 + pos>=0,6 — critério de grind perfeito que o
  // mercado real raramente entrega junto. Afrouxado p/ volume vivo de
  // verdade sem premiar wash: buyPressure/trend15 seguem obrigatórios.
  if (
    m.vol10Usd >= 18_000 &&
    m.trend5Pct >= 0 &&
    m.trend15Pct !== null && m.trend15Pct >= 0 &&
    m.posInRange >= 0.5 &&
    m.amplitudePct <= 5 &&
    m.efficiency3 >= 0.25 &&
    m.buyPressureM5 !== null && m.buyPressureM5 >= 0.52
  )
    return "fluxo";
  if (
    m.trend5Pct <= -15 &&
    m.vol10Usd >= 20_000 &&
    ((m.volAccel3m ?? 0) >= 1.5 || (m.volAccel1m ?? 0) >= 2) &&
    m.microDip3Pct >= 15 &&
    m.posInRange <= 0.4
  )
    return "capitulacao";
  return null;
}

export function classifyWatchState(
  verdict: OpportunityVerdict | null,
  nowMs: number,
  cooldownUntilMs: number
): WatchState {
  if (nowMs < cooldownUntilMs) return "COOLDOWN";
  if (!verdict) return "WATCH";
  if (verdict.pass || alternativeProfile(verdict.metrics)) return "HOT";
  const m = verdict.metrics;
  const near =
    verdict.fails.length <= 1 &&
    m.vol10Usd >= 15_000 &&
    m.amplitudePct >= 4 &&
    m.efficiency3 >= 0.2;
  return near ? "HOT" : "WATCH";
}

export interface EvictionInput {
  nowMs: number;
  enteredWatchAtMs: number;
  everHot: boolean;
  liquidityUsd: number;
  peakLiquidityUsd: number;
  lowVolChecks: number;
  lateralSinceMs: number | null;
  verdict: OpportunityVerdict | null;
  candles: Candle1m[];
  state: WatchState;
  cheapScore?: number;
  peakCheapScore?: number;
}

export const MIN_DWELL_MS = 180_000;
// 5min sem HOT expulsa (era 10): R7 teve reservatório 40 e só 5 rotações
// em 30min, watchlist calmo ocupando vaga de oportunidade nova.
export const MAX_WATCH_WITHOUT_HOT_MS = 300_000;

/**
 * Motivo de expulsão da watchlist, ou null p/ manter. Morte evidente
 * ignora o dwell mínimo; o resto espera 3min (anti-churn).
 */
export function evictionReason(t: EvictionInput): string | null {
  const dwellMs = t.nowMs - t.enteredWatchAtMs;
  const liqDropPct =
    t.peakLiquidityUsd > 0
      ? (1 - t.liquidityUsd / t.peakLiquidityUsd) * 100
      : 0;
  if (liqDropPct >= 45) return `liq_drop_${liqDropPct.toFixed(0)}pct`;
  const last2 = t.candles.slice(-2);
  if (last2.length === 2 && last2.every((c) => c.volumeUsd <= 0) &&
      Math.max(t.cheapScore ?? 0, t.peakCheapScore ?? 0) < 80)
    return "sem_volume_2_candles";
  if (dwellMs < MIN_DWELL_MS) return null;
  if (t.state === "HOT" || t.state === "COOLDOWN") return null;
  const m = t.verdict?.metrics;
  // vol10 atrasado não expulsa volume vivo atual (PEPEMAS cheapScore
  // 83,7 volM5 US$12,2k expulso vol10_baixo em 183s).
  // vol10=0 sem candles é ausência de dado, não de volume (KIN3TIQ
  // cheapScore 81,1 candles 3/8 expulso em 191s; PEPEMAS idem).
  if (t.lowVolChecks >= 2 && Math.max(t.cheapScore ?? 0, t.peakCheapScore ?? 0) < 80 && t.candles.length >= 8)
    return "vol10_baixo_2_checks";
  if (m && m.trend5Pct <= -15 && m.trend1Pct < 0)
    return `colapso_t5_${m.trend5Pct.toFixed(1)}pct`;
  if (
    t.lateralSinceMs != null &&
    t.nowMs - t.lateralSinceMs >= MIN_DWELL_MS &&
    m &&
    m.amplitudePct < 4
  )
    return "lateral_amplitude_colapsada";
  // cheapScore alto = volume vivo, só falta dip/direção: expulsar em
  // 5min joga fora a oportunidade que está formando (e/opt ciclo2:
  // cheapScore 83, +28,5% 5m, expulso 5min_sem_hot). Dwell 12min p/
  // score>=70; calmo continua saindo em 5.
  const maxWithoutHot = Math.max(t.cheapScore ?? 0, t.peakCheapScore ?? 0) >= 70 ? 720_000 : MAX_WATCH_WITHOUT_HOT_MS;
  if (!t.everHot && dwellMs >= maxWithoutHot)
    return "5min_sem_hot";
  return null;
}

/**
 * Substituição por mérito: candidato precisa superar o pior da watchlist
 * por margem (histerese) e o substituído precisa ter cumprido o dwell.
 */
export function shouldReplace(
  worst: { cheapScore: number; enteredWatchAtMs: number; state: WatchState },
  challenger: { cheapScore: number },
  nowMs: number,
  marginPct = 15
): boolean {
  if (worst.state === "HOT" || worst.state === "COOLDOWN") return false;
  if (nowMs - worst.enteredWatchAtMs < MIN_DWELL_MS) return false;
  return challenger.cheapScore >= worst.cheapScore * (1 + marginPct / 100);
}

export interface LastSwapGateInput {
  decisionPriceUsd: number;
  swap: { tsMs: number; priceUsd: number; volumeUsd?: number } | null;
  nowMs: number;
  maxDivergencePct?: number;
  maxAgeMs?: number;
}

export interface LastSwapGateResult {
  pass: boolean;
  reason: string;
  divergencePct: number | null;
  ageMs: number | null;
}

/** Gate v3.2: divergência ≤2%, swap ≤60s, fail-closed sem swap. */
export function lastSwapGate(input: LastSwapGateInput): LastSwapGateResult {
  const maxDiv = input.maxDivergencePct ?? 2;
  const maxAge = input.maxAgeMs ?? 60_000;
  if (!input.swap || !(input.swap.priceUsd > 0))
    return { pass: false, reason: "sem_swap_parseavel", divergencePct: null, ageMs: null };
  const ageMs = input.nowMs - input.swap.tsMs;
  const divergencePct =
    Math.abs(input.decisionPriceUsd / input.swap.priceUsd - 1) * 100;
  if (ageMs < -5_000)
    return { pass: false, reason: "swap_futuro", divergencePct, ageMs };
  if ((input.swap.volumeUsd ?? 0) < 50)
    return { pass: false, reason: `swap_volume_baixo_${Math.round(input.swap.volumeUsd ?? 0)}usd`, divergencePct, ageMs };
  // Swap 31-37s com divergência ~0,1-0,6% é preço confirmado, não
  // defasado (PEPEMAS tiro6: 2 rejeições swap_velho div<1%): idade
  // só reprova se preço andou ou passou de 60s.
  if (ageMs > maxAge && !(ageMs <= 60_000 && divergencePct <= 1))
    return { pass: false, reason: `swap_velho_${Math.round(ageMs / 1000)}s`, divergencePct, ageMs };
  if (divergencePct > maxDiv)
    return { pass: false, reason: `divergencia_${divergencePct.toFixed(2)}pct`, divergencePct, ageMs };
  return { pass: true, reason: "ok", divergencePct, ageMs };
}

/**
 * Orçamento de requisições em janela deslizante + circuit breaker em 429.
 * `tryAcquire` é puro (relógio injetado) p/ smoke offline; o loop de rede
 * espera `waitMs` e tenta de novo.
 */
export class RateBudget {
  private stamps: number[] = [];
  private blockedUntilMs = 0;
  private lastAcquireAtMs = 0;
  total = 0;
  rateLimited = 0;

  constructor(
    readonly maxPerWindow: number,
    readonly windowMs = 60_000,
    /** Espaçamento mínimo entre requisições (anti-burst/429). */
    readonly minIntervalMs = 0
  ) {}

  tryAcquire(nowMs: number): { ok: boolean; waitMs: number } {
    if (nowMs < this.blockedUntilMs)
      return { ok: false, waitMs: this.blockedUntilMs - nowMs };
    this.stamps = this.stamps.filter((t) => nowMs - t < this.windowMs);
    if (this.stamps.length >= this.maxPerWindow) {
      const oldest = this.stamps[0]!;
      return { ok: false, waitMs: oldest + this.windowMs - nowMs };
    }
    if (nowMs - this.lastAcquireAtMs < this.minIntervalMs)
      return { ok: false, waitMs: this.minIntervalMs - (nowMs - this.lastAcquireAtMs) };
    this.lastAcquireAtMs = nowMs;
    this.stamps.push(nowMs);
    this.total++;
    return { ok: true, waitMs: 0 };
  }

  /** 429: pausa o orçamento inteiro (sem retry em massa). */
  trip(nowMs: number, retryAfterMs = 60_000): void {
    this.rateLimited++;
    this.blockedUntilMs = Math.max(this.blockedUntilMs, nowMs + retryAfterMs);
  }

  usedInWindow(nowMs: number): number {
    return this.stamps.filter((t) => nowMs - t < this.windowMs).length;
  }
}

/** Parse OHLCV GeckoTerminal (mesmo formato de opportunity-feed). */
export function candlesFromGecko(body: unknown): Candle1m[] {
  const list =
    (body as { data?: { attributes?: { ohlcv_list?: unknown[] } } })?.data
      ?.attributes?.ohlcv_list ?? [];
  const candles: Candle1m[] = [];
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const c: Candle1m = {
      ts: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volumeUsd: Number(row[5]),
    };
    if (c.ts > 0 && c.close > 0) candles.push(c);
  }
  return candles.sort((a, b) => a.ts - b.ts);
}

/**
 * Lado do pool na fonte Gecko. O OHLCV sem `token=` devolve o preço USD
 * do BASE do pool na visão do Gecko — que nem sempre é o mint monitorado:
 * no pool Raydium ETHCH/WETH (2026-12-20) o base do Gecko é o WETH, então
 * os candles vinham a ~US$1.536 (preço do ETH) contra spot do ETHCH de
 * ~US$0,0002, ratio ~7,5 milhões, e tudo era descartado como invertido.
 * Inverter essa série (1/close) NÃO normaliza: fabrica um preço que não é
 * o do mint e inverte o sinal da tendência. A normalização correta é
 * buscar o outro lado (`token=quote`) e validar a magnitude contra o
 * spot conhecido do mint antes de aceitar.
 */
export type CandleSide = "base" | "quote";

export interface CandleSidePick {
  candles: Candle1m[];
  side: CandleSide;
  /** true quando o lado aceito não é o base (houve normalização). */
  normalized: boolean;
  /** false = nenhum lado bate com o spot: degradar, não avaliar. */
  valid: boolean;
  ratioBase: number | null;
  ratio: number | null;
}

/** close do último candle ÷ spot do mint; null sem dado p/ julgar. */
export function candleSpotRatio(
  candles: Candle1m[],
  spotUsd: number | null | undefined
): number | null {
  const last = candles[candles.length - 1];
  if (!last || !(spotUsd != null && spotUsd > 0) || !(last.close > 0)) return null;
  return last.close / spotUsd;
}

/** Magnitude plausível p/ ser o mesmo ativo (tolera feed atrasado). */
export function candlesMatchSpot(
  candles: Candle1m[],
  spotUsd: number | null | undefined
): boolean {
  const ratio = candleSpotRatio(candles, spotUsd);
  return ratio != null && ratio > 0.2 && ratio < 5;
}

/**
 * Escolhe o lado cujos candles batem com o spot do mint. Sem spot
 * conhecido não há como julgar: aceita o base (comportamento anterior).
 * Com spot e base fora de magnitude, só aceita o quote se ele validar;
 * nenhum validando = valid:false (caller degrada explicitamente).
 */
export function pickCandleSide(
  baseCandles: Candle1m[],
  quoteCandles: Candle1m[] | null,
  spotUsd: number | null | undefined
): CandleSidePick {
  const ratioBase = candleSpotRatio(baseCandles, spotUsd);
  if (ratioBase == null || (ratioBase > 0.2 && ratioBase < 5)) {
    return {
      candles: baseCandles, side: "base", normalized: false,
      valid: true, ratioBase, ratio: ratioBase,
    };
  }
  if (quoteCandles && candlesMatchSpot(quoteCandles, spotUsd)) {
    return {
      candles: quoteCandles, side: "quote", normalized: true,
      valid: true, ratioBase, ratio: candleSpotRatio(quoteCandles, spotUsd),
    };
  }
  return {
    candles: baseCandles, side: "base", normalized: false,
    valid: false, ratioBase,
    ratio: quoteCandles ? candleSpotRatio(quoteCandles, spotUsd) : ratioBase,
  };
}

/** Último swap real do pool a partir do payload GeckoTerminal /trades. */
export function lastSwapFromGecko(
  body: unknown,
  mint: string
): {
  tsMs: number;
  priceUsd: number;
  kind: string;
  volumeUsd: number;
  txHash: string | null;
} | null {
  const data =
    (body as { data?: { attributes?: Record<string, unknown> }[] })?.data ??
    [];
  let best: {
    tsMs: number;
    priceUsd: number;
    kind: string;
    volumeUsd: number;
    txHash: string | null;
  } | null = null;
  const swaps: { tsMs: number; volumeUsd: number }[] = [];
  for (const t of data) {
    const a = t.attributes ?? {};
    const fromMint = a["from_token_address"] === mint;
    const priceUsd = parseFloat(
      String(fromMint ? a["price_from_in_usd"] : a["price_to_in_usd"])
    );
    const tsMs = Date.parse(String(a["block_timestamp"] ?? ""));
    if (!(priceUsd > 0) || !Number.isFinite(tsMs)) continue;
    swaps.push({ tsMs, volumeUsd: parseFloat(String(a["volume_in_usd"])) || 0 });
    if (!best || tsMs > best.tsMs) {
      best = {
        tsMs,
        priceUsd,
        kind: String(a["kind"] ?? "?"),
        volumeUsd: parseFloat(String(a["volume_in_usd"])) || 0,
        txHash: a["tx_hash"] ? String(a["tx_hash"]) : null,
      };
    }
  }
  if (best) {
    // Volume do gate = agregado 60s, não o último swap: em pool micro
    // o último swap <US$50 é normal e rejeitou 17/18 gates na rodada
    // 2026-12-19 21:45 BRT. Preço/idade seguem do swap mais recente.
    best.volumeUsd = swaps
      .filter((s) => best!.tsMs - s.tsMs <= 60_000)
      .reduce((sum, s) => sum + s.volumeUsd, 0);
  }
  return best;
}

export interface RiskAssessment {
  score: number;
  tier: "baixo" | "medio" | "alto" | "extremo";
  factors: string[];
  /** Lote simulado por slot (SOL): risco regula tamanho, não exclui. */
  lotSol: number;
  maxExposureMin: number;
  reentryCooldownMin: number;
}

/**
 * Risco anti-drenagem como REGULADOR, não exclusão (Adriano, 2026-12-19):
 * toda boa oportunidade é eventual armadilha; filtro apertado mata
 * oportunidade real. Pontos inseguros reduzem lote, exposição e
 * reentrada — a oportunidade continua ocupando slot, monitorada.
 * SL NÃO aperta por risco: stop dentro da oscilação normal do token
 * sai por ruído, não por invalidação (SANTABALLS 2026-12-19, amplitude
 * 15,5%/candle com SL de ~1-2%). SL é calibrado pela amplitude.
 */
export function assessRisk(input: {
  mintAuthorityActive: boolean | null;
  freezeAuthorityActive: boolean | null;
  liquidityUsd: number;
  vol10Usd: number;
  amplitudePct: number;
  profile: string;
  /** Jupiter audit.isSus (suplantador/suspeito): regula, não exclui. */
  jupiterSus?: boolean;
  /** Lote base em SOL (tier médio); demais tiers escalam proporcional. */
  baseLotSol?: number;
  /** Jupiter audit: concentração top holders % e saldo dev %. */
  topHoldersPct?: number | null;
  devBalancePct?: number | null;
  organicScore?: number | null;
  /** Quote do pool principal; não-SOL = rota multi-hop + quote volátil. */
  quoteSymbol?: string;
  /** Aceleração de volume 3m: janela rápida exige volume vivo. */
  volAccel3m?: number | null;
}): RiskAssessment {
  const factors: string[] = [];
  let score = 0;
  if (input.mintAuthorityActive) { score += 2; factors.push("mint_authority_ativa"); }
  if (input.freezeAuthorityActive) { score += 3; factors.push("freeze_authority_ativa"); }
  if (input.mintAuthorityActive === null) { score += 1; factors.push("autoridades_desconhecidas"); }
  if (input.liquidityUsd < 10_000) { score += 2; factors.push("liquidez_baixa"); }
  else if (input.liquidityUsd < 25_000) { score += 1; factors.push("liquidez_media"); }
  const washLike = input.liquidityUsd > 0 && input.vol10Usd / input.liquidityUsd > 2;
  if (washLike) {
    score += 1; factors.push("volume_desproporcional_liquidez_wash_like");
  }
  if (input.profile === "fluxo" && input.amplitudePct < 2) {
    score += 1; factors.push("fluxo_amplitude_baixa_grind");
  }
  if (input.profile === "capitulacao") { score += 1; factors.push("capitulacao_faca"); }
  if (input.quoteSymbol && input.quoteSymbol !== "SOL") {
    score += 1; factors.push(`quote_nao_sol_${input.quoteSymbol}`);
  }
  if (input.jupiterSus) { score += 3; factors.push("jupiter_sus_suplantador"); }
  // Concentração = risco de dump/drenagem coordenada: regula lote/tempo,
  // não exclui (Adriano: continuar nas oportunidades, gerenciar perfil).
  if (input.topHoldersPct != null && input.topHoldersPct > 40) { score += 3; factors.push(`top_holders_${Math.round(input.topHoldersPct)}pct`); }
  else if (input.topHoldersPct != null && input.topHoldersPct > 25) { score += 2; factors.push(`top_holders_${Math.round(input.topHoldersPct)}pct`); }
  if (input.devBalancePct != null && input.devBalancePct > 10) { score += 2; factors.push(`dev_${Math.round(input.devBalancePct)}pct`); }
  else if (input.devBalancePct != null && input.devBalancePct > 5) { score += 1; factors.push(`dev_${Math.round(input.devBalancePct)}pct`); }
  if (input.organicScore != null && input.organicScore < 10) { score += 2; factors.push("organic_zero_wash"); }
  else if (input.organicScore != null && input.organicScore < 30) { score += 1; factors.push("organic_baixo"); }
  // Organic zero + volume wash = padrão das 4 entradas da rodada
  // 2026-12-19 20:43 BRT (2 drenagens, −0,1086 SOL): volume falso que
  // atrai fluxo/nascimento é a armadilha, não a oportunidade. Extremo
  // direto (lote mínimo, exposição curta), sem excluir.
  if (washLike && input.organicScore != null && input.organicScore < 10) {
    score = Math.max(score, 5);
    factors.push("organic_zero_mais_wash_extremo");
    // Janela rápida (FIDO): amplitude grande + volume vivo permite
    // trade de segundos mesmo em ratoeira — extremo já impõe lote
    // mínimo e exposição máxima de 3min.
    if (input.amplitudePct >= 8 && input.volAccel3m != null && input.volAccel3m >= 0.7)
      factors.push("janela_rapida_amplitude_volume_vivo");
  }
  // Audit indisponível não é audit limpo: desconhecido penaliza.
  if (input.organicScore == null) { score += 2; factors.push("audit_jupiter_indisponivel"); }
  // Amplitude extrema = gap através do SL (SANTABALLS ampl 18%, saída
  // −10% com SL 2%): extremo direto, lote mínimo.
  if (input.amplitudePct > 20) {
    score = Math.max(score, 5);
    factors.push("amplitude_extrema_gap");
  }
  const tier = score <= 0 ? "baixo" : score <= 2 ? "medio" : score <= 4 ? "alto" : "extremo";
  const base = input.baseLotSol && input.baseLotSol > 0 ? input.baseLotSol : 0.10;
  const table = {
    // baixo 1,2x (era 1,5x: tiro3b lote 0,109 gap -12% = -0,013 SOL)
    baixo:   { lotSol: base * 1.2, maxExposureMin: 15, reentryCooldownMin: 2 },
    medio:   { lotSol: base,       maxExposureMin: 10, reentryCooldownMin: 5 },
    alto:    { lotSol: base * 0.5, maxExposureMin: 6,  reentryCooldownMin: 10 },
    extremo: { lotSol: base * 0.3, maxExposureMin: 3,  reentryCooldownMin: 15 },
  } as const;
  return { score, tier, factors, ...table[tier] };
}

/**
 * Janela rápida (FIDO 2026-12-19): oscilação grande + volume vivo =
 * trade de segundos dentro da janela da ratoeira; risco é bandeira ×
 * exposição. Fluxo exige amplitude ≤4: janela só em nascimento ou
 * verdict pass. Nascimento sem candles usa |chgM5| como proxy.
 */
export function fastWindow(input: {
  profile: string;
  amplitudePct?: number | null;
  volAccel3m?: number | null;
  priceChangeM5Pct?: number | null;
}): boolean {
  return (
    ((input.amplitudePct ?? 0) >= 8 &&
      input.volAccel3m != null && input.volAccel3m >= 0.7) ||
    (input.profile === "nascimento" &&
      Math.abs(input.priceChangeM5Pct ?? 0) >= 8)
  );
}

/**
 * Ratoeiras comprovadas = ELIMINAÇÃO, não regulação (revisão Adriano
 * 2026-12-19): sem saída ou saída controlada pelo dev não é risco
 * gerível. Retorna o motivo do veto ou null.
 */
export function trapVeto(input: {
  mintAuthorityActive: boolean | null;
  freezeAuthorityActive: boolean | null;
  liquidityUsd: number;
  vol10Usd: number;
  profile: string;
  jupiterSus?: boolean;
  topHoldersPct?: number | null;
  devBalancePct?: number | null;
  organicScore?: number | null;
  /** Amplitude média do candle % e aceleração de volume 3m. */
  amplitudePct?: number | null;
  volAccel3m?: number | null;
  /** Proxy de oscilação p/ nascimento sem 8 candles (amplitude=0). */
  priceChangeM5Pct?: number | null;
}): string | null {
  if (input.jupiterSus) return "suplantador_jupiter_isSus";
  if (input.freezeAuthorityActive) return "freeze_authority_ativa_honeypot";
  if (input.mintAuthorityActive) return "mint_authority_ativa_mint_excessivo";
  if (input.topHoldersPct != null && input.topHoldersPct >= 60)
    return `top_holders_${Math.round(input.topHoldersPct)}pct_concentracao_total`;
  if (input.devBalancePct != null && input.devBalancePct >= 20)
    return `dev_${Math.round(input.devBalancePct)}pct_dump_controlado`;
  // Perfis aprovados só por volume Dex (fluxo/nascimento): volume é
  // falsificável por wash. Organic zero + wash drenou 2× em
  // 2026-12-19; audit indisponível não aprova perfil de volume.
  // MAS risco = bandeira × exposição (demonstração FIDO 2026-12-19:
  // organic zero, amplitude 18-34%, trade manual +0,00596 SOL em 76s,
  // drenou 4min depois da saída): amplitude grande + volume vivo =
  // TP em segundos, janela da armadilha aberta — entra extremo com
  // time-stop curto. Veto só quando oscilação pequena ou volume
  // decaindo obrigam exposição longa (OSTR escada ampl 1,7%).
  const volumeProfile = input.profile === "fluxo" || input.profile === "nascimento";
  const washLike = input.liquidityUsd > 0 && input.vol10Usd / input.liquidityUsd > 2;
  const janelaRapida = fastWindow(input);
  if (volumeProfile && input.organicScore == null)
    return "audit_indisponivel_perfil_volume";
  if (volumeProfile && washLike && input.organicScore != null && input.organicScore < 10 && !janelaRapida)
    return "organic_zero_mais_wash_sem_janela_rapida";
  return null;
}

/**
 * SL calibrado pela oscilação real (checklist Adriano): 0,35× amplitude
 * média do candle, piso = SL do perfil, teto 6% (contrafactual v2.4:
 * SL de 9% não comprou recuperação, só perda maior). Quem chama reduz
 * o lote proporcional quando o SL alarga, p/ perda máxima em SOL
 * constante — risco regula tamanho, não aperta stop p/ dentro do ruído.
 */
export function slByAmplitude(profileSlPct: number, amplitudePct: number): number {
  if (!Number.isFinite(amplitudePct) || amplitudePct <= 0) return profileSlPct;
  return Math.min(6, Math.max(profileSlPct, amplitudePct * 0.35));
}

/**
 * Perfil nascimento: pool novo explosivo (PQAI/Banthropic) não tem 8
 * candles — exigir histórico é cegueira. Fluxo Dex forte basta p/ slot,
 * com risco regulando lote/exposição. Adriano: probe + DCA no dip.
 */
export function nascimentoProfile(flow: {
  volumeM5Usd: number | null; buysM5: number | null; sellsM5: number | null;
  priceChangeM5Pct: number | null;
}, liquidityUsd: number, poolCreatedAtMs?: number | null, nowMs = Date.now()): boolean {
  // Nascimento é pool NOVO (PQAI/Banthropic: minutos). Sem idade, token
  // velho wash (Claudn't/INSTAR, pool de ontem) reentrava como nascimento
  // rodada após rodada e perdia (ciclo R1-R3b 2026-12-20: 9 entradas
  // nascimento nesses dois mints, líquido fortemente negativo). Pool
  // velho cai p/ perfis de verdict (oscilante/frenético/fluxo) com gates
  // próprios. Idade desconhecida não bloqueia (fonte sem o campo).
  // Revisão 2026-12-20: idade desconhecida = nascimento eterno p/ token
  // velho wash sem pairCreatedAt. Fail-closed: exige idade conhecida.
  if (!poolCreatedAtMs || nowMs - poolCreatedAtMs > 45 * 60_000) return false;
  const vol = flow.volumeM5Usd ?? 0;
  const buys = flow.buysM5 ?? 0, sells = flow.sellsM5 ?? 0;
  const txns = buys + sells;
  const chg = flow.priceChangeM5Pct ?? 0;
  return vol >= 10_000 && txns >= 250 && liquidityUsd >= 8_000 &&
    buys / Math.max(1, txns) >= 0.52 && chg >= -30 && chg <= 40 &&
    Math.abs(chg) >= 3; // oscilação mínima: FRONTIER ampl 0,4% não é oportunidade (Adriano)
}

/**
 * Rent ATA por programa do mint. Pump/Token-2022: conta menor
 * (0,000767); SPL clássico: 0,002039.
 */
export function rentEstSolForMint(mint: string, program?: string | null): number {
  if (program) return program === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" ? 0.000767 : 0.002039;
  return mint.endsWith("pump") ? 0.000767 : 0.002039;
}

/** Fee estimada da tx de close da ATA. */
export const ATA_CLOSE_FEE_SOL = 0.00001;

/**
 * Custo fixo por ciclo compra→venda→close ATA. Rent NÃO é custo
 * afundado: pago na compra (ATA criada/recriada a cada ciclo, incl.
 * reentrada no mesmo mint) e recuperado no close após venda total.
 * Custo real = fees (compra+venda+close ≈ 0,00005) + perda esperada
 * se o close falhar/posição abandonada (10% do rent como buffer).
 * Sem close, era rent cheio + fees — gate econômico e auditoria
 * tratavam rent como perdido (replay 2026-12-20: 43 trades/21 mints,
 * rent recuperável mudava o sinal do fluxo-only).
 */
export function fixedCostWithAtaCloseSol(rentEstSol: number): number {
  return 0.00005 + 0.1 * rentEstSol;
}

/**
 * Só fecha ATA após venda TOTAL confirmada. Venda parcial, falha ou
 * posição abandonada (saldo preso) NÃO fecha: ATA com saldo não pode
 * fechar on-chain e forçar close esconderia a posição.
 */
export function shouldCloseAtaAfterSell(opts: {
  sellOk: boolean;
  abandoned?: boolean;
  /** Saldo raw restante conhecido; >0 = parcial. */
  remainingRaw?: bigint | null;
}): boolean {
  if (!opts.sellOk || opts.abandoned) return false;
  if (opts.remainingRaw != null && opts.remainingRaw > 0n) return false;
  return true;
}

/**
 * Ajuste de PnL do close: live real soma rent recuperado (já estava
 * no buyCost quando a ATA foi criada; se existia antes, é recuperação
 * de rent antigo — SOL real de qualquer forma) menos fee do close.
 * Dry-run: quote não incluiu rent em nenhum lado, então recuperação
 * simulada líquida = rent recuperado − rent pago no ciclo − fee.
 */
export function ataClosePnlAdjustmentSol(opts: {
  rentRecoveredSol: number;
  rentEstSol: number;
  dryRun: boolean;
  /** ATA criada neste ciclo; se existia antes, rent recuperado é antigo
   * e NÃO é lucro da rodada (revisão 2026-12-20: meta falsa). */
  ataCreatedInCycle?: boolean;
}): number {
  if (opts.dryRun)
    return Math.min(opts.rentRecoveredSol, opts.rentEstSol) - opts.rentEstSol - ATA_CLOSE_FEE_SOL;
  if (opts.ataCreatedInCycle === false) return -ATA_CLOSE_FEE_SOL;
  return Math.min(opts.rentRecoveredSol, opts.rentEstSol) - ATA_CLOSE_FEE_SOL;
}

/** Precedência de perfil: fluxo por métricas manda sobre verdict pass
 * (revisão 2026-12-20: fluxo+oscilante virava oscilante e filtro
 * fluxo-only o matava; replay mediu fluxo pelas métricas). */
export function resolveSignalProfile(opts: {
  verdictPass: boolean; verdictProfile: string;
  altProfile: string | null; nascimento: boolean;
}): string | null {
  if (opts.altProfile === "fluxo") return "fluxo";
  if (opts.verdictPass) return opts.verdictProfile;
  if (opts.altProfile) return opts.altProfile;
  if (opts.nascimento && opts.verdictProfile !== "frenetico") return "nascimento";
  return null;
}

/** Régua do replay fluxo-only: TP2/SL3/timeout300s, sem decay/extensão. */
export function fluxoExitReason(ageSec: number, pnlPct: number): string | null {
  if (pnlPct >= 2) return "take_profit";
  if (pnlPct <= -3) return "stop_loss";
  if (ageSec >= 300) return "timeout_300s";
  return null;
}
