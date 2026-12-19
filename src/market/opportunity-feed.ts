/**
 * Snapshot da oportunidade: candles 1m (GeckoTerminal OHLCV) + fluxo
 * (DexScreener volume/txns m5/h1 via MarketTick). Cache curto p/ rate limit:
 * o poll é 2s, candle é 1m — 8s de cache não perde o estouro e não queima API.
 */
import { appConfig } from "../config.js";
import type { MarketTick } from "../types.js";
import type { Candle1m, DexFlowStats } from "../signals/opportunity.js";
import { fetchWithTimeout } from "./http-retry.js";

const GT = "https://api.geckoterminal.com/api/v2";
const cache = new Map<string, { at: number; candles: Candle1m[] }>();
const CACHE_MS = 8_000;

export async function fetchCandles1m(pool: string): Promise<Candle1m[]> {
  const key = pool.trim();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.candles;
  const url = `${GT}/networks/solana/pools/${key}/ohlcv/minute?aggregate=1&limit=30&currency=usd`;
  const res = await fetchWithTimeout(url, {
    headers: { accept: "application/json;version=20230302" },
  });
  if (!res.ok) throw new Error(`GeckoTerminal OHLCV HTTP ${res.status}`);
  const body = (await res.json()) as {
    data?: { attributes?: { ohlcv_list?: number[][] } };
  };
  const list = body.data?.attributes?.ohlcv_list ?? [];
  const candles: Candle1m[] = list
    .filter((r) => Array.isArray(r) && r.length >= 6)
    .map((r) => ({
      ts: Number(r[0]), open: Number(r[1]), high: Number(r[2]),
      low: Number(r[3]), close: Number(r[4]), volumeUsd: Number(r[5]),
    }))
    .filter((c) => c.ts > 0 && c.close > 0)
    .sort((a, b) => a.ts - b.ts);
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
 * Candles do pool + sanidade vs mid: se o pool estiver invertido (base=SOL),
 * o close destoa ordens de magnitude do mid → snapshot inválido (não compra).
 */
export async function fetchOpportunityCandles(
  tick: MarketTick
): Promise<Candle1m[]> {
  const pool = (tick.pairAddress || appConfig.poolAddress || "").trim();
  if (!pool) throw new Error("opp: pool desconhecido (sem POOL_ADDRESS/pair)");
  const candles = await fetchCandles1m(pool);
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
