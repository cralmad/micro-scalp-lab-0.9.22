/**
 * Grade DCA por fatias (paper + live):
 * 1) Start: compra imediata do lote inicial (não espera dump).
 * 2) Recompras: queda % desde o **fill** da ÚLTIMA compra (buyPriceUsd = fillUsd).
 * 3) Venda LIFO: mid sobe X% desde o fill daquela fatia.
 * 4) Após flat: REENTRY_DROP_PCT desde fill da última venda → nova L1.
 * 5) Anti-cascata: REBUY_COOLDOWN_MS + MAX_REBUYS_PER_DUMP.
 */

import { appConfig, sellRisePctForLevel } from "../config.js";
import {
  lastSlice,
  nextBuyLevel,
  sliceCount,
} from "../risk/inventory.js";
import type { Inventory, MarketTick } from "../types.js";

export type GridAction =
  | "buy_initial"
  | "reentry"
  | "rebuy"
  | "sell_slice"
  | "flatten_all"
  | "hold";

export interface GridDecision {
  action: GridAction;
  reason: string;
  level?: number;
  notionalUsd?: number;
  rebuyIndex?: number;
}

/** Estado de sessão para anti-cascata / reentrada. */
export interface GridEvalState {
  /** Fill USD da última venda que zerou o inventário. */
  lastExitUsd?: number;
  nowMs?: number;
  /** Timestamp da última compra (qualquer nível). */
  lastBuyAtMs?: number;
  /** Rebuys desde o último sell (ou recovery). */
  rebuysSinceLastSell?: number;
}

/**
 * Avalia a grade no tick atual.
 * Âncora de rebuy/sell = `top.buyPriceUsd` (= fillUsd da compra, nunca mid).
 */
