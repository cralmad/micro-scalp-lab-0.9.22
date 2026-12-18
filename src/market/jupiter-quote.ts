import { appConfig } from "../config.js";
import type { JupiterQuoteSnapshot, Side } from "../types.js";
import {
  fetchWithTimeout,
  fmtErr,
  isRetryableHttpError,
  withRetry,
} from "./http-retry.js";
import {
  parseJupiterQuoteBody,
  validateJupiterUrl,
} from "../jupiter-quote-parse.js";

/** ~USD notional → lamports SOL (approx via priceUsd SOL se passado; senão assume $150). */
function solLamportsForUsd(notionalUsd: number, solPriceUsd: number): bigint {
  const sol = notionalUsd / Math.max(solPriceUsd, 1e-9);
  const lamports = Math.floor(sol * 10 ** appConfig.solDecimals);
  return BigInt(Math.max(lamports, 1));
}

function failQuote(
  side: Side,
  error: string
): JupiterQuoteSnapshot {
  return {
    ts: Date.now(),
    side,
    inAmount: "0",
    outAmount: "0",
    otherAmountThreshold: "0",
    priceImpactPct: 0,
    routeLabel: "",
    ok: false,
    error,
  };
}

/**
 * Quote Jupiter com retry/backoff em rede (`fetch failed`) e HTTP 429/5xx.
 * Erros de negócio (4xx / body.error / amount) falham na hora — sem soft-stop silencioso.
 */
export async function fetchJupiterQuote(opts: {
  side: Side;
  mint: string;
  notionalUsd: number;
  solPriceUsd?: number;
  tokenAmountRaw?: bigint;
  /** Override tentativas (default config / 3). */
  retries?: number;
}): Promise<JupiterQuoteSnapshot> {
  const solPrice =
    opts.solPriceUsd != null && opts.solPriceUsd > 0
      ? opts.solPriceUsd
      : appConfig.solPriceUsd > 0
        ? appConfig.solPriceUsd
        : 150;
  const params = new URLSearchParams();
  params.set("slippageBps", String(appConfig.maxSlippageBps));

  if (opts.side === "buy") {
    params.set("inputMint", appConfig.solMint);
    params.set("outputMint", opts.mint);
    params.set(
      "amount",
      solLamportsForUsd(opts.notionalUsd, solPrice).toString()
    );
  } else {
    params.set("inputMint", opts.mint);
    params.set("outputMint", appConfig.solMint);
    const amt = opts.tokenAmountRaw;
    if (!amt || amt <= 0n) {
      return failQuote(opts.side, "tokenAmountRaw obrigatório no sell");
    }
    params.set("amount", amt.toString());
  }

  const hostCheck = validateJupiterUrl(appConfig.jupiterQuoteUrl, "quote", {
    allowUntrustedHost: appConfig.allowUntrustedJupiterHost,
  });
  if (!hostCheck.ok) return failQuote(opts.side, hostCheck.error);
  const expected = {
    inputMint: params.get("inputMint") ?? "",
    outputMint: params.get("outputMint") ?? "",
    amountRaw: params.get("amount") ?? "0",
  };
  const url = `${appConfig.jupiterQuoteUrl}?${params.toString()}`;
  const attempts = Math.max(
    1,
    opts.retries ?? appConfig.jupiterQuoteRetries
  );
  const baseMs = appConfig.jupiterQuoteRetryBaseMs;

  try {
    return await withRetry(
      async () => {
        let res: Response;
        try {
          res = await fetchWithTimeout(url, { headers: { accept: "application/json" } });
        } catch (err) {
          // Rede → throw p/ withRetry
          throw err instanceof Error ? err : new Error(String(err));
        }
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          const msg = `Jupiter HTTP ${res.status}: ${text.slice(0, 160)}`;
          if (res.status === 429 || res.status >= 500) {
            throw new Error(msg);
          }
          return failQuote(opts.side, msg);
        }
        const body: unknown = await res.json();
        const parsed = parseJupiterQuoteBody(body, expected);
        if (!parsed.ok) {
          return failQuote(opts.side, parsed.error ?? "quote inválida");
        }
        return {
          ts: Date.now(),
          side: opts.side,
          inAmount: parsed.inAmount,
          outAmount: parsed.outAmount,
          otherAmountThreshold: parsed.otherAmountThreshold,
          inputMint: parsed.inputMint,
          outputMint: parsed.outputMint,
          // Percentual (fração Jupiter × 100) — gate MAX_IMPACT_PCT.
          priceImpactPct: parsed.priceImpactPct,
          routeLabel: parsed.routeLabel,
          ok: true,
        };
      },
      {
        attempts,
        baseMs,
        label: `jupiter-quote-${opts.side}`,
      }
    );
  } catch (err) {
    const msg = fmtErr(err);
    // Esgotou retries de rede/5xx
    if (isRetryableHttpError(err)) {
      return failQuote(opts.side, msg);
    }
    return failQuote(opts.side, msg);
  }
}

/** True se a falha de quote é transitória (rede/RPC) — vale re-tentar sell. */
export function isTransientQuoteError(error: string | undefined | null): boolean {
  if (!error) return false;
  return isRetryableHttpError(error);
}
