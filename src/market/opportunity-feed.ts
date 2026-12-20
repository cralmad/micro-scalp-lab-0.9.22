/**
 * Snapshot da oportunidade: candles 1m (GeckoTerminal OHLCV) + fluxo
 * (DexScreener volume/txns m5/h1 via MarketTick). Cache curto p/ rate limit:
 * o poll é 2s, candle é 1m — 8s de cache não perde o estouro e não queima API.
 */
import { appConfig } from "../config.js";
import type { MarketTick } from "../types.js";
import type { Candle1m, DexFlowStats } from "../signals/opportunity.js";
import { fetchWithTimeout } from "./http-retry.js";
import {
  candlesFromGecko, candlesMatchSpot, pickCandleSide, type CandleSide,
} from "../scanner/shadow-core.js";

const GT = "https://api.geckoterminal.com/api/v2";
const cache = new Map<string, { at: number; candles: Candle1m[] }>();
const sideByPool = new Map<string, CandleSide>();
const CACHE_MS = 8_000;

async function fetchCandlesSide(pool: string, side: CandleSide): Promise<Candle1m[]> {
  const url = `${GT}/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=30&currency=usd&token=${side}`;
  const res = await fetchWithTimeout(url, {
    headers: { accept: "application/json;version=20230302" },
  });
  if (!res.ok) throw new Error(`GeckoTerminal OHLCV HTTP ${res.status}`);
  return candlesFromGecko(await res.json());
}

export async function fetchCandles1m(
  pool: string,
  spotUsd?: number | null
): Promise<Candle1m[]> {
  const key = pool.trim();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.candles;
  // Mint pode ser o quote do pool no Gecko (base=WETH/SOL): a série
  // padrão vem no preço do outro token. Com spot, valida magnitude e
  // normaliza buscando token=quote; lado validado fica cacheado.
  let candles: Candle1m[];
  if (sideByPool.get(key) === "quote") {
    candles = await fetchCandlesSide(key, "quote");
    if (!candlesMatchSpot(candles, spotUsd) && spotUsd != null && spotUsd > 0) {
      sideByPool.delete(key);
      candles = await fetchCandlesSide(key, "base");
      const pick = pickCandleSide(candles, null, spotUsd);
      if (!pick.valid) {
        const quote = await fetchCandlesSide(key, "quote");
        const repick = pickCandleSide(candles, quote, spotUsd);
        if (repick.valid && repick.side === "quote") sideByPool.set(key, "quote");
        candles = repick.candles;
      }
    }
  } else {
    candles = await fetchCandlesSide(key, "base");
    const pick = pickCandleSide(candles, null, spotUsd);
    if (!pick.valid) {
      const quote = await fetchCandlesSide(key, "quote");
      const repick = pickCandleSide(candles, quote, spotUsd);
      if (repick.valid && repick.side === "quote") sideByPool.set(key, "quote");
      candles = repick.candles;
    }
  }
  cache.set(key, { at: Date.now(), candles });
  return candles;
}

export function flowFromTick(tick: MarketTick): DexFlowStats {
  return {
    volumeM5Usd: tick.volumeM5Usd ?? null,
    volumeH1Usd: tick.volumeH1Usd ?? null,
    buysM5: tick.buysM5 ?? null,
    sellsM5: tick.sellsM5 ?? null,
    buysH1: tick.buysH1 ?? null,
    sellsH1: tick.sellsH1 ?? null,
    priceChangeM5Pct: tick.priceChangeM5Pct ?? null,
    priceChangeH1Pct: tick.priceChangeH1Pct ?? null,
    liquidityUsd: tick.liquidityKnown === false ? null : tick.liquidityUsd,
  };
}

/**
 * Candles do pool + sanidade vs mid: mint como quote no Gecko é
 * normalizado via token=quote validado contra o spot; nenhum lado
 * validando → snapshot inválido (não compra).
 */
export async function fetchOpportunityCandles(
  tick: MarketTick
): Promise<Candle1m[]> {
  const pool = (tick.pairAddress || appConfig.poolAddress || "").trim();
  if (!pool) throw new Error("opp: pool desconhecido (sem POOL_ADDRESS/pair)");
  const candles = await fetchCandles1m(pool, tick.priceUsd);
  const last = candles[candles.length - 1];
  if (last && tick.priceUsd > 0) {
    const ratio = last.close / tick.priceUsd;
    if (!(ratio > 0.2 && ratio < 5)) {
      throw new Error(
        `opp: candle close/mid=${ratio.toExponential(2)} fora de [0.2,5] (pool invertido?) — entrada bloqueada`
      );
    }
  }
  return candles;
}

export interface LastSwap {
  tsMs: number;
  priceUsd: number;
  kind: string;
  volumeUsd: number;
}
const swapCache = new Map<string, { at: number; swap: LastSwap | null }>();
const SWAP_CACHE_MS = 4_000;

/**
 * Último swap real do pool (GeckoTerminal trades). Auditoria 2026-12-19:
 * mid de decisão divergia mediana 4,24% do último swap e inflava o lucro
 * paper. Gate de entrada usa isto p/ não decidir sobre preço defasado.
 * Retorna null se não houver swap parseável (caller bloqueia: fail-closed).
 */
export async function fetchLastSwap(
  pool: string,
  mint: string
): Promise<LastSwap | null> {
  const key = pool.trim();
  const hit = swapCache.get(key);
  if (hit && Date.now() - hit.at < SWAP_CACHE_MS) return hit.swap;
  const url = `${GT}/networks/solana/pools/${key}/trades`;
  const res = await fetchWithTimeout(url, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`GeckoTerminal trades HTTP ${res.status}`);
  const body = (await res.json()) as {
    data?: { attributes?: Record<string, unknown> }[];
  };
  let best: LastSwap | null = null;
  for (const t of body.data ?? []) {
    const a = t.attributes ?? {};
    const fromMint = a["from_token_address"] === mint;
    const px = parseFloat(
      String(fromMint ? a["price_from_in_usd"] : a["price_to_in_usd"])
    );
    const tsMs = Date.parse(String(a["block_timestamp"] ?? ""));
    if (!(px > 0) || !Number.isFinite(tsMs)) continue;
    if (!best || tsMs > best.tsMs) {
      best = {
        tsMs,
        priceUsd: px,
        kind: String(a["kind"] ?? "?"),
        volumeUsd: parseFloat(String(a["volume_in_usd"])) || 0,
      };
    }
  }
  swapCache.set(key, { at: Date.now(), swap: best });
  return best;
}
