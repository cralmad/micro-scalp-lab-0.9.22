/**
 * Gate de breakeven antes de vender fatia (paper + live).
 *
 * Fluxo: Jupiter quote sell → SOL out estimado vs custo da fatia em SOL
 * (+ buffer de fee de rede) → só libera se lucro líquido ≥ MIN_PROFIT_*.
 *
 * Se SELL_N_RISE_PCT já bateu mas o quote não passa → HOLD (não vende no prejuízo).
 * Flatten de emergência (kill-switch / stop / FLATTEN_ON_EXIT / 2º Ctrl+C)
 * NÃO passa por este gate — pode vender com prejuízo.
 */

import { appConfig, effectiveTokenDecimals } from "../config.js";
import { fetchJupiterQuote } from "../market/jupiter-quote.js";
import type { InventorySlice } from "../types.js";

export interface BreakevenCheck {
  ok: boolean;
  /** Quote Jupiter ok e parseável. */
  quoteOk: boolean;
  solOut: number;
  costSol: number;
  feeBufferSol: number;
  netSol: number;
  netUsd: number;
  minProfitSol: number;
  minProfitUsd: number;
  routeLabel: string;
  priceImpactPct: number;
  /** Mensagem curta p/ log. */
  detail: string;
}

function tokenDecimals(): number {
  return effectiveTokenDecimals();
}

/** Converte tokens human → raw bigint string (paper sem tokensRaw). */
export function tokensToRaw(tokens: number): string {
  if (!(tokens > 0) || !Number.isFinite(tokens)) return "0";
  const scale = 10 ** tokenDecimals();
  // floor para não inventar tokens além do saldo.
  const raw = Math.floor(tokens * scale);
  return BigInt(Math.max(raw, 0)).toString();
}

/** Custo da fatia em SOL: preferir costSol gravado no buy; senão USD / SOL_PRICE. */
export function sliceCostSol(slice: InventorySlice): number {
  if (typeof slice.costSol === "number" && Number.isFinite(slice.costSol) && slice.costSol > 0) {
    return slice.costSol;
  }
  const usd = slice.costUsd > 0 ? slice.costUsd : slice.entry.notionalUsd + slice.entry.feeUsd;
  const px = appConfig.solPriceUsd;
  return px > 0 ? usd / px : 0;
}

/**
 * Quote Jupiter sell da fatia e compara com custo + margem mínima.
 * `USE_SELL_BREAKEVEN_GATE=false` → sempre ok (gate off).
 */
