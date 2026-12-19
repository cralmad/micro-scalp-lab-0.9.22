/**
 * micro-scalp-lab — grade DCA por fatias OU modo Auto (custo da operação).
 *
 * STRATEGY=grid (default):
 * 1) Start: COMPRA imediata o lote inicial (não espera dump).
 * 2) Recompras: % de queda desde o preço da ÚLTIMA compra (não do médio).
 * 3) Venda por fatia LIFO: sobe X% desde o preço daquela fatia → vende só ela.
 * 4) Gate breakeven na venda (Jupiter); flatten lossy só se pedido.
 *
 * STRATEGY=auto:
 * 1) 1ª compra = AUTO_BUY_SOL_MIN; custo da op = Σ SOL efetivo (pós-clamp/fill) + rent ATA 1ª perna.
 *    Start com ATA mint >0: seed inventário+custoOp (sem L1); sell-only até AUTO_ALLOW_REBUYS.
 *    0.9.19: custo seed incerto → HOLD sell até SEED_COST_SOL / SEED_ACCEPT_ESTIMATE.
 * 2) Rebuys: queda % fill→fill (probe Jupiter/paper vs fill da ÚLTIMA compra) no range sorteado.
 * 3) Compra manual mid-session (ATA ↑ sem buy do bot): absorve tokens+SOL estimado → custoOp.
 * 4) Vende TUDO se quoteSellAll cobre custo + fee buffer + margem mín. (MIN_PROFIT_* / piso Auto).
 * 5) Sell-all live = 1 tx do saldo on-chain (quote fresco + gate pré-send e em cada retry); sem fatia-a-fatia.
 * 6) Flat: fecha ATA vazia (Token/Token-2022) em follow-up; limpa rent do custoOp. Pump user: skip.
 * 7) Pós-saída: aguarda drop no mesmo range vs exit (não recompra no topo).
 *    AUTO_SINGLE_ROUND=true → após 1 LUCRO OP OK encerra sessão (sem reentrada).
 * 8) Para de comprar se custo ≥ AUTO_MAX_SOL. SIGINT: sem flatten lossy.
 * 9) L1 live: confirm ambígua → checa sig/ATA; falha → retenta no cooldown (nunca gruda FLAT).
 * 10) Holding + quote/RPC fail: retry Jupiter sell (não soft-stop). rpc_stale + bag → soft-pause.
 * 11) Fill sanity vs mid ao gravar fatias (rejeita 20–80×). auto-manual: backoff em balance fetch.
 * 12) POOL_ADDRESS vazio → resolve melhor par SOL (Dex/Gecko) no boot; falha clara se não achar.
 * 13) Pool manual/auto: hard-fail se base/quote Dex ≠ MINT (anti token errado).
 *
 * STRATEGY=opportunity (padrão vencedor): entrada só com oscilação viva +
 * dip + burst de fluxo; single-shot; saída TP/SL/time-stop/trailing/BE.
 * Reusa execução Auto (custo da operação, sell-all 1tx, ATA close).
 *
 * Docs: ../modo-auto-custo-operacao.md · ../guia-executar-bot-node-local.md
 *       ../live-buy-resilience-0913.md · ../sell-rpc-hold-0914.md
 *       ../pool-auto-mint-0915.md
 */

import {
  appConfig,
  assertModeSafe,
  autoEffectiveBuySol,
  autoSolToNotionalUsd,
  effectiveFeeFloorPct,
  formatAutoSummary,
  formatGridSummary,
  formatOpportunitySummary,
  effectiveTokenDecimals,
  roundUsd,
  setPoolAddress,
} from "./config.js";
import { checkHeliusRpc, fetchMarketTick } from "./market/feed.js";
import {
  assertPoolMatchesMint,
  formatPoolMintCheck,
  formatResolvedPool,
  resolveBestSolPool,
} from "./market/resolve-pool.js";
import {
  fetchJupiterQuote,
  isTransientQuoteError,
} from "./market/jupiter-quote.js";
import { sleep } from "./market/http-retry.js";
import { evaluateGrid } from "./signals/rules.js";
import {
  evaluateOpportunity,
  evaluateOpportunityExit,
  type OpportunityExitKind,
  PROFILE_PARAMS,
  type OpportunityProfile,
} from "./signals/opportunity.js";
import {
  fetchOpportunityCandles,
  fetchLastSwap,
  flowFromTick,
} from "./market/opportunity-feed.js";
import { fetchJupiterPriceTick } from "./market/jupiter-price.js";
import {
  autoSellRetryMarginGate,
  evaluateAuto,
  operationProfitGate,
  pickInRange,
  shouldAbortPartialSellAll,
} from "./signals/auto.js";
import {
  evaluateKillSwitch,
  pushLiqSample,
  type LiqSample,
} from "./risk/kill-switch.js";
import { sanitizeFillAgainstMid } from "./execution/fill-sanity.js";
import {
  drainSlicesLIFO,
  emptyInventory,
  hasSlices,
  inventorySummary,
  lastSlice,
  popSlice,
  pushSlice,
  reconcileInventoryToOnChain,
  reservedTokensRawExcept,
  sliceCount,
  totalCostSol,
  totalTokens,
} from "./risk/inventory.js";
import {
  absorbExternalTokens,
  buildExternalBuyFill,
  estimateSolSpentForMintIncrease,
  inventoryClaimedRaw,
} from "./risk/external-inventory.js";
import { checkSellBreakeven, tokensToRaw } from "./risk/breakeven.js";
import { screenMintBeforeTrading } from "./risk/mint-screen.js";
import { roundTripPnl, simulatePaperFill } from "./execution/paper.js";
import {
  executeLiveSwap,
  type LivePreSendGate,
} from "./execution/live.js";
import {
  classifyLiveError,
  liveErrorClassLabel,
  liveErrorCountsTowardCircuit,
  type LiveErrorClass,
} from "./execution/jupiter-errors.js";
import {
  getMintBalanceRaw,
  heliusConnection,
} from "./execution/sender.js";
import {
  closeEmptyMintAta,
  mintAtaExists,
  mintTokenAccountsRentSol,
} from "./execution/ata-close.js";
import {
  appendEvent,
  appendTrade,
  createSessionStore,
} from "./ledger/store.js";
import { sinkSliceClose, sinkSliceOpen } from "./ledger/sqlite-sink.js";
import { applyTrade, createMetrics, summarize } from "./ledger/metrics.js";
import {
  applyPaperSolDelta,
  getPaperSol,
  lamportsToSol,
  readSolBalance,
  readSolBalanceSoft,
  resetPaperSol,
  usesSimulatedSolWallet,
} from "./sol-balance.js";
import {
  hasPrivateKeyConfigured,
  loadKeypairFromEnv,
  publicKeyBase58,
} from "./wallet.js";
import type {
  InventorySlice,
  KillReason,
  MarketTick,
  PaperFill,
  TradeRecord,
} from "./types.js";

const startedAt = Date.now();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let sessionTimer: ReturnType<typeof setTimeout> | null = null;
let rpcTimer: ReturnType<typeof setInterval> | null = null;
let shuttingDown = false;
/** Flatten já disparado no shutdown (evita double-flatten). */
let flattenInProgress = false;
/** Contador de SIGINT — 2º Ctrl+C força flatten lossy. */
let sigintCount = 0;
let tickInFlight = false;

let paths: ReturnType<typeof createSessionStore>;
let metrics: ReturnType<typeof createMetrics>;
const inventory = emptyInventory();
/** Compra inicial L1 já abriu fatia com sucesso (falha NÃO seta — retenta). */
let initialBuyDone = false;
/** Auto FLAT: último fail de L1 (cadência AUTO_L1_RETRY_COOLDOWN_MS). */
let lastL1FailAtMs = 0;
let lastL1FailClass: LiveErrorClass | null = null;
let l1FailCount = 0;
/**
 * Fill USD da última venda que zerou o inventário (âncora de reentrada).
 * 0 = sem âncora (não reentra até flat com venda ok).
 */
let lastExitUsd = 0;
/** Timestamp da última compra (anti-cascata REBUY_COOLDOWN_MS). */
let lastBuyAtMs = 0;
/** Rebuys desde o último sell / recovery (MAX_REBUYS_PER_DUMP). */
let rebuysSinceLastSell = 0;
/**
 * Auto: custo acumulado da operação em SOL (compras + fees + rent ATA 1ª perna).
 * NÃO usa saldo de carteira como âncora de lucro.
 */
let operationCostSol = 0;
/**
 * Auto: rent SOL da ATA do mint incluído no custoOp (1ª buy que cria a conta).
 * Não recontabiliza em rebuy com ATA já aberta. Zera após close ATA flat.
 */
let ataRentInCostSol = 0;
/** Auto: alvo de queda % sorteado após a última compra. */
let nextDropTargetPct = 0;
/** Auto: lote SOL sorteado para o próximo rebuy. */
let nextBuySol = 0;
/**
 * Auto: sessão nasceu com saldo ATA do mint (seed).
 * Enquanto true e AUTO_ALLOW_REBUYS=false → sell-only (sem rebuy).
 * Zera após flat/reset de ciclo.
 */
let startedWithExistingBalance = false;
/**
 * Custo de seed/manual não confiável (cobertura parcial / só mid).
 * Enquanto true → evaluateAuto HOLD sell-all (0.9.19).
 */
let externalCostBlocksSell = false;
let externalCostTrustReason = "";
/** Snapshot SOL/mint p/ detectar compra manual (Δ) entre ticks. */
let lastObservedSol: number | null = null;
let lastObservedMintRaw: bigint | null = null;
/** Evita absorver surplus durante buy do bot em voo. */
let buyInFlight = false;
/** Seed de saldo ATA já tentado neste boot. */
let seedAttempted = false;
/** Auto: ciclos com lucro (quote/recebido > custo da op). */
let autoOpWins = 0;
/** Opportunity: pico do PnL líquido estimado % no episódio atual. */
let oppPeakNetPct = -100;
/** Timestamp da última saída flat (janela de reentrada opp). */
let lastExitAtMs = 0;
let oppLastSnapshotEventAtMs = 0;
/** Opportunity: kind da saída em curso (p/ armar cooldown pós hard-stop). */
let oppPendingExitKind: OpportunityExitKind | null = null;
/** Timestamp do último hard-stop flat (cooldown anti-reentrada-vingança). */
let oppLastStopAtMs = 0;
/** true até a 1ª reentrada pós-stop: exige score ≥ OPP_POST_STOP_MIN_SCORE. */
let oppPostStopGuard = false;
/** Timestamp do último take-profit flat (cooldown anti chasing pós-win). */
let oppLastTpAtMs = 0;
/** Perfil da oportunidade do episódio atual (saídas/recompra por perfil). */
let oppProfile: OpportunityProfile = "oscilante";
let oppStopLossPct = 4;
let oppTakeProfitPct = 3;
let oppLastEntryCandleTs = 0;
/** Wins seguidos na sessão (escala lote no perfil frenético). */
let oppWinStreak = 0;
let oppSolPriceRefreshedAtMs = 0;
const liqHistory: LiqSample[] = [];
let lossesStreak = 0;
let lastRpcOkAt: number | null = null;
let jupiterFailStreak = 0;
/** Falhas terminais live (buy/sell) seguidas — circuit breaker anti fee-drain. */
let liveExecFailStreak = 0;
/** Timestamp do último sell terminal (cooldown entre ticks). */
let lastSellFailAtMs = 0;
let lastImpactPct: number | null = null;
let lastTick: MarketTick | null = null;
let pollCount = 0;

function log(msg: string): void {
  const safe = msg.replace(
    /\b(PRIVATE_KEY|SOLANA_PRIVATE_KEY)\s*[=:]\s*\S+/gi,
    "$1=***"
  );
  console.log(`[${new Date().toISOString()}] ${safe}`);
}

function elapsedSec(): number {
  return Math.floor((Date.now() - startedAt) / 1000);
}

function remainingSec(): number {
  return Math.max(
    0,
    Math.ceil((appConfig.sessionMaxMs - (Date.now() - startedAt)) / 1000)
  );
}

function isLiveExec(): boolean {
  return appConfig.mode === "live";
}

function isAutoStrategy(): boolean {
  // Opportunity reusa a máquina Auto (custo op, sell-all, seed, ATA close).
  return appConfig.strategy === "auto" || appConfig.strategy === "opportunity";
}

function isOppStrategy(): boolean {
  return appConfig.strategy === "opportunity";
}

/**
 * SOL_PRICE_USD estático distorce o lote em SOL (notional USD → lamports).
 * No modo opp, refresca via Jupiter Price (throttle 60s); falha = mantém.
 */
async function refreshSolPriceIfOpp(): Promise<void> {
  if (!isOppStrategy()) return;
  const now = Date.now();
  if (now - oppSolPriceRefreshedAtMs < 60_000) return;
  oppSolPriceRefreshedAtMs = now;
  try {
    const t = await fetchJupiterPriceTick(appConfig.solMint);
    if (t.priceUsd > 0 && Math.abs(t.priceUsd / appConfig.solPriceUsd - 1) > 0.02) {
      log(
        `OPP SOL_PRICE_USD ${appConfig.solPriceUsd} → ${t.priceUsd.toFixed(2)} (Jupiter Price; lote em SOL fiel)`
      );
      appConfig.solPriceUsd = t.priceUsd;
    }
  } catch (err) {
    log(`OPP refresh SOL price falhou (mantém ${appConfig.solPriceUsd}): ${String(err)}`);
  }
}

function oldestHeldMs(): number {
  if (inventory.slices.length === 0) return 0;
  const oldest = inventory.slices[0]!;
  return Date.now() - oldest.entryTs;
}

async function fillBuy(
  midUsd: number,
  notionalUsd: number,
  reason: string
): Promise<{
  ok: boolean;
  fill?: PaperFill;
  error?: string;
  dryRun?: boolean;
  terminalFailure?: boolean;
  signature?: string;
  errorClass?: LiveErrorClass;
  inferredFromBalance?: boolean;
}> {
  const notional = roundUsd(notionalUsd);
  if (!isLiveExec()) {
    return {
      ok: true,
      fill: simulatePaperFill({
        side: "buy",
        midUsd,
        notionalUsd: notional,
        reason,
      }),
    };
  }
  const r = await executeLiveSwap({
    side: "buy",
    midUsd,
    notionalUsd: notional,
    reason,
  });
  if (!r.ok || !r.fill) {
    const cls =
      r.errorClass ?? classifyLiveError(r.error ?? "buy falhou");
    return {
      ok: false,
      error: r.error,
      dryRun: r.dryRun,
      terminalFailure: r.terminalFailure,
      signature: r.signature,
      errorClass: cls,
    };
  }
  return {
    ok: true,
    fill: r.fill,
    dryRun: r.dryRun,
    signature: r.signature ?? r.fill.signature,
    inferredFromBalance: r.inferredFromBalance,
  };
}

