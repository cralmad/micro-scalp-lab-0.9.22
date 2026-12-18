/**
 * Modo Automático (v0.9.7) — P&L por custo da operação (não saldo de carteira).
 *
 * - 1ª compra: AUTO_BUY_SOL_MIN; âncora de preço = fill dessa compra.
 * - Rebuys: só se fill estimado caiu ≥ alvo % sorteado em [DROP_MIN, DROP_MAX]
 *   vs fill da ÚLTIMA compra (fill→fill; NÃO mid≠fill); lote SOL em [BUY_MIN, BUY_MAX].
 * - Cada compra atualiza a referência de preço e sorteia o próximo alvo/%.
 * - Pós-saída (lucro ou miss): NÃO recompra no topo — aguarda queda ≥ alvo
 *   sorteado no mesmo range vs fill/mid da saída (lastExitUsd).
 * - Saldo ATA pré-existente / compra manual: entra no inventário+custoOp; sell-all
 *   usa custo cheio. Start com saldo>0: sem L1; sell-only até allowRebuys.
 * - v0.9.19: se custo seed/manual INCERTO (externalCostBlocksSell), HOLD sell
 *   até SEED_COST_SOL / SEED_ACCEPT_ESTIMATE — nunca lucro falso.
 * - Custo acumulado = Σ SOL efetivo das buys (pós-clamp / fill real) + rent ATA
 *   da 1ª perna (se a buy criou a conta); sem double-count no rebuy.
 * - Vende tudo só se quoteSellAll cobre custo + SELL_FEE_BUFFER_SOL + margem
 *   (MIN_PROFIT_SOL / MIN_PROFIT_USD / piso Auto % do custo) — lucro mín. p/
 *   venda do total; não basta quote > custo nem só o piso 1% se MIN_PROFIT>0.
 * - Execução sell-all live: **uma** venda do inventário total (quote fresco do
 *   saldo on-chain) + revalidação do gate imediatamente antes do send **e
 *   antes de cada retry** (quote+/swap fresco; se margem falhar → abort sem re-send).
 *   Flat: fecha ATA vazia (follow-up; Token-2022 ok); Pump user account skipped.
 * - Para de comprar se custo ≥ AUTO_MAX_SOL (teto da operação).
 */

import { appConfig } from "../config.js";
import { lastSlice, sliceCount, totalTokens } from "../risk/inventory.js";
import type { Inventory, MarketTick } from "../types.js";

export type AutoAction =
  | "buy_initial"
  | "rebuy"
  | "sell_all"
  | "hold";

export interface AutoDecision {
  action: AutoAction;
  reason: string;
  /** SOL a gastar na compra (antes de converter p/ USD). */
  notionalSol?: number;
  dropPct?: number;
  dropTargetPct?: number;
}

export interface AutoEvalState {
  /** Σ custo SOL das compras desta operação (pagamentos + fees). */
  operationCostSol: number;
  /** Saldo SOL livre atual (só p/ caber a compra; NÃO é âncora de lucro). */
  solBalance: number;
  /** Quote sell-all → SOL líquido estimado (após fees de venda). */
  quoteSellAllSol: number;
  /** Quote sell-all ok? */
  quoteOk: boolean;
  nowMs?: number;
  lastBuyAtMs?: number;
  /** Já fez a 1ª compra deste ciclo. */
  initialBuyDone: boolean;
  /**
   * Fill/mid USD da última saída flat (âncora de reentrada).
   * >0 → não compra L1 até drop ≥ alvo no range AUTO_DROP vs essa ref.
   */
  lastExitUsd?: number;
  /**
   * Alvo de queda % sorteado após a última compra (ou pós-saída p/ reentrada).
   * Se ausente/≤0 com posição aberta, usa AUTO_DROP_PCT_MIN.
   */
  nextDropTargetPct?: number | null;
  /**
   * Lote SOL sorteado para o próximo rebuy.
   * Se ausente, usa AUTO_BUY_SOL_MIN.
   */
  nextBuySol?: number | null;
  /**
   * Fill USD estimado agora (Jupiter buy quote / paper fill).
   * Rebuy drop = (lastFill − probeFill) / lastFill — NÃO mid do tick.
   * Se ausente/≤0, fallback mid (paper/smokes).
   */
  probeFillUsd?: number | null;
  /**
   * false = sell-only (start com saldo ATA / até “Permitir recompras”).
   * Bloqueia rebuy; sell_all e hold seguem. Default true.
   */
  allowRebuys?: boolean;
  /**
   * true = custo de seed/manual não confiável → NÃO sell_all por lucro.
   * HOLD até SEED_COST_SOL ou SEED_ACCEPT_ESTIMATE (0.9.19).
   */
  externalCostBlocksSell?: boolean;
}

