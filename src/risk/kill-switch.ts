import { appConfig } from "../config.js";
import type { KillReason, MarketTick } from "../types.js";

export interface LiqSample {
  ts: number;
  liquidityUsd: number;
}

export interface KillCheckInput {
  tick: MarketTick;
  sessionStartedAt: number;
  pnlUsd: number;
  lossesStreak: number;
  liqHistory: LiqSample[];
  lastRpcOkAt: number | null;
  jupiterFailStreak: number;
  /** Falhas terminais de execução live (buy/sell) seguidas. */
  liveExecFailStreak?: number;
  lastImpactPct: number | null;
  /**
   * Inventário aberto: rpc_stale → soft-pause (não kill).
   * Timeout efetivo = RPC_STALE_MS × RPC_STALE_HOLD_MULTIPLIER.
   */
  hasOpenInventory?: boolean;
}

export interface KillVerdict {
  kill: boolean;
  /**
   * rpc_stale com bag: pausa compras, tenta sell se gate ok, resume no RPC.
   * Nunca encerra sessão / flatten por stale enquanto holding.
   */
  softPause?: boolean;
  reason?: KillReason;
  detail?: string;
}

export function pushLiqSample(
  history: LiqSample[],
  tick: MarketTick,
  windowMs = appConfig.liqDropWindowMs
): void {
  history.push({ ts: tick.ts, liquidityUsd: tick.liquidityUsd });
  const cutoff = tick.ts - windowMs * 2;
  while (history.length && history[0]!.ts < cutoff) {
    history.shift();
  }
}

export function evaluateKillSwitch(input: KillCheckInput): KillVerdict {
  const now = Date.now();
  const { tick } = input;

  if (now - input.sessionStartedAt >= appConfig.sessionMaxMs) {
    return {
      kill: true,
      reason: "session_max",
      detail: `sessão ≥ ${appConfig.sessionMaxMs}ms`,
    };
  }

  const liqKnown = tick.liquidityKnown !== false && !tick.stale;
  if (liqKnown && tick.liquidityUsd > 0 && tick.liquidityUsd < appConfig.minLiqUsd) {
    return {
      kill: true,
      reason: "min_liq",
      detail: `liq $${tick.liquidityUsd.toFixed(0)} < min $${appConfig.minLiqUsd}`,
    };
  }

  if (
    liqKnown &&
    tick.quoteReserveSol !== null &&
    tick.quoteReserveSol < appConfig.minQuoteSol
  ) {
    return {
      kill: true,
      reason: "min_quote_sol",
      detail: `quote SOL ${tick.quoteReserveSol.toFixed(2)} < ${appConfig.minQuoteSol}`,
    };
  }

  // Queda de liquidez na janela
  const windowMs = appConfig.liqDropWindowMs;
  const oldest = [...input.liqHistory]
    .filter((s) => tick.ts - s.ts <= windowMs && s.liquidityUsd > 0)
    .sort((a, b) => a.ts - b.ts)[0];
  if (liqKnown && oldest && oldest.liquidityUsd > 0 && tick.liquidityUsd > 0) {
    const dropPct =
      ((oldest.liquidityUsd - tick.liquidityUsd) / oldest.liquidityUsd) * 100;
    if (dropPct >= appConfig.liqDropPct) {
      return {
        kill: true,
        reason: "liq_drop",
        detail: `liq −${dropPct.toFixed(1)}% em ~${windowMs}ms (de $${oldest.liquidityUsd.toFixed(0)} → $${tick.liquidityUsd.toFixed(0)})`,
      };
    }
  }

  if (input.pnlUsd <= -Math.abs(appConfig.maxDrawdownUsd)) {
    return {
      kill: true,
      reason: "max_drawdown",
      detail: `PnL sessão $${input.pnlUsd.toFixed(3)} ≤ −$${appConfig.maxDrawdownUsd}`,
    };
  }

  if (input.lossesStreak >= appConfig.maxLossesStreak) {
    return {
      kill: true,
      reason: "losses_streak",
      detail: `${input.lossesStreak} losses seguidos ≥ ${appConfig.maxLossesStreak}`,
    };
  }

  if (
    input.lastRpcOkAt !== null &&
    appConfig.heliusRpcUrl &&
    !appConfig.heliusRpcUrl.includes("COLE_SUA_KEY")
  ) {
    const holding = input.hasOpenInventory === true;
    const staleLimit = holding
      ? appConfig.rpcStaleMs * appConfig.rpcStaleHoldMultiplier
      : appConfig.rpcStaleMs;
    const staleFor = now - input.lastRpcOkAt;
    if (staleFor > staleLimit) {
      if (holding) {
        // Soft-pause: não kill / não flatten — bag fica viva; resume no RPC OK.
        return {
          kill: false,
          softPause: true,
          reason: "rpc_stale",
          detail:
            `RPC sem OK há ${staleFor}ms (limite holding ${staleLimit}ms=` +
            `${appConfig.rpcStaleMs}×${appConfig.rpcStaleHoldMultiplier})` +
            ` — soft-pause (compras off; tenta sell se gate; resume no RPC)`,
        };
      }
      return {
        kill: true,
        reason: "rpc_stale",
        detail: `RPC sem OK há ${staleFor}ms`,
      };
    }
  }

  if (input.jupiterFailStreak >= 5 && appConfig.useJupiterGate) {
    return {
      kill: true,
      reason: "jupiter_fail",
      detail: `${input.jupiterFailStreak} falhas Jupiter seguidas`,
    };
  }

  const liveFailStreak = input.liveExecFailStreak ?? 0;
  if (liveFailStreak >= appConfig.liveExecFailMax) {
    return {
      kill: true,
      reason: "live_exec_fail",
      detail: `${liveFailStreak} falhas terminais live ≥ LIVE_EXEC_FAIL_MAX=${appConfig.liveExecFailMax} (para sem flatten; evita drenar fee)`,
    };
  }

  if (
    input.lastImpactPct !== null &&
    input.lastImpactPct > appConfig.maxImpactPct &&
    input.hasOpenInventory !== true
  ) {
    return {
      kill: true,
      reason: "max_impact",
      detail: `impact ${input.lastImpactPct.toFixed(3)}% > max ${appConfig.maxImpactPct}%`,
    };
  }

  return { kill: false };
}
