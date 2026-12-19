import { appConfig } from "../config.js";
import type { MarketTick } from "../types.js";
import { fetchWithTimeout, withRetry } from "./http-retry.js";

const BASE = "https://api.dexscreener.com/latest/dex";

interface DexPair {
  chainId?: string;
  pairAddress?: string;
  priceUsd?: string;
  liquidity?: { usd?: number; base?: number; quote?: number };
  volume?: { m5?: number; h1?: number; h6?: number; h24?: number };
  txns?: {
    m5?: { buys?: number; sells?: number };
    h1?: { buys?: number; sells?: number };
  };
  priceChange?: { m5?: number; h1?: number; h6?: number; h24?: number };
  baseToken?: { symbol?: string; address?: string };
  quoteToken?: { symbol?: string; address?: string };
}

interface DexResponse {
  pairs?: DexPair[] | null;
  pair?: DexPair | null;
}

const WSOL = "So11111111111111111111111111111111111111112".toLowerCase();

function isWsolPair(p: DexPair): boolean {
  const q = (p.quoteToken?.address ?? "").toLowerCase();
  const b = (p.baseToken?.address ?? "").toLowerCase();
  return q === WSOL || b === WSOL;
}

function pickPair(pairs: DexPair[]): DexPair | null {
  const sol = pairs.filter((p) => (p.chainId ?? "").toLowerCase() === "solana");
  const pool = (appConfig.poolAddress || "").trim().toLowerCase();
  if (pool) {
    const byPool = sol.find((p) => (p.pairAddress ?? "").toLowerCase() === pool);
    if (byPool) return byPool;
  }
  // Sem pool fixo: preferir par WSOL com maior liq (evita USDC/meme-meme).
  const wsol = sol.filter(isWsolPair);
  const pool_ = wsol.length > 0 ? wsol : sol;
  const sorted = [...pool_].sort(
    (a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0)
  );
  return sorted[0] ?? null;
}

function tickFromPair(pair: DexPair): MarketTick {
  const priceUsd = Number(pair.priceUsd);
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) {
    throw new Error(`DexScreener: priceUsd inválido (${pair.priceUsd})`);
  }
  const liquidityUsd = Number(pair.liquidity?.usd ?? 0);
  const quoteReserveSol =
    typeof pair.liquidity?.quote === "number" ? pair.liquidity.quote : null;

  return {
    ts: Date.now(),
    priceUsd,
    liquidityUsd,
    liquidityKnown: liquidityUsd > 0,
    quoteReserveSol,
    volumeH1Usd: typeof pair.volume?.h1 === "number" ? pair.volume.h1 : null,
    volumeM5Usd: typeof pair.volume?.m5 === "number" ? pair.volume.m5 : null,
    buysM5: typeof pair.txns?.m5?.buys === "number" ? pair.txns.m5.buys : null,
    sellsM5: typeof pair.txns?.m5?.sells === "number" ? pair.txns.m5.sells : null,
    buysH1: typeof pair.txns?.h1?.buys === "number" ? pair.txns.h1.buys : null,
    sellsH1: typeof pair.txns?.h1?.sells === "number" ? pair.txns.h1.sells : null,
    priceChangeM5Pct:
      typeof pair.priceChange?.m5 === "number" ? pair.priceChange.m5 : null,
    priceChangeH1Pct:
      typeof pair.priceChange?.h1 === "number" ? pair.priceChange.h1 : null,
    pairAddress: pair.pairAddress ?? null,
    source: "dexscreener",
  };
}

async function fetchJson(url: string): Promise<DexResponse> {
  const res = await fetchWithTimeout(url, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`DexScreener HTTP ${res.status}`);
  }
  return (await res.json()) as DexResponse;
}

/** Tick via /tokens/{mint} (escolhe pool do config ou maior liq Solana). */
export async function fetchDexScreenerTick(mint: string): Promise<MarketTick> {
  return withRetry(
    async () => {
      const url = `${BASE}/tokens/${mint}`;
      const body = await fetchJson(url);
      const pairs = body.pairs ?? (body.pair ? [body.pair] : []);
      if (!pairs.length) {
        throw new Error(`DexScreener: nenhum par para mint ${mint}`);
      }
      const pair = pickPair(pairs);
      if (!pair) {
        throw new Error("DexScreener: nenhum par Solana");
      }
      return tickFromPair(pair);
    },
    { label: "DexScreener/tokens", attempts: 3, baseMs: 400 }
  );
}

/**
 * Backup: /pairs/solana/{pool} — útil quando /tokens falha mas POOL_ADDRESS é conhecido.
 */
export async function fetchDexScreenerPairTick(
  poolAddress = appConfig.poolAddress
): Promise<MarketTick> {
  const pool = (poolAddress || "").trim();
  if (!pool) {
    throw new Error("DexScreener pair: POOL_ADDRESS ausente");
  }
  return withRetry(
    async () => {
      const url = `${BASE}/pairs/solana/${pool}`;
      const body = await fetchJson(url);
      const pair = body.pair ?? body.pairs?.[0] ?? null;
      if (!pair) {
        throw new Error(`DexScreener: pair ${pool} não encontrado`);
      }
      return tickFromPair(pair);
    },
    { label: "DexScreener/pairs", attempts: 2, baseMs: 350 }
  );
}
