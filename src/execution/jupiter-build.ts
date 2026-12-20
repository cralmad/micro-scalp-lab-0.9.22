/**
 * Jupiter Swap API v1 — quote + build de tx serializada.
 *
 * Preferimos /swap/v1/quote + /swap/v1/swap (Metis).
 * NÃO usamos Ultra /order (Swap API v2 "order"): tokens com <24h
 * costumam levar platform fee alta (~50 bps ou mais) no caminho Ultra.
 * Documentado também no guia e no README.
 *
 * Referência: https://lite-api.jup.ag/swap/v1/quote · /swap/v1/swap
 */

import { appConfig } from "../config.js";
import type { Side } from "../types.js";
import { fetchWithTimeout } from "../market/http-retry.js";
import {
  parseJupiterQuoteBody,
  validateJupiterUrl,
} from "../jupiter-quote-parse.js";

export interface JupiterQuoteFull {
  ok: boolean;
  error?: string;
  /** Corpo bruto do /quote — necessário para POST /swap. */
  quoteResponse?: Record<string, unknown>;
  inAmount: string;
  outAmount: string;
  /** Mínimo garantido (otherAmountThreshold); fallback = outAmount. */
  otherAmountThreshold: string;
  inputMint?: string;
  outputMint?: string;
  /** Percentual (2 = 2%), convertido da fração Jupiter. */
  priceImpactPct: number;
  /** slippageBps pedido neste quote (piso de lucro aperta o genérico). */
  slippageBps?: number;
  routeLabel: string;
  /** Pools da rota (ammKey/label/mints); liquidez é enriquecida pelo caller. */
  routePools: Array<{
    ammKey: string | null; label: string | null;
    inputMint: string | null; outputMint: string | null;
    percent: number | null;
  }>;
}

export interface JupiterBuiltSwap {
  ok: boolean;
  error?: string;
  /** Tx VersionedTransaction serializada em base64. */
  swapTransactionBase64?: string;
  lastValidBlockHeight?: number;
  prioritizationFeeLamports?: number;
  quote: JupiterQuoteFull;
}

function solLamportsForUsd(notionalUsd: number, solPriceUsd: number): bigint {
  const sol = notionalUsd / Math.max(solPriceUsd, 1e-9);
  const lamports = Math.floor(sol * 10 ** appConfig.solDecimals);
  return BigInt(Math.max(lamports, 1));
}

function routeLabelFrom(body: {
  routePlan?: Array<{ swapInfo?: { label?: string } }>;
}): string {
  return body.routePlan?.map((r) => r.swapInfo?.label ?? "?").join(">") ?? "";
}

function routePoolsFrom(body: Record<string, unknown>) {
  const plan = Array.isArray(body.routePlan) ? body.routePlan : [];
  return plan.map((r: any) => ({
    ammKey: r?.swapInfo?.ammKey ?? null,
    label: r?.swapInfo?.label ?? null,
    inputMint: r?.swapInfo?.inputMint ?? null,
    outputMint: r?.swapInfo?.outputMint ?? null,
    percent: Number.isFinite(Number(r?.percent)) ? Number(r.percent) : null,
  }));
}

/** GET /swap/v1/quote — retorna o JSON completo para alimentar /swap. */
export async function fetchJupiterQuoteFull(opts: {
  side: Side;
  mint: string;
  notionalUsd: number;
  solPriceUsd?: number;
  tokenAmountRaw?: bigint | string;
  /** Override do slippage genérico (venda com piso de lucro mínimo). */
  slippageBps?: number;
}): Promise<JupiterQuoteFull> {
  const solPrice = opts.solPriceUsd ?? 150;
  const slippageBps = opts.slippageBps != null && Number.isFinite(opts.slippageBps)
    ? Math.max(0, Math.min(10_000, Math.floor(opts.slippageBps)))
    : appConfig.maxSlippageBps;
  const params = new URLSearchParams();
  params.set("slippageBps", String(slippageBps));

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
    if (amt === undefined || amt === null || BigInt(amt) <= 0n) {
      return {
        ok: false,
        error: "tokenAmountRaw obrigatório no sell",
        inAmount: "0",
        outAmount: "0",
        otherAmountThreshold: "0",
        priceImpactPct: 0,
        routeLabel: "", routePools: [],
      };
    }
    params.set("amount", amt.toString());
  }

  const hostCheck = validateJupiterUrl(appConfig.jupiterQuoteUrl, "quote", {
    allowUntrustedHost: appConfig.allowUntrustedJupiterHost,
  });
  if (!hostCheck.ok) {
    return {
      ok: false,
      error: hostCheck.error,
      inAmount: "0",
      outAmount: "0",
      otherAmountThreshold: "0",
      priceImpactPct: 0,
      routeLabel: "", routePools: [],
    };
  }
  const expected = {
    inputMint: params.get("inputMint") ?? "",
    outputMint: params.get("outputMint") ?? "",
    amountRaw: params.get("amount") ?? "0",
  };
  const url = `${appConfig.jupiterQuoteUrl}?${params.toString()}`;
  try {
    const res = await fetchWithTimeout(url, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return {
        ok: false,
        error: `Jupiter quote HTTP ${res.status}: ${text.slice(0, 160)}`,
        inAmount: "0",
        outAmount: "0",
        otherAmountThreshold: "0",
        priceImpactPct: 0,
        routeLabel: "", routePools: [],
      };
    }
    const body = (await res.json()) as Record<string, unknown>;
    const parsed = parseJupiterQuoteBody(body, expected);
    if (!parsed.ok) {
      return {
        ok: false,
        error: parsed.error ?? "quote inválida",
        inAmount: "0",
        outAmount: "0",
        otherAmountThreshold: "0",
        priceImpactPct: 0,
        routeLabel: "", routePools: [],
      };
    }
    return {
      ok: true,
      quoteResponse: body,
      inAmount: parsed.inAmount,
      outAmount: parsed.outAmount,
      otherAmountThreshold: parsed.otherAmountThreshold,
      inputMint: parsed.inputMint,
      outputMint: parsed.outputMint,
      priceImpactPct: parsed.priceImpactPct,
      slippageBps,
      routeLabel: parsed.routeLabel,
      routePools: routePoolsFrom(body),
    };
  } catch (err) {
    return {
      ok: false,
      error: String(err),
      inAmount: "0",
      outAmount: "0",
      otherAmountThreshold: "0",
      priceImpactPct: 0,
      routeLabel: "", routePools: [],
    };
  }
}

