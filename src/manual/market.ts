/**
 * Coleta de mercado do trade manual: pools candidatos (Dex+Gecko, quote
 * SOL preferencial mas não-SOL aceito), poll do pool escolhido, candles,
 * audit Jupiter, authorities do mint, quote executável Jupiter e leitura
 * da carteira monitorada (saldo/assinaturas/deltas) p/ trades externos.
 * Tudo best-effort com fonte/frescura registradas — dado ausente vira
 * null no dossiê, nunca número inventado.
 */
import { fetchWithTimeout } from "../market/http-retry.js";
import { WSOL_MINT } from "../market/resolve-pool.js";
import {
  candlesFromGecko, candlesMatchSpot, lastSwapFromGecko, medianReferencePrice,
  pickCandleSide, poolSelectionScore,
  type CandleSide, type CandleSidePick, type PoolScoreBreakdown,
} from "../scanner/shadow-core.js";
import { fetchJupiterQuoteFull } from "../execution/jupiter-build.js";
import { getMintBalanceRaw, fetchTxDeltas } from "../execution/sender.js";
import { Connection } from "@solana/web3.js";
import { listMintTokenAccounts } from "../execution/ata-close.js";
import type { Candle1m, DexFlowStats } from "../signals/opportunity.js";

const DEX = "https://api.dexscreener.com";
const GT = "https://api.geckoterminal.com/api/v2";

export interface PoolCandidate {
  pool: string;
  dexId: string;
  source: "dex" | "gecko";
  baseMint: string | null;
  quoteMint: string | null;
  symbol: string;
  quoteSymbol: string | null;
  mintSide: "base" | "quote";
  priceUsd: number | null;
  liquidityUsd: number;
  reserveBase: number | null;
  reserveQuote: number | null;
  flow: DexFlowStats;
  poolCreatedAtMs: number | null;
  /** Score de confiança usado na escolha (registrado no dossiê). */
  activityScore: number;
  /** Decomposição do score: efetivos, penalidades, alertas (dossiê). */
  scoreBreakdown: PoolScoreBreakdown;
}

const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

type RawPoolCandidate = Omit<PoolCandidate, "activityScore" | "scoreBreakdown">;

/**
 * Anota candidatos com o score de confiança anti-wash (quote exótico
 * descontado, vol/liq e desvio vs mediana penalizados) e ordena.
 * Puro/exportado p/ smoke com fixture EIM1.
 */
export function rankPoolCandidates(all: RawPoolCandidate[]): PoolCandidate[] {
  const median = medianReferencePrice(all);
  return all
    .map((c) => {
      const scoreBreakdown = poolSelectionScore({
        liquidityUsd: c.liquidityUsd,
        volumeM5Usd: c.flow.volumeM5Usd,
        buysM5: c.flow.buysM5, sellsM5: c.flow.sellsM5,
        quoteMint: c.quoteMint, quoteSymbol: c.quoteSymbol,
        mintSide: c.mintSide, priceUsd: c.priceUsd,
        medianPriceUsd: median,
      });
      return { ...c, activityScore: scoreBreakdown.score, scoreBreakdown };
    })
    .sort((a, b) => b.activityScore - a.activityScore || b.liquidityUsd - a.liquidityUsd);
}

async function dexCandidates(mint: string): Promise<RawPoolCandidate[]> {
  const res = await fetchWithTimeout(`${DEX}/latest/dex/tokens/${mint}`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`DexScreener HTTP ${res.status}`);
  const body: any = await res.json();
  const pairs: any[] = body.pairs ?? (body.pair ? [body.pair] : []);
  const out: RawPoolCandidate[] = [];
  for (const p of pairs) {
    if (p?.chainId !== "solana" || !p.pairAddress) continue;
    const baseMint = p.baseToken?.address ?? null;
    const quoteMint = p.quoteToken?.address ?? null;
    const mintSide = baseMint === mint ? "base" : quoteMint === mint ? "quote" : null;
    if (!mintSide) continue;
    const liquidityUsd = num(p.liquidity?.usd) ?? 0;
    // priceUsd do Dex é do BASE; mint como quote não tem preço direto aqui.
    const priceUsd = mintSide === "base" ? num(p.priceUsd) : null;
    const c: RawPoolCandidate = {
      pool: p.pairAddress, dexId: p.dexId ?? "unknown", source: "dex",
      baseMint, quoteMint,
      symbol: (mintSide === "base" ? p.baseToken?.symbol : p.quoteToken?.symbol) ?? mint.slice(0, 6),
      quoteSymbol: p.quoteToken?.symbol ?? null,
      mintSide, priceUsd, liquidityUsd,
      reserveBase: num(p.liquidity?.base), reserveQuote: num(p.liquidity?.quote),
      flow: {
        volumeM5Usd: num(p.volume?.m5), volumeH1Usd: num(p.volume?.h1),
        buysM5: num(p.txns?.m5?.buys), sellsM5: num(p.txns?.m5?.sells),
        buysH1: num(p.txns?.h1?.buys), sellsH1: num(p.txns?.h1?.sells),
        priceChangeM5Pct: num(p.priceChange?.m5), priceChangeH1Pct: num(p.priceChange?.h1),
        liquidityUsd,
      },
      poolCreatedAtMs: num(p.pairCreatedAt),
    };
    out.push(c);
  }
  return out;
}