/** Interpolação linear. t em [0,1]. Mantida p/ compat / testes. */
export function lerp(a: number, b: number, t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return a + (b - a) * x;
}

/** Uniforme em [min,max] (inclusive nas pontas via rng∈[0,1]). */
export function pickInRange(
  min: number,
  max: number,
  rng: () => number = Math.random
): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  if (!(hi > lo)) return lo;
  const u = rng();
  const t = Number.isFinite(u) ? Math.min(1, Math.max(0, u)) : 0;
  return lo + (hi - lo) * t;
}

/**
 * @deprecated Preferir pickInRange + alvo de queda fixo por compra.
 * Mantido: drop &lt; min → null; ∈[min,max] → lerp SOL; &gt;max → maxSol.
 */
export function autoBuySolForDrop(
  dropPct: number,
  minDrop: number,
  maxDrop: number,
  minSol: number,
  maxSol: number
): number | null {
  if (!(dropPct >= minDrop)) return null;
  const lo = Math.min(minSol, maxSol);
  const hi = Math.max(minSol, maxSol);
  if (!(maxDrop > minDrop)) {
    return hi;
  }
  const t = (dropPct - minDrop) / (maxDrop - minDrop);
  const sol = lerp(lo, hi, t);
  return Math.min(hi, Math.max(lo, sol));
}

/** Valida ranges Auto (min≤max). Retorna lista de erros (vazia = ok). */
export function validateAutoRanges(opts: {
  buySolMin: number;
  buySolMax: number;
  dropPctMin: number;
  dropPctMax: number;
  maxSolOp?: number;
}): string[] {
  const errs: string[] = [];
  if (!(opts.buySolMin > 0)) errs.push("AUTO_BUY_SOL_MIN deve ser > 0");
  if (!(opts.buySolMax > 0)) errs.push("AUTO_BUY_SOL_MAX deve ser > 0");
  if (opts.buySolMax < opts.buySolMin) {
    errs.push("AUTO_BUY_SOL_MAX deve ser ≥ AUTO_BUY_SOL_MIN");
  }
  if (!(opts.dropPctMin > 0)) errs.push("AUTO_DROP_PCT_MIN deve ser > 0");
  if (!(opts.dropPctMax > 0)) errs.push("AUTO_DROP_PCT_MAX deve ser > 0");
  if (opts.dropPctMax < opts.dropPctMin) {
    errs.push("AUTO_DROP_PCT_MAX deve ser ≥ AUTO_DROP_PCT_MIN");
  }
  if (opts.maxSolOp != null) {
    if (!(opts.maxSolOp > 0)) {
      errs.push("AUTO_MAX_SOL deve ser > 0");
    } else if (opts.maxSolOp < opts.buySolMin) {
      errs.push("AUTO_MAX_SOL deve ser ≥ AUTO_BUY_SOL_MIN");
    }
  }
  return errs;
}

/**
 * Piso Auto quando MIN_PROFIT_SOL=0: exige net ≥ max(feeBuffer, 1% do custo).
 * Evita “LUCRO OP OK” com quote só milésimos acima do custo (fees/slip comem o PnL).
 */
export const AUTO_MIN_NET_PCT_OF_COST = 0.01;

export type OperationProfitReason =
  | "ok"
  | "invalid"
  | "below_cost"
  | "thin_margin"
  | "below_usd";

export interface OperationProfitGate {
  ok: boolean;
  reason: OperationProfitReason;
  quoteSol: number;
  costSol: number;
  feeBufferSol: number;
  netSol: number;
  requiredMinSol: number;
  netUsd: number;
  minProfitUsd: number;
  /** Mensagem curta p/ log (hold vs sell). */
  detail: string;
}

export interface OperationProfitOpts {
  feeBufferSol?: number;
  minProfitSol?: number;
  minProfitUsd?: number;
  solPriceUsd?: number;
  /** Override do piso % do custo quando MIN_PROFIT_SOL=0. */
  minNetPctOfCost?: number;
}

