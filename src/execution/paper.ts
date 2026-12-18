import { randomUUID } from "node:crypto";
import { appConfig } from "../config.js";
import type { PaperFill, Side } from "../types.js";

/**
 * Fill paper: mid ± slip modelo + fee venue (default 1,25%/lado).
 * Buy: paga mid * (1 + slip); fee sobre notional.
 * Sell: recebe mid * (1 − slip); fee sobre notional de saída.
 */
export function simulatePaperFill(opts: {
  side: Side;
  midUsd: number;
  notionalUsd: number;
  /** Tokens já em posição (obrigatório no sell). */
  tokens?: number;
  reason: string;
}): PaperFill {
  const feePct = appConfig.venueFeePct / 100;
  const slipPct = appConfig.modelSlipPct / 100;
  const mid = opts.midUsd;
  if (!(mid > 0)) {
    throw new Error("midUsd inválido para fill paper");
  }

  if (opts.side === "buy") {
    const fillUsd = mid * (1 + slipPct);
    const notional = opts.notionalUsd;
    const feeUsd = notional * feePct;
    const spend = notional; // fee aparte no ledger
    const tokens = spend / fillUsd;
    const solPx = appConfig.solPriceUsd > 0 ? appConfig.solPriceUsd : 150;
    const costSol = (notional + feeUsd) / solPx;
    return {
      id: randomUUID(),
      ts: Date.now(),
      side: "buy",
      midUsd: mid,
      fillUsd,
      notionalUsd: notional,
      feePct,
      feeUsd,
      slipPct,
      tokens,
      costSol,
      reason: opts.reason,
    };
  }

  const tokens = opts.tokens ?? 0;
  if (!(tokens > 0)) {
    throw new Error("sell paper exige tokens > 0");
  }
  const fillUsd = mid * (1 - slipPct);
  const notional = tokens * fillUsd;
  const feeUsd = notional * feePct;
  const solPx = appConfig.solPriceUsd > 0 ? appConfig.solPriceUsd : 150;
  const costSol = (notional - feeUsd) / solPx;
  return {
    id: randomUUID(),
    ts: Date.now(),
    side: "sell",
    midUsd: mid,
    fillUsd,
    notionalUsd: notional,
    feePct,
    feeUsd,
    slipPct,
    tokens,
    costSol,
    reason: opts.reason,
  };
}

/** PnL líquido de um round-trip paper (após fees dos dois lados). */
export function roundTripPnl(entry: PaperFill, exit: PaperFill): number {
  const proceeds = exit.notionalUsd - exit.feeUsd;
  const cost = entry.notionalUsd + entry.feeUsd;
  return proceeds - cost;
}