async function geckoCandidates(mint: string): Promise<RawPoolCandidate[]> {
  const res = await fetchWithTimeout(
    `${GT}/networks/solana/tokens/${mint}/pools?page=1&include=base_token,quote_token`,
    { headers: { accept: "application/json" } }
  );
  if (!res.ok) throw new Error(`GeckoTerminal HTTP ${res.status}`);
  const body: any = await res.json();
  const included = new Map<string, any>(
    (body.included ?? []).map((t: any) => [t.id, t.attributes ?? {}])
  );
  const out: RawPoolCandidate[] = [];
  for (const row of body.data ?? []) {
    const a = row.attributes ?? {};
    const base = included.get(row.relationships?.base_token?.data?.id);
    const quote = included.get(row.relationships?.quote_token?.data?.id);
    const baseMint = base?.address ?? null;
    const quoteMint = quote?.address ?? null;
    const mintSide = baseMint === mint ? "base" : quoteMint === mint ? "quote" : null;
    if (!mintSide || !a.address) continue;
    const liquidityUsd = num(a.reserve_in_usd) ?? 0;
    const priceUsd = num(mintSide === "base" ? a.base_token_price_usd : a.quote_token_price_usd);
    const c: RawPoolCandidate = {
      pool: a.address,
      dexId: row.relationships?.dex?.data?.id ?? "unknown",
      source: "gecko", baseMint, quoteMint,
      symbol: (mintSide === "base" ? base?.symbol : quote?.symbol) ?? mint.slice(0, 6),
      quoteSymbol: quote?.symbol ?? null,
      mintSide, priceUsd, liquidityUsd,
      reserveBase: null, reserveQuote: null,
      flow: {
        volumeM5Usd: num(a.volume_usd?.m5), volumeH1Usd: num(a.volume_usd?.h1),
        buysM5: num(a.transactions?.m5?.buys), sellsM5: num(a.transactions?.m5?.sells),
        buysH1: num(a.transactions?.h1?.buys), sellsH1: num(a.transactions?.h1?.sells),
        priceChangeM5Pct: num(a.price_change_percentage?.m5),
        priceChangeH1Pct: num(a.price_change_percentage?.h1),
        liquidityUsd,
      },
      poolCreatedAtMs: a.pool_created_at ? Date.parse(a.pool_created_at) || null : null,
    };
    out.push(c);
  }
  return out;
}

export interface PoolSelection {
  chosen: PoolCandidate;
  candidates: PoolCandidate[];
  reason: string;
  errors: string[];
  /** Alertas do pool escolhido (quote exótico, liq < piso): registro, nunca bloqueio. */
  alerts: string[];
  medianPriceUsd: number | null;
}

/**
 * Pool monitorado pelo score de CONFIANÇA (atividade efetiva anti-wash):
 * quote major integral, exótico descontado/penalizado, vol/liq e desvio
 * de preço vs mediana penalizados. Só exótico disponível = escolhido
 * com alerta, sem bloquear a ordem manual.
 */
