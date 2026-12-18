/**
 * Resolve o melhor pool SOL (WSOL) para um mint.
 * Fontes free: DexScreener /tokens → GeckoTerminal token pools.
 * Preferência: maior liquidez SOL; desempate pump/raydium.
 * 0.9.16: hard-fail se pool.base/quote ≠ MINT (manual + pós auto).
 */

import { fetchWithTimeout, withRetry } from "./http-retry.js";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";

export type ResolvedPool = {
  poolAddress: string;
  mint: string;
  source: "dexscreener" | "geckoterminal";
  dexId: string;
  liquidityUsd: number;
  quoteReserveSol: number | null;
  pairName?: string;
};

/** Resultado da checagem mint ↔ pool (DexScreener /pairs). */
export type PoolMintCheck = {
  poolAddress: string;
  mint: string;
  baseMint: string;
  quoteMint: string;
  baseSymbol?: string;
  quoteSymbol?: string;
  matchedSide: "base" | "quote";
  dexId?: string;
};

type DexPair = {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  liquidity?: { usd?: number; base?: number; quote?: number };
  baseToken?: { address?: string; symbol?: string };
  quoteToken?: { address?: string; symbol?: string };
};

type RankedCandidate = {
  poolAddress: string;
  dexId: string;
  liquidityUsd: number;
  quoteReserveSol: number | null;
  venueBonus: number;
  pairName?: string;
};

function isSolMint(addr: string | undefined | null): boolean {
  if (!addr) return false;
  return addr.trim().toLowerCase() === WSOL_MINT.toLowerCase();
}

function venueBonus(dexId: string): number {
  const d = dexId.toLowerCase();
  if (d.includes("pump")) return 2; // pumpswap / pumpfun
  if (d.includes("raydium")) return 1;
  return 0;
}

/** Ordena: quote SOL desc → liq USD desc → venue pump/raydium. */
export function rankSolPoolCandidates(
  candidates: RankedCandidate[]
): RankedCandidate[] {
  return [...candidates].sort((a, b) => {
    const qa = a.quoteReserveSol ?? -1;
    const qb = b.quoteReserveSol ?? -1;
    if (qb !== qa) return qb - qa;
    if (b.liquidityUsd !== a.liquidityUsd) return b.liquidityUsd - a.liquidityUsd;
    return b.venueBonus - a.venueBonus;
  });
}

function pairContainsMint(p: DexPair, mint: string): boolean {
  const m = mint.trim().toLowerCase();
  if (!m) return false;
  const base = (p.baseToken?.address ?? "").trim().toLowerCase();
  const quote = (p.quoteToken?.address ?? "").trim().toLowerCase();
  return base === m || quote === m;
}

function dexPairToCandidate(p: DexPair, mint: string): RankedCandidate | null {
  if ((p.chainId ?? "").toLowerCase() !== "solana") return null;
  const pool = (p.pairAddress ?? "").trim();
  if (!pool) return null;
  if (!pairContainsMint(p, mint)) return null;
  const base = p.baseToken?.address;
  const quote = p.quoteToken?.address;
  // Aceita token/SOL ou SOL/token
  const quoteIsSol = isSolMint(quote);
  const baseIsSol = isSolMint(base);
  if (!quoteIsSol && !baseIsSol) return null;

  const liqUsd = Number(p.liquidity?.usd ?? 0);
  let quoteSol: number | null = null;
  if (quoteIsSol && typeof p.liquidity?.quote === "number") {
    quoteSol = p.liquidity.quote;
  } else if (baseIsSol && typeof p.liquidity?.base === "number") {
    quoteSol = p.liquidity.base;
  }

  const dexId = (p.dexId ?? "unknown").trim() || "unknown";
  const symB = p.baseToken?.symbol ?? "?";
  const symQ = p.quoteToken?.symbol ?? "?";
  return {
    poolAddress: pool,
    dexId,
    liquidityUsd: Number.isFinite(liqUsd) ? liqUsd : 0,
    quoteReserveSol: quoteSol != null && Number.isFinite(quoteSol) ? quoteSol : null,
    venueBonus: venueBonus(dexId),
    pairName: `${symB}/${symQ}`,
  };
}