async function fillSell(
  midUsd: number,
  tokens: number,
  tokensRaw: string | null,
  reason: string,
  opts?: {
    reserveTokensRaw?: string | bigint;
    sliceId?: string;
    /** Auto: revalida margem no quote fresco de cada attempt (incl. retry). */
    preSendGate?: LivePreSendGate;
  }
): Promise<{
  ok: boolean;
  fill?: PaperFill;
  error?: string;
  dryRun?: boolean;
  terminalFailure?: boolean;
  signature?: string;
  /** Mint saldo=0 — descartar fatia do inventário. */
  ghostInventory?: boolean;
  /** Gate margem falhou no quote fresco — hold sem re-send. */
  abortedGate?: boolean;
  effectiveTokensRaw?: string;
  attempts?: number;
}> {
  if (!isLiveExec()) {
    return {
      ok: true,
      fill: simulatePaperFill({
        side: "sell",
        midUsd,
        notionalUsd: 0,
        tokens,
        reason,
      }),
    };
  }
  if (!tokensRaw) {
    return {
      ok: false,
      error: "live sell sem tokensRaw — não é seguro chutar amount",
      terminalFailure: true,
    };
  }
  let reserve = opts?.reserveTokensRaw;
  if (
    (reserve === undefined || reserve === null) &&
    opts?.sliceId
  ) {
    reserve = reservedTokensRawExcept(inventory, opts.sliceId);
  }
  const r = await executeLiveSwap({
    side: "sell",
    midUsd,
    notionalUsd: 0,
    tokensRaw,
    reason,
    reserveTokensRaw: reserve,
    preSendGate: opts?.preSendGate,
  });
  if (!r.ok || !r.fill) {
    return {
      ok: false,
      error: r.error,
      dryRun: r.dryRun,
      terminalFailure: r.abortedGate ? false : r.terminalFailure,
      signature: r.signature,
      ghostInventory: r.ghostInventory,
      abortedGate: r.abortedGate,
      effectiveTokensRaw: r.effectiveTokensRaw,
      attempts: r.attempts,
    };
  }
  return {
    ok: true,
    fill: r.fill,
    dryRun: r.dryRun,
    signature: r.signature ?? r.fill.signature,
    effectiveTokensRaw: r.effectiveTokensRaw,
    attempts: r.attempts,
  };
}

function noteLiveExecOutcome(
  ok: boolean,
  terminalFailure?: boolean,
  opts?: { side?: "buy" | "sell"; errorClass?: LiveErrorClass }
): void {
  if (!isLiveExec()) return;
  if (ok) {
    liveExecFailStreak = 0;
    return;
  }
  if (!terminalFailure) return;
  const side = opts?.side ?? "sell";
  const cls = opts?.errorClass ?? "unknown";
  // Buy ambíguo/slip/rpc: NÃO mata sessão — L1 retenta no cooldown.
  if (!liveErrorCountsTowardCircuit(cls, side)) {
    return;
  }
  liveExecFailStreak += 1;
}

/** Ms restantes do cooldown L1 Auto (0 = pode tentar). */
function l1RetryCooldownLeftMs(): number {
  const cd = appConfig.autoL1RetryCooldownMs;
  if (cd <= 0 || lastL1FailAtMs <= 0) return 0;
  const left = cd - (Date.now() - lastL1FailAtMs);
  return left > 0 ? left : 0;
}

function noteL1Fail(errorClass: LiveErrorClass, detail: string): void {
  lastL1FailAtMs = Date.now();
  lastL1FailClass = errorClass;
  l1FailCount += 1;
  appendEvent(paths, {
    type: "auto_l1_fail",
    errorClass,
    errorClassLabel: liveErrorClassLabel(errorClass),
    detail,
    l1FailCount,
    cooldownMs: appConfig.autoL1RetryCooldownMs,
    liveExecFailStreak,
  });
  log(
    `AUTO L1 falhou (#${l1FailCount}) class=${liveErrorClassLabel(errorClass)}` +
      ` — retenta em ${appConfig.autoL1RetryCooldownMs}ms (FLAT, sem stick)` +
      ` | ${detail.slice(0, 160)}`
  );
}

/**
 * Após drop de fantasma / reconcile: custo Auto = Σ fatias + rent ATA
 * ainda preso (não recuperado até close).
 */
function syncOperationCostFromInventory(): void {
  if (!isAutoStrategy()) return;
  operationCostSol = totalCostSol(inventory) + ataRentInCostSol;
}

/** Limpa componente de rent do custoOp (após close ATA ou reset de ciclo). */
function clearAtaRentFromCost(reason: string): void {
  if (!(ataRentInCostSol > 0)) {
    ataRentInCostSol = 0;
    return;
  }
  const cleared = ataRentInCostSol;
  ataRentInCostSol = 0;
  if (isAutoStrategy()) {
    operationCostSol = Math.max(0, operationCostSol - cleared);
  }
  appendEvent(paths, {
    type: "auto_ata_rent_cleared",
    clearedSol: cleared,
    reason,
    operationCostSol,
  });
  log(
    `AUTO rent ATA limpo do custoOp: −${cleared.toFixed(9)} SOL (${reason}) | custoOp=${operationCostSol.toFixed(6)}`
  );
}

/**
 * Live: lê saldo mint e alinha inventário (drop/shrink LIFO).
 * Retorna true se removeu ou encolheu algo.
 */
async function reconcileLiveInventory(reason: string): Promise<boolean> {
  if (!isLiveExec() || usesSimulatedSolWallet()) return false;
  if (!hasPrivateKeyConfigured()) return false;
  try {
    const conn = heliusConnection();
    const pub = publicKeyBase58(loadKeypairFromEnv());
    const bal = await getMintBalanceRaw(conn, pub, appConfig.mint);
    const before = sliceCount(inventory);
    const result = reconcileInventoryToOnChain(inventory, bal);
    if (result.dropped.length === 0 && result.shrunk.length === 0) {
      return false;
    }
    for (const s of result.dropped) {
      appendEvent(paths, {
        type: "slice_ghost_dropped",
        level: s.level,
        reason: `reconcile:${reason}`,
        remaining: sliceCount(inventory),
        balRaw: bal.toString(),
      });
      log(
        `Reconcile: fatia fantasma L${s.level} descartada (bal=${bal.toString()}) | ${inventorySummary(inventory)}`
      );
    }
    for (const sh of result.shrunk) {
      appendEvent(paths, {
        type: "slice_raw_shrunk",
        level: sh.slice.level,
        fromRaw: sh.fromRaw,
        toRaw: sh.toRaw,
        reason: `reconcile:${reason}`,
        balRaw: bal.toString(),
      });
      log(
        `Reconcile: L${sh.slice.level} tokensRaw ${sh.fromRaw}→${sh.toRaw} (bal=${bal.toString()})`
      );
    }
    syncOperationCostFromInventory();
    if (before > 0 && !hasSlices(inventory)) {
      log(`Reconcile zerou inventário após ${reason} — sem âncora de reentrada (não houve venda)`);
    }
    return true;
  } catch (err) {
    log(`[reconcile] falhou: ${String(err)}`);
    return false;
  }
}

function sellCooldownActive(nowMs = Date.now()): boolean {
  const cd = appConfig.liveSellCooldownMs;
  if (!isLiveExec() || cd <= 0 || lastSellFailAtMs <= 0) return false;
  return nowMs - lastSellFailAtMs < cd;
}

function recordSliceTrade(
  slice: InventorySlice,
  exitFill: PaperFill,
  reason: string
): TradeRecord {
  const entry = slice.entry;
  const pnl = roundTripPnl(entry, exitFill);
  const trade: TradeRecord = {
    id: exitFill.id,
    sessionId: paths.sessionId,
    openedAt: new Date(entry.ts).toISOString(),
    closedAt: new Date(exitFill.ts).toISOString(),
    mint: appConfig.mint,
    sliceLevel: slice.level,
    entryMid: entry.midUsd,
    entryFill: entry.fillUsd,
    exitMid: exitFill.midUsd,
    exitFill: exitFill.fillUsd,
    notionalUsd: entry.notionalUsd,
    tokens: entry.tokens,
    feeEntryUsd: entry.feeUsd,
    feeExitUsd: exitFill.feeUsd,
    pnlUsd: pnl,
    pnlPct: entry.notionalUsd > 0 ? (pnl / entry.notionalUsd) * 100 : 0,
    holdMs: exitFill.ts - entry.ts,
    exitReason: reason,
  };
  applyTrade(metrics, trade);
  appendTrade(paths, trade);
  sinkSliceClose(paths.sessionId, slice.id, trade.id);
  if (pnl < 0) lossesStreak += 1;
  else lossesStreak = 0;
  return trade;
}

async function sellOneSlice(
  slice: InventorySlice,
  midUsd: number,
  reason: string
): Promise<{
  ok: boolean;
  terminalFailure?: boolean;
  signature?: string;
  /** Fill de saída (preferido) ou mid — âncora de reentrada se flat. */
  exitAnchorUsd?: number;
  /** Mint saldo=0 — caller descarta fatia (não devolve). */
  ghostInventory?: boolean;
  /** SOL líquido recebido no fill (live/paper). */
  solReceived?: number;
}> {
  const exit = await fillSell(
    midUsd,
    slice.tokens,
    slice.tokensRaw,
    reason,
    { sliceId: slice.id }
  );
  if (!exit.ok || !exit.fill) {
    log(
      `ERRO sell fatia L${slice.level} (${isLiveExec() ? "LIVE" : "paper"}): ${exit.error ?? "desconhecido"}` +
        (exit.signature ? ` sig=${exit.signature}` : "") +
        (exit.ghostInventory
          ? " [fantasma — descartar fatia]"
          : exit.terminalFailure
            ? " [terminal]"
            : " [não-terminal — mantém fatia]")
    );
    appendEvent(paths, {
      type: "slice_sell_error",
      level: slice.level,
      error: exit.error,
      reason,
      signature: exit.signature,
      terminalFailure: exit.terminalFailure ?? false,
      ghostInventory: exit.ghostInventory ?? false,
    });
    if (exit.ghostInventory) {
      // Fantasma não conta como fail de execução (não queimou fee em loop útil).
      liveExecFailStreak = 0;
    } else {
      const sellCls = classifyLiveError(exit.error ?? "sell falhou");
      noteLiveExecOutcome(false, exit.terminalFailure ?? true, {
        side: "sell",
        errorClass: sellCls,
      });
      if (exit.terminalFailure) {
        lastSellFailAtMs = Date.now();
      }
    }
    return {
      ok: false,
      terminalFailure: exit.terminalFailure ?? true,
      signature: exit.signature,
      ghostInventory: exit.ghostInventory,
    };
  }
  noteLiveExecOutcome(true);
  lastSellFailAtMs = 0;
  const trade = recordSliceTrade(slice, exit.fill, reason);
  const confirmedSig = exit.signature ?? exit.fill.signature;
  const solReceived =
    typeof exit.fill.costSol === "number" && exit.fill.costSol > 0
      ? exit.fill.costSol
      : 0;
  const exitAnchorUsd =
    exit.fill.fillUsd > 0
      ? exit.fill.fillUsd
      : exit.fill.midUsd > 0
        ? exit.fill.midUsd
        : slice.buyPriceUsd;
  appendEvent(paths, {
    type: "slice_close",
    trade,
    level: slice.level,
    signature: confirmedSig,
    dryRun: exit.dryRun,
    exitAnchorUsd,
    solReceived,
    effectiveTokensRaw: exit.effectiveTokensRaw,
  });
  const tag = isLiveExec() ? (exit.dryRun ? "LIVE-DRY" : "LIVE") : "paper";
  log(
    `SELL ${tag} fatia L${slice.level} @ mid=${exit.fill.midUsd.toExponential(4)} PnL=$${trade.pnlUsd.toFixed(4)}` +
      (confirmedSig ? ` sig=${confirmedSig}` : "") +
      (solReceived > 0 ? ` solOut=${solReceived.toFixed(6)}` : "") +
      ` | ${reason} | ${inventorySummary(inventory)}`
  );
  return {
    ok: true,
    signature: confirmedSig,
    exitAnchorUsd,
    solReceived,
  };
}

/** Se inventário zerou após venda ok, grava âncora de reentrada. */
function noteFlatExitAnchor(exitAnchorUsd: number | undefined): void {
  if (hasSlices(inventory)) return;
  if (!(exitAnchorUsd && exitAnchorUsd > 0)) return;
  lastExitUsd = exitAnchorUsd;
  appendEvent(paths, {
    type: "flat_await_reentry",
    lastExitUsd,
    reentryDropPct: appConfig.reentryDropPct,
  });
  log(
    `FLAT — aguardando reentrada −${appConfig.reentryDropPct}% desde exit fill=${lastExitUsd.toExponential(4)} (não compra imediata)`
  );
}

async function flattenAll(reason: string): Promise<void> {
  if (!hasSlices(inventory) || !lastTick) return;
  const mid = lastTick.priceUsd;
  let lastAnchor: number | undefined;
  while (hasSlices(inventory)) {
    // Peek — só remove após sell OK (evita heartbeat FLAT no meio do swap).
    const slice = lastSlice(inventory);
    if (!slice) break;
    const sold = await sellOneSlice(slice, mid, `flatten:${reason}`);
    if (!sold.ok) {
      if (sold.ghostInventory) {
        popSlice(inventory);
        syncOperationCostFromInventory();
        appendEvent(paths, {
          type: "slice_ghost_dropped",
          level: slice.level,
          remaining: sliceCount(inventory),
          reason: `flatten:${reason}`,
        });
        log(
          `Flatten: fatia fantasma L${slice.level} descartada (mint=0); segue (${inventorySummary(inventory)})`
        );
        continue;
      }
      // Fatia permanece no inventário — NÃO marca FLAT.
      appendEvent(paths, {
        type: "flatten_partial_error",
        level: slice.level,
        remaining: sliceCount(inventory),
        signature: sold.signature,
        terminalFailure: sold.terminalFailure,
      });
      log(
        `Flatten incompleto — fatia L${slice.level} mantida (${inventorySummary(inventory)}); sem retry infinito`
      );
      await reconcileLiveInventory(`flatten_partial:${reason}`);
      return;
    }
    popSlice(inventory);
    lastAnchor = sold.exitAnchorUsd ?? lastAnchor;
    rebuysSinceLastSell = 0;
    await reconcileLiveInventory(`flatten_sold_L${slice.level}`);
  }
  noteFlatExitAnchor(lastAnchor);
}

function logOpenPositionExitHints(): void {
  if (!hasSlices(inventory)) return;
  log(
    `POSIÇÃO RESTANTE (não vendida): ${inventorySummary(inventory)} | fatias=${sliceCount(inventory)}`
  );
  for (const s of inventory.slices) {
    log(
      `  fatia L${s.level} tokens=${s.tokens} entryMid=${s.entry.midUsd.toExponential(4)} notional=$${s.entry.notionalUsd}` +
        (s.tokensRaw ? ` raw=${s.tokensRaw}` : "")
    );
  }
  log(
    "Como sair depois (sem prejuízo automático neste Ctrl+C): " +
      "(1) venda manual na carteira/DEX; " +
      "(2) reinicie com FLATTEN_ON_EXIT=true ou FLATTEN_FORCE=true (aceita risco de prejuízo); " +
      "(3) neste processo: 2º Ctrl+C força flatten lossy."
  );
  appendEvent(paths, {
    type: "position_left_open",
    inventory: inventorySummary(inventory),
    slices: inventory.slices.map((s) => ({
      level: s.level,
      tokens: s.tokens,
      tokensRaw: s.tokensRaw,
      entryMid: s.entry.midUsd,
      notionalUsd: s.entry.notionalUsd,
    })),
    hint: "sem flatten lossy no exit; use FLATTEN_ON_EXIT / FLATTEN_FORCE / 2º Ctrl+C",
  });
}

async function maybeFlattenOnShutdown(
  reason: string,
  doFlatten: boolean
): Promise<void> {
  if (!doFlatten) {
    logOpenPositionExitHints();
    return;
  }
  if (flattenInProgress) return;
  flattenInProgress = true;
  if (hasSlices(inventory)) {
    log(
      "AVISO: flatten no exit — pode vender fatias ABAIXO do breakeven (prejuízo). Ciente do risco."
    );
  }
  try {
    await flattenAll(reason);
  } catch (err) {
    log(`Erro ao flatten no shutdown: ${String(err)}`);
  }
}

type ShutdownOpts = {
  /** true = flatten (pode ser lossy). false = só parar e logar posição. */
  flatten?: boolean;
};