export async function selectPool(mint: string): Promise<PoolSelection> {
  const errors: string[] = [];
  const raw: RawPoolCandidate[] = [];
  const [dex, gecko] = await Promise.allSettled([dexCandidates(mint), geckoCandidates(mint)]);
  if (dex.status === "fulfilled") raw.push(...dex.value);
  else errors.push(`dex: ${String(dex.reason)}`);
  if (gecko.status === "fulfilled") raw.push(...gecko.value);
  else errors.push(`gecko: ${String(gecko.reason)}`);
  // TODOS os candidatos (ambas as fontes) anotados e registrados;
  // mesmo pool nas duas fontes: escolha usa a leitura de maior score.
  const candidates = rankPoolCandidates(raw);
  const byPool = new Map<string, PoolCandidate>();
  for (const c of candidates) {
    const prev = byPool.get(c.pool);
    if (!prev || c.activityScore > prev.activityScore) byPool.set(c.pool, c);
  }
  const chosen = [...byPool.values()]
    .sort((a, b) => b.activityScore - a.activityScore || b.liquidityUsd - a.liquidityUsd)
    .find((c) => c.priceUsd && c.priceUsd > 0 && c.liquidityUsd > 0);
  if (!chosen)
    throw new Error(
      `nenhum pool com preço/liquidez para o mint ${mint}` +
        (errors.length ? ` (${errors.join("; ")})` : "") +
        (candidates.length ? ` — ${candidates.length} pool(s) sem preço/liquidez` : " — mint sem pool conhecido")
    );
  const b = chosen.scoreBreakdown;
  const alerts = [...b.alerts];
  return {
    chosen, candidates, errors, alerts,
    medianPriceUsd: medianReferencePrice(raw),
    reason:
      `maior confiança (score ${chosen.activityScore}: volM5 $${Math.round(chosen.flow.volumeM5Usd ?? 0)}` +
      `→efetivo $${b.effectiveVolumeM5Usd}, liq $${Math.round(chosen.liquidityUsd)}` +
      `→efetiva $${b.effectiveLiquidityUsd}, quote ${chosen.quoteSymbol ?? "?"} (${b.quoteTrust}), ` +
      `fonte ${chosen.source}` +
      (b.penalties.length
        ? `, penalidades: ${b.penalties.map((p) => `${p.reason} -${p.points}`).join("; ")}`
        : "") +
      `) entre ${byPool.size} pool(s) / ${candidates.length} candidato(s) Dex+Gecko` +
      (alerts.length ? ` — ALERTA: ${alerts.join(", ")}` : ""),
  };
}

export interface PoolPoll {
  priceUsd: number | null;
  liquidityUsd: number | null;
  reserveBase: number | null;
  reserveQuote: number | null;
  flow: DexFlowStats | null;
  symbol: string | null;
  quoteSymbol: string | null;
  source: string;
  fetchedAtMs: number;
}

/** Poll do pool escolhido (Dex; Gecko como fallback). */
export async function pollPool(pool: string, mint: string): Promise<PoolPoll> {
  const fetchedAtMs = Date.now();
  try {
    const res = await fetchWithTimeout(`${DEX}/latest/dex/pairs/solana/${pool}`, {
      headers: { accept: "application/json" },
    });
    if (res.ok) {
      const body: any = await res.json();
      const p = body.pair ?? body.pairs?.[0];
      if (p) {
        const mintSide = p.baseToken?.address === mint ? "base" : "quote";
        const liquidityUsd = num(p.liquidity?.usd);
        return {
          priceUsd: mintSide === "base" ? num(p.priceUsd) : null,
          liquidityUsd,
          reserveBase: num(p.liquidity?.base), reserveQuote: num(p.liquidity?.quote),
          flow: {
            volumeM5Usd: num(p.volume?.m5), volumeH1Usd: num(p.volume?.h1),
            buysM5: num(p.txns?.m5?.buys), sellsM5: num(p.txns?.m5?.sells),
            buysH1: num(p.txns?.h1?.buys), sellsH1: num(p.txns?.h1?.sells),
            priceChangeM5Pct: num(p.priceChange?.m5), priceChangeH1Pct: num(p.priceChange?.h1),
            liquidityUsd,
          },
          symbol: (mintSide === "base" ? p.baseToken?.symbol : p.quoteToken?.symbol) ?? null,
          quoteSymbol: p.quoteToken?.symbol ?? null,
          source: "dex", fetchedAtMs,
        };
      }
    }
  } catch { /* cai p/ Gecko */ }
  const res = await fetchWithTimeout(
    `${GT}/networks/solana/pools/${pool}?include=base_token,quote_token`,
    { headers: { accept: "application/json" } }
  );
  if (!res.ok) throw new Error(`poll pool: Dex e Gecko falharam (Gecko HTTP ${res.status})`);
  const body: any = await res.json();
  const a = body.data?.attributes ?? {};
  const included = new Map<string, any>(
    (body.included ?? []).map((t: any) => [t.id, t.attributes ?? {}])
  );
  const base = included.get(body.data?.relationships?.base_token?.data?.id);
  const quote = included.get(body.data?.relationships?.quote_token?.data?.id);
  const mintSide = base?.address === mint ? "base" : "quote";
  const liquidityUsd = num(a.reserve_in_usd);
  return {
    priceUsd: num(mintSide === "base" ? a.base_token_price_usd : a.quote_token_price_usd),
    liquidityUsd, reserveBase: null, reserveQuote: null,
    flow: {
      volumeM5Usd: num(a.volume_usd?.m5), volumeH1Usd: num(a.volume_usd?.h1),
      buysM5: num(a.transactions?.m5?.buys), sellsM5: num(a.transactions?.m5?.sells),
      buysH1: num(a.transactions?.h1?.buys), sellsH1: num(a.transactions?.h1?.sells),
      priceChangeM5Pct: num(a.price_change_percentage?.m5),
      priceChangeH1Pct: num(a.price_change_percentage?.h1),
      liquidityUsd,
    },
    symbol: (mintSide === "base" ? base?.symbol : quote?.symbol) ?? null,
    quoteSymbol: quote?.symbol ?? null,
    source: "gecko", fetchedAtMs,
  };
}