async function fetchDexSolCandidates(mint: string): Promise<RankedCandidate[]> {
  return withRetry(
    async () => {
      const url = `https://api.dexscreener.com/latest/dex/tokens/${mint}`;
      const res = await fetchWithTimeout(url, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`DexScreener HTTP ${res.status}`);
      const body = (await res.json()) as {
        pairs?: DexPair[] | null;
        pair?: DexPair | null;
      };
      const pairs = body.pairs ?? (body.pair ? [body.pair] : []);
      const out: RankedCandidate[] = [];
      for (const p of pairs) {
        const c = dexPairToCandidate(p, mint);
        if (c) out.push(c);
      }
      return out;
    },
    { label: "resolve-pool/dex", attempts: 3, baseMs: 400 }
  );
}

type GtPoolRow = {
  attributes?: {
    address?: string;
    name?: string;
    reserve_in_usd?: string | number | null;
  };
  relationships?: {
    base_token?: { data?: { id?: string } | null };
    quote_token?: { data?: { id?: string } | null };
    dex?: { data?: { id?: string } | null };
  };
};

function mintFromGtId(id: string | undefined): string | null {
  if (!id) return null;
  const parts = id.split("_");
  return parts[parts.length - 1] || null;
}

function geckoRowToCandidate(
  row: GtPoolRow,
  mint: string
): RankedCandidate | null {
  const pool = (row.attributes?.address ?? "").trim();
  if (!pool) return null;
  const base = mintFromGtId(row.relationships?.base_token?.data?.id);
  const quote = mintFromGtId(row.relationships?.quote_token?.data?.id);
  const m = mint.trim().toLowerCase();
  const baseOk = (base ?? "").toLowerCase() === m;
  const quoteOk = (quote ?? "").toLowerCase() === m;
  if (!baseOk && !quoteOk) return null;
  if (!isSolMint(base) && !isSolMint(quote)) return null;
  const liqUsd = Number(row.attributes?.reserve_in_usd ?? 0);
  const dexId = (row.relationships?.dex?.data?.id ?? "unknown").trim() || "unknown";
  return {
    poolAddress: pool,
    dexId,
    liquidityUsd: Number.isFinite(liqUsd) ? liqUsd : 0,
    quoteReserveSol: null, // Gecko list endpoint não traz reserve SOL cru
    venueBonus: venueBonus(dexId),
    pairName: row.attributes?.name,
  };
}

async function fetchGeckoSolCandidates(mint: string): Promise<RankedCandidate[]> {
  return withRetry(
    async () => {
      const url =
        `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}/pools?page=1`;
      const res = await fetchWithTimeout(url, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`GeckoTerminal HTTP ${res.status}`);
      const body = (await res.json()) as { data?: GtPoolRow[] };
      const rows = body.data ?? [];
      const out: RankedCandidate[] = [];
      for (const row of rows) {
        const c = geckoRowToCandidate(row, mint);
        if (c) out.push(c);
      }
      return out;
    },
    { label: "resolve-pool/gecko", attempts: 2, baseMs: 400 }
  );
}

function pickBest(
  candidates: RankedCandidate[],
  mint: string,
  source: ResolvedPool["source"]
): ResolvedPool | null {
  const ranked = rankSolPoolCandidates(candidates);
  const best = ranked[0];
  if (!best) return null;
  return {
    poolAddress: best.poolAddress,
    mint,
    source,
    dexId: best.dexId,
    liquidityUsd: best.liquidityUsd,
    quoteReserveSol: best.quoteReserveSol,
    pairName: best.pairName,
  };
}

/**
 * Hard-fail: pool DexScreener deve ter MINT em base ou quote.
 * Usado no boot (pool manual) e após auto-resolve.
 */