export function evaluateGrid(
  tick: MarketTick,
  inv: Inventory,
  initialDone: boolean,
  oldestHeldMs: number,
  state: GridEvalState | number = {}
): GridDecision {
  // Compat: 5º arg numérico legado = lastExitUsd
  const ctx: GridEvalState =
    typeof state === "number" ? { lastExitUsd: state } : state;
  const lastExitUsd = ctx.lastExitUsd ?? 0;
  const nowMs = ctx.nowMs ?? Date.now();
  const lastBuyAtMs = ctx.lastBuyAtMs ?? 0;
  const rebuysSinceLastSell = ctx.rebuysSinceLastSell ?? 0;

  const price = tick.priceUsd;
  if (!(price > 0)) {
    return { action: "hold", reason: "preço inválido" };
  }

  // 1) Compra imediata do lote inicial
  if (!initialDone && sliceCount(inv) === 0) {
    return {
      action: "buy_initial",
      reason: `start: compra imediata INITIAL_BUY_USD=$${appConfig.initialBuyUsd}`,
      level: 1,
      notionalUsd: appConfig.initialBuyUsd,
    };
  }

  const top = lastSlice(inv);

  // Flat após ciclo: reentrada só com queda desde lastExitUsd (fill da venda)
  if (!top) {
    if (lastExitUsd > 0) {
      const dropPct = ((lastExitUsd - price) / lastExitUsd) * 100;
      const need = appConfig.reentryDropPct;
      const trigger = reentryTriggerPrice(lastExitUsd, need);
      if (price <= trigger) {
        return {
          action: "reentry",
          reason: `reentrada: −${dropPct.toFixed(2)}% desde última venda (fill=${lastExitUsd.toExponential(4)}) ≥ REENTRY_DROP_PCT=${need}% → nova L1 $${appConfig.initialBuyUsd}`,
          level: 1,
          notionalUsd: appConfig.initialBuyUsd,
        };
      }
      return {
        action: "hold",
        reason: `flat: aguardando reentrada −${dropPct.toFixed(2)}%/${need}% desde exit=${lastExitUsd.toExponential(4)} (alvo≤${trigger.toExponential(4)})`,
      };
    }
    return { action: "hold", reason: "sem fatias (aguardando)" };
  }

  // Stop global opcional: queda desde o fill da ÚLTIMA fatia
  const stopTh = appConfig.stopLossPct;
  if (stopTh > 0) {
    const dropFromLast =
      ((top.buyPriceUsd - price) / top.buyPriceUsd) * 100;
    if (dropFromLast >= stopTh) {
      return {
        action: "flatten_all",
        reason: `stop global −${dropFromLast.toFixed(2)}% desde última fatia L${top.level} ≥ ${stopTh}%`,
      };
    }
  }

  if (appConfig.maxHoldMs > 0 && oldestHeldMs >= appConfig.maxHoldMs) {
    return {
      action: "flatten_all",
      reason: `max hold ${oldestHeldMs}ms ≥ ${appConfig.maxHoldMs}ms (fatia mais antiga)`,
    };
  }

  // 3) Venda LIFO — rise desde fill (buyPriceUsd), comparado ao mid atual
  const risePct =
    ((price - top.buyPriceUsd) / top.buyPriceUsd) * 100;
  const needRise = top.sellRisePct || sellRisePctForLevel(top.level);
  if (risePct >= needRise) {
    return {
      action: "sell_slice",
      reason: `LIFO L${top.level}: +${risePct.toFixed(2)}% ≥ SELL_${top.level}=${needRise}% (fill=${top.buyPriceUsd.toExponential(4)})`,
      level: top.level,
    };
  }

  // 2) Recompra — queda desde o **fill** da última compra
  const nextLevel = nextBuyLevel(inv);
  const rebuyIndex = nextLevel - 2;
  if (rebuyIndex >= 0 && rebuyIndex < appConfig.rebuyLadder.length) {
    const lvl = appConfig.rebuyLadder[rebuyIndex]!;
    const lastFill = top.buyPriceUsd; // fillUsd da última compra
    const trigger = rebuyTriggerPrice(lastFill, lvl.dropPct);
    const dropPct = ((lastFill - price) / lastFill) * 100;

    if (price > trigger) {
      return {
        action: "hold",
        reason: `hold ${sliceCount(inv)} fatia(s); topo L${top.level} rise=${risePct.toFixed(2)}%/${needRise}% | próximo REBUY_${lvl.n} drop=${dropPct.toFixed(2)}%/${lvl.dropPct}% (fill=${lastFill.toExponential(4)})`,
      };
    }

    // Anti-cascata: cooldown entre compras
    const cd = appConfig.rebuyCooldownMs;
    if (cd > 0 && lastBuyAtMs > 0 && nowMs - lastBuyAtMs < cd) {
      const left = cd - (nowMs - lastBuyAtMs);
      return {
        action: "hold",
        reason: `rebuy cooldown ${left}ms restantes (REBUY_COOLDOWN_MS=${cd}) — evita cascata no dump`,
      };
    }

    // Anti-cascata: máx. rebuys por dump
    const maxR = appConfig.maxRebuysPerDump;
    if (maxR > 0 && rebuysSinceLastSell >= maxR) {
      return {
        action: "hold",
        reason: `MAX_REBUYS_PER_DUMP=${maxR} atingido (${rebuysSinceLastSell}) — aguarda sell ou recovery +${appConfig.dumpRecoveryPct}% desde fill`,
      };
    }

    return {
      action: "rebuy",
      reason: `REBUY_${lvl.n}: −${dropPct.toFixed(2)}% desde fill ($${lastFill.toExponential(4)}) ≥ ${lvl.dropPct}% → alvo≤${trigger.toExponential(4)} / $${lvl.usd}`,
      level: nextLevel,
      notionalUsd: lvl.usd,
      rebuyIndex,
    };
  }

  return {
    action: "hold",
    reason: `hold ${sliceCount(inv)} fatia(s); topo L${top.level} rise=${risePct.toFixed(2)}%/${needRise}% | ladder rebuy esgotada`,
  };
}

/** Preço-alvo de recompra a partir do **fill** da última compra. */
export function rebuyTriggerPrice(
  lastBuyFillUsd: number,
  dropPct: number
): number {
  return lastBuyFillUsd * (1 - dropPct / 100);
}

export function reentryTriggerPrice(
  lastExitUsd: number,
  dropPct: number
): number {
  return lastExitUsd * (1 - dropPct / 100);
}

export function sellTriggerPrice(
  buyPriceUsd: number,
  risePct: number
): number {
  return buyPriceUsd * (1 + risePct / 100);
}