export async function checkSellBreakeven(
  slice: InventorySlice
): Promise<BreakevenCheck> {
  const minProfitSol = appConfig.minProfitSol;
  const minProfitUsd = appConfig.minProfitUsd;
  const feeBufferSol = appConfig.sellFeeBufferSol;
  const costSol = sliceCostSol(slice);

  if (!appConfig.useSellBreakevenGate) {
    return {
      ok: true,
      quoteOk: false,
      solOut: 0,
      costSol,
      feeBufferSol,
      netSol: 0,
      netUsd: 0,
      minProfitSol,
      minProfitUsd,
      routeLabel: "",
      priceImpactPct: 0,
      detail: "gate off (USE_SELL_BREAKEVEN_GATE=false)",
    };
  }

  const rawStr =
    slice.tokensRaw && slice.tokensRaw !== "0"
      ? slice.tokensRaw
      : tokensToRaw(slice.tokens);

  let tokenAmountRaw: bigint;
  try {
    tokenAmountRaw = BigInt(rawStr);
  } catch {
    tokenAmountRaw = 0n;
  }

  if (tokenAmountRaw <= 0n) {
    return {
      ok: false,
      quoteOk: false,
      solOut: 0,
      costSol,
      feeBufferSol,
      netSol: -costSol - feeBufferSol,
      netUsd: 0,
      minProfitSol,
      minProfitUsd,
      routeLabel: "",
      priceImpactPct: 0,
      detail: `HOLD breakeven L${slice.level}: sem tokensRaw/tokens p/ quote sell`,
    };
  }

  const q = await fetchJupiterQuote({
    side: "sell",
    mint: appConfig.mint,
    notionalUsd: 0,
    solPriceUsd: appConfig.solPriceUsd,
    tokenAmountRaw,
  });

  if (!q.ok) {
    return {
      ok: false,
      quoteOk: false,
      solOut: 0,
      costSol,
      feeBufferSol,
      netSol: -costSol - feeBufferSol,
      netUsd: 0,
      minProfitSol,
      minProfitUsd,
      routeLabel: "",
      priceImpactPct: 0,
      detail: `HOLD breakeven L${slice.level}: quote sell falhou (${q.error ?? "?"}) — sem vender no escuro`,
    };
  }

  // Gate pelo MÍNIMO garantido (otherAmountThreshold), não pelo esperado:
  // o slippage tolerado não pode consumir a margem e virar prejuízo.
  // Fallback (threshold ausente na Jupiter): parser já devolve outAmount.
  const guaranteedRaw =
    q.otherAmountThreshold && q.otherAmountThreshold !== "0"
      ? q.otherAmountThreshold
      : q.outAmount;
  const outLamports = Number(guaranteedRaw);
  const solOut =
    Number.isFinite(outLamports) && outLamports > 0
      ? outLamports / 10 ** appConfig.solDecimals
      : 0;

  if (!(solOut > 0)) {
    return {
      ok: false,
      quoteOk: false,
      solOut: 0,
      costSol,
      feeBufferSol,
      netSol: -costSol - feeBufferSol,
      netUsd: 0,
      minProfitSol,
      minProfitUsd,
      routeLabel: q.routeLabel,
      priceImpactPct: q.priceImpactPct,
      detail: `HOLD breakeven L${slice.level}: mínimo garantido inválido (${guaranteedRaw})`,
    };
  }

  const netSol = solOut - costSol - feeBufferSol;
  const netUsd = netSol * appConfig.solPriceUsd;

  const passSol = netSol >= minProfitSol;
  const passUsd = minProfitUsd <= 0 || netUsd >= minProfitUsd;
  const ok = passSol && passUsd;

  if (ok) {
    return {
      ok: true,
      quoteOk: true,
      solOut,
      costSol,
      feeBufferSol,
      netSol,
      netUsd,
      minProfitSol,
      minProfitUsd,
      routeLabel: q.routeLabel,
      priceImpactPct: q.priceImpactPct,
      detail:
        `breakeven OK L${slice.level}: out=${solOut.toFixed(6)} SOL − cost=${costSol.toFixed(6)} − buf=${feeBufferSol.toFixed(6)} → net=${netSol.toFixed(6)} SOL (≥ min ${minProfitSol}` +
        (minProfitUsd > 0 ? ` / $${minProfitUsd}` : "") +
        `)`,
    };
  }

  const failBits: string[] = [];
  if (!passSol) {
    failBits.push(
      `net ${netSol.toFixed(6)} SOL < MIN_PROFIT_SOL=${minProfitSol}`
    );
  }
  if (!passUsd) {
    failBits.push(
      `net $${netUsd.toFixed(4)} < MIN_PROFIT_USD=${minProfitUsd}`
    );
  }

  return {
    ok: false,
    quoteOk: true,
    solOut,
    costSol,
    feeBufferSol,
    netSol,
    netUsd,
    minProfitSol,
    minProfitUsd,
    routeLabel: q.routeLabel,
    priceImpactPct: q.priceImpactPct,
    detail:
      `HOLD breakeven L${slice.level}: SELL_${slice.level} atingiu % mas quote não cobre custo+margem — ` +
      `out=${solOut.toFixed(6)} SOL cost=${costSol.toFixed(6)} buf=${feeBufferSol.toFixed(6)} ` +
      `net=${netSol.toFixed(6)} SOL ($${netUsd.toFixed(4)}); ${failBits.join("; ")}. Mantém fatia.`,
  };
}