/** Margem líquida mínima em SOL (após custo + fee buffer). */
export function effectiveMinProfitSol(
  operationCostSol: number,
  opts?: OperationProfitOpts
): number {
  const minProfitSol =
    opts?.minProfitSol ?? appConfig.minProfitSol;
  const feeBufferSol =
    opts?.feeBufferSol ?? appConfig.sellFeeBufferSol;
  const pct =
    opts?.minNetPctOfCost ?? AUTO_MIN_NET_PCT_OF_COST;
  if (minProfitSol > 0) return minProfitSol;
  const cost = Math.max(0, operationCostSol);
  return Math.max(Math.max(0, feeBufferSol), cost * Math.max(0, pct));
}

/**
 * Gate de lucro da operação (alinhado ao breakeven da grade):
 * net = quote − custo − SELL_FEE_BUFFER_SOL ≥ margem mínima.
 * Não usa saldo de carteira. Com MIN_PROFIT_SOL=0 aplica piso Auto.
 */
export function operationProfitGate(
  quoteSellAllSol: number,
  operationCostSol: number,
  opts?: OperationProfitOpts
): OperationProfitGate {
  const feeBufferSol = Math.max(
    0,
    opts?.feeBufferSol ?? appConfig.sellFeeBufferSol
  );
  const minProfitUsd = Math.max(
    0,
    opts?.minProfitUsd ?? appConfig.minProfitUsd
  );
  const solPriceUsd =
    opts?.solPriceUsd != null && opts.solPriceUsd > 0
      ? opts.solPriceUsd
      : appConfig.solPriceUsd;
  const requiredMinSol = effectiveMinProfitSol(operationCostSol, {
    ...opts,
    feeBufferSol,
  });
  const quoteSol = quoteSellAllSol;
  const costSol = operationCostSol;
  const netSol = quoteSol - costSol - feeBufferSol;
  const netUsd = netSol * solPriceUsd;

  const base = {
    quoteSol,
    costSol,
    feeBufferSol,
    netSol,
    requiredMinSol,
    netUsd,
    minProfitUsd,
  };

  if (!(costSol > 0) || !(quoteSol > 0)) {
    return {
      ...base,
      ok: false,
      reason: "invalid",
      detail: "gate inválido: quote/custo ≤ 0",
    };
  }

  // Abaixo do custo+buffer (sem margem positiva)
  if (!(netSol > 0) || quoteSol <= costSol) {
    return {
      ...base,
      ok: false,
      reason: "below_cost",
      detail:
        `sem lucro: quote ${quoteSol.toFixed(6)} ≤ custo ${costSol.toFixed(6)}` +
        ` + buf ${feeBufferSol.toFixed(6)} (net ${netSol.toFixed(6)} SOL)`,
    };
  }

  if (netSol < requiredMinSol) {
    return {
      ...base,
      ok: false,
      reason: "thin_margin",
      detail:
        `margem insuficiente: quote ${quoteSol.toFixed(6)} − custo ${costSol.toFixed(6)}` +
        ` − buf ${feeBufferSol.toFixed(6)} = net ${netSol.toFixed(6)}` +
        ` < mín ${requiredMinSol.toFixed(6)} SOL` +
        (appConfig.minProfitSol > 0
          ? ` (MIN_PROFIT_SOL)`
          : ` (piso Auto ${((opts?.minNetPctOfCost ?? AUTO_MIN_NET_PCT_OF_COST) * 100).toFixed(0)}% custo / feeBuf)`),
    };
  }

  if (minProfitUsd > 0 && netUsd < minProfitUsd) {
    return {
      ...base,
      ok: false,
      reason: "below_usd",
      detail:
        `margem insuficiente USD: net $${netUsd.toFixed(4)} < MIN_PROFIT_USD=${minProfitUsd}`,
    };
  }

  return {
    ...base,
    ok: true,
    reason: "ok",
    detail:
      `lucro op OK: quote ${quoteSol.toFixed(6)} − custo ${costSol.toFixed(6)}` +
      ` − buf ${feeBufferSol.toFixed(6)} = net ${netSol.toFixed(6)} SOL` +
      ` (≥ ${requiredMinSol.toFixed(6)}) → vende tudo`,
  };
}

/**
 * Lucro em SOL da operação com margem mínima (fee buffer + MIN_PROFIT_* / piso Auto).
 * Não usa saldo de carteira.
 */