/** Janela (ms) após 1º Ctrl+C sem flatten para aceitar 2º Ctrl+C (force). */
const SIGINT_FORCE_WINDOW_MS = 8_000;
let sigintForceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingExitReason: string | null = null;
let pendingExitKill: KillReason | undefined;
let shutdownFinished = false;

async function finishShutdown(
  reason: string,
  killReason: KillReason | undefined,
  didFlatten: boolean
): Promise<void> {
  if (shutdownFinished) return;
  shutdownFinished = true;
  if (sigintForceTimer) {
    clearTimeout(sigintForceTimer);
    sigintForceTimer = null;
  }
  if (killReason) {
    metrics.kills += 1;
    metrics.lastKillReason = killReason;
  }
  metrics.endedAt = new Date().toISOString();
  appendEvent(paths, {
    type: "session_end",
    reason,
    killReason,
    flattened: didFlatten,
    metrics,
    inventory: inventorySummary(inventory),
  });

  log(`Encerrando: ${reason}. Tempo ativo: ${elapsedSec()}s.`);
  log(`Métricas finais: ${summarize(metrics)}`);
  log(`Ledger: ${paths.jsonlPath}`);
  log(`CSV:    ${paths.csvPath}`);
  log("Shutdown limpo. Até a próxima sessão.");
  process.exit(0);
}