/**
 * POST /swap/v1/swap — monta tx unsigned (base64).
 * Tip Jito opcional via prioritizationFeeLamports.jitoTipLamports (capped).
 */
export async function buildJupiterSwap(opts: {
  quote: JupiterQuoteFull;
  userPublicKey: string;
  /** Tip Jito em lamports (já capped pelo caller). 0 = sem tip. */
  jitoTipLamports?: number;
  /** Priority fee max (lamports) se tip Jito desligado. */
  priorityFeeMaxLamports?: number;
  /**
   * Nível Jupiter priorityLevelWithMaxLamports.
   * Retry após expire/ambíguo → "veryHigh" p/ landar mais rápido.
   */
  priorityLevel?: "medium" | "high" | "veryHigh";
}): Promise<JupiterBuiltSwap> {
  if (!opts.quote.ok || !opts.quote.quoteResponse) {
    return {
      ok: false,
      error: opts.quote.error ?? "quote inválida",
      quote: opts.quote,
    };
  }
  const swapHostCheck = validateJupiterUrl(appConfig.jupiterSwapUrl, "swap", {
    allowUntrustedHost: appConfig.allowUntrustedJupiterHost,
  });
  if (!swapHostCheck.ok) {
    return { ok: false, error: swapHostCheck.error, quote: opts.quote };
  }
  // Revalida o eco da quote que será enviada ao /swap (anti troca de mint/amount).
  const echo = parseJupiterQuoteBody(opts.quote.quoteResponse, {
    inputMint: opts.quote.inputMint ?? "",
    outputMint: opts.quote.outputMint ?? "",
    amountRaw: opts.quote.inAmount,
  });
  if (!echo.ok) {
    return {
      ok: false,
      error: `quote eco inválido antes do /swap: ${echo.error}`,
      quote: opts.quote,
    };
  }

  const body: Record<string, unknown> = {
    quoteResponse: opts.quote.quoteResponse,
    userPublicKey: opts.userPublicKey,
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
  };

  const tip = opts.jitoTipLamports ?? 0;
  if (tip > 0) {
    body.prioritizationFeeLamports = { jitoTipLamports: tip };
  } else if (opts.priorityFeeMaxLamports && opts.priorityFeeMaxLamports > 0) {
    const level = opts.priorityLevel ?? "high";
    body.prioritizationFeeLamports = {
      priorityLevelWithMaxLamports: {
        maxLamports: opts.priorityFeeMaxLamports,
        priorityLevel: level,
      },
    };
  }

  try {
    const res = await fetchWithTimeout(appConfig.jupiterSwapUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return {
        ok: false,
        error: `Jupiter swap HTTP ${res.status}: ${text.slice(0, 200)}`,
        quote: opts.quote,
      };
    }
    const swapBody = (await res.json()) as {
      swapTransaction?: string;
      lastValidBlockHeight?: number;
      prioritizationFeeLamports?: number;
      simulationError?: unknown;
      error?: string;
    };
    if (swapBody.error || !swapBody.swapTransaction) {
      const sim =
        swapBody.simulationError != null
          ? `simulationError: ${JSON.stringify(swapBody.simulationError).slice(0, 200)}`
          : null;
      // Mantém texto do simulationError parseável por extractCustomProgramErrorCode (0x1788 etc.).
      const err =
        swapBody.error ??
        sim ??
        "swapTransaction ausente";
      return {
        ok: false,
        error: err,
        quote: opts.quote,
      };
    }
    return {
      ok: true,
      swapTransactionBase64: swapBody.swapTransaction,
      lastValidBlockHeight: swapBody.lastValidBlockHeight,
      prioritizationFeeLamports: swapBody.prioritizationFeeLamports,
      quote: opts.quote,
    };
  } catch (err) {
    return {
      ok: false,
      error: String(err),
      quote: opts.quote,
    };
  }
}