export type CandlesResult = CandleSidePick;

/** Lado Gecko já validado por pool: evita refetch duplo a cada poll. */
const candleSideByPool = new Map<string, CandleSide>();

async function fetchCandlesSide(pool: string, side: CandleSide): Promise<Candle1m[]> {
  const res = await fetchWithTimeout(
    `${GT}/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=30&currency=usd&token=${side}`,
    { headers: { accept: "application/json" } }
  );
  if (!res.ok) throw new Error(`Gecko ohlcv HTTP ${res.status}`);
  return candlesFromGecko(await res.json());
}

/**
 * Candles 1m do mint monitorado. O Gecko devolve por padrão o preço USD
 * do base do pool na visão dele; quando o mint é o quote lá (ex.: pool
 * ETHCH/WETH com base=WETH), a série vem no preço do outro token e era
 * descartada como invertida. Com spot conhecido e magnitude fora da
 * tolerância, busca `token=quote` e só aceita se validar contra o spot;
 * nenhum lado validando devolve valid:false p/ degradação explícita.
 */
export async function fetchCandles(
  pool: string,
  spotUsd?: number | null
): Promise<CandlesResult> {
  const knownSide = candleSideByPool.get(pool);
  if (knownSide === "quote") {
    const candles = await fetchCandlesSide(pool, "quote");
    if (candlesMatchSpot(candles, spotUsd) || !(spotUsd != null && spotUsd > 0)) {
      return {
        candles, side: "quote", normalized: true, valid: true,
        ratioBase: null,
        ratio: candles.length && spotUsd ? candles[candles.length - 1]!.close / spotUsd : null,
      };
    }
    candleSideByPool.delete(pool); // lado mudou na fonte: redescobrir
  }
  const base = await fetchCandlesSide(pool, "base");
  const first = pickCandleSide(base, null, spotUsd);
  if (first.valid) return first;
  const quote = await fetchCandlesSide(pool, "quote");
  const pick = pickCandleSide(base, quote, spotUsd);
  if (pick.valid && pick.side === "quote") candleSideByPool.set(pool, "quote");
  return pick;
}

export async function fetchLastSwap(pool: string, mint: string) {
  const res = await fetchWithTimeout(`${GT}/networks/solana/pools/${pool}/trades`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Gecko trades HTTP ${res.status}`);
  return lastSwapFromGecko(await res.json(), mint);
}

export interface JupiterAudit {
  available: boolean;
  isSus: boolean;
  organicScore: number | null;
  topHoldersPct: number | null;
  devBalancePct: number | null;
  decimals: number | null;
  symbol: string | null;
  name: string | null;
  usdPrice: number | null;
  liquidityUsd: number | null;
  holderCount: number | null;
  raw: Record<string, unknown> | null;
}

export async function fetchJupiterAudit(mint: string): Promise<JupiterAudit> {
  const empty: JupiterAudit = {
    available: false, isSus: false, organicScore: null, topHoldersPct: null,
    devBalancePct: null, decimals: null, symbol: null, name: null,
    usdPrice: null, liquidityUsd: null, holderCount: null, raw: null,
  };
  try {
    const res = await fetchWithTimeout(
      `https://lite-api.jup.ag/tokens/v2/search?query=${mint}`,
      { headers: { accept: "application/json" } }
    );
    if (!res.ok) return empty;
    const j: any = await res.json();
    const item = Array.isArray(j) ? j.find((x: any) => x?.id === mint) : null;
    if (!item) return empty;
    return {
      available: true,
      isSus: item.audit?.isSus === true,
      organicScore: num(item.organicScore),
      topHoldersPct: num(item.audit?.topHoldersPercentage),
      devBalancePct: num(item.audit?.devBalancePercentage),
      decimals: Number.isInteger(item.decimals) ? item.decimals : null,
      symbol: item.symbol ?? null, name: item.name ?? null,
      usdPrice: num(item.usdPrice), liquidityUsd: num(item.liquidity),
      holderCount: num(item.holderCount),
      raw: {
        audit: item.audit ?? null, organicScore: item.organicScore ?? null,
        organicScoreLabel: item.organicScoreLabel ?? null,
        tags: item.tags ?? null, createdAt: item.createdAt ?? null,
        firstPool: item.firstPool ?? null,
      },
    };
  } catch {
    return empty;
  }
}