export function operationWouldProfit(
  quoteSellAllSol: number,
  operationCostSol: number,
  opts?: OperationProfitOpts
): boolean {
  return operationProfitGate(quoteSellAllSol, operationCostSol, opts).ok;
}

/**
 * Gate de margem no retry/send do sell Auto (quote fresco do /swap, não o do tick).
 * Se o quote atual não cobre custo+margem → abortar sem re-send (SICLA: attempt 3
 * landou com solOut &lt; custo após ~35s com quote pré-send ainda ok).
 */
export function autoSellRetryMarginGate(
  freshQuoteSol: number,
  operationCostSol: number,
  attempt: number,
  opts?: OperationProfitOpts
): { ok: boolean; detail: string } {
  const gate = operationProfitGate(freshQuoteSol, operationCostSol, opts);
  if (gate.ok) {
    return {
      ok: true,
      detail: `retry gate OK attempt=${attempt}: ${gate.detail}`,
    };
  }
  return {
    ok: false,
    detail:
      `ABORT retry sell attempt=${attempt}: quote fresco ${freshQuoteSol.toFixed(6)}` +
      ` não cobre custo ${operationCostSol.toFixed(6)}+margem — ${gate.detail}`,
  };
}

/**
 * Quantas fatias vender antes de reavaliar se a sequência ainda cobre custo+margem.
 * Sell-all preferencial é atômico (1 tx); este N só vale no fallback por fatias.
 */
export const AUTO_SELL_ABORT_AFTER_SLICES = 2;

export interface PartialSellAllAbortOpts extends OperationProfitOpts {
  /** Fatias já vendidas nesta sequência sell-all. */
  slicesSold: number;
  /** SOL líquido já recebido nos fills (não quote antigo). */
  solAccumulated: number;
  /** Custo da operação no início do sell-all (âncora de lucro). */
  operationCostAtStart: number;
  /**
   * Quote **fresco** do inventário restante (nunca reutilizar quoteSellAll
   * da decisão inicial — mid≠fill / impact / stale).
   */
  remainingQuoteSol: number;
  /** Após quantas fatias abortar se projeção falhar. Default = 2. */
  abortAfterSlices?: number;
}

export interface PartialSellAllAbortResult {
  abort: boolean;
  reason: string;
  projectedSol: number;
  gate: OperationProfitGate;
}

/**
 * Fallback multi-fatia: após N sells, se SOL acumulado + quote fresco do resto
 * não cobre custo+margem da op → abortar (evitar fee drain / LUCRO FALHOU).
 * Com slicesSold &lt; N, nunca aborta por esta regra.
 */
export function shouldAbortPartialSellAll(
  opts: PartialSellAllAbortOpts
): PartialSellAllAbortResult {
  const n = Math.max(
    1,
    opts.abortAfterSlices ?? AUTO_SELL_ABORT_AFTER_SLICES
  );
  const projectedSol =
    Math.max(0, opts.solAccumulated) + Math.max(0, opts.remainingQuoteSol);
  const gate = operationProfitGate(
    projectedSol,
    opts.operationCostAtStart,
    opts
  );
  if (opts.slicesSold < n) {
    return {
      abort: false,
      reason: `ainda ${opts.slicesSold}/${n} fatias — segue (proj ${projectedSol.toFixed(6)})`,
      projectedSol,
      gate,
    };
  }
  if (gate.ok) {
    return {
      abort: false,
      reason: `proj ${projectedSol.toFixed(6)} ainda cobre custo+margem após ${opts.slicesSold} fatias`,
      projectedSol,
      gate,
    };
  }
  return {
    abort: true,
    reason:
      `ABORT sell-all após ${opts.slicesSold} fatias: solAcum ${opts.solAccumulated.toFixed(6)}` +
      ` + quoteResto ${opts.remainingQuoteSol.toFixed(6)} = ${projectedSol.toFixed(6)}` +
      ` não cobre custo ${opts.operationCostAtStart.toFixed(6)}+margem (${gate.detail})`,
    projectedSol,
    gate,
  };
}

/**
 * @deprecated Use operationWouldProfit(quote, cost). Mantido p/ smokes antigos.
 * Interpretação: solBalance ignorado; quote vs “âncora” tratada como custo.
 */
export function goldRuleWouldProfit(
  _solBalance: number,
  quoteSellAllSol: number,
  operationCostSol: number,
  opts?: OperationProfitOpts
): boolean {
  return operationWouldProfit(quoteSellAllSol, operationCostSol, opts);
}

