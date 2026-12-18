import type { SessionMetrics, TradeRecord } from "../types.js";

export function createMetrics(
  sessionId: string,
  mint: string
): SessionMetrics {
  return {
    sessionId,
    startedAt: new Date().toISOString(),
    mint,
    trades: 0,
    wins: 0,
    losses: 0,
    pnlUsd: 0,
    feesUsd: 0,
    kills: 0,
  };
}

export function applyTrade(metrics: SessionMetrics, trade: TradeRecord): void {
  metrics.trades += 1;
  metrics.pnlUsd += trade.pnlUsd;
  metrics.feesUsd += trade.feeEntryUsd + trade.feeExitUsd;
  if (trade.pnlUsd >= 0) metrics.wins += 1;
  else metrics.losses += 1;
}

export function summarize(metrics: SessionMetrics): string {
  const wr =
    metrics.trades > 0
      ? ((metrics.wins / metrics.trades) * 100).toFixed(0)
      : "n/a";
  return `trades=${metrics.trades} W/L=${metrics.wins}/${metrics.losses} wr=${wr}% PnL=$${metrics.pnlUsd.toFixed(4)} fees=$${metrics.feesUsd.toFixed(4)} kills=${metrics.kills}`;
}