export interface MintInfo {
  mintAuthorityActive: boolean | null;
  freezeAuthorityActive: boolean | null;
  decimals: number | null;
  program: string | null;
  supplyRaw: string | null;
}

function rpcUrl(): string {
  const helius = process.env.HELIUS_RPC_URL;
  return process.env.SOLANA_RPC_URL ??
    (helius && !helius.includes("COLE_SUA_KEY") ? helius : "https://api.mainnet-beta.solana.com");
}

/** Conexão RPC: Helius se configurada, senão RPC público (leitura). */
export function rpcConnection(): Connection {
  return new Connection(rpcUrl(), { commitment: "confirmed" });
}

export async function fetchMintInfo(mint: string): Promise<MintInfo> {
  const empty: MintInfo = {
    mintAuthorityActive: null, freezeAuthorityActive: null,
    decimals: null, program: null, supplyRaw: null,
  };
  try {
    const res = await fetchWithTimeout(rpcUrl(), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "getAccountInfo",
        params: [mint, { encoding: "jsonParsed" }],
      }),
    });
    const j: any = await res.json();
    const info = j?.result?.value?.data?.parsed?.info;
    if (!info) return empty;
    const dec = Number(info.decimals);
    return {
      mintAuthorityActive: info.mintAuthority != null,
      freezeAuthorityActive: info.freezeAuthority != null,
      decimals: Number.isInteger(dec) && dec >= 0 && dec <= 18 ? dec : null,
      program: j?.result?.value?.owner ?? null,
      supplyRaw: info.supply != null ? String(info.supply) : null,
    };
  } catch {
    return empty;
  }
}

export async function fetchSolPriceUsd(): Promise<number | null> {
  try {
    const res = await fetchWithTimeout(
      `https://lite-api.jup.ag/tokens/v2/search?query=${WSOL_MINT}`,
      { headers: { accept: "application/json" } }
    );
    const j: any = await res.json();
    const item = Array.isArray(j) ? j.find((x: any) => x?.id === WSOL_MINT) : null;
    const px = num(item?.usdPrice);
    return px && px > 0 ? px : null;
  } catch {
    return null;
  }
}

export interface ExecutableQuote {
  ok: boolean;
  error?: string;
  inAmount: string;
  outAmount: string;
  /** Mínimo garantido (otherAmountThreshold) — base do líquido estimado. */
  otherAmountThreshold: string;
  priceImpactPct: number;
  /** slippageBps pedido neste quote. */
  slippageBps?: number;
  routeLabel: string;
  /** Pools da rota Jupiter; liquidez enriquecida pelo runtime quando conhecida. */
  routePools?: Array<{
    ammKey: string | null; label: string | null;
    inputMint: string | null; outputMint: string | null;
    percent: number | null; liquidityUsd?: number | null;
  }>;
  fetchedAtMs: number;
}

/** Quote executável Jupiter (mesma rota/slippage do executor live). */
export async function quoteBuy(mint: string, sol: number, solPriceUsd: number): Promise<ExecutableQuote> {
  const q = await fetchJupiterQuoteFull({
    side: "buy", mint, notionalUsd: sol * solPriceUsd, solPriceUsd,
  });
  return { ...q, fetchedAtMs: Date.now() };
}

export async function quoteSell(mint: string, tokensRaw: bigint): Promise<ExecutableQuote> {
  const q = await fetchJupiterQuoteFull({
    side: "sell", mint, notionalUsd: 0, tokenAmountRaw: tokensRaw,
  });
  return { ...q, fetchedAtMs: Date.now() };
}