export async function assertPoolMatchesMint(
  poolAddress: string,
  mint: string
): Promise<PoolMintCheck> {
  const pool = (poolAddress || "").trim();
  const m = (mint || "").trim();
  if (!pool) {
    throw new Error("POOL_ADDRESS vazio — informe o pool ou deixe auto-resolver.");
  }
  if (!m || m.length < 32) {
    throw new Error("MINT inválido — informe o mint Solana (base58).");
  }

  const pair = await withRetry(
    async () => {
      const url = `https://api.dexscreener.com/latest/dex/pairs/solana/${pool}`;
      const res = await fetchWithTimeout(url, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`DexScreener HTTP ${res.status}`);
      const body = (await res.json()) as {
        pairs?: DexPair[] | null;
        pair?: DexPair | null;
      };
      const p = body.pair ?? body.pairs?.[0] ?? null;
      if (!p) {
        throw new Error(`pool ${pool} não encontrado no DexScreener`);
      }
      return p;
    },
    { label: "assert-pool-mint/dex", attempts: 3, baseMs: 350 }
  );

  const baseMint = (pair.baseToken?.address ?? "").trim();
  const quoteMint = (pair.quoteToken?.address ?? "").trim();
  const ml = m.toLowerCase();
  const baseOk = baseMint.toLowerCase() === ml;
  const quoteOk = quoteMint.toLowerCase() === ml;
  if (!baseOk && !quoteOk) {
    const baseSym = pair.baseToken?.symbol ?? "?";
    const quoteSym = pair.quoteToken?.symbol ?? "?";
    throw new Error(
      `POOL_ADDRESS ${pool} NÃO contém MINT ${m}. ` +
        `Par on-chain: ${baseSym}/${quoteSym} ` +
        `(base=${baseMint || "?"} quote=${quoteMint || "?"}). ` +
        `Apague o pool (auto) ou cole o par SOL deste mint.`
    );
  }

  return {
    poolAddress: (pair.pairAddress ?? pool).trim() || pool,
    mint: m,
    baseMint,
    quoteMint,
    baseSymbol: pair.baseToken?.symbol,
    quoteSymbol: pair.quoteToken?.symbol,
    matchedSide: baseOk ? "base" : "quote",
    dexId: pair.dexId,
  };
}

/**
 * Melhor par SOL do mint. Falha com erro claro se não achar.
 * Sempre revalida mint↔pool via DexScreener /pairs.
 */
export async function resolveBestSolPool(mint: string): Promise<ResolvedPool> {
  const m = (mint || "").trim();
  if (!m || m.length < 32) {
    throw new Error("MINT inválido — informe o mint Solana (base58).");
  }

  const errors: string[] = [];

  try {
    const dex = await fetchDexSolCandidates(m);
    const best = pickBest(dex, m, "dexscreener");
    if (best) {
      await assertPoolMatchesMint(best.poolAddress, m);
      return best;
    }
    errors.push("DexScreener: nenhum par SOL");
  } catch (err) {
    errors.push(`DexScreener: ${String(err)}`);
  }

  try {
    const gecko = await fetchGeckoSolCandidates(m);
    const best = pickBest(gecko, m, "geckoterminal");
    if (best) {
      await assertPoolMatchesMint(best.poolAddress, m);
      return best;
    }
    errors.push("GeckoTerminal: nenhum par SOL");
  } catch (err) {
    errors.push(`GeckoTerminal: ${String(err)}`);
  }

  throw new Error(
    `Não achei pool SOL (WSOL) para o mint ${m}. ` +
      `Cole POOL_ADDRESS manualmente ou confira o mint. Detalhe: ${errors.join(" | ")}`
  );
}

export function formatResolvedPool(r: ResolvedPool): string {
  const liq =
    r.liquidityUsd > 0 ? `liq≈$${Math.round(r.liquidityUsd)}` : "liq=?";
  const q =
    r.quoteReserveSol != null && Number.isFinite(r.quoteReserveSol)
      ? `quote≈${r.quoteReserveSol.toFixed(2)} SOL`
      : null;
  const name = r.pairName ? ` ${r.pairName}` : "";
  return `${r.poolAddress} (${r.dexId}${name}; ${liq}${q ? `; ${q}` : ""}; via ${r.source})`;
}

export function formatPoolMintCheck(c: PoolMintCheck): string {
  const side = c.matchedSide === "base" ? "base" : "quote";
  const sym =
    c.matchedSide === "base"
      ? c.baseSymbol ?? "?"
      : c.quoteSymbol ?? "?";
  return `${c.poolAddress} OK mint=${sym} (${side}; dex=${c.dexId ?? "?"})`;
}