async function shutdown(
  reason: string,
  killReason?: KillReason,
  opts: ShutdownOpts = {}
): Promise<void> {
  const wantFlatten = opts.flatten === true;

  // 2º Ctrl+C durante janela sem flatten → upgrade para force flatten.
  if (shuttingDown) {
    if (wantFlatten && !flattenInProgress && hasSlices(inventory)) {
      if (sigintForceTimer) {
        clearTimeout(sigintForceTimer);
        sigintForceTimer = null;
      }
      log("Segundo Ctrl+C — forçando flatten lossy (ciente do risco).");
      await maybeFlattenOnShutdown(`${reason}:force`, true);
      await finishShutdown(
        pendingExitReason ?? reason,
        pendingExitKill ?? killReason,
        true
      );
    }
    return;
  }

  shuttingDown = true;
  if (pollTimer) clearInterval(pollTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (sessionTimer) clearTimeout(sessionTimer);
  if (rpcTimer) clearInterval(rpcTimer);

  // Ctrl+C sem flatten + posição aberta: abre janela p/ 2º Ctrl+C.
  if (
    !wantFlatten &&
    hasSlices(inventory) &&
    (killReason === "sigint" || killReason === "sigterm")
  ) {
    pendingExitReason = reason;
    pendingExitKill = killReason;
    await maybeFlattenOnShutdown(reason, false);
    log(
      `Aguardando até ${SIGINT_FORCE_WINDOW_MS / 1000}s por 2º Ctrl+C (force flatten); senão encerra com posição aberta.`
    );
    sigintForceTimer = setTimeout(() => {
      void finishShutdown(reason, killReason, false);
    }, SIGINT_FORCE_WINDOW_MS);
    return;
  }

  await maybeFlattenOnShutdown(reason, wantFlatten);
  await finishShutdown(reason, killReason, wantFlatten || flattenInProgress);
}

/** SIGINT/SIGTERM: flatten só se FLATTEN_ON_EXIT / FLATTEN_FORCE ou 2º Ctrl+C. */
function handleInterrupt(signal: "SIGINT" | "SIGTERM"): void {
  if (signal === "SIGINT") {
    sigintCount += 1;
  }
  const forceEnv = appConfig.flattenOnExit || appConfig.flattenForce;
  const forceSecond = signal === "SIGINT" && sigintCount >= 2;
  const doFlatten = forceEnv || forceSecond;

  if (forceSecond) {
    void shutdown("SIGINT 2º Ctrl+C (flatten forçado)", "sigint", {
      flatten: true,
    });
    return;
  }

  if (doFlatten) {
    const via = appConfig.flattenForce
      ? "FLATTEN_FORCE"
      : "FLATTEN_ON_EXIT";
    void shutdown(
      `${signal} (${via} — flatten ciente do risco)`,
      signal === "SIGINT" ? "sigint" : "sigterm",
      { flatten: true }
    );
    return;
  }

  if (signal === "SIGINT" && hasSlices(inventory)) {
    log(
      "Ctrl+C: parando SEM flatten lossy. Posição permanece. " +
        "2º Ctrl+C força liquidação (risco de prejuízo) ou use FLATTEN_ON_EXIT=true."
    );
  }

  void shutdown(
    signal === "SIGINT" ? "SIGINT (Ctrl+C)" : "SIGTERM",
    signal === "SIGINT" ? "sigint" : "sigterm",
    { flatten: false }
  );
}

async function maybeJupiterGate(notionalUsd: number): Promise<boolean> {
  if (!appConfig.useJupiterGate) return true;
  const q = await fetchJupiterQuote({
    side: "buy",
    mint: appConfig.mint,
    notionalUsd,
  });
  if (!q.ok) {
    jupiterFailStreak += 1;
    log(`[jupiter] quote fail: ${q.error} (streak=${jupiterFailStreak})`);
    return false;
  }
  jupiterFailStreak = 0;
  lastImpactPct = q.priceImpactPct;
  if (q.priceImpactPct > appConfig.maxImpactPct) {
    log(
      `[jupiter] impact ${q.priceImpactPct.toFixed(3)}% > max ${appConfig.maxImpactPct}% — skip compra`
    );
    return false;
  }
  appendEvent(paths, {
    type: "jupiter_quote",
    side: "buy",
    impact: q.priceImpactPct,
    route: q.routeLabel,
    notionalUsd,
  });
  return true;
}

async function doBuy(
  midUsd: number,
  level: number,
  notionalUsd: number,
  reason: string
): Promise<boolean> {
  const ok = await maybeJupiterGate(notionalUsd);
  if (!ok) return false;
  const bought = await fillBuy(midUsd, notionalUsd, reason);
  if (!bought.ok || !bought.fill) {
    const cls =
      bought.errorClass ?? classifyLiveError(bought.error ?? "buy falhou");
    log(
      `BUY falhou (L${level}) class=${liveErrorClassLabel(cls)}: ${bought.error}`
    );
    appendEvent(paths, {
      type: "slice_open_error",
      level,
      error: bought.error,
      terminalFailure: bought.terminalFailure ?? false,
      errorClass: cls,
    });
    if (isLiveExec() && !bought.dryRun) {
      jupiterFailStreak += 1;
      noteLiveExecOutcome(false, bought.terminalFailure ?? true, {
        side: "buy",
        errorClass: cls,
      });
    }
    // L1 Auto flat: agenda retry no cooldown (nunca silent stick).
    if (isAutoStrategy() && level === 1 && !hasSlices(inventory)) {
      noteL1Fail(cls, bought.error ?? "buy falhou");
    }
    return false;
  }
  // Sanity fill vs mid — rejeita/corrige 20–80× (sessão 134021 L2/L4).
  // Antes de noteLiveExecOutcome(true): abort sem mid/ref não conta sucesso.
  const sanity = sanitizeFillAgainstMid(bought.fill, midUsd, {
    maxRatio: appConfig.fillSanityMaxRatio,
  });
  let fillToRecord = sanity.fill;
  if (!sanity.ok) {
    appendEvent(paths, {
      type: "fill_sanity_reject",
      level,
      reason: sanity.reason,
      ratio: sanity.ratio,
      corrected: sanity.corrected,
      rawFillUsd: bought.fill.fillUsd,
      midUsd,
      correctedFillUsd: fillToRecord.fillUsd,
    });
    log(
      `FILL SANITY L${level}: ${sanity.reason}` +
        (sanity.corrected
          ? ` | grava fillCorrigido=${fillToRecord.fillUsd.toExponential(4)}`
          : " | ABORT gravação (sem mid/ref)")
    );
    if (!sanity.corrected) {
      // Tx pode ter landado — reconcile no próximo tick; não corrompe âncora.
      return false;
    }
  }
  noteLiveExecOutcome(true);
  jupiterFailStreak = 0;
  if (level === 1) {
    lastL1FailAtMs = 0;
    lastL1FailClass = null;
  }
  const slice = pushSlice(inventory, fillToRecord, level);
  lastBuyAtMs = fillToRecord.ts || Date.now();
  if (level >= 2) {
    rebuysSinceLastSell += 1;
  } else {
    // L1 (initial/reentry) reinicia contador de dump
    rebuysSinceLastSell = 0;
  }
  sinkSliceOpen(paths.sessionId, slice);
  appendEvent(paths, {
    type: "slice_open",
    level,
    fill: fillToRecord,
    dryRun: bought.dryRun,
    signature: fillToRecord.signature,
    sellRisePct: slice.sellRisePct,
    buyPriceUsdFill: slice.buyPriceUsd,
    rebuysSinceLastSell,
    inferredFromBalance: bought.inferredFromBalance ?? false,
    fillSanityCorrected: sanity.corrected,
  });
  const tag = isLiveExec()
    ? bought.dryRun
      ? "LIVE-DRY"
      : "LIVE"
    : "paper";
  const inferTag = bought.inferredFromBalance ? " (via ATA/sig)" : "";
  const sanityTag = sanity.corrected ? " [fill sanity]" : "";
  log(
    `BUY ${tag}${inferTag}${sanityTag} fatia L${level} @ mid=${fillToRecord.midUsd.toExponential(4)} fill=${fillToRecord.fillUsd.toExponential(4)} notional=$${fillToRecord.notionalUsd} fee=$${fillToRecord.feeUsd.toFixed(4)} SELL_${level}=${slice.sellRisePct}%${fillToRecord.signature ? ` sig=${fillToRecord.signature}` : ""} | ${reason}`
  );
  return true;
}

/**
 * Soma tokensRaw das fatias (live). Só usa soma se TODAS as fatias têm raw;
 * senão fallback tokensToRaw(total) — evita sub-cotar sell-all.
 */
function inventoryTokensRaw(): string {
  const n = inventory.slices.length;
  if (n === 0) return "0";
  let sum = 0n;
  let withRaw = 0;
  for (const s of inventory.slices) {
    if (s.tokensRaw && s.tokensRaw !== "0") {
      try {
        sum += BigInt(s.tokensRaw);
        withRaw += 1;
      } catch {
        /* ignore */
      }
    }
  }
  if (withRaw === n && sum > 0n) return sum.toString();
  return tokensToRaw(totalTokens(inventory));
}

/**
 * Amount raw p/ sell-all: preferir saldo on-chain (fonte da verdade).
 * Inventário só como fallback se RPC/chave falhar.
 */
async function resolveSellAllTokenAmountRaw(): Promise<{
  raw: string;
  source: "onchain" | "inventory";
}> {
  if (
    isLiveExec() &&
    !usesSimulatedSolWallet() &&
    hasPrivateKeyConfigured()
  ) {
    try {
      const conn = heliusConnection();
      const pub = publicKeyBase58(loadKeypairFromEnv());
      const bal = await getMintBalanceRaw(conn, pub, appConfig.mint);
      if (bal > 0n) {
        return { raw: bal.toString(), source: "onchain" };
      }
      if (bal === 0n) {
        return { raw: "0", source: "onchain" };
      }
    } catch {
      /* fallback inventário */
    }
  }
  return { raw: inventoryTokensRaw(), source: "inventory" };
}

/** Quote sell-all → SOL estimado. Paper/simulado: modelo; live real: Jupiter sempre. */
async function quoteSellAllSol(
  midUsd: number,
  tokenAmountRawOverride?: string
): Promise<{
  ok: boolean;
  solOut: number;
  detail: string;
  tokenAmountRaw?: string;
  amountSource?: "onchain" | "inventory" | "override";
}> {
  const tokens = totalTokens(inventory);
  if (!(tokens > 0) && !tokenAmountRawOverride) {
    return { ok: false, solOut: 0, detail: "sem tokens" };
  }

  // Live on-chain: sempre Jupiter (USE_JUPITER_GATE só afeta gate de COMPRA).
  if (isLiveExec() && !usesSimulatedSolWallet()) {
    let raw = tokenAmountRawOverride;
    let amountSource: "onchain" | "inventory" | "override" = "override";
    if (!raw) {
      const resolved = await resolveSellAllTokenAmountRaw();
      raw = resolved.raw;
      amountSource = resolved.source;
    }
    let tokenAmountRaw: bigint;
    try {
      tokenAmountRaw = BigInt(raw);
    } catch {
      tokenAmountRaw = 0n;
    }
    if (tokenAmountRaw <= 0n) {
      return {
        ok: false,
        solOut: 0,
        detail: `tokensRaw inválido/zerado (${amountSource})`,
        tokenAmountRaw: raw,
        amountSource,
      };
    }
    const q = await fetchJupiterQuote({
      side: "sell",
      mint: appConfig.mint,
      notionalUsd: 0,
      tokenAmountRaw,
      solPriceUsd: appConfig.solPriceUsd,
    });
    if (!q.ok) {
      return {
        ok: false,
        solOut: 0,
        detail: `jupiter sell-all fail: ${q.error}`,
        tokenAmountRaw: raw,
        amountSource,
      };
    }
    // Mínimo garantido, não o esperado (fallback = outAmount no parser).
    const guaranteedRaw =
      q.otherAmountThreshold && q.otherAmountThreshold !== "0"
        ? q.otherAmountThreshold
        : q.outAmount;
    const solOut = lamportsToSol(guaranteedRaw || "0");
    return {
      ok: solOut > 0,
      solOut,
      detail: `jupiter sell-all garantido≈${solOut.toFixed(6)} SOL (esperado ${lamportsToSol(q.outAmount || "0").toFixed(6)}) impact=${q.priceImpactPct.toFixed(3)}% raw=${raw} src=${amountSource}`,
      tokenAmountRaw: raw,
      amountSource,
    };
  }

  const fill = simulatePaperFill({
    side: "sell",
    midUsd,
    notionalUsd: 0,
    tokens,
    reason: "auto-quote-sell-all",
  });
  const solOut =
    typeof fill.costSol === "number" && fill.costSol > 0 ? fill.costSol : 0;
  return {
    ok: solOut > 0,
    solOut,
    detail: `paper quote sell-all ≈ ${solOut.toFixed(6)} SOL`,
  };
}

/** Sorteia próximos alvos de rebuy (queda % + lote SOL) após uma compra. */
function rollNextAutoTargets(): void {
  nextDropTargetPct = pickInRange(
    appConfig.autoDropPctMin,
    appConfig.autoDropPctMax
  );
  nextBuySol = pickInRange(appConfig.autoBuySolMin, appConfig.autoBuySolMax);
  appendEvent(paths, {
    type: "auto_next_targets",
    nextDropTargetPct,
    nextBuySol,
    operationCostSol,
  });
  log(
    `AUTO próximos alvos: drop≥${nextDropTargetPct.toFixed(2)}% | lote ${nextBuySol.toFixed(6)} SOL | custo op=${operationCostSol.toFixed(6)} / teto ${appConfig.autoMaxSol}`
  );
}

/**
 * Live: se a buy criou ATA nova do mint, soma rent ao custoOp (1×).
 * Rebuy com ATA já aberta: não recontabiliza. Paper/dry: skip.
 */
async function maybeAddFirstLegAtaRent(tag: string): Promise<void> {
  if (!isAutoStrategy()) return;
  if (ataRentInCostSol > 0) return; // já na op
  // Fill com deltas reais já inclui rent+fees no costSol — não duplicar.
  const lastEntry = inventory.slices[inventory.slices.length - 1]?.entry;
  if (lastEntry?.costSolIncludesFeesAndRent) return;
  if (!isLiveExec() || usesSimulatedSolWallet()) return;
  if (!hasPrivateKeyConfigured()) return;
  try {
    const conn = heliusConnection();
    const pub = publicKeyBase58(loadKeypairFromEnv());
    const { rentSol, accounts } = await mintTokenAccountsRentSol(
      conn,
      pub,
      appConfig.mint
    );
    if (!(rentSol > 0) || accounts.length === 0) return;
    ataRentInCostSol = rentSol;
    operationCostSol += rentSol;
    appendEvent(paths, {
      type: "auto_ata_rent_added",
      rentSol,
      accounts: accounts.map((a) => ({
        address: a.address,
        lamports: a.lamports,
        token2022: a.isToken2022,
      })),
      tag,
      operationCostSol,
    });
    log(
      `AUTO rent ATA 1ª perna +${rentSol.toFixed(9)} SOL no custoOp` +
        ` (${accounts.length} conta(s)${accounts.some((a) => a.isToken2022) ? " Token-2022" : ""})` +
        ` | custoOp=${operationCostSol.toFixed(6)} (${tag})`
    );
  } catch (err) {
    log(`AUTO rent ATA: falha ao medir (${tag}): ${String(err)}`);
  }
}

async function doAutoBuy(
  midUsd: number,
  notionalSol: number,
  reason: string
): Promise<boolean> {
  const notionalUsd = autoSolToNotionalUsd(notionalSol);
  /** SOL pós-clamp (nunca o lote planejado cru quando TRADE_USD_MAX corta o notional). */
  const effectiveSol = autoEffectiveBuySol(notionalSol);
  const level = sliceCount(inventory) + 1;

  // Antes da buy: ATA já existe? (rebuy / reentrada no mesmo mint → sem rent novo)
  let ataExistedBefore = ataRentInCostSol > 0;
  if (
    !ataExistedBefore &&
    isLiveExec() &&
    !usesSimulatedSolWallet() &&
    hasPrivateKeyConfigured()
  ) {
    try {
      const conn = heliusConnection();
      const pub = publicKeyBase58(loadKeypairFromEnv());
      ataExistedBefore = await mintAtaExists(conn, pub, appConfig.mint);
    } catch {
      ataExistedBefore = false;
    }
  }

  buyInFlight = true;
  let ok = false;
  try {
    ok = await doBuy(midUsd, level, notionalUsd, reason);
  } finally {
    buyInFlight = false;
  }
  if (!ok) return false;
  const last = inventory.slices[inventory.slices.length - 1];
  // Preferir costSol do fill (tx/paper real); fallback = SOL efetivo pós-clamp — NÃO planned.
  const spent =
    last && last.costSol > 0 ? last.costSol : effectiveSol;
  operationCostSol += spent;
  // Atualiza snapshot p/ não tratar esta buy como “manual” no próximo tick.
  if (last?.tokensRaw) {
    try {
      lastObservedMintRaw = inventoryClaimedRaw(inventory);
    } catch {
      /* ignore */
    }
  }
  try {
    lastObservedSol = await readSolBalance();
  } catch {
    /* ignore */
  }
  const clampNote =
    Math.abs(spent - notionalSol) > 1e-9
      ? ` (planejado ${notionalSol.toFixed(6)} → efetivo ${spent.toFixed(6)}; notional $${notionalUsd})`
      : "";
  // Paper + live dry-run: debita ledger simulado (caixa; lucro = custo da op).
  if (usesSimulatedSolWallet()) {
    applyPaperSolDelta(-spent);
    log(
      `AUTO SOL simulado após buy: ${getPaperSol().toFixed(6)} (−${spent.toFixed(6)}) | custo op=${operationCostSol.toFixed(6)}${clampNote}`
    );
  } else {
    log(
      `AUTO custo op após buy: ${operationCostSol.toFixed(6)} SOL (+${spent.toFixed(6)})${clampNote}`
    );
  }

  // Só se a buy criou ATA nova (não existia antes) — sem double-count no rebuy.
  if (!ataExistedBefore && ataRentInCostSol <= 0) {
    await maybeAddFirstLegAtaRent(reason);
  }

  rollNextAutoTargets();
  return true;
}

/** Reinicia ciclo Auto: zera custo da operação e alvos. */
function resetAutoCycle(): void {
  operationCostSol = 0;
  externalCostBlocksSell = false;
  externalCostTrustReason = "";
  ataRentInCostSol = 0;
  nextDropTargetPct = 0;
  nextBuySol = 0;
  initialBuyDone = false;
  lastBuyAtMs = 0;
  lastL1FailAtMs = 0;
  lastL1FailClass = null;
  l1FailCount = 0;
  // Pós-flat: próximo ciclo pode comprar L1 normalmente (seed só no boot).
  startedWithExistingBalance = false;
  oppPeakNetPct = -100;
}

/** Rebuys liberadas? Seed c/ saldo exige AUTO_ALLOW_REBUYS; start flat = sempre. */
function rebuysAllowedNow(): boolean {
  if (!startedWithExistingBalance) return true;
  return appConfig.autoAllowRebuys;
}

/**
 * Fill USD estimado p/ gate de rebuy (fill→fill, não mid).
 * Live: Jupiter buy quote; paper/sim: modelo paper no mid atual.
 */
async function probeBuyFillUsd(
  midUsd: number,
  notionalSol: number
): Promise<number | null> {
  if (!(midUsd > 0) || !(notionalSol > 0)) return null;
  try {
    const notionalUsd = autoSolToNotionalUsd(notionalSol);
    if (usesSimulatedSolWallet()) {
      const fill = simulatePaperFill({
        side: "buy",
        midUsd,
        notionalUsd,
        reason: "auto-probe-fill",
      });
      return fill.fillUsd > 0 ? fill.fillUsd : null;
    }
    const q = await fetchJupiterQuote({
      side: "buy",
      mint: appConfig.mint,
      notionalUsd,
      solPriceUsd: appConfig.solPriceUsd,
    });
    if (!q.ok) return null;
    const scale = 10 ** effectiveTokenDecimals();
    const tokens = Number(BigInt(q.outAmount || "0")) / scale;
    if (!(tokens > 0)) return null;
    return notionalUsd / tokens;
  } catch {
    return null;
  }
}

/**
 * Live Auto: se ATA mint já tem saldo no boot → seed inventário + custoOp.
 * Sem L1; sell-only até AUTO_ALLOW_REBUYS.
 */
async function seedInventoryFromExistingAta(): Promise<void> {
  if (!isAutoStrategy()) return;
  if (!isLiveExec() || usesSimulatedSolWallet()) return;
  if (!hasPrivateKeyConfigured()) return;
  try {
    const conn = heliusConnection();
    const pub = publicKeyBase58(loadKeypairFromEnv());
    const bal = await getMintBalanceRaw(conn, pub, appConfig.mint);
    const solNow = await readSolBalance();
    lastObservedMintRaw = bal;
    lastObservedSol = solNow;
    if (bal <= 0n) {
      log("AUTO seed: ATA mint vazia — start normal (L1 quando flat)");
      return;
    }

    const est = await estimateSolSpentForMintIncrease({
      conn,
      ownerBase58: pub,
      mint: appConfig.mint,
      tokenDeltaRaw: bal,
      solBefore: null,
      solNow,
      midUsd: lastTick?.priceUsd ?? 0,
      sigLimit: 100,
    });

    // Rent ATA já existente entra no custo (1×), se mensurável.
    let rentSol = 0;
    try {
      const rent = await mintTokenAccountsRentSol(conn, pub, appConfig.mint);
      rentSol = rent.rentSol;
    } catch {
      rentSol = 0;
    }

    const costSol = Math.max(0, est.costSol);
    if (!(costSol > 0)) {
      log(
        `AUTO seed: custo SOL estimado = 0 (${est.source}: ${est.detail}) — sell BLOQUEADO até SEED_COST_SOL`
      );
    }
    if (est.partialCoverageScaled || est.blockProfitSell) {
      log(
        `AUTO seed: trust=${est.trust} cov=${(est.coverageRatio * 100).toFixed(1)}%` +
          ` — ${est.trustReason}` +
          ` (tok+ ${est.coveredTokenRaw ?? "?"} / alvo ${est.targetTokenRaw ?? bal.toString()})`
      );
    }
    const fill = buildExternalBuyFill({
      tokensRaw: bal,
      costSol,
      midUsd: lastTick?.priceUsd ?? 0,
      reason: `seed_existing_ata:${est.source}:${est.trust}`,
      signature: est.signatures?.[0],
    });
    const abs = absorbExternalTokens(inventory, bal, fill);
    if (!abs.absorbed) {
      log(`AUTO seed: surplus não absorvido (${abs.detail ?? "?"})`);
      return;
    }

    operationCostSol = totalCostSol(inventory);
    if (rentSol > 0 && ataRentInCostSol <= 0) {
      ataRentInCostSol = rentSol;
      operationCostSol += rentSol;
    }
    applyExternalCostTrust(est);
    initialBuyDone = true;
    startedWithExistingBalance = true;
    lastBuyAtMs = Date.now();
    rollNextAutoTargets();

    appendEvent(paths, {
      type: "auto_seed_existing_balance",
      balRaw: bal.toString(),
      costSol,
      rentSol,
      operationCostSol,
      estimateSource: est.source,
      estimateDetail: est.detail,
      trust: est.trust,
      trustReason: est.trustReason,
      blockProfitSell: est.blockProfitSell,
      coverageRatio: est.coverageRatio,
      allowRebuys: appConfig.autoAllowRebuys,
      inventory: inventorySummary(inventory),
    });
    log(
      `AUTO seed saldo ATA: tokensRaw=${bal.toString()} custo≈${costSol.toFixed(6)} SOL` +
        (rentSol > 0 ? ` +rent ${rentSol.toFixed(9)}` : "") +
        ` (${est.source}: ${est.detail}) → custoOp=${operationCostSol.toFixed(6)}` +
        ` | trust=${est.trust}` +
        (est.blockProfitSell ? " | SELL BLOQUEADO até confirmação custo" : "") +
        ` | ${inventorySummary(inventory)}` +
        (appConfig.autoAllowRebuys
          ? " | recompras ON"
          : " | sell-only até Permitir recompras")
    );
  } catch (err) {
    log(`AUTO seed ATA: falhou — ${String(err)}`);
    // Falha de seed com bag on-chain desconhecida → bloqueia sell por segurança.
    externalCostBlocksSell = true;
    externalCostTrustReason = `seed falhou: ${String(err)}`;
  }
}

/** Aplica trust do estimate ao gate de sell (0.9.19). Bloqueio é sticky. */
function applyExternalCostTrust(est: {
  trust: string;
  trustReason: string;
  blockProfitSell: boolean;
}): void {
  if (est.blockProfitSell) {
    externalCostBlocksSell = true;
    externalCostTrustReason = est.trustReason;
  } else if (!externalCostBlocksSell) {
    externalCostTrustReason = est.trustReason;
  }
  // trusted NÃO limpa bloqueio prévio — só SEED_COST_SOL / SEED_ACCEPT_ESTIMATE / flat.
}

/**
 * Se seed/manual bloqueou sell: SEED_COST_SOL / SEED_ACCEPT_ESTIMATE liberam.
 * Relê knobs a cada tick (UI Save → env do child / reload config).
 */
function refreshExternalCostUnlockFromConfig(): void {
  if (!externalCostBlocksSell) return;
  const manual = appConfig.seedCostSol;
  if (manual > 0) {
    const before = operationCostSol;
    operationCostSol = Math.max(operationCostSol, manual);
    // Garante fatia/ledger alinhados ao piso manual quando inventário existe.
    if (hasSlices(inventory)) {
      const invCost = totalCostSol(inventory);
      if (manual > invCost && inventory.slices.length > 0) {
        const top = inventory.slices[inventory.slices.length - 1]!;
        const bump = manual - invCost;
        top.costSol = (top.costSol ?? 0) + bump;
        syncOperationCostFromInventory();
        if (ataRentInCostSol > 0) {
          operationCostSol = totalCostSol(inventory) + ataRentInCostSol;
        }
      }
    }
    externalCostBlocksSell = false;
    externalCostTrustReason = `SEED_COST_SOL=${manual} liberou sell`;
    log(
      `AUTO seed unlock: SEED_COST_SOL=${manual.toFixed(6)}` +
        (operationCostSol !== before
          ? ` → custoOp ${before.toFixed(6)}→${operationCostSol.toFixed(6)}`
          : ` | custoOp=${operationCostSol.toFixed(6)}`) +
        " — sell-all por lucro liberado"
    );
    appendEvent(paths, {
      type: "auto_seed_cost_unlocked",
      via: "SEED_COST_SOL",
      seedCostSol: manual,
      operationCostSol,
    });
    return;
  }
  if (appConfig.seedAcceptEstimate) {
    externalCostBlocksSell = false;
    externalCostTrustReason =
      "SEED_ACCEPT_ESTIMATE — estimativa conservadora aceita";
    log(
      `AUTO seed unlock: SEED_ACCEPT_ESTIMATE=true → aceita custoOp=${operationCostSol.toFixed(6)} (já max/pad)`
    );
    appendEvent(paths, {
      type: "auto_seed_cost_unlocked",
      via: "SEED_ACCEPT_ESTIMATE",
      operationCostSol,
    });
  }
}

/**
 * Live Auto: ATA mint ↑ sem buy do bot → absorve fatia + custo SOL estimado.
 */
async function detectAndAbsorbExternalBuys(midUsd: number): Promise<boolean> {
  if (!isAutoStrategy()) return false;
  if (!isLiveExec() || usesSimulatedSolWallet()) return false;
  if (!hasPrivateKeyConfigured()) return false;
  if (buyInFlight) return false;
  try {
    const conn = heliusConnection();
    const pub = publicKeyBase58(loadKeypairFromEnv());
    let bal: bigint;
    try {
      bal = await getMintBalanceRaw(conn, pub, appConfig.mint);
    } catch (err) {
      // Retry já dentro de getMintBalanceRaw — ainda falhou: soft, sem throw.
      log(
        `[auto-manual] balance mint fetch falhou (backoff/retry esgotado): ${String(err).slice(0, 140)}`
      );
      appendEvent(paths, {
        type: "auto_manual_balance_fetch_fail",
        side: "mint",
        error: String(err),
      });
      return false;
    }
    const solNow = await readSolBalanceSoft();
    if (solNow == null) {
      log(
        "[auto-manual] balance SOL fetch falhou após retry — skip detect neste tick (sem hard-fail)"
      );
      appendEvent(paths, {
        type: "auto_manual_balance_fetch_fail",
        side: "sol",
        error: "readSolBalanceSoft=null",
      });
      // Mantém lastObserved* — não zera âncora por blip de RPC.
      return false;
    }
    const claimed = inventoryClaimedRaw(inventory);

    // Drop/shrink já coberto por reconcile; aqui só surplus.
    if (bal > claimed) {
      const delta = bal - claimed;
      const est = await estimateSolSpentForMintIncrease({
        conn,
        ownerBase58: pub,
        mint: appConfig.mint,
        tokenDeltaRaw: delta,
        solBefore: lastObservedSol,
        solNow,
        midUsd,
        sigLimit: 80,
      });
      let fill = buildExternalBuyFill({
        tokensRaw: delta,
        costSol: est.costSol,
        midUsd,
        reason: `manual_buy:${est.source}:${est.trust}`,
        signature: est.signatures?.[0],
      });
      const sanity = sanitizeFillAgainstMid(fill, midUsd, {
        maxRatio: appConfig.fillSanityMaxRatio,
      });
      if (!sanity.ok) {
        appendEvent(paths, {
          type: "fill_sanity_reject",
          level: "manual",
          reason: sanity.reason,
          ratio: sanity.ratio,
          corrected: sanity.corrected,
          rawFillUsd: fill.fillUsd,
          midUsd,
        });
        log(`[auto-manual] FILL SANITY: ${sanity.reason}`);
        if (!sanity.corrected) return false;
        fill = sanity.fill;
      }
      const abs = absorbExternalTokens(inventory, bal, fill);
      if (abs.absorbed) {
        const added = abs.costSol ?? est.costSol;
        syncOperationCostFromInventory();
        applyExternalCostTrust(est);
        initialBuyDone = true;
        lastBuyAtMs = Date.now();
        // Compra manual mid-session NÃO força sell-only (prefs: Adriano pode
        // adicionar capital ao vivo). Só seed de boot faz isso.
        rollNextAutoTargets();
        appendEvent(paths, {
          type: "auto_manual_buy_absorbed",
          level: abs.sliceLevel,
          tokenDeltaRaw: abs.tokenDeltaRaw,
          costSol: added,
          operationCostSol,
          estimateSource: est.source,
          estimateDetail: est.detail,
          trust: est.trust,
          trustReason: est.trustReason,
          blockProfitSell: est.blockProfitSell,
          coverageRatio: est.coverageRatio,
          inventory: inventorySummary(inventory),
          fillSanityCorrected: sanity.corrected,
        });
        log(
          `AUTO compra manual detectada: +${delta.toString()} raw ≈ ${added.toFixed(6)} SOL` +
            ` (${est.source}: ${est.detail}) → custoOp=${operationCostSol.toFixed(6)}` +
            ` | trust=${est.trust}` +
            (est.blockProfitSell || externalCostBlocksSell
              ? " | SELL BLOQUEADO até confirmação custo"
              : "") +
            ` | ${inventorySummary(inventory)}`
        );
        lastObservedMintRaw = bal;
        lastObservedSol = solNow;
        return true;
      }
    }

    lastObservedMintRaw = bal;
    lastObservedSol = solNow;
    return false;
  } catch (err) {
    // Nunca hard-fail a sessão por detect — só log + próximo tick.
    log(`[auto-manual] detect falhou (soft): ${String(err)}`);
    appendEvent(paths, {
      type: "auto_manual_detect_soft_fail",
      error: String(err),
    });
    return false;
  }
}

/**
 * Após sell-all flat: fecha ATA vazia (follow-up). Loga SOL recuperado.
 * Jupiter swap = VersionedTransaction — close na mesma tx não é append seguro.
 */
async function closeEmptyAtaAfterFlat(reason: string): Promise<{
  rentRecoveredSol: number;
  ok: boolean;
  detail: string;
}> {
  if (!isLiveExec() || usesSimulatedSolWallet()) {
    return {
      rentRecoveredSol: 0,
      ok: true,
      detail: "paper/sim — sem close ATA on-chain",
    };
  }
  if (!hasPrivateKeyConfigured()) {
    return {
      rentRecoveredSol: 0,
      ok: false,
      detail: "sem PRIVATE_KEY — close ATA skip",
    };
  }
  const result = await closeEmptyMintAta({
    dryRun: appConfig.liveDryRun,
  });
  appendEvent(paths, {
    type: "auto_ata_close",
    reason,
    ok: result.ok,
    skipped: result.skipped ?? false,
    rentRecoveredSol: result.rentRecoveredSol,
    signature: result.signature,
    closedAccounts: result.closedAccounts,
    detail: result.detail,
    pumpUserAccountSkipped: true,
  });
  log(`AUTO ATA close: ${result.detail}`);
  if (result.ok && result.rentRecoveredSol > 0) {
    log(
      `AUTO ATA close: +${result.rentRecoveredSol.toFixed(9)} SOL rent recuperado` +
        (result.signature ? ` sig=${result.signature}` : "")
    );
    clearAtaRentFromCost(`ata_close:${reason}`);
  } else if (result.ok) {
    // Já inexistente / dry-run: limpa componente contábil (próximo ciclo não herda).
    clearAtaRentFromCost(`ata_close_ok:${reason}`);
  }
  // Close falhou (ok=false): mantém rent no custoOp até recuperar.
  return {
    rentRecoveredSol: result.rentRecoveredSol,
    ok: result.ok,
    detail: result.detail,
  };
}

/**
 * Vende inventário Auto: paper = 1 fill agregado; live = **1 swap** do saldo
 * on-chain (quote fresco + gate pré-send e em cada retry). Não fatia LIFO
 * (mid≠fill acumulava prejuízo vs quoteSellAll único). Fallback multi-fatia
 * só se 1-tx impossível e aborta após N se projeção não cobre custo+margem.
 */
async function sellAllAuto(
  midUsd: number,
  reason: string,
  opts?: { forceExit?: boolean }
): Promise<{
  ok: boolean;
  solReceived: number;
  exitAnchorUsd?: number;
  /** Gate fresco falhou / degradou → hold (não enviou). */
  abortedGate?: boolean;
  /** Sequência abortada por projeção deficitária. */
  abortedSequence?: boolean;
  /** SOL recuperado no close da ATA vazia (follow-up). */
  ataRentRecoveredSol?: number;
}> {
  if (!hasSlices(inventory)) return { ok: true, solReceived: 0 };
  const costAtSell = operationCostSol;

  // Paper / live dry-run: um fill agregado + ledger simulado
  if (usesSimulatedSolWallet()) {
    const slices = drainSlicesLIFO(inventory);
    const tokens = slices.reduce((s, x) => s + x.tokens, 0);
    const exit = await fillSell(midUsd, tokens, null, reason);
    if (!exit.ok || !exit.fill) {
      // devolve em ordem cronológica (oldest → newest)
      inventory.slices.push(...[...slices].reverse());
      return { ok: false, solReceived: 0 };
    }
    const solReceived =
      typeof exit.fill.costSol === "number" && exit.fill.costSol > 0
        ? exit.fill.costSol
        : 0;
    const exitAnchorUsd =
      exit.fill.fillUsd > 0
        ? exit.fill.fillUsd
        : exit.fill.midUsd > 0
          ? exit.fill.midUsd
          : midUsd;
    applyPaperSolDelta(solReceived);
    for (const slice of slices) {
      const share = tokens > 0 ? slice.tokens / tokens : 0;
      const partial: PaperFill = {
        ...exit.fill,
        id: `${exit.fill.id}-${slice.level}`,
        tokens: slice.tokens,
        notionalUsd: exit.fill.notionalUsd * share,
        feeUsd: exit.fill.feeUsd * share,
        costSol: solReceived * share,
      };
      recordSliceTrade(slice, partial, reason);
      sinkSliceClose(paths.sessionId, slice.id, partial.id);
    }
    appendEvent(paths, {
      type: "auto_sell_all",
      reason,
      solReceived,
      exitAnchorUsd,
      solBalance: getPaperSol(),
      operationCostSol: costAtSell,
      slices: slices.length,
      mode: "aggregated",
    });
    log(
      `AUTO SELL ALL +${solReceived.toFixed(6)} SOL → custo op=${costAtSell.toFixed(6)} | saldo sim=${getPaperSol().toFixed(6)}`
    );
    return { ok: true, solReceived, exitAnchorUsd };
  }

  // Live real: UMA venda do inventário total (saldo on-chain).
  // Jupiter: quote fresco por attempt; gate margem em cada attempt (não reusa tx).
  const amount = await resolveSellAllTokenAmountRaw();
  let amountRawBn = 0n;
  try {
    amountRawBn = BigInt(amount.raw);
  } catch {
    amountRawBn = 0n;
  }
  if (amountRawBn <= 0n) {
    // Mint zerado: limpa fantasmas sem queimar fee.
    const dropped = drainSlicesLIFO(inventory);
    syncOperationCostFromInventory();
    appendEvent(paths, {
      type: "auto_sell_all_ghost",
      reason,
      dropped: dropped.length,
      amountSource: amount.source,
    });
    log(
      `AUTO sell-all: saldo mint=0 (${amount.source}) — ${dropped.length} fatia(s) fantasma descartada(s)`
    );
    return { ok: true, solReceived: 0, exitAnchorUsd: midUsd };
  }

  let fresh = await quoteSellAllSol(midUsd, amount.raw);
  let gate = operationProfitGate(fresh.solOut, costAtSell);
  // fetch failed / RPC: retenta no sell — não soft-stop com bag.
  if (!fresh.ok && isTransientQuoteError(fresh.detail)) {
    const extraTries = Math.max(1, appConfig.jupiterQuoteRetries);
    for (let t = 1; t <= extraTries && !fresh.ok; t++) {
      const delay = appConfig.jupiterQuoteRetryBaseMs * 2 ** (t - 1);
      log(
        `AUTO sell-all quote rede fail — retry ${t}/${extraTries} em ${delay}ms (${fresh.detail})`
      );
      await sleep(delay);
      fresh = await quoteSellAllSol(midUsd, amount.raw);
      gate = operationProfitGate(fresh.solOut, costAtSell);
    }
  }
  // forceExit (opp SL/time/trailing): gate de lucro NÃO bloqueia a saída —
  // só exige quote fresco válido (rota existe). Sem isso, o stop vira bag.
  if (!fresh.ok || (!gate.ok && !opts?.forceExit)) {
    const transient = !fresh.ok && isTransientQuoteError(fresh.detail);
    appendEvent(paths, {
      type: transient
        ? "auto_sell_quote_still_failing"
        : "auto_sell_all_hold_degraded",
      stage: "pre_send",
      reason,
      quoteOk: fresh.ok,
      quoteSol: fresh.solOut,
      gate: gate.detail,
      costSol: costAtSell,
      amountRaw: amount.raw,
      amountSource: amount.source,
      transient,
    });
    log(
      transient
        ? `AUTO sell-all: quote ainda falhou após retries (${fresh.detail}) — posição intacta, retenta no tick`
        : `AUTO hold pré-send: quote degradou — ${fresh.ok ? gate.detail : fresh.detail}`
    );
    return { ok: false, solReceived: 0, abortedGate: true };
  }

  const slicesSnapshot = [...inventory.slices];
  const tokens = totalTokens(inventory);
  log(
    `AUTO SELL ALL 1-tx: raw=${amount.raw} (${amount.source}) quote≈${fresh.solOut.toFixed(6)} vs custo ${costAtSell.toFixed(6)}${opts?.forceExit ? " [forceExit opp]" : ""} | ${gate.detail}`
  );

  // Gate no quote fresco de CADA attempt (retry inclusivo) — evita SICLA:
  // confirm só no attempt 3 com solOut < custo após quote pré-send ok.
  const swapMarginGate: LivePreSendGate = ({
    attempt,
    outAmount,
    otherAmountThreshold,
  }) => {
    const solOut = lamportsToSol(
      otherAmountThreshold && otherAmountThreshold !== "0"
        ? otherAmountThreshold
        : outAmount
    );
    if (opts?.forceExit) {
      return solOut > 0
        ? { ok: true }
        : { ok: false, detail: "forceExit: quote fresco zerado" };
    }
    const retryGate = autoSellRetryMarginGate(solOut, costAtSell, attempt);
    if (!retryGate.ok) {
      return { ok: false, detail: retryGate.detail };
    }
    return { ok: true };
  };

  // reserve=0 → vende o mint inteiro (sell-all); clamp só ao bal on-chain.
  const exit = await fillSell(midUsd, tokens, amount.raw, reason, {
    reserveTokensRaw: 0n,
    preSendGate: swapMarginGate,
  });

  if (!exit.ok || !exit.fill) {
    if (exit.abortedGate) {
      appendEvent(paths, {
        type: "auto_sell_all_hold_degraded",
        stage: "swap_retry_gate",
        reason,
        error: exit.error,
        attempts: exit.attempts,
        costSol: costAtSell,
        amountRaw: amount.raw,
        quoteSolPreSend: fresh.solOut,
      });
      log(
        `AUTO hold no retry/swap: quote fresco não cobre custo+margem` +
          (exit.attempts != null ? ` (attempt=${exit.attempts})` : "") +
          ` — ${exit.error ?? "gate"}`
      );
      return { ok: false, solReceived: 0, abortedGate: true };
    }
    if (exit.ghostInventory) {
      const dropped = drainSlicesLIFO(inventory);
      syncOperationCostFromInventory();
      appendEvent(paths, {
        type: "auto_sell_all_ghost",
        reason,
        dropped: dropped.length,
        error: exit.error,
      });
      log(
        `AUTO sell-all fantasma no send: ${dropped.length} fatia(s) descartada(s) — ${exit.error ?? ""}`
      );
      return { ok: true, solReceived: 0, exitAnchorUsd: midUsd };
    }
    {
      const sellCls = classifyLiveError(exit.error ?? "sell-all falhou");
      noteLiveExecOutcome(false, exit.terminalFailure ?? true, {
        side: "sell",
        errorClass: sellCls,
      });
    }
    if (exit.terminalFailure) {
      lastSellFailAtMs = Date.now();
    }
    appendEvent(paths, {
      type: "auto_sell_all_error",
      reason,
      error: exit.error,
      signature: exit.signature,
      terminalFailure: exit.terminalFailure ?? true,
      quoteSol: fresh.solOut,
      costSol: costAtSell,
      attempts: exit.attempts,
    });
    log(
      `AUTO SELL ALL 1-tx FALHOU: ${exit.error ?? "desconhecido"}` +
        (exit.signature ? ` sig=${exit.signature}` : "") +
        (exit.terminalFailure ? " [terminal]" : "")
    );
    await reconcileLiveInventory(`auto_sell_all_fail:${reason}`);
    return { ok: false, solReceived: 0 };
  }

  noteLiveExecOutcome(true);
  lastSellFailAtMs = 0;
  const solReceived =
    typeof exit.fill.costSol === "number" && exit.fill.costSol > 0
      ? exit.fill.costSol
      : 0;
  const exitAnchorUsd =
    exit.fill.fillUsd > 0
      ? exit.fill.fillUsd
      : exit.fill.midUsd > 0
        ? exit.fill.midUsd
        : midUsd;

  // Sucesso: drena todas as fatias e rateia o fill no ledger.
  inventory.slices = [];
  for (const slice of slicesSnapshot) {
    const share = tokens > 0 ? slice.tokens / tokens : 0;
    const partial: PaperFill = {
      ...exit.fill,
      id: `${exit.fill.id}-L${slice.level}`,
      tokens: slice.tokens,
      notionalUsd: exit.fill.notionalUsd * share,
      feeUsd: exit.fill.feeUsd * share,
      costSol: solReceived * share,
      tokensRaw: slice.tokensRaw ?? undefined,
    };
    recordSliceTrade(slice, partial, reason);
  }
  syncOperationCostFromInventory();
  await reconcileLiveInventory(`auto_sell_all_ok`);

  const tag = exit.dryRun ? "LIVE-DRY" : "LIVE";
  appendEvent(paths, {
    type: "auto_sell_all",
    reason,
    solReceived,
    exitAnchorUsd,
    operationCostSol: costAtSell,
    slices: slicesSnapshot.length,
    mode: "one_shot",
    amountRaw: amount.raw,
    amountSource: amount.source,
    quoteSolPreSend: fresh.solOut,
    signature: exit.signature ?? exit.fill.signature,
    dryRun: exit.dryRun,
  });
  log(
    `AUTO SELL ALL ${tag} 1-tx +${solReceived.toFixed(6)} SOL (quote ${fresh.solOut.toFixed(6)}) → custo ${costAtSell.toFixed(6)} | fatias=${slicesSnapshot.length}` +
      (exit.signature || exit.fill.signature
        ? ` sig=${exit.signature ?? exit.fill.signature}`
        : "")
  );

  // Safety: se ainda restou inventário após reconcile (parcial on-chain raro),
  // tenta fallback LIFO com abort por projeção — sem reutilizar quote pré-send.
  if (hasSlices(inventory)) {
    return await sellAllAutoSliceFallback(
      midUsd,
      reason,
      costAtSell,
      solReceived,
      exitAnchorUsd,
      opts?.forceExit
    );
  }

  // Flat on-chain: fecha ATA vazia (follow-up; Jupiter VersionedTx sem append seguro).
  const ataClose = await closeEmptyAtaAfterFlat(reason);
  return {
    ok: true,
    solReceived,
    exitAnchorUsd,
    ataRentRecoveredSol: ataClose.rentRecoveredSol,
  };
}

/**
 * Fallback raro: inventário residual após 1-tx (clamp/órfão). Vende LIFO com
 * quote fresco por fatia; aborta após N se projeção não cobre custo+margem.
 */
async function sellAllAutoSliceFallback(
  midUsd: number,
  reason: string,
  costAtStart: number,
  solAlready: number,
  exitAnchorUsd: number | undefined,
  forceExit?: boolean
): Promise<{
  ok: boolean;
  solReceived: number;
  exitAnchorUsd?: number;
  abortedSequence?: boolean;
  ataRentRecoveredSol?: number;
}> {
  let solReceived = solAlready;
  let soldCount = 0;
  let anchor = exitAnchorUsd;
  log(
    `AUTO sell-all fallback fatias (residual) — solJá=${solAlready.toFixed(6)} resto=${inventorySummary(inventory)}`
  );

  while (hasSlices(inventory)) {
    // Re-quote resto + abort gate (nunca reusa quoteSellAll inicial).
    if (soldCount >= 1 && !forceExit) {
      const remQ = await quoteSellAllSol(midUsd);
      const abort = shouldAbortPartialSellAll({
        slicesSold: soldCount,
        solAccumulated: solReceived,
        operationCostAtStart: costAtStart,
        remainingQuoteSol: remQ.ok ? remQ.solOut : 0,
      });
      if (abort.abort) {
        syncOperationCostFromInventory();
        appendEvent(paths, {
          type: "auto_sell_all_aborted",
          reason: abort.reason,
          solReceived,
          soldCount,
          remaining: sliceCount(inventory),
          projectedSol: abort.projectedSol,
        });
        log(`AUTO ${abort.reason}`);
        await reconcileLiveInventory(`auto_sell_abort:${reason}`);
        return {
          ok: false,
          solReceived,
          exitAnchorUsd: anchor,
          abortedSequence: true,
        };
      }
    }

    const slice = lastSlice(inventory);
    if (!slice) break;
    const sold = await sellOneSlice(slice, midUsd, `${reason}:fallback`);
    if (!sold.ok) {
      if (sold.ghostInventory) {
        popSlice(inventory);
        syncOperationCostFromInventory();
        continue;
      }
      syncOperationCostFromInventory();
      await reconcileLiveInventory(`auto_sell_partial:${reason}`);
      appendEvent(paths, {
        type: "auto_sell_partial",
        reason,
        solReceived,
        soldCount,
        operationCostSolNow: operationCostSol,
        operationCostSolAtStart: costAtStart,
        remaining: sliceCount(inventory),
      });
      return { ok: soldCount > 0 || solAlready > 0, solReceived, exitAnchorUsd: anchor };
    }
    popSlice(inventory);
    soldCount += 1;
    solReceived += sold.solReceived ?? 0;
    if (sold.exitAnchorUsd && sold.exitAnchorUsd > 0) {
      anchor = sold.exitAnchorUsd;
    }
    await reconcileLiveInventory(`auto_sold_L${slice.level}`);
  }

  syncOperationCostFromInventory();
  appendEvent(paths, {
    type: "auto_sell_all",
    reason,
    solReceived,
    exitAnchorUsd: anchor,
    operationCostSol: costAtStart,
    mode: "slice_fallback",
    soldCount,
  });
  let ataRentRecoveredSol = 0;
  if (!hasSlices(inventory)) {
    const ataClose = await closeEmptyAtaAfterFlat(`${reason}:fallback`);
    ataRentRecoveredSol = ataClose.rentRecoveredSol;
  }
  return {
    ok: true,
    solReceived,
    exitAnchorUsd: anchor,
    ataRentRecoveredSol,
  };
}

async function runAutoTick(
  tick: MarketTick,
  opts?: { midDegraded?: boolean }
): Promise<void> {
  // 1º tick: seed saldo ATA existente (precisa de mid p/ fallback de custo).
  if (!seedAttempted) {
    seedAttempted = true;
    lastTick = tick;
    await seedInventoryFromExistingAta();
  }

  // Compra manual mid-session (ATA ↑) → inventário + custoOp antes do gate.
  if (!opts?.midDegraded) {
    await detectAndAbsorbExternalBuys(tick.priceUsd);
  }
  // UI: SEED_COST_SOL / SEED_ACCEPT_ESTIMATE liberam sell bloqueado (0.9.19).
  refreshExternalCostUnlockFromConfig();

  const solBalance = await readSolBalance();
  let quoteOk = false;
  let quoteSell = 0;
  if (hasSlices(inventory)) {
    let q = await quoteSellAllSol(tick.priceUsd);
    // Holding (esp. underwater/AUTO_MAX): rede fail → mais uma leva de retries
    // no tick — não soft-stop / não ficar só no heartbeat.
    if (!q.ok && isTransientQuoteError(q.detail)) {
      const extra = Math.max(1, Math.min(2, appConfig.jupiterQuoteRetries));
      for (let t = 1; t <= extra && !q.ok; t++) {
        const delay = appConfig.jupiterQuoteRetryBaseMs * 2 ** (t - 1);
        if (pollCount === 1 || pollCount % 3 === 0) {
          log(
            `[auto] jupiter sell-all retry ${t}/${extra} em ${delay}ms` +
              ` (${q.detail}) — holding, não soft-stop`
          );
        }
        await sleep(delay);
        q = await quoteSellAllSol(tick.priceUsd);
      }
    }
    quoteOk = q.ok;
    quoteSell = q.solOut;
    if (!q.ok && (pollCount === 1 || pollCount % 3 === 0)) {
      log(
        `[auto] ${q.detail}` +
          (isTransientQuoteError(q.detail)
            ? " — retenta no próximo tick"
            : "")
      );
    }
  }

  // Probe fill p/ drop rebuy fill→fill (evita falso −24% mid≠fill).
  let probeFillUsd: number | null = null;
  if (hasSlices(inventory) && !opts?.midDegraded) {
    const probeSol =
      nextBuySol > 0 ? nextBuySol : appConfig.autoBuySolMin;
    probeFillUsd = await probeBuyFillUsd(tick.priceUsd, probeSol);
    if (probeFillUsd == null && pollCount % 5 === 0) {
      log(
        "AUTO probe fill indisponível — drop usa mid (fallback); rebuy pode ser conservador/agressivo"
      );
    }
  }

  let decision = evaluateAuto(tick, inventory, {
    operationCostSol,
    solBalance,
    quoteSellAllSol: quoteSell,
    quoteOk,
    nowMs: Date.now(),
    lastBuyAtMs,
    initialBuyDone: initialBuyDone || hasSlices(inventory),
    lastExitUsd: lastExitUsd > 0 ? lastExitUsd : 0,
    nextDropTargetPct: nextDropTargetPct > 0 ? nextDropTargetPct : null,
    nextBuySol: nextBuySol > 0 ? nextBuySol : null,
    probeFillUsd,
    allowRebuys: rebuysAllowedNow(),
    externalCostBlocksSell,
  });

  // ── Opportunity (padrão vencedor): gate de entrada + saídas cirúrgicas ──
  let oppForceExit = false;
  if (isOppStrategy()) {
    await refreshSolPriceIfOpp();
    const held = hasSlices(inventory);
    if (held && quoteOk && operationCostSol > 0 && !externalCostBlocksSell) {
      const netPct = (quoteSell / operationCostSol - 1) * 100;
      if (netPct > oppPeakNetPct) oppPeakNetPct = netPct;
      const exit = evaluateOpportunityExit({
        netPct,
        peakNetPct: oppPeakNetPct,
        heldMs: oldestHeldMs(),
        cfg: {
          takeProfitPct: oppTakeProfitPct,
          stopLossPct: oppStopLossPct,
          timeStopMs: PROFILE_PARAMS[oppProfile].timeStopMs,
          trailingArmPct: appConfig.oppTrailingArmPct,
          trailingGivebackPp: appConfig.oppTrailingGivebackPp,
          breakevenArmPct: appConfig.oppBreakevenArmPct,
          breakevenFloorPct: appConfig.oppBreakevenFloorPct,
        },
      });
      if (exit.sell) {
        oppForceExit = true;
        oppPendingExitKind = exit.kind;
        decision = { action: "sell_all", reason: exit.reason };
        appendEvent(paths, {
          type: "opp_exit_trigger",
          kind: exit.kind as OpportunityExitKind,
          netPct,
          peakNetPct: oppPeakNetPct,
          heldMs: oldestHeldMs(),
          quoteSellAllSol: quoteSell,
          operationCostSol,
        });
        log(`OPP SAÍDA ${exit.kind}: ${exit.reason}`);
      } else if (decision.action === "sell_all") {
        // Gate Auto venderia com +1%; opp espera o alvo do padrão.
        decision = { action: "hold", reason: exit.reason };
      } else if (decision.action === "rebuy" && !appConfig.oppAllowRebuy && !PROFILE_PARAMS[oppProfile].allowRebuy) {
        decision = {
          action: "hold",
          reason: `${exit.reason} | opp single-shot: recompra OFF (OPP_ALLOW_REBUY)`,
        };
      }
    } else if (held && decision.action === "rebuy" && !appConfig.oppAllowRebuy && !PROFILE_PARAMS[oppProfile].allowRebuy) {
      decision = {
        action: "hold",
        reason: "opp single-shot: recompra OFF (OPP_ALLOW_REBUY) — só saída",
      };
    }

    if (!held && !opts?.midDegraded) {
      // Flat: NUNCA compra imediata — só com padrão vencedor confirmado.
      try {
        const candles = await fetchOpportunityCandles(tick);
        const verdict = evaluateOpportunity(candles, flowFromTick(tick), {
          minVol10Usd: appConfig.oppMinVol10Usd,
          minTrend10Pct: appConfig.oppMinTrend10Pct,
          minDipPct: appConfig.oppMinDipPct,
          maxDipPct: appConfig.oppMaxDipPct,
          minScore: appConfig.oppMinScore,
          strongScore: appConfig.oppStrongScore,
          minBurstVolAccel: appConfig.oppMinBurstVolAccel,
          minBurstBuyPressure: appConfig.oppMinBurstBuyPressure,
          weakBurstMinScore: appConfig.oppWeakBurstMinScore,
          requireVolAccelBurst: appConfig.oppRequireVolAccelBurst,
          v2: appConfig.oppV2,
          minAmplitudePct: appConfig.oppMinAmplitudePct,
          minMicroDipPct: appConfig.oppMinMicroDipPct,
          maxMicroDipPct: appConfig.oppMaxMicroDipPct,
          maxPosInRange: appConfig.oppMaxPosInRange,
        });
        const nowMs = Date.now();
        if (nowMs - oppLastSnapshotEventAtMs >= 30_000 || verdict.pass) {
          oppLastSnapshotEventAtMs = nowMs;
          appendEvent(paths, {
            type: "opp_snapshot",
            pass: verdict.pass,
            strong: verdict.strong,
            score: verdict.score,
            fails: verdict.fails,
            metrics: verdict.metrics,
            priceUsd: tick.priceUsd,
          });
        }
        if (!verdict.pass) {
          if (pollCount === 1 || pollCount % 5 === 0) {
            log(`OPP aguardando padrão: ${verdict.detail}`);
          }
          return;
        }
        // Pós hard-stop (paper SAKURA: reentrou 4s após stop e perdeu de
        // novo): cooldown duro + 1ª reentrada só com score reforçado.
        if (oppPostStopGuard) {
          const sinceStopMs = nowMs - oppLastStopAtMs;
          if (sinceStopMs < appConfig.oppStopCooldownMs) {
            if (pollCount % 5 === 0) {
              log(
                `OPP cooldown pós-stop: ${Math.ceil((appConfig.oppStopCooldownMs - sinceStopMs) / 1000)}s restantes — sem reentrada-vingança (score ${verdict.score})`
              );
            }
            return;
          }
          if (verdict.score < appConfig.oppPostStopMinScore) {
            if (pollCount % 5 === 0) {
              log(
                `OPP reentrada pós-stop exige score ≥${appConfig.oppPostStopMinScore} (atual ${verdict.score}) — aguarda`
              );
            }
            return;
          }
        }
        // Pós take-profit (paper LUIGI T3: reentrou 4s após TP e tomou
        // stop em 26s): cooldown duro — pós-win é o momento mais volátil.
        if (
          oppLastTpAtMs > 0 &&
          nowMs - oppLastTpAtMs < appConfig.oppTpCooldownMs
        ) {
          if (pollCount % 5 === 0) {
            log(
              `OPP cooldown pós-TP: ${Math.ceil((appConfig.oppTpCooldownMs - (nowMs - oppLastTpAtMs)) / 1000)}s restantes — sem chasing pós-win (score ${verdict.score})`
            );
          }
          return;
        }
        // Janela viva de reentrada: expirou → só padrão FORTE reabre.
        const sinceExitMs = lastExitAtMs > 0 ? nowMs - lastExitAtMs : 0;
        if (
          lastExitAtMs > 0 &&
          appConfig.oppReentryWindowMs > 0 &&
          sinceExitMs > appConfig.oppReentryWindowMs &&
          !verdict.strong
        ) {
          if (pollCount % 5 === 0) {
            log(
              `OPP reentrada fora da janela viva (${Math.round(sinceExitMs / 60000)}min > ${Math.round(appConfig.oppReentryWindowMs / 60000)}min) e score ${verdict.score} não é forte (≥${appConfig.oppStrongScore}) — aguarda`
            );
          }
          return;
        }
        if (verdict.candleTs === oppLastEntryCandleTs) {
          if (pollCount % 5 === 0)
            log("OPP padrão OK mas mesmo candle da última entrada — aguardando candle novo (anti snapshot defasado)");
          return;
        }
        if (Date.now() / 1000 - verdict.candleTs > 150) {
          if (pollCount % 5 === 0)
            log(`OPP snapshot defasado: candle há ${(Date.now() / 1000 - verdict.candleTs).toFixed(0)}s — sem entrada`);
          return;
        }
        // Gate último swap (auditoria fill×tick 2026-12-19): mid defasado
        // >2% do último swap real ou swap velho (>60s) = sem entrada.
        // Fail-closed em erro de feed.
        {
          const pool = (tick.pairAddress || appConfig.poolAddress || "").trim();
          let swap = null;
          try {
            swap = pool ? await fetchLastSwap(pool, appConfig.mint) : null;
          } catch (e) {
            if (pollCount % 5 === 0)
              log(`OPP gate swap: feed falhou (${String(e)}) — sem entrada (fail-closed)`);
            return;
          }
          const ageS = swap ? (Date.now() - swap.tsMs) / 1000 : Infinity;
          const divPct =
            swap && tick.priceUsd > 0
              ? (tick.priceUsd / swap.priceUsd - 1) * 100
              : NaN;
          if (!swap || ageS > 60 || !(Math.abs(divPct) <= 2)) {
            if (pollCount % 5 === 0)
              log(
                `OPP gate swap: mid vs último swap div=${Number.isFinite(divPct) ? divPct.toFixed(2) + "%" : "—"} idade=${Number.isFinite(ageS) ? ageS.toFixed(0) + "s" : "—"} — sem entrada (preço defasado)`
              );
            return;
          }
          log(
            `OPP gate swap OK: div=${divPct.toFixed(2)}% idade=${ageS.toFixed(0)}s swapPx=${swap.priceUsd.toExponential(4)} kind=${swap.kind}`
          );
        }
        oppLastEntryCandleTs = verdict.candleTs;
        oppProfile = verdict.profile;
        oppStopLossPct = verdict.stopLossPct;
        oppTakeProfitPct = verdict.takeProfitPct;
        const scale =
          PROFILE_PARAMS[oppProfile].lotScaleOnWin && oppWinStreak > 0
            ? Math.min(2, 1 + 0.5 * oppWinStreak)
            : 1;
        const wantSol =
          (verdict.strong ? appConfig.oppBuySolStrong : appConfig.oppBuySol) *
          scale;
        const budgetLeft = Math.max(
          0,
          appConfig.autoMaxSol - operationCostSol
        );
        const free = Math.max(0, solBalance - appConfig.autoSolReserve);
        const sizeSol = Math.min(wantSol, budgetLeft, free);
        if (!(sizeSol >= Math.min(wantSol, appConfig.oppBuySol) * 0.999)) {
          if (pollCount % 5 === 0) {
            log(
              `OPP padrão OK mas lote não cabe: want=${wantSol} budget=${budgetLeft.toFixed(6)} free=${free.toFixed(6)} (teto AUTO_MAX_SOL=${appConfig.autoMaxSol})`
            );
          }
          return;
        }
        decision = {
          action: "buy_initial",
          reason: `${verdict.detail} → compra ${sizeSol.toFixed(6)} SOL${verdict.strong ? " (FORTE)" : ""}`,
          notionalSol: sizeSol,
        };
        log(`OPP ENTRADA: ${decision.reason}`);
        oppPostStopGuard = false;
      } catch (err) {
        if (pollCount === 1 || pollCount % 5 === 0) {
          log(`OPP snapshot indisponível — sem entrada (fail-closed): ${String(err)}`);
        }
        return;
      }
    }
  }

  // Mid free degradado (lastTick/fill): sell Jupiter segue; compra no mid stale = risco.
  if (
    opts?.midDegraded &&
    (decision.action === "buy_initial" || decision.action === "rebuy")
  ) {
    if (pollCount === 1 || pollCount % 5 === 0) {
      log(
        `AUTO mid degradado — bloqueia ${decision.action} (só sell/hold até feed OK)`
      );
    }
    return;
  }

  if (decision.action === "buy_initial" && decision.notionalSol) {
    const coolLeft = l1RetryCooldownLeftMs();
    if (coolLeft > 0) {
      if (pollCount === 1 || pollCount % 3 === 0) {
        log(
          `AUTO L1 cooldown ${coolLeft}ms` +
            (lastL1FailClass
              ? ` (último: ${liveErrorClassLabel(lastL1FailClass)})`
              : "") +
            ` — FLAT, retenta em breve (fails=${l1FailCount})`
        );
      }
      return;
    }
    const ok = await doAutoBuy(
      tick.priceUsd,
      decision.notionalSol,
      decision.reason
    );
    if (ok) {
      initialBuyDone = true;
      lastL1FailAtMs = 0;
      lastL1FailClass = null;
      // L1 aberta — limpa âncora de reentrada
      lastExitUsd = 0;
    }
  } else if (decision.action === "rebuy" && decision.notionalSol) {
    await doAutoBuy(tick.priceUsd, decision.notionalSol, decision.reason);
  } else if (decision.action === "sell_all") {
    if (sellCooldownActive()) {
      const left = appConfig.liveSellCooldownMs - (Date.now() - lastSellFailAtMs);
      if (pollCount % 3 === 0) {
        log(
          `AUTO sell cooldown ${left}ms (LIVE_SELL_COOLDOWN_MS) — evita re-send/fee após falha terminal`
        );
      }
      return;
    }
    const costBefore = operationCostSol;

    // Revalidar gate com quote fresco imediatamente antes do send.
    // Quote do evaluateAuto pode ter envelhecido (stale / impact / mid≠fill).
    // Rede/fetch failed → retry no tick (não soft-stop); gate ruim → hold.
    let pre = await quoteSellAllSol(tick.priceUsd);
    let preGate = operationProfitGate(pre.solOut, costBefore);
    if (!pre.ok && isTransientQuoteError(pre.detail)) {
      const extraTries = Math.max(1, appConfig.jupiterQuoteRetries);
      for (let t = 1; t <= extraTries && !pre.ok; t++) {
        const delay = appConfig.jupiterQuoteRetryBaseMs * 2 ** (t - 1);
        log(
          `AUTO sell quote rede/RPC fail — retry ${t}/${extraTries} em ${delay}ms` +
            ` (${pre.detail}) — não soft-stop`
        );
        appendEvent(paths, {
          type: "auto_sell_quote_retry",
          stage: "pre_send_tick",
          attempt: t,
          detail: pre.detail,
        });
        await sleep(delay);
        pre = await quoteSellAllSol(tick.priceUsd);
        preGate = operationProfitGate(pre.solOut, costBefore);
      }
    }
    if (!pre.ok || (!preGate.ok && !oppForceExit)) {
      const transient = !pre.ok && isTransientQuoteError(pre.detail);
      appendEvent(paths, {
        type: transient
          ? "auto_sell_quote_still_failing"
          : "auto_sell_all_hold_degraded",
        stage: "pre_send_tick",
        quoteOk: pre.ok,
        quoteSol: pre.solOut,
        gate: preGate.detail,
        costSol: costBefore,
        priorReason: decision.reason,
        transient,
      });
      if (transient) {
        log(
          `AUTO sell: quote ainda falhou após retries (${pre.detail}) —` +
            ` mantém posição, retenta no próximo tick (não soft-stop)`
        );
      } else {
        log(
          `AUTO hold: quote degradou antes do send — ${pre.ok ? preGate.detail : pre.detail}`
        );
      }
      return;
    }

    const sold = await sellAllAuto(tick.priceUsd, decision.reason, {
      forceExit: oppForceExit,
    });
    if (sold.abortedGate) {
      // Já logado em sellAllAuto — posição intacta.
      return;
    }
    if (sold.ok && !hasSlices(inventory)) {
      // Rent recuperado no close ATA conta no Δ econômico vs custoOp (que incluía rent).
      const rentBack = sold.ataRentRecoveredSol ?? 0;
      const economicReceived = sold.solReceived + rentBack;
      const win = economicReceived > costBefore;
      const exitRef =
        sold.exitAnchorUsd && sold.exitAnchorUsd > 0
          ? sold.exitAnchorUsd
          : tick.priceUsd;
      appendEvent(paths, {
        type: win ? "auto_op_win" : "auto_op_miss",
        operationCostSol: costBefore,
        solReceived: sold.solReceived,
        ataRentRecoveredSol: rentBack,
        economicReceived,
        exitAnchorUsd: exitRef,
        mode: "one_shot",
      });
      if (win) {
        autoOpWins += 1;
        log(
          `AUTO LUCRO OP OK #${autoOpWins}: recebido ${sold.solReceived.toFixed(6)}` +
            (rentBack > 0 ? ` +rent ${rentBack.toFixed(9)}` : "") +
            ` = ${economicReceived.toFixed(6)} > custo ${costBefore.toFixed(6)}`
        );
      } else {
        log(
          `AUTO LUCRO OP FALHOU: recebido ${sold.solReceived.toFixed(6)}` +
            (rentBack > 0 ? ` +rent ${rentBack.toFixed(9)}` : "") +
            ` = ${economicReceived.toFixed(6)} ≤ custo ${costBefore.toFixed(6)} — reinicia ciclo (sem reentrada no topo)`
        );
      }
      // Flat: zera custo/alvos.
      resetAutoCycle();
      lastExitUsd = exitRef;
      lastExitAtMs = Date.now();
      if (isOppStrategy() && oppPendingExitKind === "hard_stop") {
        oppLastStopAtMs = lastExitAtMs;
        oppPostStopGuard = true;
        log(
          `OPP hard-stop flat: cooldown ${Math.round(appConfig.oppStopCooldownMs / 60000)}min + reentrada só score ≥${appConfig.oppPostStopMinScore}`
        );
      }
      if (isOppStrategy()) oppWinStreak = win ? oppWinStreak + 1 : 0;
      if (isOppStrategy() && oppPendingExitKind === "take_profit") {
        oppLastTpAtMs = lastExitAtMs;
        log(
          `OPP take-profit flat: cooldown ${Math.round(appConfig.oppTpCooldownMs / 60000)}min anti chasing pós-win`
        );
      }
      oppPendingExitKind = null;

      // Rodada única ON + lucro: encerra sessão — sem reentrada / novas compras.
      if (win && appConfig.autoSingleRound) {
        appendEvent(paths, {
          type: "auto_single_round_done",
          operationCostSol: costBefore,
          solReceived: sold.solReceived,
          ataRentRecoveredSol: rentBack,
          economicReceived,
          exitAnchorUsd: exitRef,
          autoOpWins,
        });
        log(
          `AUTO rodada única ON — 1 lucro OK (#${autoOpWins}); encerrando sessão (sem reentrada / novas compras)`
        );
        await shutdown(
          "AUTO rodada única: 1 LUCRO OP OK — fim da sessão",
          "auto_single_round",
          { flatten: false }
        );
        return;
      }

      // OFF (default): guarda exit e sorteia drop de reentrada (não compra imediata).
      rollNextAutoTargets();
      appendEvent(paths, {
        type: "auto_flat_await_reentry",
        lastExitUsd,
        nextDropTargetPct,
        win,
      });
      log(
        `AUTO FLAT — aguarda reentrada drop≥${nextDropTargetPct.toFixed(2)}% ` +
          `(range ${appConfig.autoDropPctMin}–${appConfig.autoDropPctMax}) ` +
          `vs exit=${lastExitUsd.toExponential(4)} (não compra imediata)`
      );
    } else if (hasSlices(inventory)) {
      // Parcial / abort / falha: custo já syncado; próximo tick só vende se quote fresco passa gate.
      log(
        `AUTO sell incompleto${sold.abortedSequence ? " (seqüência abortada)" : ""}: ` +
          `solRecebido=${sold.solReceived.toFixed(6)} | custoOp agora=${operationCostSol.toFixed(6)} | ${inventorySummary(inventory)}`
      );
    }
  } else if (pollCount === 1 || pollCount % 5 === 0) {
    log(
      `auto tick px=${tick.priceUsd.toExponential(4)} SOL=${solBalance.toFixed(6)} custoOp=${operationCostSol.toFixed(6)} ` +
        `alvoDrop=${nextDropTargetPct > 0 ? nextDropTargetPct.toFixed(2) + "%" : "—"} ` +
        `${inventorySummary(inventory)} | ${decision.reason}`
    );
  }
}

async function runGridTick(
  tick: MarketTick,
  opts?: { midDegraded?: boolean }
): Promise<void> {
  // Recovery: mid subiu X% desde fill da última compra → zera contador de dump
  // (só com mid fresco — lastTick stale não deve resetar anti-cascata)
  const topSlice = inventory.slices[inventory.slices.length - 1];
  if (
    !opts?.midDegraded &&
    topSlice &&
    appConfig.dumpRecoveryPct > 0 &&
    tick.priceUsd >=
      topSlice.buyPriceUsd * (1 + appConfig.dumpRecoveryPct / 100)
  ) {
    if (rebuysSinceLastSell > 0) {
      appendEvent(paths, {
        type: "dump_recovery_reset",
        rebuysSinceLastSell,
        fill: topSlice.buyPriceUsd,
        price: tick.priceUsd,
        dumpRecoveryPct: appConfig.dumpRecoveryPct,
      });
      rebuysSinceLastSell = 0;
    }
  }

  const decision = evaluateGrid(
    tick,
    inventory,
    initialBuyDone,
    oldestHeldMs(),
    {
      lastExitUsd,
      nowMs: Date.now(),
      lastBuyAtMs,
      rebuysSinceLastSell,
    }
  );

  // Mid free degradado: não comprar/reentrar no lastTick stale; sell+BE Jupiter ok.
  if (
    opts?.midDegraded &&
    (decision.action === "buy_initial" ||
      decision.action === "reentry" ||
      decision.action === "rebuy")
  ) {
    if (pollCount === 1 || pollCount % 5 === 0) {
      log(
        `Grade mid degradado — bloqueia ${decision.action} (só sell/hold até feed OK)`
      );
    }
    return;
  }

  if (decision.action === "buy_initial" || decision.action === "reentry") {
    const ok = await doBuy(
      tick.priceUsd,
      decision.level ?? 1,
      decision.notionalUsd ?? appConfig.initialBuyUsd,
      decision.reason
    );
    if (ok) {
      initialBuyDone = true;
      lastExitUsd = 0;
    }
  } else if (
    decision.action === "rebuy" &&
    decision.level &&
    decision.notionalUsd
  ) {
    await doBuy(
      tick.priceUsd,
      decision.level,
      decision.notionalUsd,
      decision.reason
    );
  } else if (decision.action === "sell_slice") {
    // Peek — fatia só sai após sell OK (heartbeat não mostra FLAT no meio do Jupiter).
    const slice = lastSlice(inventory);
    if (!slice) return;

    if (sellCooldownActive()) {
      const left = appConfig.liveSellCooldownMs - (Date.now() - lastSellFailAtMs);
      if (pollCount % 3 === 0) {
        log(
          `Sell cooldown ${left}ms após falha terminal (LIVE_SELL_COOLDOWN_MS) — mantém L${slice.level}`
        );
      }
      return;
    }

    const be = await checkSellBreakeven(slice);
    appendEvent(paths, {
      type: be.ok ? "slice_sell_breakeven_ok" : "slice_sell_breakeven_hold",
      level: slice.level,
      reason: decision.reason,
      solOut: be.solOut,
      costSol: be.costSol,
      feeBufferSol: be.feeBufferSol,
      netSol: be.netSol,
      netUsd: be.netUsd,
      minProfitSol: be.minProfitSol,
      minProfitUsd: be.minProfitUsd,
      quoteOk: be.quoteOk,
      route: be.routeLabel,
      impact: be.priceImpactPct,
      detail: be.detail,
    });
    if (!be.ok) {
      log(be.detail);
      return;
    }
    log(be.detail);

    const sold = await sellOneSlice(slice, tick.priceUsd, decision.reason);
    if (!sold.ok) {
      if (sold.ghostInventory) {
        popSlice(inventory);
        syncOperationCostFromInventory();
        log(
          `Fatia fantasma L${slice.level} descartada (mint saldo=0 on-chain) | ${inventorySummary(inventory)}`
        );
        appendEvent(paths, {
          type: "slice_ghost_dropped",
          level: slice.level,
          inventory: inventorySummary(inventory),
          reason: decision.reason,
        });
        await reconcileLiveInventory(`ghost_L${slice.level}`);
        // Sem âncora de reentrada: não houve venda real.
        return;
      }
      log(
        `Sell live falhou L${slice.level} — fatia mantida, sessão continua (${inventorySummary(inventory)})` +
          (sold.signature ? ` lastSig=${sold.signature}` : "") +
          ` | liveFailStreak=${liveExecFailStreak}`
      );
      appendEvent(paths, {
        type: "slice_sell_deferred",
        level: slice.level,
        signature: sold.signature,
        terminalFailure: sold.terminalFailure ?? false,
        inventory: inventorySummary(inventory),
        liveExecFailStreak,
      });
    } else {
      popSlice(inventory);
      rebuysSinceLastSell = 0;
      await reconcileLiveInventory(`sold_L${slice.level}`);
      noteFlatExitAnchor(sold.exitAnchorUsd);
    }
  } else if (decision.action === "flatten_all") {
    await flattenAll(decision.reason);
  } else if (pollCount === 1 || pollCount % 5 === 0) {
    log(
      `tick px=${tick.priceUsd.toExponential(4)} liq=$${tick.liquidityUsd.toFixed(0)} ` +
        `${inventorySummary(inventory)} | ${decision.reason}`
    );
  }
}

/**
 * Mid free falhou, mas há posição: reusa lastTick ou fill da última fatia.
 * Gate de venda live já é Jupiter — não bloquear quote/sell por mid down.
 */
function tickFallbackWhileHolding(midErr: unknown): MarketTick | null {
  if (!hasSlices(inventory)) return null;
  if (lastTick && lastTick.priceUsd > 0) {
    log(
      `[feed] mid falhou (${String(midErr)}); holding → reusa lastTick ` +
        `src=${lastTick.source} px=${lastTick.priceUsd.toExponential(4)} ` +
        `(sell gate = Jupiter)`
    );
    // NÃO re-carimbar: ts original + stale/liquidez desconhecida.
    // Kill de liquidez não usa dado velho; compras ficam bloqueadas.
    return { ...lastTick, stale: true, liquidityKnown: false };
  }
  const top = lastSlice(inventory);
  const px = top?.buyPriceUsd ?? 0;
  if (!(px > 0)) return null;
  log(
    `[feed] mid falhou (${String(midErr)}); holding sem lastTick → ` +
      `fallback fill L${top!.level} px=${px.toExponential(4)} (sell gate = Jupiter)`
  );
  return {
    ts: lastTick?.ts ?? 0,
    stale: true,
    priceUsd: px,
    liquidityUsd: 0,
    liquidityKnown: false,
    quoteReserveSol: null,
    volumeH1Usd: null,
    pairAddress: appConfig.poolAddress || null,
    source: lastTick?.source ?? "dexscreener",
  };
}

async function onTick(): Promise<void> {
  if (shuttingDown || tickInFlight) return;
  tickInFlight = true;
  try {
    let tick: MarketTick;
    let midDegraded = false;
    try {
      tick = await fetchMarketTick(appConfig.mint);
    } catch (midErr) {
      const fb = tickFallbackWhileHolding(midErr);
      if (!fb) {
        // FLAT Auto: mid fail não mata nem gruda — só adia L1 até feed OK.
        if (isAutoStrategy() && !hasSlices(inventory)) {
          if (pollCount === 0 || pollCount % 3 === 0) {
            log(
              `[feed] mid falhou (FLAT Auto) — L1 adiada; retenta quando feed OK` +
                (lastL1FailClass
                  ? ` | último L1 fail=${liveErrorClassLabel(lastL1FailClass)}`
                  : "") +
                ` | ${String(midErr).slice(0, 120)}`
            );
          }
          appendEvent(paths, {
            type: "mid_fail_flat_l1_deferred",
            error: String(midErr),
            l1FailCount,
            lastL1FailClass,
          });
          return;
        }
        throw midErr;
      }
      tick = fb;
      midDegraded = true;
      appendEvent(paths, {
        type: "mid_degraded_holding",
        error: String(midErr),
        fallbackPx: tick.priceUsd,
        source: tick.source,
      });
    }
    // Liquidez desconhecida ou tick velho = degradado p/ COMPRA
    // (sell/hold seguem; gate de venda é quote Jupiter fresco).
    if (
      !midDegraded &&
      (tick.liquidityKnown === false ||
        tick.stale ||
        Date.now() - tick.ts > appConfig.tickMaxAgeMs)
    ) {
      midDegraded = true;
      if (pollCount === 0 || pollCount % 5 === 0) {
        log(
          `[feed] tick sem liquidez confiável/stale (src=${tick.source} liqKnown=${tick.liquidityKnown} idade=${Date.now() - tick.ts}ms) — compras bloqueadas, sell/hold ok`
        );
      }
    }
    if (!tick.stale) lastTick = tick;
    pollCount += 1;
    if (!midDegraded) {
      pushLiqSample(liqHistory, tick);
    }

    const kill = evaluateKillSwitch({
      tick,
      sessionStartedAt: startedAt,
      pnlUsd: metrics.pnlUsd,
      lossesStreak,
      liqHistory,
      lastRpcOkAt,
      jupiterFailStreak,
      liveExecFailStreak,
      lastImpactPct,
      hasOpenInventory: hasSlices(inventory),
    });
    // rpc_stale + bag: soft-pause (não kill). Compras off; sell se gate; resume no RPC.
    if (kill.softPause && kill.reason === "rpc_stale" && hasSlices(inventory)) {
      if (pollCount === 1 || pollCount % 3 === 0) {
        log(
          `RPC soft-pause (holding): ${kill.detail} | KILL_FLATTEN=false —` +
            ` não encerra; tenta sell se gate; resume quando RPC OK`
        );
      }
      appendEvent(paths, {
        type: "rpc_stale_soft_pause",
        detail: kill.detail,
        inventory: inventorySummary(inventory),
        lastRpcOkAt,
      });
      // midDegraded bloqueia buys; sell Jupiter segue se quote/gate ok.
      if (isAutoStrategy()) {
        await runAutoTick(tick, { midDegraded: true });
      } else {
        await runGridTick(tick, { midDegraded: true });
      }
      return;
    }
    if (kill.kill) {
      // live_exec_fail: NUNCA flatten lossy (parar é o ponto — evitar mais fee).
      // rpc_stale com bag já tratado acima (soft-pause).
      const doFlat =
        kill.reason === "live_exec_fail" ? false : appConfig.killFlatten;
      log(
        `KILL-SWITCH: ${kill.reason} — ${kill.detail}` +
          (doFlat
            ? " | KILL_FLATTEN=true → flatten (pode ser lossy)"
            : " | KILL_FLATTEN=false → para SEM flatten (posição permanece)")
      );
      appendEvent(paths, {
        type: "kill",
        ...kill,
        killFlatten: doFlat,
        liveExecFailStreak,
      });
      await shutdown(`kill-switch:${kill.reason}`, kill.reason, {
        flatten: doFlat,
      });
      return;
    }

    if (isAutoStrategy()) {
      await runAutoTick(tick, { midDegraded });
    } else {
      await runGridTick(tick, { midDegraded });
    }
  } catch (err) {
    log(`[tick] erro: ${String(err)}`);
    appendEvent(paths, { type: "tick_error", error: String(err) });
  } finally {
    tickInFlight = false;
  }
}

async function ensurePoolResolved(): Promise<void> {
  const mint = (appConfig.mint || "").trim();
  if (!mint) {
    throw new Error("MINT obrigatório — informe o mint do token.");
  }
  const existing = (appConfig.poolAddress || "").trim();
  if (existing) {
    const check = await assertPoolMatchesMint(existing, mint);
    setPoolAddress(existing, { auto: false });
    log(`POOL_ADDRESS manual: ${existing}`);
    log(`POOL↔MINT OK: ${formatPoolMintCheck(check)}`);
    return;
  }
  log(`POOL_ADDRESS vazio — resolvendo melhor par SOL p/ mint ${mint}…`);
  const resolved = await resolveBestSolPool(mint);
  setPoolAddress(resolved.poolAddress, { auto: true });
  log(`POOL auto-resolvido: ${formatResolvedPool(resolved)}`);
}

async function main(): Promise<void> {
  assertModeSafe();

  paths = createSessionStore();
  metrics = createMetrics(paths.sessionId, appConfig.mint);

  const modeLabel = appConfig.mode.toUpperCase();
  const stratLabel = isOppStrategy()
    ? "OPPORTUNITY (padrão vencedor)"
    : isAutoStrategy()
      ? "AUTO (custo da operação)"
      : "grade DCA fatias";
  log(`=== micro-scalp-lab ${modeLabel} · ${stratLabel} ===`);
  log(`session=${paths.sessionId}`);

  try {
    await ensurePoolResolved();
    // Triagem anti-honeypot + decimals reais + round-trip (live) antes de comprar.
    await screenMintBeforeTrading(log);
  } catch (err) {
    log(`[boot] pool resolve FALHOU: ${String(err)}`);
    appendEvent(paths, {
      type: "pool_resolve_fail",
      mint: appConfig.mint,
      error: String(err),
    });
    throw err;
  }

  log(
    `MODE=${modeLabel} | STRATEGY=${appConfig.strategy} | MINT=${appConfig.mint} | pool=${appConfig.poolAddress}${appConfig.poolResolvedAuto ? " (auto)" : ""}`
  );
  const sessMin = appConfig.sessionMaxMs / 60000;
  const sessLabel =
    sessMin >= 1
      ? `${sessMin.toFixed(sessMin >= 10 ? 0 : 1)} min`
      : `${Math.round(appConfig.sessionMaxMs / 1000)}s`;
  log(
    `Sessão máx: ${sessLabel} | poll=${appConfig.pollIntervalMs}ms | TRADE clamp $${appConfig.tradeUsdMin}–$${appConfig.tradeUsdMax} (TRADE_USD_MAX)`
  );
  if (isAutoStrategy()) {
    resetPaperSol(appConfig.autoPaperSolStart);
    log(`Auto: ${formatAutoSummary()}`);
    if (isOppStrategy()) log(`Opp: ${formatOpportunitySummary()}`);
    log(
      `Lucro Auto (0.9.22): KILL_MIN_QUOTE_SOL UI; tooltips; cov completa → txs; incerto → HOLD até SEED_COST_SOL/ACCEPT; teto AUTO_MAX_SOL=${appConfig.autoMaxSol}`
    );
  } else {
    log(`Grade: ${formatGridSummary()}`);
  }
  log(
    `Fee modelo venue=${appConfig.venueFeePct}%/lado | slip=${appConfig.modelSlipPct}% | BE informativo=${effectiveFeeFloorPct()}%`
  );
  log(
    `Kill: minLiq=$${appConfig.minLiqUsd} | drop=${appConfig.liqDropPct}%/${appConfig.liqDropWindowMs}ms | DD=−$${appConfig.maxDrawdownUsd} | KILL_FLATTEN=${appConfig.killFlatten}`
  );
  log(
    `Anti-cascata: REBUY_COOLDOWN_MS=${appConfig.rebuyCooldownMs} | MAX_REBUYS_PER_DUMP=${appConfig.maxRebuysPerDump} | DUMP_RECOVERY_PCT=${appConfig.dumpRecoveryPct} | REENTRY_DROP_PCT=${appConfig.reentryDropPct}`
  );
  log(`Fonte preço: ${appConfig.priceSource} | Jupiter gate: ${appConfig.useJupiterGate}`);
  log(
    `Breakeven sell: ${appConfig.useSellBreakevenGate ? "ON" : "OFF"} | MIN_PROFIT_SOL=${appConfig.minProfitSol} | MIN_PROFIT_USD=${appConfig.minProfitUsd} | feeBuf=${appConfig.sellFeeBufferSol} SOL | SOL_PRICE_USD=${appConfig.solPriceUsd}`
  );
  log(
    `Exit Ctrl+C: flatten=${appConfig.flattenOnExit || appConfig.flattenForce ? "ON (env)" : "OFF (default)"} | FLATTEN_ON_EXIT=${appConfig.flattenOnExit} | FLATTEN_FORCE=${appConfig.flattenForce} | 2º Ctrl+C força flatten`
  );
  if (appConfig.mode === "live") {
    log(
      `Live: swap=${appConfig.jupiterSwapUrl} | dryRun=${appConfig.liveDryRun || !appConfig.hasPrivateKey} | jitoTip=${appConfig.useJitoTip} | key=${appConfig.hasPrivateKey ? "presente" : "ausente"}`
    );
    log(
      `Live confirm: retries=${appConfig.liveSwapRetries} backoff=${appConfig.liveRetryBackoffMs}ms timeout=${appConfig.liveConfirmTimeoutMs}ms (sig+ATA se expire; fee cap=${appConfig.livePriorityFeeCapLamports})`
    );
    log(
      `Live anti-perda: LIVE_EXEC_FAIL_MAX=${appConfig.liveExecFailMax} | LIVE_SELL_COOLDOWN_MS=${appConfig.liveSellCooldownMs} | AUTO_L1_RETRY_COOLDOWN_MS=${appConfig.autoL1RetryCooldownMs} | SESSION_MAX flatten=KILL_FLATTEN(${appConfig.killFlatten})`
    );
    log("AVISO: live usa /swap/v1 (não Ultra /order — fee alta em token <24h).");
  } else {
    log("Paper default — sem assinatura. Ctrl+C para parar (sem flatten lossy).");
  }

  appendEvent(paths, {
    type: "session_start",
    config: {
      mode: appConfig.mode,
      strategy: appConfig.strategy,
      mint: appConfig.mint,
      poolAddress: appConfig.poolAddress,
      poolResolvedAuto: appConfig.poolResolvedAuto,
      initialBuyUsd: appConfig.initialBuyUsd,
      rebuyLadder: appConfig.rebuyLadder,
      sellRiseByLevel: appConfig.sellRiseByLevel,
      tradeUsdMin: appConfig.tradeUsdMin,
      tradeUsdMax: appConfig.tradeUsdMax,
      sessionMaxMs: appConfig.sessionMaxMs,
      minLiqUsd: appConfig.minLiqUsd,
      maxDrawdownUsd: appConfig.maxDrawdownUsd,
      liveDryRun: appConfig.liveDryRun,
      hasPrivateKey: appConfig.hasPrivateKey,
      useSellBreakevenGate: appConfig.useSellBreakevenGate,
      minProfitSol: appConfig.minProfitSol,
      minProfitUsd: appConfig.minProfitUsd,
      sellFeeBufferSol: appConfig.sellFeeBufferSol,
      grid: formatGridSummary(),
      auto: isAutoStrategy() ? formatAutoSummary() : undefined,
      opportunity: isOppStrategy() ? formatOpportunitySummary() : undefined,
      autoBuySolMin: appConfig.autoBuySolMin,
      autoBuySolMax: appConfig.autoBuySolMax,
      autoDropPctMin: appConfig.autoDropPctMin,
      autoDropPctMax: appConfig.autoDropPctMax,
      autoMaxSol: appConfig.autoMaxSol,
      autoSingleRound: appConfig.autoSingleRound,
      autoAllowRebuys: appConfig.autoAllowRebuys,
      startedWithExistingBalance,
      externalCostBlocksSell,
      externalCostTrustReason: externalCostTrustReason || undefined,
      seedCostSol: appConfig.seedCostSol,
      seedAcceptEstimate: appConfig.seedAcceptEstimate,
    },
  });

  await onTick();

  pollTimer = setInterval(() => {
    void onTick();
  }, appConfig.pollIntervalMs);

  heartbeatTimer = setInterval(() => {
    log(
      `heartbeat | elapsed=${elapsedSec()}s restante≈${remainingSec()}s | ${summarize(metrics)} | ${inventorySummary(inventory)} | fatias=${sliceCount(inventory)}`
    );
  }, appConfig.heartbeatMs);

  sessionTimer = setTimeout(() => {
    // Fim de sessão: respeita KILL_FLATTEN (default false — sem flatten lossy).
    const doFlat = appConfig.killFlatten;
    void shutdown("limite de sessão (SESSION_MAX_MS)", "session_max", {
      flatten: doFlat,
    });
  }, appConfig.sessionMaxMs);

  if (
    appConfig.heliusRpcUrl &&
    !appConfig.heliusRpcUrl.includes("COLE_SUA_KEY")
  ) {
    const ping = async () => {
      const h = await checkHeliusRpc();
      if (h.ok) {
        lastRpcOkAt = Date.now();
      } else {
        log(`[rpc] health fail: ${h.error}`);
      }
    };
    void ping();
    rpcTimer = setInterval(() => {
      void ping();
    }, Math.max(5_000, appConfig.heartbeatMs));
  }

  process.on("SIGINT", () => {
    handleInterrupt("SIGINT");
  });
  process.on("SIGTERM", () => {
    handleInterrupt("SIGTERM");
  });
}

main().catch((err) => {
  console.error("Falha ao iniciar:", err);
  process.exit(1);
});
