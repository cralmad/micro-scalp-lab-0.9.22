import { appConfig, effectiveTokenDecimals } from "../config.js";
import type { MarketTick } from "../types.js";
import {
  fetchDexScreenerPairTick,
  fetchDexScreenerTick,
} from "./dexscreener.js";
import {
  fetchGeckoTerminalTick,
  fetchGeckoTokenTick,
} from "./geckoterminal.js";
import { fetchJupiterPriceTick } from "./jupiter-price.js";
import { fetchWithTimeout, fmtErr } from "./http-retry.js";
import { fetchJupiterQuote } from "./jupiter-quote.js";

/**
 * Preço via quote Jupiter buy (outAmount / notional) — fallback menos preciso
 * para liquidez (não traz liq USD; usa 0 e o kill-switch de liq fica cego).
 */
async function tickFromJupiterQuote(mint: string): Promise<MarketTick> {
  const q = await fetchJupiterQuote({
    side: "buy",
    mint,
    notionalUsd: appConfig.tradeUsd,
    solPriceUsd: appConfig.solPriceUsd,
  });
  if (!q.ok) {
    throw new Error(`Jupiter quote-price fail: ${q.error}`);
  }
  const out = Number(q.outAmount);
  if (!Number.isFinite(out) || out <= 0) {
    throw new Error("Jupiter quote-price: outAmount inválido");
  }
  // Decimals reais vêm da triagem RPC no boot (fallback env/6).
  const decimals = effectiveTokenDecimals();
  const tokens = out / 10 ** decimals;
  const priceUsd = appConfig.tradeUsd / tokens;
  return {
    ts: Date.now(),
    priceUsd,
    liquidityUsd: 0,
    // Quote não traz liquidez: desconhecida ≠ zero fresco. Compras bloqueadas.
    liquidityKnown: false,
    quoteReserveSol: null,
    volumeH1Usd: null,
    pairAddress: appConfig.poolAddress || null,
    source: "jupiter",
  };
}

type MidAttempt = { name: string; run: () => Promise<MarketTick> };

/**
 * Cascata free-only de mid USD.
 * Ordem prioriza Dex (pool do lab) → Gecko parse novo → Jupiter price v3 → quote.
 * Cada falha é logada; a 1ª OK vence.
 */
async function cascadeMid(
  attempts: MidAttempt[],
  label: string
): Promise<MarketTick> {
  const errors: string[] = [];
  for (const a of attempts) {
    try {
      const tick = await a.run();
      if (errors.length > 0) {
        console.warn(
          `[feed] ${label}: OK via ${a.name} após falhas=[${errors.join(" | ")}] px=${tick.priceUsd.toExponential(4)} liq=$${tick.liquidityUsd.toFixed(0)}`
        );
      } else {
        console.log(
          `[feed] mid OK src=${tick.source} via ${a.name} px=${tick.priceUsd.toExponential(4)} liq=$${tick.liquidityUsd.toFixed(0)}`
        );
      }
      return tick;
    } catch (err) {
      const msg = `${a.name}: ${fmtErr(err)}`;
      errors.push(msg);
      console.warn(`[feed] ${label}: ${msg}`);
    }
  }
  throw new Error(
    `[feed] ${label}: todas as fontes free falharam — ${errors.join(" → ")}`
  );
}

function defaultCascade(mint: string): MidAttempt[] {
  const attempts: MidAttempt[] = [
    { name: "dexscreener/tokens", run: () => fetchDexScreenerTick(mint) },
  ];
  if (appConfig.poolAddress?.trim()) {
    attempts.push({
      name: "dexscreener/pairs",
      run: () => fetchDexScreenerPairTick(appConfig.poolAddress),
    });
    attempts.push({
      name: "geckoterminal/pool",
      run: () => fetchGeckoTerminalTick(appConfig.poolAddress),
    });
  }
  attempts.push({
    name: "geckoterminal/token",
    run: () => fetchGeckoTokenTick(mint),
  });
  attempts.push({
    name: "jupiter/price-v3",
    run: () => fetchJupiterPriceTick(mint),
  });
  attempts.push({
    name: "jupiter/quote-buy",
    run: () => tickFromJupiterQuote(mint),
  });
  return attempts;
}

export async function fetchMarketTick(
  mint = appConfig.mint
): Promise<MarketTick> {
  const source = appConfig.priceSource;

  if (source === "geckoterminal") {
    return cascadeMid(
      [
        ...(appConfig.poolAddress?.trim()
          ? [
              {
                name: "geckoterminal/pool",
                run: () => fetchGeckoTerminalTick(appConfig.poolAddress),
              } satisfies MidAttempt,
            ]
          : []),
        {
          name: "geckoterminal/token",
          run: () => fetchGeckoTokenTick(mint),
        },
        {
          name: "dexscreener/tokens",
          run: () => fetchDexScreenerTick(mint),
        },
        ...(appConfig.poolAddress?.trim()
          ? [
              {
                name: "dexscreener/pairs",
                run: () => fetchDexScreenerPairTick(appConfig.poolAddress),
              } satisfies MidAttempt,
            ]
          : []),
        {
          name: "jupiter/price-v3",
          run: () => fetchJupiterPriceTick(mint),
        },
      ],
      "PRICE_SOURCE=geckoterminal"
    );
  }

  if (source === "jupiter") {
    return cascadeMid(
      [
        { name: "jupiter/price-v3", run: () => fetchJupiterPriceTick(mint) },
        { name: "jupiter/quote-buy", run: () => tickFromJupiterQuote(mint) },
        { name: "dexscreener/tokens", run: () => fetchDexScreenerTick(mint) },
        ...(appConfig.poolAddress?.trim()
          ? [
              {
                name: "geckoterminal/pool",
                run: () => fetchGeckoTerminalTick(appConfig.poolAddress),
              } satisfies MidAttempt,
            ]
          : []),
      ],
      "PRICE_SOURCE=jupiter"
    );
  }

  // default dexscreener (+ cascata free completa)
  return cascadeMid(defaultCascade(mint), "PRICE_SOURCE=dexscreener");
}

/** Health simples do RPC Helius (getHealth / getSlot). */
export async function checkHeliusRpc(): Promise<{
  ok: boolean;
  slot?: number;
  error?: string;
}> {
  const url = appConfig.heliusRpcUrl;
  if (!url || url.includes("COLE_SUA_KEY")) {
    return { ok: false, error: "HELIUS_RPC_URL ausente" };
  }
  try {
    const res = await fetchWithTimeout(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getSlot",
        params: [],
      }),
    });
    if (!res.ok) {
      return { ok: false, error: `RPC HTTP ${res.status}` };
    }
    const body = (await res.json()) as {
      result?: number;
      error?: { message?: string };
    };
    if (body.error) {
      return { ok: false, error: body.error.message ?? "RPC error" };
    }
    return { ok: true, slot: body.result };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}