/** SOL livre após reserva de fees. */
export function freeSolForBuy(
  solBalance: number,
  reserveSol: number
): number {
  return Math.max(0, solBalance - Math.max(0, reserveSol));
}

/** Orçamento restante da operação (teto − custo já gasto). */
export function remainingOpBudget(
  operationCostSol: number,
  maxSolOp: number
): number {
  if (!(maxSolOp > 0)) return 0;
  return Math.max(0, maxSolOp - Math.max(0, operationCostSol));
}

/**
 * Avalia o modo Auto no tick.
 * Prioridade: sell_all (lucro vs custo) &gt; buy_initial &gt; rebuy &gt; hold.
 */
export function evaluateAuto(
  tick: MarketTick,
  inv: Inventory,
  state: AutoEvalState
): AutoDecision {
  const price = tick.priceUsd;
  if (!(price > 0)) {
    return { action: "hold", reason: "preço inválido" };
  }

  const minSol = appConfig.autoBuySolMin;
  const maxSol = appConfig.autoBuySolMax;
  const minDrop = appConfig.autoDropPctMin;
  const maxDrop = appConfig.autoDropPctMax;
  const maxOp = appConfig.autoMaxSol;
  const cooldown = appConfig.autoRebuyCooldownMs;
  const reserve = appConfig.autoSolReserve;
  const nowMs = state.nowMs ?? Date.now();
  const lastBuyAtMs = state.lastBuyAtMs ?? 0;
  const free = freeSolForBuy(state.solBalance, reserve);
  const budgetLeft = remainingOpBudget(state.operationCostSol, maxOp);

  const held = sliceCount(inv) > 0;
  const tokens = totalTokens(inv);

  // 0) Seed/manual incerto — NUNCA sell por “lucro” até confirmação (0.9.19)
  if (held && tokens > 0 && state.externalCostBlocksSell) {
    return {
      action: "hold",
      reason:
        "custo seed/manual INCERTO — defina SEED_COST_SOL (piso) ou SEED_ACCEPT_ESTIMATE=true (HOLD > lucro falso)",
    };
  }

  // 1) Venda total — lucro com margem (fee buffer + MIN_PROFIT_* / piso Auto)
  let profitGate: OperationProfitGate | null = null;
  if (held && tokens > 0) {
    profitGate = operationProfitGate(
      state.quoteSellAllSol,
      state.operationCostSol
    );
    if (state.quoteOk && profitGate.ok) {
      return {
        action: "sell_all",
        reason: profitGate.detail,
      };
    }
  }

  // 2) Compra inicial / reentrada do ciclo
  if (!state.initialBuyDone && !held) {
    const exitRef =
      state.lastExitUsd != null && state.lastExitUsd > 0
        ? state.lastExitUsd
        : 0;
    const dropTarget =
      state.nextDropTargetPct != null && state.nextDropTargetPct > 0
        ? state.nextDropTargetPct
        : minDrop;

    // Pós-saída: mesma lógica de rebuy — só compra após queda ≥ alvo no range vs exit
    if (exitRef > 0) {
      const dropPct = ((exitRef - price) / exitRef) * 100;
      if (dropPct < dropTarget) {
        return {
          action: "hold",
          reason:
            `aguarda reentrada drop ${dropPct.toFixed(2)}% < alvo ${dropTarget.toFixed(2)}% ` +
            `(range ${minDrop}–${maxDrop}) vs exit=${exitRef.toExponential(4)}`,
          dropPct,
          dropTargetPct: dropTarget,
        };
      }
      if (budgetLeft < minSol) {
        return {
          action: "hold",
          reason: `AUTO_MAX_SOL=${maxOp}: orçamento restante ${budgetLeft.toFixed(6)} < 1ª compra ${minSol}`,
          dropPct,
          dropTargetPct: dropTarget,
        };
      }
      if (free < minSol) {
        return {
          action: "hold",
          reason: `SOL livre ${free.toFixed(6)} < AUTO_BUY_SOL_MIN=${minSol} (reserva=${reserve})`,
          dropPct,
          dropTargetPct: dropTarget,
        };
      }
      return {
        action: "buy_initial",
        reason:
          `auto reentrada: −${dropPct.toFixed(2)}% ≥ alvo ${dropTarget.toFixed(2)}% ` +
          `(range ${minDrop}–${maxDrop}) vs exit=${exitRef.toExponential(4)} → compra ${minSol} SOL`,
        notionalSol: minSol,
        dropPct,
        dropTargetPct: dropTarget,
      };
    }

    // Sessão nova (sem saída prévia): compra imediata
    if (budgetLeft < minSol) {
      return {
        action: "hold",
        reason: `AUTO_MAX_SOL=${maxOp}: orçamento restante ${budgetLeft.toFixed(6)} < 1ª compra ${minSol}`,
      };
    }
    if (free < minSol) {
      return {
        action: "hold",
        reason: `SOL livre ${free.toFixed(6)} < AUTO_BUY_SOL_MIN=${minSol} (reserva=${reserve})`,
      };
    }
    return {
      action: "buy_initial",
      reason: `auto start: compra ${minSol} SOL (AUTO_BUY_SOL_MIN) | teto op=${maxOp}`,
      notionalSol: minSol,
    };
  }

  // 3) Rebuy: queda vs fill da ÚLTIMA compra ≥ alvo sorteado no range
  const top = lastSlice(inv);
  if (!top) {
    // Safety: flat com initialBuyDone ainda true (ciclo não resetou /
    // L1 falhou sem abrir fatia / reconcile zerou). NUNCA grudar em hold
    // silencioso — reabre L1 ou aguarda reentrada vs exit.
    const exitRef =
      state.lastExitUsd != null && state.lastExitUsd > 0
        ? state.lastExitUsd
        : 0;
    const dropTarget =
      state.nextDropTargetPct != null && state.nextDropTargetPct > 0
        ? state.nextDropTargetPct
        : minDrop;
    if (exitRef > 0) {
      const dropPct = ((exitRef - price) / exitRef) * 100;
      if (dropPct < dropTarget) {
        return {
          action: "hold",
          reason:
            `aguarda reentrada drop ${dropPct.toFixed(2)}% < alvo ${dropTarget.toFixed(2)}% ` +
            `(range ${minDrop}–${maxDrop}) vs exit=${exitRef.toExponential(4)}`,
          dropPct,
          dropTargetPct: dropTarget,
        };
      }
      if (budgetLeft < minSol) {
        return {
          action: "hold",
          reason: `AUTO_MAX_SOL=${maxOp}: orçamento restante ${budgetLeft.toFixed(6)} < 1ª compra ${minSol}`,
          dropPct,
          dropTargetPct: dropTarget,
        };
      }
      if (free < minSol) {
        return {
          action: "hold",
          reason: `SOL livre ${free.toFixed(6)} < AUTO_BUY_SOL_MIN=${minSol} (reserva=${reserve})`,
          dropPct,
          dropTargetPct: dropTarget,
        };
      }
      return {
        action: "buy_initial",
        reason:
          `auto reentrada (flat recovery): −${dropPct.toFixed(2)}% ≥ alvo ${dropTarget.toFixed(2)}% ` +
          `→ compra ${minSol} SOL`,
        notionalSol: minSol,
        dropPct,
        dropTargetPct: dropTarget,
      };
    }
    // Sem âncora de exit: retenta L1 (ex.: fail ambíguo sem fatia).
    if (budgetLeft < minSol) {
      return {
        action: "hold",
        reason: `AUTO_MAX_SOL=${maxOp}: orçamento restante ${budgetLeft.toFixed(6)} < 1ª compra ${minSol}`,
      };
    }
    if (free < minSol) {
      return {
        action: "hold",
        reason: `SOL livre ${free.toFixed(6)} < AUTO_BUY_SOL_MIN=${minSol} (reserva=${reserve})`,
      };
    }
    return {
      action: "buy_initial",
      reason: `auto L1 retry (flat sem fatia): compra ${minSol} SOL`,
      notionalSol: minSol,
    };
  }

  if (!(budgetLeft > 0)) {
    // Holding + teto: NÃO soft-stop — segue tentando quote/sell no próximo tick.
    let sellHint = " — só vende com margem (quote retry ativo)";
    if (!state.quoteOk) {
      sellHint =
        " — quote sell falhou/rede; retenta Jupiter (não soft-stop)";
    } else if (profitGate && !profitGate.ok) {
      sellHint = ` | ${profitGate.detail}`;
    }
    return {
      action: "hold",
      reason: `AUTO_MAX_SOL atingido: custo ${state.operationCostSol.toFixed(6)} ≥ teto ${maxOp}${sellHint}`,
      dropPct: 0,
    };
  }

  const lastFill = top.buyPriceUsd;
  // Fill→fill: probe (Jupiter/paper) quando disponível; mid só fallback.
  const probe =
    state.probeFillUsd != null && state.probeFillUsd > 0
      ? state.probeFillUsd
      : price;
  const dropPct = ((lastFill - probe) / lastFill) * 100;
  const dropTarget =
    state.nextDropTargetPct != null && state.nextDropTargetPct > 0
      ? state.nextDropTargetPct
      : minDrop;
  const fillRef =
    state.probeFillUsd != null && state.probeFillUsd > 0
      ? `probeFill=${probe.toExponential(4)}`
      : `mid=${probe.toExponential(4)}`;

  // Sell-only (saldo pré-existente até “Permitir recompras”)
  if (state.allowRebuys === false) {
    if (profitGate && state.quoteOk && !profitGate.ok) {
      return {
        action: "hold",
        reason:
          `auto sell-only: ${profitGate.detail} | recompras OFF (ative Permitir recompras)`,
        dropPct,
        dropTargetPct: dropTarget,
      };
    }
    return {
      action: "hold",
      reason:
        `auto sell-only: posição aberta — só vende com lucro até Permitir recompras ON` +
        ` | drop fill→fill ${dropPct.toFixed(2)}% (alvo ${dropTarget.toFixed(2)}%) ` +
        `lastFill=${lastFill.toExponential(4)} ${fillRef}`,
      dropPct,
      dropTargetPct: dropTarget,
    };
  }

  if (dropPct < dropTarget) {
    // Prioriza mensagem de margem/lucro quando quote existe mas gate bloqueou venda.
    if (profitGate && state.quoteOk && !profitGate.ok) {
      return {
        action: "hold",
        reason:
          `auto hold: ${profitGate.detail} | drop fill→fill ${dropPct.toFixed(2)}% < alvo ${dropTarget.toFixed(2)}% ` +
          `(range ${minDrop}–${maxDrop}) lastFill=${lastFill.toExponential(4)} ${fillRef}`,
        dropPct,
        dropTargetPct: dropTarget,
      };
    }
    return {
      action: "hold",
      reason:
        `auto hold: drop fill→fill ${dropPct.toFixed(2)}% < alvo ${dropTarget.toFixed(2)}% ` +
        `(range ${minDrop}–${maxDrop}) lastFill=${lastFill.toExponential(4)} ${fillRef}`,
      dropPct,
      dropTargetPct: dropTarget,
    };
  }

  if (cooldown > 0 && lastBuyAtMs > 0 && nowMs - lastBuyAtMs < cooldown) {
    const left = cooldown - (nowMs - lastBuyAtMs);
    return {
      action: "hold",
      reason: `auto rebuy cooldown ${left}ms (AUTO_REBUY_COOLDOWN_MS=${cooldown})`,
      dropPct,
      dropTargetPct: dropTarget,
    };
  }

  let wantSol =
    state.nextBuySol != null && state.nextBuySol > 0
      ? state.nextBuySol
      : minSol;
  wantSol = Math.min(Math.max(wantSol, minSol), maxSol);
  wantSol = Math.min(wantSol, budgetLeft);

  if (!(wantSol > 0) || wantSol < minSol * 0.999) {
    return {
      action: "hold",
      reason: `auto rebuy: orçamento restante ${budgetLeft.toFixed(6)} < lote mín ${minSol} (AUTO_MAX_SOL)`,
      dropPct,
      dropTargetPct: dropTarget,
      notionalSol: wantSol,
    };
  }

  if (free < wantSol) {
    return {
      action: "hold",
      reason: `auto rebuy: SOL livre ${free.toFixed(6)} < lote ${wantSol.toFixed(6)} (reserva=${reserve})`,
      dropPct,
      dropTargetPct: dropTarget,
      notionalSol: wantSol,
    };
  }

  return {
    action: "rebuy",
    reason:
      `auto rebuy: −${dropPct.toFixed(2)}% fill→fill ≥ alvo ${dropTarget.toFixed(2)}% ` +
      `(range ${minDrop}–${maxDrop}) lastFill=${lastFill.toExponential(4)} ${fillRef} → ${wantSol.toFixed(6)} SOL`,
    notionalSol: wantSol,
    dropPct,
    dropTargetPct: dropTarget,
  };
}