// ------------------------------------------------------------ carteira vigiada

export async function walletBalanceRaw(owner: string, mint: string): Promise<bigint | null> {
  try {
    return await getMintBalanceRaw(rpcConnection(), owner, mint);
  } catch {
    return null;
  }
}

export async function walletAtaExists(owner: string, mint: string): Promise<boolean | null> {
  try {
    const accts = await listMintTokenAccounts(rpcConnection(), owner, mint);
    return accts.length > 0;
  } catch {
    return null;
  }
}

export interface WalletTxDelta {
  signature: string;
  blockTimeMs: number | null;
  solDeltaSol: number;
  tokenDeltaRaw: bigint;
  feeLamports: number;
}

/** Assinaturas recentes da carteira (mais novas primeiro). */
export async function walletSignatures(
  owner: string,
  limit = 20
): Promise<{ signature: string; blockTimeMs: number | null; err: unknown }[]> {
  const conn = rpcConnection();
  const { PublicKey } = await import("@solana/web3.js");
  const sigs = await conn.getSignaturesForAddress(new PublicKey(owner), { limit });
  return sigs.map((s) => ({
    signature: s.signature,
    blockTimeMs: s.blockTime ? s.blockTime * 1000 : null,
    err: s.err ?? null,
  }));
}

export async function walletTxDelta(
  owner: string,
  mint: string,
  signature: string,
  blockTimeMs: number | null
): Promise<WalletTxDelta | null> {
  const d = await fetchTxDeltas(rpcConnection(), signature, owner, mint);
  if (!d) return null;
  return {
    signature, blockTimeMs,
    solDeltaSol: d.solDeltaLamports / 1e9,
    tokenDeltaRaw: d.tokenDeltaRaw,
    feeLamports: d.feeLamports,
  };
}

/**
 * Reconstrução da base (apenas-vender sem dossiê aberto): varre as txs da
 * carteira da mais antiga p/ a mais nova dentro da janela lida, acumulando
 * custo desde o último saldo zero do mint. Janela limitada (maxTxs) —
 * truncamento é registrado, nunca escondido.
 */
export async function reconstructBasis(
  owner: string,
  mint: string,
  currentRaw: bigint,
  maxTxs = 120
): Promise<{
  ok: boolean; costBasisSol: number; tokensRaw: string;
  txsScanned: number; truncated: boolean; detail: string;
} | null> {
  try {
    const sigs = await walletSignatures(owner, Math.min(200, maxTxs));
    const chronological = [...sigs].filter((s) => !s.err).reverse();
    let bal = 0n;
    let basis = 0;
    let scanned = 0;
    let sawZeroAfterStart = false;
    for (const s of chronological) {
      const d = await walletTxDelta(owner, mint, s.signature, s.blockTimeMs);
      scanned++;
      if (!d || d.tokenDeltaRaw === 0n) continue;
      if (d.tokenDeltaRaw > 0n) {
        // Compra (SOL saiu) soma custo; transferência de entrada soma 0 aqui
        // (basis desconhecida dessa parcela — caller marca se não fechar).
        if (d.solDeltaSol < 0) basis += -d.solDeltaSol;
        bal += d.tokenDeltaRaw;
      } else {
        const sold = -d.tokenDeltaRaw;
        const frac = bal > 0n ? Number(sold > bal ? bal : sold) / Number(bal) : 0;
        basis = Math.max(0, basis * (1 - frac));
        bal = bal > sold ? bal - sold : 0n;
        if (bal === 0n) { basis = 0; sawZeroAfterStart = true; }
      }
    }
    const truncated = sigs.length >= Math.min(200, maxTxs) && !sawZeroAfterStart;
    // Só aceita se a reconstrução fecha com o saldo atual (tolerância dust).
    const diff = bal > currentRaw ? bal - currentRaw : currentRaw - bal;
    const closes = currentRaw > 0n && diff * 100n <= currentRaw; // ≤1%
    if (!closes || basis <= 0) return null;
    // Escala a base p/ o saldo atual exato.
    const scaled = bal > 0n ? basis * (Number(currentRaw) / Number(bal)) : basis;
    return {
      ok: true, costBasisSol: scaled, tokensRaw: currentRaw.toString(),
      txsScanned: scanned, truncated,
      detail: `reconstruído de ${scanned} txs da carteira desde o último saldo zero${truncated ? " (janela truncada)" : ""}`,
    };
  } catch {
    return null;
  }
}
