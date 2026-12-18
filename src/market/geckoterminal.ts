import { appConfig } from "../config.js";
import type { MarketTick } from "../types.js";
import { fetchWithTimeout, withRetry } from "./http-retry.js";

const BASE = "https://api.geckoterminal.com/api/v2";
const SOL_MINT = "So11111111111111111111111111111111111111112";

interface GtAttrs {
  /** Legacy — sumiu na API atual; mantido p/ compat. */
  token_price_usd?: string | number | null;
  base_token_price_usd?: string | number | null;
  quote_token_price_usd?: string | number | null;
  price_usd?: string | number | null;
  reserve_in_usd?: string | number | null;
  total_reserve_in_usd?: string | number | null;
  quote_token_reserve?: string | number | null;
  address?: string;
  name?: string;
}

interface GtTokenRef {
  id?: string;
  type?: string;
}

interface GtResponse {
  data?: {
    attributes?: GtAttrs;
    id?: string;
    relationships?: {
      base_token?: { data?: GtTokenRef | null };
      quote_token?: { data?: GtTokenRef | null };
    };
  };
  included?: Array<{
    id?: string;
    type?: string;
    attributes?: { address?: string; symbol?: string };
  }>;
}

function parseUsd(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  const s = String(raw).trim();
  if (!s || s === "null" || s === "undefined") return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function addressFromRelId(id: string | undefined): string | null {
  if (!id) return null;
  // ids tipo "solana_9CpK…" ou só o mint
  const parts = id.split("_");
  const last = parts[parts.length - 1] ?? id;
  return last || null;
}

function resolveMintFromIncluded(
  included: GtResponse["included"],
  relId: string | undefined
): string | null {
  if (!relId) return null;
  const hit = (included ?? []).find((x) => x.id === relId);
  const addr = hit?.attributes?.address;
  if (addr) return addr;
  return addressFromRelId(relId);
}

/**
 * Escolhe preço USD do token alvo (não do SOL).
 * API atual: `base_token_price_usd` / `quote_token_price_usd` (sem `token_price_usd`).
 */
export function pickGeckoPoolPriceUsd(
  attrs: GtAttrs,
  opts: {
    mint?: string;
    baseMint?: string | null;
    quoteMint?: string | null;
  } = {}
): number {
  const mint = (opts.mint ?? appConfig.mint).toLowerCase();
  const base = (opts.baseMint ?? "").toLowerCase();
  const quote = (opts.quoteMint ?? "").toLowerCase();

  const legacy = parseUsd(attrs.token_price_usd);
  const basePx = parseUsd(attrs.base_token_price_usd);
  const quotePx = parseUsd(attrs.quote_token_price_usd);

  if (base && base === mint && basePx != null) return basePx;
  if (quote && quote === mint && quotePx != null) return quotePx;

  // Sem relationship: se base é SOL, o token é o quote; senão assume base = token.
  if (base === SOL_MINT.toLowerCase() && quotePx != null) return quotePx;
  if (quote === SOL_MINT.toLowerCase() && basePx != null) return basePx;

  if (basePx != null) return basePx;
  if (legacy != null) return legacy;
  if (quotePx != null && quote !== SOL_MINT.toLowerCase()) return quotePx;

  throw new Error(
    `GeckoTerminal: preço inválido (token_price_usd=${attrs.token_price_usd}` +
      ` base=${attrs.base_token_price_usd} quote=${attrs.quote_token_price_usd})`
  );
}

/**
 * Fallback público via pool GeckoTerminal (network=solana).
 * Usa POOL_ADDRESS; parse resiliente à API sem `token_price_usd`.
 */
export async function fetchGeckoTerminalTick(
  poolAddress = appConfig.poolAddress
): Promise<MarketTick> {
  const pool = (poolAddress || "").trim();
  if (!pool) {
    throw new Error("GeckoTerminal: POOL_ADDRESS ausente");
  }
  return withRetry(
    async () => {
      const url = `${BASE}/networks/solana/pools/${pool}?include=base_token,quote_token`;
      const res = await fetchWithTimeout(url, {
        headers: { accept: "application/json" },
      });
      if (!res.ok) {
        throw new Error(`GeckoTerminal HTTP ${res.status}`);
      }
      const body = (await res.json()) as GtResponse;
      const attrs = body.data?.attributes;
      if (!attrs) {
        throw new Error("GeckoTerminal: resposta sem attributes");
      }
      const rel = body.data?.relationships;
      const baseMint = resolveMintFromIncluded(
        body.included,
        rel?.base_token?.data?.id
      );
      const quoteMint = resolveMintFromIncluded(
        body.included,
        rel?.quote_token?.data?.id
      );
      const priceUsd = pickGeckoPoolPriceUsd(attrs, {
        mint: appConfig.mint,
        baseMint,
        quoteMint,
      });
      const liquidityUsd = Number(attrs.reserve_in_usd ?? 0);
      const quoteReserveSol = Number(attrs.quote_token_reserve);
      return {
        ts: Date.now(),
        priceUsd,
        liquidityUsd: Number.isFinite(liquidityUsd) ? liquidityUsd : 0,
        liquidityKnown: Number.isFinite(liquidityUsd) && liquidityUsd > 0,
        quoteReserveSol: Number.isFinite(quoteReserveSol)
          ? quoteReserveSol
          : null,
        volumeH1Usd: null,
        pairAddress: attrs.address ?? pool,
        source: "geckoterminal",
      };
    },
    { label: "Gecko/pool", attempts: 2, baseMs: 400 }
  );
}

/** Backup por mint: /networks/solana/tokens/{mint} → price_usd. */
export async function fetchGeckoTokenTick(
  mint = appConfig.mint
): Promise<MarketTick> {
  return withRetry(
    async () => {
      const url = `${BASE}/networks/solana/tokens/${mint}`;
      const res = await fetchWithTimeout(url, {
        headers: { accept: "application/json" },
      });
      if (!res.ok) {
        throw new Error(`GeckoTerminal token HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        data?: { attributes?: GtAttrs };
      };
      const attrs = body.data?.attributes;
      if (!attrs) {
        throw new Error("GeckoTerminal token: sem attributes");
      }
      const priceUsd = parseUsd(attrs.price_usd);
      if (priceUsd == null) {
        throw new Error(
          `GeckoTerminal token: preço inválido (${attrs.price_usd})`
        );
      }
      const liquidityUsd = Number(
        attrs.total_reserve_in_usd ?? attrs.reserve_in_usd ?? 0
      );
      return {
        ts: Date.now(),
        priceUsd,
        liquidityUsd: Number.isFinite(liquidityUsd) ? liquidityUsd : 0,
        liquidityKnown: Number.isFinite(liquidityUsd) && liquidityUsd > 0,
        quoteReserveSol: null,
        volumeH1Usd: null,
        pairAddress: appConfig.poolAddress || null,
        source: "geckoterminal",
      };
    },
    { label: "Gecko/token", attempts: 2, baseMs: 350 }
  );
}
