/**
 * Executor manual: até 3 slots de oportunidade inserida pelo Adriano,
 * sem limite de exposição, com dossiê completo por oportunidade.
 * Manual e automático NÃO rodam juntos (mesmo scanner.lock na CLI).
 * Parar = para de monitorar, NÃO vende; dossiê fica aberto e retomável.
 */
import {
  existsSync, mkdirSync, readFileSync, rmSync,
} from "node:fs";
import { writeFileAtomicSync } from "../fs-atomic.js";
import { join } from "node:path";
import {
  MANUAL_COMMAND_TTL_MS, MANUAL_MAX_SLOTS, absoluteRiskFlags, applyBuy,
  applySell, applyTransferOut, changedMaterialFields, checkExit,
  divergencePct, emptyPosition, excursionStats, executableBuyPriceUsd,
  executableRebuyCheck, executableSellPriceUsd, firstBuyDipReached,
  firstBuyExecutableCheck, parseManualCommandQueue, rebuySignal,
  profitFloor, quoteMeetsFloor,
  riskMaterialSnapshot, routeAlert, summarizeByMode,
  validateManualParams, validateManualRebuySol,
  type ManualCommand, type ManualParams, type PositionAccounting,
  type ProfitFloor,
  type RouteAlert, type RoutePoolInfo,
} from "./manual-core.js";
import { Dossier, dossierId, listDossiers, type DossierStatus } from "./dossier.js";
import { archiveClosedDossiers, archiveStamp } from "./history.js";
import * as market from "./market.js";
import type { PoolCandidate, PoolPoll, ExecutableQuote } from "./market.js";
import {
  alternativeProfile, assessRisk, cheapScore, nascimentoProfile,
  rentEstSolForMint, resolveSignalProfile, trapVeto, ATA_CLOSE_FEE_SOL,
} from "../scanner/shadow-core.js";
import {
  evaluateOpportunity, type OpportunityConfig, type OpportunityVerdict,
} from "../signals/opportunity.js";
import { executeLiveSwap } from "../execution/live.js";
import { closeEmptyMintAta } from "../execution/ata-close.js";
import { appConfig, setTokenDecimals } from "../config.js";
import { hasPrivateKeyConfigured, loadKeypairFromEnv, publicKeyBase58 } from "../wallet.js";
import { isBase58Address } from "./manual-core.js";

export type ManualMode = "paper" | "live-dry" | "live";
const FEE_EST_SOL = 0.00002;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SwapResult {
  ok: boolean;
  error?: string;
  dryRun: boolean;
  signature?: string;
  tokensRaw?: string;
  /** Buy: custo total SOL. Sell: líquido recebido SOL (antes do close ATA). */
  costSol?: number;
  costIncludesFeesAndRent?: boolean;
  feeLamports?: number;
  routeLabel?: string;
  routePools?: RoutePoolInfo[];
  priceImpactPct?: number;
  ataExistedBefore?: boolean;
  balBeforeRaw?: string;
  /** outAmount do quote executado (buy: tokens prometidos). */
  quoteOutAmount?: string;
  /** Buy live: tokens realmente recebidos (delta ATA/deltas da tx). */
  actualReceivedRaw?: string;
  /** false = tokensRaw é o quote, posição a reconciliar pelo saldo. */
  fillConfirmedOnchain?: boolean;
  /** otherAmountThreshold/slippage do quote REALMENTE enviado. */
  quoteThreshold?: string;
  quoteSlippageBps?: number;
  /** Quote fresco abaixo do piso de lucro: nada enviado, manter posição. */
  belowFloor?: boolean;
  abortedGate?: boolean;
  /** Tentativas do executor (quotes frescos, reversões, fees). */
  attemptLog?: unknown[];
}

export interface ManualDeps {
  selectPool: typeof market.selectPool;
  pollPool: typeof market.pollPool;
  fetchCandles: typeof market.fetchCandles;
  fetchLastSwap: typeof market.fetchLastSwap;
  fetchJupiterAudit: typeof market.fetchJupiterAudit;
  fetchMintInfo: typeof market.fetchMintInfo;
  fetchSolPriceUsd: typeof market.fetchSolPriceUsd;
  quoteBuy: typeof market.quoteBuy;
  quoteSell: typeof market.quoteSell;
  walletBalanceRaw: typeof market.walletBalanceRaw;
  walletAtaExists: typeof market.walletAtaExists;
  walletSignatures: typeof market.walletSignatures;
  walletTxDelta: typeof market.walletTxDelta;
  reconstructBasis: typeof market.reconstructBasis;
  executeSwap: (opts: {
    mint: string; side: "buy" | "sell"; sol?: number; tokensRaw?: bigint;
    priceUsd: number; reason: string; decimals: number; solPriceUsd: number;
    mode: ManualMode; rentEstSol: number; ataExistedBefore: boolean | null;
    /** Piso bruto (lamports) da venda por lucro mínimo; ausente = sem piso. */
    minOutLamports?: string;
  }) => Promise<SwapResult>;
  closeAta: (mint: string, mode: ManualMode) => Promise<{
    ok: boolean; skipped?: boolean; rentRecoveredSol: number;
    signature?: string; detail: string;
  }>;
}

async function defaultExecuteSwap(
  opts: Parameters<ManualDeps["executeSwap"]>[0]
): Promise<SwapResult> {
  if (opts.mode === "paper") {
    // Paper: fill pelo quote executável Jupiter + fees/rent estimados.
    if (opts.side === "buy") {
      const q = await market.quoteBuy(opts.mint, opts.sol!, opts.solPriceUsd);
      if (!q.ok) return { ok: false, error: q.error, dryRun: true };
      const rent = opts.ataExistedBefore === true ? 0 : opts.rentEstSol;
      return {
        ok: true, dryRun: true, tokensRaw: q.outAmount,
        costSol: opts.sol! + FEE_EST_SOL + rent,
        costIncludesFeesAndRent: true, routeLabel: q.routeLabel, routePools: q.routePools as RoutePoolInfo[] | undefined,
        priceImpactPct: q.priceImpactPct,
        ataExistedBefore: opts.ataExistedBefore ?? undefined,
      };
    }
    const q = await market.quoteSell(opts.mint, opts.tokensRaw!);
    if (!q.ok) return { ok: false, error: q.error, dryRun: true };
    // Piso de lucro também no paper: quote fresco (requote aqui, na
    // hora do envio simulado) abaixo do piso não "vende" — e o fill
    // simulado é pelo threshold garantido, não pelo outAmount otimista.
    if (opts.minOutLamports && !quoteMeetsFloor(q.otherAmountThreshold, opts.minOutLamports)) {
      return {
        ok: false, dryRun: true, belowFloor: true, abortedGate: true,
        error: `gate piso lucro: quote fresco abaixo do piso (threshold ${q.otherAmountThreshold} < piso ${opts.minOutLamports} lamports) — não envia, mantém posição`,
        quoteOutAmount: q.outAmount, quoteThreshold: q.otherAmountThreshold,
        quoteSlippageBps: q.slippageBps,
        attemptLog: [{ attempt: 1, outcome: "abaixo_do_piso_sem_envio",
          quoteOutAmount: q.outAmount, quoteThreshold: q.otherAmountThreshold,
          slippageBps: q.slippageBps, minOutLamports: opts.minOutLamports }],
      };
    }
    return {
      ok: true, dryRun: true, tokensRaw: opts.tokensRaw!.toString(),
      costSol: Number(opts.minOutLamports ? q.otherAmountThreshold : q.outAmount) / 1e9 - FEE_EST_SOL,
      routeLabel: q.routeLabel, routePools: q.routePools as RoutePoolInfo[] | undefined, priceImpactPct: q.priceImpactPct,
      quoteOutAmount: q.outAmount, quoteThreshold: q.otherAmountThreshold,
      quoteSlippageBps: q.slippageBps,
    };
  }
  // live-dry / live real: mesmo executor do automático. Decimals são
  // globais no executor — swaps são serializados no runtime e os
  // decimals do mint são registrados antes de cada swap.
  setTokenDecimals(opts.decimals);
  process.env.SOL_PRICE_USD = String(opts.solPriceUsd);
  appConfig.solPriceUsd = opts.solPriceUsd;
  const notionalUsd = opts.side === "buy"
    ? opts.sol! * opts.solPriceUsd
    : Math.max(0.01, (Number(opts.tokensRaw!) / 10 ** opts.decimals) * opts.priceUsd);
  const r = await executeLiveSwap({
    mint: opts.mint, side: opts.side, midUsd: opts.priceUsd,
    notionalUsd, tokensRaw: opts.tokensRaw?.toString(), reason: opts.reason,
    minOutLamports: opts.minOutLamports,
  });
  let costSol = r.fill?.costSol;
  // Dry-run: quote não inclui rent; soma se a ATA não existia (ciclo paga
  // rent e recupera no close — mesmo modelo do paper).
  if (r.ok && opts.side === "buy" && r.dryRun && costSol != null &&
      opts.ataExistedBefore !== true)
    costSol += opts.rentEstSol;
  if (r.ok && opts.side === "buy" && !r.dryRun && costSol != null &&
      !r.fill?.costSolIncludesFeesAndRent && r.ataExistedBefore === false)
    costSol += opts.rentEstSol;
  return {
    ok: r.ok, error: r.error, dryRun: !!r.dryRun, signature: r.signature,
    tokensRaw: r.fill?.tokensRaw, costSol,
    costIncludesFeesAndRent: r.fill?.costSolIncludesFeesAndRent,
    feeLamports: r.fill?.networkFeeLamports,
    routeLabel: r.routeLabel, priceImpactPct: r.priceImpactPct,
    ataExistedBefore: r.ataExistedBefore, balBeforeRaw: r.balBeforeRaw,
    quoteOutAmount: r.quoteOutAmount,
    quoteThreshold: r.quoteThreshold,
    quoteSlippageBps: r.quoteSlippageBps,
    belowFloor: r.belowFloor,
    abortedGate: r.abortedGate,
    attemptLog: r.attemptLog,
    actualReceivedRaw: r.actualReceivedRaw,
    fillConfirmedOnchain: r.fillConfirmedOnchain,
  };
}

export const defaultDeps: ManualDeps = {
  selectPool: market.selectPool,
  pollPool: market.pollPool,
  fetchCandles: market.fetchCandles,
  fetchLastSwap: market.fetchLastSwap,
  fetchJupiterAudit: market.fetchJupiterAudit,
  fetchMintInfo: market.fetchMintInfo,
  fetchSolPriceUsd: market.fetchSolPriceUsd,
  quoteBuy: market.quoteBuy,
  quoteSell: market.quoteSell,
  walletBalanceRaw: market.walletBalanceRaw,
  walletAtaExists: market.walletAtaExists,
  walletSignatures: market.walletSignatures,
  walletTxDelta: market.walletTxDelta,
  reconstructBasis: market.reconstructBasis,
  executeSwap: defaultExecuteSwap,
  closeAta: async (mint, mode) => {
    if (mode !== "live")
      return { ok: true, skipped: true, rentRecoveredSol: 0, detail: "simulado (paper/live-dry)" };
    const r = await closeEmptyMintAta({ mint, dryRun: false });
    return { ok: r.ok, skipped: r.skipped, rentRecoveredSol: r.rentRecoveredSol, signature: r.signature, detail: r.detail };
  },
};

interface ForwardTask {
  dossierId: string; mint: string; symbol: string | null; pool: string;
  exitPriceUsd: number | null; exitAtMs: number;
  horizonsMin: number[]; doneMin: number[]; incompleteAtStop?: boolean;
}

interface Slot {
  id: string; mint: string; symbol: string | null; mode: ManualMode;
  params: ManualParams; status: DossierStatus; statusBeforePause?: DossierStatus;
  pool: string; quoteSymbol: string | null; decimals: number; program: string | null;
  rentEstSol: number; ataExistedBefore: boolean | null; rentPaidInCycleSol: number;
  position: PositionAccounting;
  rebuyAutoRemaining: number; rebuyOutOfRangeLatch: boolean;
  firstBuyDone: boolean; firstBuyAttempts: number; rebuyAttempts: number;
  peakPriceUsd: number | null; lastPriceUsd: number | null;
  lastLiquidityUsd: number | null; peakLiquidityUsd: number | null;
  entryLiquidityUsd: number | null;
  openedAtMs: number; firstBuyAtMs: number | null;
  walletExpectedRaw: string | null; lastSeenSignature: string | null;
  resetSigBaseline: boolean; ownSignatures: string[];
  riskFlags: string[]; riskConfirmed: boolean;
  risk: Record<string, unknown> | null;
  counterfactual: Record<string, unknown> | null;
  verdict: OpportunityVerdict | null; verdictAtMs: number;
  auditAtMs: number; lastSwap: Record<string, unknown> | null;
  lastQuoteSell: Record<string, unknown> | null;
  lastExitCheck: Record<string, unknown> | null;
  pnlSamplesPct: number[]; externalBuys: number; externalSells: number;
  busy: boolean; buyCooldownUntilMs: number; sellCooldownUntilMs: number;
  lastPollAtMs: number; lastCandleAtMs: number; lastSigPollAtMs: number;
  deadPolls: number; lastError: string | null; lastQuoteFailEventAtMs?: number;
  pendingIntent: { kind: string; sol?: number; startedAtMs: number; walletBalBeforeRaw?: string | null } | null;
  basisSource: string | null;
  /** Liquidez conhecida por pool (candidatos) p/ alerta de rota. */
  poolLiquidityByPool?: Record<string, number>;
  /** Última mudança do preço do pool (idade do dado, não do fetch). */
  priceChangedAtMs?: number;
  lastRouteAlert?: RouteAlert | null;
  lastDivergence?: Record<string, unknown> | null;
  dataDegradation?: {
    candlesDegraded: boolean; sinceMs: number | null;
    cause: string | null; candles: number | null;
  } | null;
  lastRiskMaterial?: Record<string, unknown> | null;
  riskRefreshInFlight?: boolean;
  /** Último evento de candle já registrado (normalizado/invertido): dedup. */
  candleEventKey?: string | null;
  /**
   * Compra live sem confirmação on-chain da quantidade (deltas e leitura
   * de saldo falharam): posição está pelo quote e o próximo poll de
   * saldo reconcilia a diferença como ajuste de fill, não external_buy.
   */
  pendingFillReconcile?: {
    kind: string; quoteOutAmount: string | null; recordedRaw: string;
    walletBeforeRaw: string | null; signature: string | null; atMs: number;
  } | null;
  positionUnconfirmedOnchain?: boolean;
  /** Resíduo pós-venda não varrido (alarme): fica na carteira do dono. */
  lastResidual?: {
    residualRaw: string; sweptRaw: string; sweepNetSol: number;
    verified: boolean; atMs: number; detail: string;
  } | null;
  /** Venda por lucro aguardando quote fresco ≥ piso (posição mantida). */
  sellWaitingFloor?: {
    targetNetSol: number; floorGrossLamports: string;
    lastQuoteNetSol: number | null; sinceMs: number; attempts: number;
  } | null;
  /** Alertas da seleção do pool monitorado (quote exótico/liq baixa). */
  poolAlerts?: string[];
  /** Topo de referência veio de pool trocado/contaminado (dossiê). */
  peakReferenceContaminated?: boolean;
}

interface CommandAck {
  seq: number; id: string; command: string; status: string;
  detail?: string; slotId?: string; at: string;
}

export interface ManualRuntimeOpts {
  dataDir: string;
  mode: ManualMode;
  deps?: ManualDeps;
  pollMs?: number;
  candleMs?: number;
  maxRuntimeMs?: number;
  retrySleepMs?: number;
  /** Carteira vigiada explícita (testes); default resolve do env/chave. */
  watchWallet?: string | null;
}

function opportunityConfigFromEnv(): OpportunityConfig {
  const num = (name: string, fb: number) => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && process.env[name] !== undefined && process.env[name] !== "" ? n : fb;
  };
  return {
    minVol10Usd: num("OPP_MIN_VOL10_USD", 15_000),
    minTrend10Pct: num("OPP_MIN_TREND10_PCT", -5),
    minDipPct: num("OPP_MIN_DIP_PCT", 5),
    maxDipPct: num("OPP_MAX_DIP_PCT", 45),
    minScore: num("OPP_MIN_SCORE", 60),
    strongScore: num("OPP_STRONG_SCORE", 75),
    minBurstVolAccel: num("OPP_MIN_BURST_VOL_ACCEL", 0.8),
    minBurstBuyPressure: num("OPP_MIN_BURST_BUY_PRESSURE", 0.55),
    weakBurstMinScore: num("OPP_WEAK_BURST_MIN_SCORE", 65),
    requireVolAccelBurst: process.env.OPP_REQUIRE_VOL_ACCEL_BURST !== "false",
    v2: process.env.OPP_V2 !== "false",
    minAmplitudePct: num("OPP_MIN_AMPLITUDE_PCT", 4),
    minMicroDipPct: num("OPP_MIN_MICRO_DIP_PCT", 12),
    maxMicroDipPct: num("OPP_MAX_MICRO_DIP_PCT", 35),
    maxPosInRange: num("OPP_MAX_POS_IN_RANGE", 0.6),
  };
}

export function resolveWatchWallet(mode: ManualMode): string | null {
  if (mode === "live") {
    try { return publicKeyBase58(loadKeypairFromEnv()); } catch { return null; }
  }
  const env = process.env.MANUAL_WATCH_WALLET?.trim();
  if (env && isBase58Address(env)) return env;
  if (hasPrivateKeyConfigured()) {
    try { return publicKeyBase58(loadKeypairFromEnv()); } catch { return null; }
  }
  return null;
}

export async function runManual(opts: ManualRuntimeOpts): Promise<void> {
  const deps = opts.deps ?? defaultDeps;
  const dataDir = opts.dataDir;
  const pollMs = opts.pollMs ?? Math.max(1_000, Number(process.env.MANUAL_POLL_MS) || 5_000);
  const candleMs = opts.candleMs ?? 60_000;
  const retrySleepMs = opts.retrySleepMs ?? 3_000;
  mkdirSync(dataDir, { recursive: true });
  const startedAtMs = Date.now();
  const watchWallet = opts.watchWallet !== undefined ? opts.watchWallet : resolveWatchWallet(opts.mode);
  const oppCfg = opportunityConfigFromEnv();

  let solPriceUsd: number | null = null;
  let solPriceAtMs = 0;
  const envSol = Number(process.env.SOL_PRICE_USD);
  if (Number.isFinite(envSol) && envSol > 0) { solPriceUsd = envSol; solPriceAtMs = Date.now(); }
  async function refreshSolPrice() {
    const px = await deps.fetchSolPriceUsd().catch(() => null);
    if (px) { solPriceUsd = px; solPriceAtMs = Date.now(); }
  }
  await refreshSolPrice();

  const slots = new Map<string, Slot>();
  const dossiers = new Map<string, Dossier>();
  let forwards: ForwardTask[] = [];
  let processedCommandIds = new Set<string>();
  let lastCommandSeq = 0;
  const commandAcks: CommandAck[] = [];
  const transactions: Record<string, unknown>[] = [];
  const recentEvents: Record<string, unknown>[] = [];
  let otherModeSlots: Slot[] = [];
  let stopped = false;
  /** Freio da API Muse: pausa entradas novas sem bloquear saídas/botões. */
  let musePause: { paused: boolean; sinceMs: number | null; untilMs: number | null; reason: string | null } =
    { paused: false, sinceMs: null, untilMs: null, reason: null };
  const pauseBlockNoted = new Set<string>();
  const entriesPaused = () =>
    musePause.paused && (musePause.untilMs == null || Date.now() < musePause.untilMs);
  let swapMutex: Promise<unknown> = Promise.resolve();

  const statePath = join(dataDir, "state.json");
  const persistPath = join(dataDir, "manual-state.json");
  const commandsPath = join(dataDir, "commands.json");
  const stopPath = join(dataDir, "stop-request.json");
  try { rmSync(stopPath, { force: true }); } catch {}

  function uiEvent(event: string, slot: Slot | null, detail: string) {
    recentEvents.push({
      ts: new Date().toISOString(), event,
      symbol: slot?.symbol ?? "", mint: slot?.mint ?? "", detail,
      dossierId: slot?.id,
    });
    if (recentEvents.length > 300) recentEvents.splice(0, recentEvents.length - 300);
  }

  // Escrita degradada (EPERM Windows etc.): nunca derruba o ciclo.
  // Persistência é crítica (posição): retry insistente + erro visível.
  let writeDegraded: { file: string; error: string; atMs: number; failures: number } | null = null;
  let lastWriteWarnMs = 0;
  function noteWriteResult(file: string, r: { ok: boolean; error?: string }) {
    if (r.ok) {
      if (writeDegraded?.file === file) writeDegraded = null;
      return;
    }
    writeDegraded = {
      file, error: r.error ?? "escrita falhou", atMs: Date.now(),
      failures: (writeDegraded?.file === file ? writeDegraded.failures : 0) + 1,
    };
    if (Date.now() - lastWriteWarnMs > 30_000) {
      lastWriteWarnMs = Date.now();
      console.error(`[manual] escrita degradada em ${file}: ${writeDegraded.error} (posição segue em memória, próximo ciclo tenta de novo)`);
      uiEvent("escrita_estado_degradada", null, `${file}: ${writeDegraded.error}`);
      for (const s of slots.values())
        try { dossierOf(s).event("escrita_estado_degradada", { file, error: writeDegraded.error, failures: writeDegraded.failures }); } catch {}
    }
  }

  function persist() {
    const payload = {
      version: 1, updatedAt: new Date().toISOString(),
      slots: [...slots.values(), ...otherModeSlots].map(serializeSlot),
      forwards, musePause, processedCommandIds: [...processedCommandIds].slice(-500),
      lastCommandSeq, transactions: transactions.slice(-200),
    };
    // Retry insistente: é a posição/custo-base que retoma após restart.
    noteWriteResult("manual-state.json",
      writeFileAtomicSync(persistPath, JSON.stringify(payload), { retries: 10, baseDelayMs: 50 }));
  }

  function serializeSlot(s: Slot): Record<string, unknown> {
    const { busy, ...rest } = s;
    return { ...rest, busy: false };
  }

  function writeState(running: boolean) {
    const now = Date.now();
    const uiSlots = [...slots.values()].map((s) => uiSlot(s, now));
    const payload = {
      updatedAt: new Date(now).toISOString(), running, kind: "manual",
      mode: opts.mode, dryRun: opts.mode === "live-dry",
      startedAtMs, watchWallet,
      externalDetectable: !!watchWallet,
      externalNote: watchWallet
        ? `monitorando carteira ${watchWallet}`
        : "sem carteira conhecida (MANUAL_WATCH_WALLET/PRIVATE_KEY): trades externos NÃO detectáveis neste modo",
      solPriceUsd,
      slots: uiSlots,
      pausedOtherMode: otherModeSlots.map((s) => ({
        id: s.id, mint: s.mint, symbol: s.symbol, mode: s.mode, status: s.status,
      })),
      forwardsPending: forwards.length,
      muse: {
        entriesPaused: entriesPaused(),
        pausedSinceMs: musePause.sinceMs,
        pausedUntilMs: musePause.untilMs,
        pauseReason: musePause.reason,
      },
      summary: {
        slotsOpen: slots.size,
        dossiersDir: dataDir,
        // Realizado SEPARADO por modo (simulação nunca soma com live).
        // realizedPnlSol mantido só p/ consumidores antigos; UI usa byMode.
        byMode: summarizeByMode(transactions as any),
        realizedPnlSol: transactions
          .filter((t) => t.type === "VENDA")
          .reduce((sum, t) => sum + (Number(t.pnlSol) || 0), 0),
      },
      commandAcks: commandAcks.slice(-30),
      transactions: transactions.slice(-200),
      events: recentEvents.slice(-300),
      writeDegraded,
    };
    // Falha aqui NÃO derruba o poll (EPERM Windows 2026-12-20): registra
    // degradação e o próximo ciclo tenta de novo.
    noteWriteResult("state.json",
      writeFileAtomicSync(statePath, JSON.stringify(payload), { retries: 6, baseDelayMs: 25 }));
  }

  function uiSlot(s: Slot, now: number) {
    const pos = s.position;
    const held = BigInt(pos.tokensRaw);
    const exit = s.lastExitCheck as any;
    return {
      id: s.id, dossierId: s.id, symbol: s.symbol, mint: s.mint,
      status: s.status, pool: s.pool, quoteSymbol: s.quoteSymbol,
      params: s.params, priceUsd: s.lastPriceUsd,
      liquidityUsd: s.lastLiquidityUsd,
      ageMin: (now - s.openedAtMs) / 60_000,
      exposedMin: s.firstBuyAtMs ? (now - s.firstBuyAtMs) / 60_000 : null,
      peakPriceUsd: s.peakPriceUsd,
      dipFromPeakPct: s.peakPriceUsd && s.lastPriceUsd
        ? (1 - s.lastPriceUsd / s.peakPriceUsd) * 100 : null,
      lastBuyPriceUsd: pos.lastBuyPriceUsd,
      rebuyDipPct: pos.lastBuyPriceUsd && s.lastPriceUsd
        ? (1 - s.lastPriceUsd / pos.lastBuyPriceUsd) * 100 : null,
      rebuyAutoRemaining: s.rebuyAutoRemaining,
      position: {
        tokensRaw: pos.tokensRaw,
        tokensUi: held > 0n ? Number(held) / 10 ** s.decimals : 0,
        costBasisSol: pos.costBasisSol,
        totalBuyCostSol: pos.totalBuyCostSol,
        totalSellNetSol: pos.totalSellNetSol,
        realizedPnlSol: pos.realizedPnlSol,
        buys: pos.buys, sells: pos.sells,
        basisUnknown: pos.basisUnknown, basisSource: s.basisSource,
        netSellEstSol: exit?.netSellSol ?? null,
        pnlSol: exit?.pnlSol ?? null, pnlPct: exit?.pnlPct ?? null,
        profitTargetSol: exit?.profitTargetSol ?? null,
        stopLossFloorSol: exit?.stopLossFloorSol ?? null,
        distanceToProfitPct: exit?.distanceToProfitPct ?? null,
        distanceToStopPct: exit?.distanceToStopPct ?? null,
      },
      risk: s.risk, riskFlags: s.riskFlags, riskConfirmed: s.riskConfirmed,
      counterfactual: s.counterfactual,
      externalBuys: s.externalBuys, externalSells: s.externalSells,
      lastError: s.lastError,
      divergence: s.lastDivergence,
      routeAlert: s.lastRouteAlert,
      dataDegradation: s.dataDegradation,
      positionUnconfirmedOnchain: !!s.positionUnconfirmedOnchain,
      pendingFillReconcile: s.pendingFillReconcile ?? null,
      lastResidual: s.lastResidual ?? null,
      sellWaitingFloor: s.sellWaitingFloor ?? null,
      poolAlerts: s.poolAlerts ?? [],
      peakReferenceContaminated: !!s.peakReferenceContaminated,
      priceDataAgeMs: s.priceChangedAtMs ? now - s.priceChangedAtMs : null,
    };
  }

  // ---------------------------------------------------------- retomada
  function loadPersisted() {
    if (!existsSync(persistPath)) return;
    try {
      const j = JSON.parse(readFileSync(persistPath, "utf8"));
      forwards = Array.isArray(j.forwards) ? j.forwards : [];
      if (j.musePause && typeof j.musePause === "object") musePause = j.musePause;
      processedCommandIds = new Set(j.processedCommandIds ?? []);
      lastCommandSeq = Number(j.lastCommandSeq) || 0;
      if (Array.isArray(j.transactions)) transactions.push(...j.transactions);
      for (const raw of j.slots ?? []) {
        const s = raw as Slot;
        if (s.mode !== opts.mode) { otherModeSlots.push(s); continue; }
        if (s.status === "pausado_processo_parado")
          s.status = s.statusBeforePause ?? (BigInt(s.position.tokensRaw) > 0n ? "em_posicao" : "aguardando_recuo_primeira_compra");
        s.busy = false;
        slots.set(s.id, s);
        const d = Dossier.load(dataDir, s.id);
        if (d) dossiers.set(s.id, d);
      }
    } catch { /* estado corrompido: começa limpo, dossiês ficam em disco */ }
  }
  loadPersisted();
  // Sem baseline pela fila: comando enviado durante o boot do executor
  // (UI já mostra "rodando" no spawn) precisa executar. Fila antiga é
  // barrada por lastCommandSeq persistido + ids processados + TTL.

  for (const s of slots.values()) {
    const d = dossiers.get(s.id);
    d?.event("processo_retomado", { status: s.status, position: s.position, pendingIntent: s.pendingIntent });
    d?.update({ status: s.status });
    uiEvent("slot_retomado", s, `status ${s.status}, sem duplicar compra`);
    // Reconcilia intent de compra interrompido (live): saldo subiu = comprou.
    if (s.pendingIntent?.kind === "buy" && opts.mode === "live" && watchWallet) {
      const bal = await deps.walletBalanceRaw(watchWallet, s.mint).catch(() => null);
      const before = s.pendingIntent.walletBalBeforeRaw != null
        ? BigInt(s.pendingIntent.walletBalBeforeRaw) : null;
      if (bal != null && before != null && bal > before) {
        const delta = bal - before;
        s.position = applyBuy(s.position, {
          tokensRaw: delta, costSol: s.pendingIntent.sol ?? 0,
          priceUsd: s.lastPriceUsd,
        });
        s.firstBuyDone = true; s.firstBuyAtMs = s.firstBuyAtMs ?? Date.now();
        s.status = "em_posicao"; s.walletExpectedRaw = bal.toString();
        d?.event("compra_reconciliada_retomada", { tokensRaw: delta.toString(), costSol: s.pendingIntent.sol });
      } else {
        d?.event("intent_compra_sem_fill_retomada", { pendingIntent: s.pendingIntent });
      }
      s.pendingIntent = null;
    } else if (s.pendingIntent) {
      d?.event("intent_descartado_retomada", { pendingIntent: s.pendingIntent });
      s.pendingIntent = null;
      if (s.status === "comprando" || s.status === "vendendo")
        s.status = BigInt(s.position.tokensRaw) > 0n ? "em_posicao" : "aguardando_recuo_primeira_compra";
    }
  }
  persist();
  writeState(true);
  console.log(`[manual] modo=${opts.mode} slots=${slots.size} watch=${watchWallet ?? "nenhuma"} dir=${dataDir}`);

  const onSignal = () => { stopped = true; };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  // ------------------------------------------------------------- helpers
  function dossierOf(s: Slot): Dossier {
    let d = dossiers.get(s.id);
    if (!d) {
      d = Dossier.load(dataDir, s.id) ?? Dossier.create(dataDir, {
        id: s.id, mint: s.mint, symbol: s.symbol, mode: opts.mode,
        status: s.status, params: { ...s.params }, pool: { pool: s.pool },
        poolCandidates: [], token: null, risk: s.risk,
        discoveryCounterfactual: s.counterfactual,
        position: { ...s.position }, result: null, forward: null,
        watchWallet, externalTradesDetectable: !!watchWallet,
      });
      dossiers.set(s.id, d);
    }
    return d;
  }

  function syncDossier(s: Slot) {
    dossierOf(s).update({
      status: s.status, symbol: s.symbol, risk: s.risk,
      discoveryCounterfactual: s.counterfactual,
      position: {
        ...s.position, rebuyAutoRemaining: s.rebuyAutoRemaining,
        peakPriceUsd: s.peakPriceUsd, lastPriceUsd: s.lastPriceUsd,
        basisSource: s.basisSource, externalBuys: s.externalBuys,
        externalSells: s.externalSells,
      },
    });
  }

  function ack(cmd: ManualCommand, status: string, detail?: string, slotId?: string) {
    commandAcks.push({
      seq: cmd.seq, id: cmd.id, command: cmd.command, status, detail,
      slotId, at: new Date().toISOString(),
    });
    if (commandAcks.length > 100) commandAcks.splice(0, commandAcks.length - 100);
    writeState(true);
  }

  async function serializedSwap(
    s: Slot, side: "buy" | "sell", sol: number | undefined,
    tokensRaw: bigint | undefined, reason: string,
    minOutLamports?: string
  ): Promise<SwapResult> {
    const run = async () => {
      if (!solPriceUsd) await refreshSolPrice();
      return deps.executeSwap({
        mint: s.mint, side, sol, tokensRaw,
        priceUsd: s.lastPriceUsd ?? 0, reason, decimals: s.decimals,
        solPriceUsd: solPriceUsd ?? 150, mode: opts.mode,
        rentEstSol: s.rentEstSol, ataExistedBefore: s.ataExistedBefore,
        minOutLamports,
      });
    };
    const p = swapMutex.then(run, run);
    swapMutex = p.catch(() => {});
    return p;
  }

  function rentRecoverySol(s: Slot): number {
    return s.rentPaidInCycleSol > 0 ? s.rentEstSol - ATA_CLOSE_FEE_SOL : 0;
  }

  function netSellEstimate(s: Slot, q: ExecutableQuote): number {
    const gross = Number(q.otherAmountThreshold) / 1e9;
    return gross - FEE_EST_SOL + rentRecoverySol(s);
  }

  /** Piso da venda por lucro mínimo, na mesma conta do exitCheck. */
  function sellProfitFloor(s: Slot): ProfitFloor {
    return profitFloor({
      costBasisSol: s.position.costBasisSol,
      minProfitPct: s.params.minProfitPct,
      feeEstSol: FEE_EST_SOL,
      rentRecoverySol: rentRecoverySol(s),
    });
  }

  /** Enriquece pools da rota com liquidez conhecida dos candidatos. */
  function enrichRoutePools(s: Slot, q: ExecutableQuote | null | undefined): RoutePoolInfo[] {
    return (q?.routePools ?? []).map((p) => ({
      ammKey: p.ammKey ?? null, label: p.label ?? null,
      inputMint: p.inputMint ?? null, outputMint: p.outputMint ?? null,
      percent: p.percent ?? null,
      liquidityUsd: p.liquidityUsd ??
        (p.ammKey ? s.poolLiquidityByPool?.[p.ammKey] ?? null : null),
    }));
  }

  function divergenceInfo(
    s: Slot, executablePriceUsd: number | null, source: string
  ): Record<string, unknown> {
    const info = {
      poolPriceUsd: s.lastPriceUsd, executablePriceUsd,
      divergencePct: divergencePct(s.lastPriceUsd, executablePriceUsd),
      source, pool: s.pool, quoteSymbol: s.quoteSymbol,
      monitoredLiquidityUsd: s.lastLiquidityUsd,
      priceDataAgeMs: s.priceChangedAtMs ? Date.now() - s.priceChangedAtMs : null,
    };
    s.lastDivergence = info;
    return info;
  }

  /** Alerta de rota/impacto: evento + campo no slot/UI, nunca bloqueio. */
  function checkRouteAlert(
    s: Slot, q: ExecutableQuote | null | undefined,
    stage: string, kind: string
  ): RouteAlert {
    const alert = routeAlert({
      priceImpactPct: q?.priceImpactPct ?? null,
      monitoredLiquidityUsd: s.lastLiquidityUsd,
      routePools: enrichRoutePools(s, q),
    });
    if (alert.alert) {
      s.lastRouteAlert = alert;
      dossierOf(s).event("alerta_rota_execucao", { stage, kind, ...alert });
      uiEvent("alerta_rota_execucao", s,
        `${kind}: ${alert.reasons.join(", ")} (não bloqueia a ordem manual)`);
    }
    return alert;
  }

  // ------------------------------------------------------------ compra
  async function doBuy(
    s: Slot, sol: number, kind: "primeira_compra" | "primeira_compra_manual" | "recompra_automatica" | "recompra_manual",
    trigger: Record<string, unknown>
  ): Promise<{ ok: boolean; error?: string; refusedDivergence?: boolean }> {
    const d = dossierOf(s);
    if (s.busy) return { ok: false, error: "slot ocupado executando outra operação" };
    if (!solPriceUsd) {
      const error = "preço do SOL desconhecido — compra bloqueada (fail-closed)";
      d.event("compra_bloqueada", { kind, error, trigger });
      return { ok: false, error };
    }
    const prevStatus = s.status;
    s.busy = true;
    s.status = "comprando";
    const walletBefore = watchWallet
      ? await deps.walletBalanceRaw(watchWallet, s.mint).catch(() => null) : null;
    s.pendingIntent = { kind: "buy", sol, startedAtMs: Date.now(), walletBalBeforeRaw: walletBefore?.toString() ?? null };
    persist(); writeState(true);
    const quote = await deps.quoteBuy(s.mint, sol, solPriceUsd).catch((e) => null);
    const execPriceUsd = quote?.ok ? executableBuyPriceUsd({
      sol, solPriceUsd, outAmountRaw: quote.outAmount, decimals: s.decimals,
    }) : null;
    const divergence = divergenceInfo(s, execPriceUsd, "quote_compra");
    const route = checkRouteAlert(s, quote, "decisao", kind);
    d.event("decisao_compra", {
      kind, sol, trigger, quote, executablePriceUsd: execPriceUsd,
      divergence, routeAlert: route,
    });
    // Gatilho executável (caso RUNES): recuo no pool sem recuo no preço
    // que realmente executa não compra neste ciclo, sem consumir tentativa.
    if (quote?.ok && kind !== "recompra_manual" && kind !== "primeira_compra_manual") {
      const check = kind === "primeira_compra"
        ? firstBuyExecutableCheck({
            executablePriceUsd: execPriceUsd, peakPriceUsd: s.peakPriceUsd,
            dipPct: s.params.firstBuyDipPct,
          })
        : executableRebuyCheck({
            executablePriceUsd: execPriceUsd,
            lastBuyPriceUsd: s.position.lastBuyPriceUsd,
            dipMinPct: s.params.rebuyDipMinPct ?? 0,
            dipMaxPct: s.params.rebuyDipMaxPct ?? 100,
          });
      if (!check.ok) {
        s.busy = false; s.status = prevStatus; s.pendingIntent = null;
        s.buyCooldownUntilMs = Date.now() + 15_000;
        const error = `compra recusada por divergência pool×executável: ${check.reason}`;
        d.event(kind === "primeira_compra"
          ? "primeira_compra_recusada_divergencia" : "recompra_recusada_divergencia", {
          kind, sol, trigger, check, divergence, routeAlert: route,
          note: "recuo do pool monitorado sem recuo equivalente no preço executável; tentativa/recompra não consumida, reavalia em 15s",
        });
        uiEvent("compra_recusada_divergencia", s, error);
        persist(); writeState(true);
        return { ok: false, error, refusedDivergence: true };
      }
    }
    if (quote && !quote.ok) {
      s.busy = false; s.status = prevStatus; s.pendingIntent = null;
      s.lastError = quote.error ?? "quote de compra falhou";
      d.event("compra_falhou", { kind, sol, error: s.lastError, stage: "quote" });
      persist(); writeState(true);
      return { ok: false, error: s.lastError };
    }
    const r = await serializedSwap(s, "buy", sol, undefined, `manual_${kind}`);
    s.pendingIntent = null;
    if (!r.ok || !r.tokensRaw || BigInt(r.tokensRaw) <= 0n || r.costSol == null) {
      s.busy = false; s.status = prevStatus;
      s.lastError = r.error ?? "compra sem fill válido";
      d.event("compra_falhou", { kind, sol, error: s.lastError, signature: r.signature, dryRun: r.dryRun });
      uiEvent("compra_falhou", s, s.lastError);
      persist(); writeState(true);
      return { ok: false, error: s.lastError };
    }
    // Posição = delta real da ATA, nunca o outAmount do quote: o preço
    // mexe entre quote e confirmação (FROGBOY live 2026-12-20: quote
    // 5.701.826.572, recebido 5.759.299.099, sobra de 57,47 tokens e
    // rent preso). Executor já entrega actualReceivedRaw (deltas da tx
    // ou saldo); sem ele, lê o saldo aqui com retry curto.
    let tokensRaw = BigInt(r.tokensRaw);
    let actualReceivedRaw: bigint | null = null;
    let walletAfter: bigint | null = null;
    let fillConfirmedOnchain: boolean | null = null;
    if (opts.mode === "live" && !r.dryRun) {
      const baseline = walletBefore ??
        (r.balBeforeRaw != null ? BigInt(r.balBeforeRaw) : null);
      if (r.actualReceivedRaw && BigInt(r.actualReceivedRaw) > 0n) {
        actualReceivedRaw = BigInt(r.actualReceivedRaw);
      } else if (watchWallet && baseline !== null) {
        for (let i = 1; i <= 3 && actualReceivedRaw === null; i++) {
          if (i > 1) await sleep(retrySleepMs);
          walletAfter = await deps.walletBalanceRaw(watchWallet, s.mint).catch(() => null);
          if (walletAfter !== null && walletAfter > baseline)
            actualReceivedRaw = walletAfter - baseline;
        }
      }
      if (actualReceivedRaw !== null && actualReceivedRaw > 0n) {
        tokensRaw = actualReceivedRaw;
        fillConfirmedOnchain = true;
        s.positionUnconfirmedOnchain = false;
        s.pendingFillReconcile = null;
      } else {
        // Leitura pós-fill falhou: mantém o quote, marca não confirmado
        // e o próximo poll de saldo reconcilia (checkExternal).
        fillConfirmedOnchain = false;
        s.positionUnconfirmedOnchain = true;
        s.pendingFillReconcile = {
          kind, quoteOutAmount: r.quoteOutAmount ?? quote?.outAmount ?? null,
          recordedRaw: tokensRaw.toString(),
          walletBeforeRaw: baseline?.toString() ?? null,
          signature: r.signature ?? null, atMs: Date.now(),
        };
      }
    }
    const tokensUi = Number(tokensRaw) / 10 ** s.decimals;
    const fillPriceUsd = tokensUi > 0 ? (sol * solPriceUsd) / tokensUi : s.lastPriceUsd;
    if (s.ataExistedBefore !== true && s.rentPaidInCycleSol === 0)
      s.rentPaidInCycleSol = s.rentEstSol;
    if (r.ataExistedBefore !== undefined) s.ataExistedBefore = r.ataExistedBefore;
    s.ataExistedBefore = true; // após a compra a ATA existe (rent é por ciclo)
    s.position = applyBuy(s.position, { tokensRaw, costSol: r.costSol, priceUsd: fillPriceUsd });
    if (kind === "primeira_compra" || !s.firstBuyDone) {
      s.firstBuyDone = true;
      s.firstBuyAtMs = s.firstBuyAtMs ?? Date.now();
      s.entryLiquidityUsd = s.lastLiquidityUsd;
    }
    // Recompra manual também consome uma automática restante (ordem
    // Adriano 2026-12-20), floor 0 — e sem limite: esgotadas as
    // automáticas, a manual segue permitida quantas vezes ele quiser.
    if (kind === "recompra_automatica" || kind === "recompra_manual")
      s.rebuyAutoRemaining = Math.max(0, s.rebuyAutoRemaining - 1);
    s.rebuyOutOfRangeLatch = false;
    s.rebuyAttempts = 0;
    if (r.signature) s.ownSignatures.push(r.signature);
    s.status = "em_posicao";
    s.busy = false;
    s.lastError = null;
    // Carteira esperada: live real lê o saldo pós-fill; paper/dry o fill é
    // simulado e a carteira vigiada só muda com trade externo.
    if (opts.mode === "live" && watchWallet) {
      if (s.pendingFillReconcile?.walletBeforeRaw != null) {
        // Fill não confirmado: esperado = baseline + quote registrado,
        // mesmo se uma leitura tardia já enxerga o saldo real — a
        // diferença no próximo poll é o ajuste do fill.
        s.walletExpectedRaw = (BigInt(s.pendingFillReconcile.walletBeforeRaw) + tokensRaw).toString();
      } else {
        const bal = walletAfter ??
          await deps.walletBalanceRaw(watchWallet, s.mint).catch(() => null);
        if (bal != null) {
          s.walletExpectedRaw = bal.toString();
          walletAfter = bal;
        }
      }
      s.resetSigBaseline = true;
    }
    const quoteOutStr = r.quoteOutAmount ?? quote?.outAmount ?? null;
    const quoteOut = quoteOutStr ? BigInt(quoteOutStr) : null;
    d.event("fill_compra", {
      kind, sol, costSol: r.costSol, tokensRaw: tokensRaw.toString(), fillPriceUsd,
      signature: r.signature ?? null, dryRun: r.dryRun,
      route: r.routeLabel ?? quote?.routeLabel ?? null,
      priceImpactPct: r.priceImpactPct ?? quote?.priceImpactPct ?? null,
      feeLamports: r.feeLamports ?? null,
      quoteOutAmount: quoteOutStr,
      actualReceivedRaw: actualReceivedRaw?.toString() ?? null,
      fillConfirmedOnchain,
      walletBalBeforeRaw: walletBefore?.toString() ?? r.balBeforeRaw ?? null,
      walletBalAfterRaw: walletAfter?.toString() ?? null,
      quoteThreshold: quote?.otherAmountThreshold ?? null,
      slippageVsQuotePct: quoteOut && quoteOut > 0n
        ? (Number(tokensRaw) / Number(quoteOut) - 1) * 100 : null,
      rentEstSol: s.rentEstSol, ataExistedBefore: s.ataExistedBefore,
      executablePriceUsd: execPriceUsd, fillDivergence: divergenceInfo(s, fillPriceUsd, "fill_compra"),
      routePools: enrichRoutePools(s, quote), routeAlert: route,
      positionAfter: s.position, rebuyAutoRemaining: s.rebuyAutoRemaining,
    });
    if (fillConfirmedOnchain === false) {
      d.event("posicao_nao_confirmada_onchain", {
        kind, recordedRaw: tokensRaw.toString(),
        quoteOutAmount: quoteOutStr, signature: r.signature ?? null,
        note: "deltas da tx e leitura de saldo pós-fill falharam; posição pelo quote, próximo poll de saldo reconcilia a diferença como ajuste de fill",
      });
      uiEvent("posicao_nao_confirmada_onchain", s,
        "quantidade pelo quote, reconciliando pelo saldo");
    }
    transactions.push({
      ts: new Date().toISOString(), symbol: s.symbol, mint: s.mint,
      type: "COMPRA", lotSol: sol, priceUsd: fillPriceUsd, pnlPct: null,
      pnlSol: null, reason: kind, signature: r.signature ?? null,
      dryRun: r.dryRun, mode: opts.mode, dossierId: s.id,
    });
    uiEvent("fill_compra", s, `${kind} ${sol} SOL`);
    syncDossier(s); persist(); writeState(true);
    return { ok: true };
  }

  // ------------------------------------------------------------- venda
  async function doSellAll(
    s: Slot, reason: string, trigger: Record<string, unknown>
  ): Promise<{ ok: boolean; error?: string }> {
    const d = dossierOf(s);
    if (s.busy) return { ok: false, error: "slot ocupado executando outra operação" };
    const held = BigInt(s.position.tokensRaw);
    if (held <= 0n) return { ok: false, error: "sem posição para vender" };
    s.busy = true;
    s.status = "vendendo";
    s.pendingIntent = { kind: "sell", startedAtMs: Date.now() };
    persist(); writeState(true);
    const quote = await deps.quoteSell(s.mint, held).catch(() => null);
    const execSellPriceUsd = quote?.ok && solPriceUsd ? executableSellPriceUsd({
      outSol: Number(quote.outAmount) / 1e9, solPriceUsd,
      tokensRaw: held, decimals: s.decimals,
    }) : null;
    const sellDivergence = divergenceInfo(s, execSellPriceUsd, "quote_venda");
    const sellRoute = checkRouteAlert(s, quote, "decisao", `venda_${reason}`);
    // Lucro mínimo garantido no fill (InkLaunch 2026-12-20): piso
    // ancorado no alvo vai ao executor, que requota imediatamente
    // antes de enviar com slippage apertado p/ o threshold cair no
    // piso. SL/drenagem/Vender agora NÃO têm piso — sair é prioridade.
    const floor = reason === "lucro_minimo" ? sellProfitFloor(s) : null;
    d.event("decisao_venda", {
      reason, trigger, quote,
      netSellEstSol: quote?.ok ? netSellEstimate(s, quote) : null,
      costBasisSol: s.position.costBasisSol,
      profitFloor: floor,
      executablePriceUsd: execSellPriceUsd, divergence: sellDivergence,
      routeAlert: sellRoute,
    });
    let lastError = "venda falhou";
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await serializedSwap(
        s, "sell", undefined, held, `manual_${reason}`, floor?.floorGrossLamports);
      if (floor && (r.belowFloor || r.abortedGate)) {
        // Quote fresco degradou abaixo do piso entre decisão e envio:
        // nada foi enviado, posição mantida, reavalia no próximo ciclo
        // (cooldown curto p/ não martelar a Jupiter a cada poll).
        const lastQuoteNetSol = r.quoteThreshold
          ? Number(r.quoteThreshold) / 1e9 - FEE_EST_SOL + rentRecoverySol(s)
          : null;
        s.sellWaitingFloor = {
          targetNetSol: floor.targetNetSol,
          floorGrossLamports: floor.floorGrossLamports,
          lastQuoteNetSol,
          sinceMs: s.sellWaitingFloor?.sinceMs ?? Date.now(),
          attempts: (s.sellWaitingFloor?.attempts ?? 0) + 1,
        };
        s.busy = false;
        s.status = "em_posicao";
        s.pendingIntent = null;
        s.sellCooldownUntilMs = Date.now() + 5_000;
        d.event("venda_lucro_abaixo_do_piso", {
          reason, attempt, profitFloor: floor,
          quoteFrescoPreEnvio: {
            outAmount: r.quoteOutAmount ?? null,
            threshold: r.quoteThreshold ?? null,
            slippageBps: r.quoteSlippageBps ?? null,
            netSellEstSol: lastQuoteNetSol,
          },
          attemptLog: r.attemptLog ?? null,
          note: "quote fresco abaixo do piso de lucro mínimo: nada enviado, posição mantida, reavalia no próximo ciclo",
        });
        uiEvent("venda_lucro_abaixo_do_piso", s,
          `aguardando piso ${floor.targetNetSol.toFixed(6)} SOL (quote fresco ${lastQuoteNetSol?.toFixed(6) ?? "?"} SOL)`);
        syncDossier(s); persist(); writeState(true);
        return { ok: false, error: r.error ?? "quote abaixo do piso de lucro" };
      }
      if (r.ok && r.costSol != null) {
        if (r.signature) s.ownSignatures.push(r.signature);
        const basisBefore = s.position.costBasisSol;
        const applied = applySell(s.position, { tokensRaw: held, netSol: r.costSol });
        s.position = applied.position;
        // Varredura de resíduo (live): se a ATA ainda tem tokens além
        // do baseline pré-oportunidade (fill recebido a mais que o
        // registrado, etc.), vende o resíduo antes de fechar a ATA —
        // nunca fechar dossiê com sobra relevante em silêncio
        // (FROGBOY 2026-12-20: 57,47 tokens + rent presos).
        let sweepNetSol = 0;
        let sweptRaw = 0n;
        let residualRaw = 0n;
        let residualVerified = opts.mode !== "live";
        if (opts.mode === "live" && watchWallet) {
          const baseline = s.walletExpectedRaw != null
            ? (BigInt(s.walletExpectedRaw) > held
              ? BigInt(s.walletExpectedRaw) - held : 0n)
            : null;
          let bal: bigint | null = null;
          for (let i = 1; i <= 3 && bal === null; i++) {
            if (i > 1) await sleep(retrySleepMs);
            bal = await deps.walletBalanceRaw(watchWallet, s.mint).catch(() => null);
          }
          if (bal === null || baseline === null) {
            d.event("residuo_pos_venda_nao_verificado", {
              balanceRaw: bal?.toString() ?? null,
              baselineRaw: baseline?.toString() ?? null,
              note: "sem leitura de saldo/baseline: close de ATA só conta rent se confirmado",
            });
          } else {
            residualVerified = true;
            let excess = bal > baseline ? bal - baseline : 0n;
            const estValueSol = s.lastPriceUsd && solPriceUsd
              ? (Number(excess) / 10 ** s.decimals) * s.lastPriceUsd / solPriceUsd
              : null;
            const isDust = excess === 0n || excess * 1000n <= held ||
              (estValueSol != null && estValueSol <= 0.00005);
            if (excess > 0n && isDust) {
              residualRaw = excess;
              d.event("residuo_pos_venda_poeira", {
                residualRaw: excess.toString(), heldRaw: held.toString(),
                estValueSol,
                note: "resíduo-poeira (≤0,1% da posição ou ≤0,00005 SOL): registrado, sem varredura",
              });
            } else if (excess > 0n) {
              d.event("residuo_pos_venda_detectado", {
                residualRaw: excess.toString(), heldRaw: held.toString(),
                baselineRaw: baseline.toString(), balanceRaw: bal.toString(),
                estValueSol,
                note: "saldo além do baseline após venda total: varrendo antes do close da ATA",
              });
              uiEvent("residuo_pos_venda_detectado", s,
                `${excess} raw além do baseline, varrendo`);
              for (let i = 1; i <= 2 && excess > 0n; i++) {
                const sw = await serializedSwap(
                  s, "sell", undefined, excess, "manual_varredura_residuo");
                if (sw.ok && sw.costSol != null) {
                  if (sw.signature) s.ownSignatures.push(sw.signature);
                  sweepNetSol += sw.costSol;
                  sweptRaw += excess;
                  d.event("varredura_residuo", {
                    attempt: i, tokensRaw: excess.toString(),
                    netSol: sw.costSol, signature: sw.signature ?? null,
                  });
                  const bal2 = await deps.walletBalanceRaw(watchWallet, s.mint)
                    .catch(() => null);
                  excess = bal2 !== null && bal2 > baseline
                    ? bal2 - baseline : 0n;
                  if (excess > 0n && excess * 1000n <= held) {
                    residualRaw = excess;
                    excess = 0n;
                  }
                } else {
                  d.event("varredura_residuo_falhou", {
                    attempt: i, tokensRaw: excess.toString(),
                    error: sw.error ?? "venda do resíduo falhou",
                  });
                  if (i < 2) await sleep(retrySleepMs);
                }
              }
              if (excess > 0n) residualRaw = excess;
            }
            if (sweepNetSol !== 0) {
              s.position = {
                ...s.position,
                totalSellNetSol: s.position.totalSellNetSol + sweepNetSol,
                realizedPnlSol: s.position.realizedPnlSol + sweepNetSol,
                sells: s.position.sells + 1,
              };
            }
            if (residualRaw > 0n && residualRaw * 1000n > held) {
              s.lastResidual = {
                residualRaw: residualRaw.toString(),
                sweptRaw: sweptRaw.toString(), sweepNetSol,
                verified: residualVerified, atMs: Date.now(),
                detail: "resíduo relevante não varrido permanece na carteira; apenas-vender resolve",
              };
              d.event("residuo_nao_varrido_alerta", { ...s.lastResidual });
              uiEvent("residuo_nao_varrido_alerta", s,
                `${residualRaw} raw ficaram na carteira`);
            }
          }
        }
        // Close ATA: recupera rent pago neste ciclo; rent antigo (ATA
        // pré-existente) não é lucro da oportunidade.
        let ataAdjustmentSol = 0;
        let ataInfo: Record<string, unknown> = { attempted: false };
        if (opts.mode === "live") {
          for (let i = 1; i <= 3; i++) {
            const c = await deps.closeAta(s.mint, opts.mode).catch((e) => ({
              ok: false, skipped: false, rentRecoveredSol: 0, detail: String(e),
            }));
            ataInfo = { attempted: true, attempt: i, ...c };
            if (c.ok && !c.skipped) {
              ataAdjustmentSol = s.rentPaidInCycleSol > 0
                ? Math.min(c.rentRecoveredSol, s.rentEstSol) - ATA_CLOSE_FEE_SOL
                : -ATA_CLOSE_FEE_SOL;
              break;
            }
            if (i < 3) await sleep(retrySleepMs);
          }
        } else if (s.rentPaidInCycleSol > 0) {
          ataAdjustmentSol = s.rentEstSol - ATA_CLOSE_FEE_SOL;
          ataInfo = { attempted: true, simulated: true, rentRecoveredSol: s.rentEstSol };
        }
        const resultSol = s.position.totalSellNetSol + ataAdjustmentSol - s.position.totalBuyCostSol;
        const finalPnlPct = s.position.totalBuyCostSol > 0
          ? (resultSol / s.position.totalBuyCostSol) * 100 : null;
        const samples = [...s.pnlSamplesPct, ...(finalPnlPct != null ? [finalPnlPct] : [])];
        const excursion = excursionStats(samples);
        const exposedMs = s.firstBuyAtMs ? Date.now() - s.firstBuyAtMs : null;
        d.event("fill_venda", {
          reason, attempt, netSol: r.costSol, tokensRaw: held.toString(),
          signature: r.signature ?? null, dryRun: r.dryRun,
          route: r.routeLabel ?? quote?.routeLabel ?? null,
          priceImpactPct: r.priceImpactPct ?? quote?.priceImpactPct ?? null,
          feeLamports: r.feeLamports ?? null,
          // Quote REALMENTE enviado pelo executor (requote pré-envio),
          // não o quote da decisão — registrar o da decisão foi o que
          // fez o fill InkLaunch parecer abaixo do threshold.
          quoteOutAmount: r.quoteOutAmount ?? quote?.outAmount ?? null,
          quoteThreshold: r.quoteThreshold ?? quote?.otherAmountThreshold ?? null,
          quoteSlippageBps: r.quoteSlippageBps ?? quote?.slippageBps ?? null,
          quoteDecisao: quote ? {
            outAmount: quote.outAmount, threshold: quote.otherAmountThreshold,
            slippageBps: quote.slippageBps ?? null,
          } : null,
          profitFloor: floor,
          netVsFloorSol: floor
            ? r.costSol + sweepNetSol + ataAdjustmentSol - floor.targetNetSol
            : null,
          attemptLog: r.attemptLog ?? null,
          basisBeforeSol: basisBefore, ata: ataInfo, ataAdjustmentSol,
          sweepNetSol, sweptRaw: sweptRaw.toString(),
          residualRaw: residualRaw.toString(), residualVerified,
          executablePriceUsd: execSellPriceUsd, divergence: sellDivergence,
          routePools: enrichRoutePools(s, quote), routeAlert: sellRoute,
        });
        const result = {
          exitReason: reason,
          resultSol, finalPnlPct,
          audited: opts.mode === "live" ? "delta_sol_real_onchain" : "quote_executavel_simulado",
          totalBuyCostSol: s.position.totalBuyCostSol,
          totalSellNetSol: s.position.totalSellNetSol,
          ataAdjustmentSol,
          realizedPnlSol: s.position.realizedPnlSol,
          buys: s.position.buys, sells: s.position.sells,
          externalBuys: s.externalBuys, externalSells: s.externalSells,
          basisUnknown: s.position.basisUnknown, basisSource: s.basisSource,
          sweepNetSol, sweptRaw: sweptRaw.toString(),
          residualRaw: residualRaw.toString(), residualVerified,
          exposedMs, ...excursion,
          samplesCount: samples.length,
        };
        s.status = "fechado";
        s.sellWaitingFloor = null;
        s.busy = false;
        s.pendingIntent = null;
        forwards.push({
          dossierId: s.id, mint: s.mint, symbol: s.symbol, pool: s.pool,
          exitPriceUsd: s.lastPriceUsd, exitAtMs: Date.now(),
          horizonsMin: [1, 5, 15, 60], doneMin: [],
        });
        d.event("oportunidade_fechada", { result });
        d.update({
          status: "fechado", closedAt: new Date().toISOString(), result,
          position: { ...s.position },
          forward: { horizonsMin: [1, 5, 15, 60], doneMin: [], complete: false },
        });
        transactions.push({
          ts: new Date().toISOString(), symbol: s.symbol, mint: s.mint,
          type: "VENDA", lotSol: r.costSol + sweepNetSol, priceUsd: s.lastPriceUsd,
          pnlPct: finalPnlPct, pnlSol: resultSol, reason,
          signature: r.signature ?? null, dryRun: r.dryRun, mode: opts.mode, dossierId: s.id,
        });
        uiEvent("fill_venda", s, `${reason} resultado ${resultSol.toFixed(6)} SOL`);
        slots.delete(s.id);
        dossiers.delete(s.id);
        persist(); writeState(true);
        return { ok: true };
      }
      lastError = r.error ?? lastError;
      d.event("venda_falhou", {
        reason, attempt, error: lastError, signature: r.signature ?? null,
        profitFloor: floor, attemptLog: r.attemptLog ?? null,
      });
      if (attempt < 3) await sleep(retrySleepMs);
    }
    s.busy = false;
    s.status = "em_posicao";
    s.pendingIntent = null;
    s.lastError = lastError;
    s.sellCooldownUntilMs = Date.now() + 60_000;
    d.event("alarme_venda_falhou", { reason, error: lastError, position: s.position });
    uiEvent("alarme_venda_falhou", s, lastError);
    syncDossier(s); persist(); writeState(true);
    return { ok: false, error: lastError };
  }

  // ------------------------------------------------- contrafactual/risco
  async function refreshRiskAndCounterfactual(s: Slot, flow: market.PoolPoll["flow"]) {
    if (s.riskRefreshInFlight) return;
    s.riskRefreshInFlight = true;
    try {
    const d = dossierOf(s);
    const [audit, info] = await Promise.all([
      deps.fetchJupiterAudit(s.mint).catch(() => null),
      deps.fetchMintInfo(s.mint).catch(() => null),
    ]);
    s.auditAtMs = Date.now();
    const verdict = s.verdict;
    const m = verdict?.metrics;
    const alt = m ? alternativeProfile(m) : null;
    const nascimento = flow
      ? nascimentoProfile(flow, s.lastLiquidityUsd ?? 0, null) : false;
    const profile = verdict
      ? resolveSignalProfile({ verdictPass: verdict.pass, verdictProfile: verdict.profile, altProfile: alt, nascimento })
      : null;
    const veto = trapVeto({
      mintAuthorityActive: info?.mintAuthorityActive ?? null,
      freezeAuthorityActive: info?.freezeAuthorityActive ?? null,
      liquidityUsd: s.lastLiquidityUsd ?? 0,
      vol10Usd: m?.vol10Usd ?? 0,
      profile: profile ?? "manual",
      jupiterSus: audit?.isSus ?? false,
      topHoldersPct: audit?.topHoldersPct ?? null,
      devBalancePct: audit?.devBalancePct ?? null,
      organicScore: audit?.available ? audit.organicScore : null,
      amplitudePct: m?.amplitudePct ?? null,
      volAccel3m: m?.volAccel3m ?? null,
      priceChangeM5Pct: flow?.priceChangeM5Pct ?? null,
    });
    const riskAssess = assessRisk({
      mintAuthorityActive: info?.mintAuthorityActive ?? null,
      freezeAuthorityActive: info?.freezeAuthorityActive ?? null,
      liquidityUsd: s.lastLiquidityUsd ?? 0,
      vol10Usd: m?.vol10Usd ?? 0,
      amplitudePct: m?.amplitudePct ?? 0,
      profile: profile ?? "manual",
      jupiterSus: audit?.isSus ?? false,
      topHoldersPct: audit?.topHoldersPct ?? null,
      devBalancePct: audit?.devBalancePct ?? null,
      organicScore: audit?.available ? audit.organicScore : null,
      quoteSymbol: s.quoteSymbol ?? undefined,
      volAccel3m: m?.volAccel3m ?? null,
    });
    s.risk = {
      auditAvailable: audit?.available ?? false,
      isSus: audit?.isSus ?? false,
      organicScore: audit?.organicScore ?? null,
      topHoldersPct: audit?.topHoldersPct ?? null,
      devBalancePct: audit?.devBalancePct ?? null,
      holderCount: audit?.holderCount ?? null,
      mintAuthorityActive: info?.mintAuthorityActive ?? null,
      freezeAuthorityActive: info?.freezeAuthorityActive ?? null,
      program: info?.program ?? s.program,
      supplyRaw: info?.supplyRaw ?? null,
      washLike: (s.lastLiquidityUsd ?? 0) > 0 && (m?.vol10Usd ?? 0) / (s.lastLiquidityUsd ?? 1) > 2,
      tier: riskAssess.tier, score: riskAssess.score, factors: riskAssess.factors,
      absoluteFlags: s.riskFlags,
      auditRaw: audit?.raw ?? null,
      at: new Date().toISOString(),
    };
    s.counterfactual = {
      profile, verdictPass: verdict?.pass ?? null,
      verdictProfile: verdict?.profile ?? null,
      score: verdict?.score ?? null,
      fails: verdict?.fails ?? ["sem_candles"],
      metrics: m ?? null,
      altProfile: alt, nascimento,
      trapVeto: veto,
      allowedProfilesAuto: ["fluxo"],
      wouldEnterAuto: profile === "fluxo" && !veto,
      cheapScore: flow ? cheapScore({
        liquidityUsd: s.lastLiquidityUsd ?? 0,
        volumeM5Usd: flow.volumeM5Usd, buysM5: flow.buysM5,
        sellsM5: flow.sellsM5, priceChangeM5Pct: flow.priceChangeM5Pct,
      }) : null,
      at: new Date().toISOString(),
    };
    // Um evento por avaliação material: reavaliação idêntica (ex. poll
    // concorrente na abertura, caso RUNES seq 3/4) não duplica o dossiê.
    const material = riskMaterialSnapshot({
      tier: riskAssess.tier, score: riskAssess.score,
      absoluteFlags: s.riskFlags, isSus: audit?.isSus ?? false,
      organicScore: audit?.organicScore ?? null,
      topHoldersPct: audit?.topHoldersPct ?? null,
      mintAuthorityActive: info?.mintAuthorityActive ?? null,
      freezeAuthorityActive: info?.freezeAuthorityActive ?? null,
      profile, verdictPass: verdict?.pass ?? null,
      wouldEnterAuto: profile === "fluxo" && !veto, trapVeto: veto,
    });
    const changed = changedMaterialFields(s.lastRiskMaterial ?? null, material);
    if (changed.length) {
      s.lastRiskMaterial = material;
      d.event("risco_e_contrafactual", {
        risk: s.risk, counterfactual: s.counterfactual, changedFields: changed,
      });
    }
    syncDossier(s);
    } finally { s.riskRefreshInFlight = false; }
  }

  async function refreshCandles(s: Slot, flow: market.PoolPoll["flow"]) {
    s.lastCandleAtMs = Date.now();
    try {
      const fetched = await deps.fetchCandles(s.pool, s.lastPriceUsd);
      // Compat: fake antigo devolvendo array puro = lado base sem validar.
      const pick = Array.isArray(fetched)
        ? { candles: fetched, side: "base" as const, normalized: false, valid: true, ratioBase: null, ratio: null }
        : fetched;
      const candles = pick.candles;
      if (!pick.valid) {
        // Nenhum lado do pool bate com o spot do mint: degradação
        // explícita (evento uma vez, não a cada poll — caso ETHCH
        // repetiu 8x), features cegas, gatilhos de quote seguem.
        const key = `invertido:${s.pool}`;
        if (s.candleEventKey !== key) {
          s.candleEventKey = key;
          dossierOf(s).event("candle_pool_invertido", {
            ratio: pick.ratioBase, ratioQuote: pick.ratio,
            candles: candles.length, pool: s.pool, quoteSymbol: s.quoteSymbol,
            note: "nenhum lado (base/quote) valida contra o spot do mint",
          });
        }
        const cause = `candles do pool não validam contra o spot (ratio base ${pick.ratioBase?.toExponential(2) ?? "?"})`;
        if (!s.dataDegradation?.candlesDegraded) {
          s.dataDegradation = { candlesDegraded: true, sinceMs: Date.now(), cause, candles: candles.length };
          dossierOf(s).event("degradacao_dados_candles", {
            candles: candles.length, cause, quoteSymbol: s.quoteSymbol,
            pool: s.pool, exposed: BigInt(s.position.tokensRaw) > 0n,
            note: "features/contrafactual degradados; gatilhos de quote (lucro/SL/recuo executável) seguem ativos",
          });
          uiEvent("degradacao_dados_candles", s, cause);
        } else {
          s.dataDegradation.candles = candles.length;
          s.dataDegradation.cause = cause;
        }
        throw new Error(cause);
      }
      if (pick.normalized) {
        const key = `normalizado:${s.pool}:${pick.side}`;
        if (s.candleEventKey !== key) {
          s.candleEventKey = key;
          dossierOf(s).event("candles_normalizados_lado_quote", {
            pool: s.pool, quoteSymbol: s.quoteSymbol, side: pick.side,
            ratioBase: pick.ratioBase, ratio: pick.ratio, candles: candles.length,
            note: "mint é o quote do pool na fonte Gecko; candles buscados com token=quote e validados contra o spot",
          });
        }
      } else if (s.candleEventKey?.startsWith("invertido:")) {
        s.candleEventKey = null;
      }
      s.verdict = evaluateOpportunity(candles, flow, oppCfg);
      s.verdictAtMs = Date.now();
      // Degradação de candles destacada: features/contrafactual ficam
      // cegos, mas posição e gatilhos de quote seguem operando.
      if (candles.length < 8) {
        const cause = s.quoteSymbol && s.quoteSymbol !== "SOL"
          ? `candles insuficientes (${candles.length}/8) em pool quote ${s.quoteSymbol} (fonte Gecko)`
          : `candles insuficientes (${candles.length}/8) na fonte Gecko`;
        if (!s.dataDegradation?.candlesDegraded) {
          s.dataDegradation = { candlesDegraded: true, sinceMs: Date.now(), cause, candles: candles.length };
          dossierOf(s).event("degradacao_dados_candles", {
            candles: candles.length, cause, quoteSymbol: s.quoteSymbol,
            pool: s.pool, exposed: BigInt(s.position.tokensRaw) > 0n,
            note: "features/contrafactual degradados; gatilhos de quote (lucro/SL/recuo executável) seguem ativos",
          });
          uiEvent("degradacao_dados_candles", s, cause);
        } else {
          s.dataDegradation.candles = candles.length;
          s.dataDegradation.cause = cause;
        }
      } else if (s.dataDegradation?.candlesDegraded) {
        dossierOf(s).event("dados_candles_recuperados", {
          candles: candles.length,
          degradedForMs: s.dataDegradation.sinceMs ? Date.now() - s.dataDegradation.sinceMs : null,
        });
        s.dataDegradation = { candlesDegraded: false, sinceMs: null, cause: null, candles: candles.length };
      }
      dossierOf(s).event("candles_verdict", {
        candles: candles.length, verdict: {
          pass: s.verdict.pass, profile: s.verdict.profile,
          score: s.verdict.score, fails: s.verdict.fails,
          metrics: s.verdict.metrics, detail: s.verdict.detail,
        },
        lastCandles: candles.slice(-15),
      });
    } catch (err) {
      // Invertido sem lado válido já registrou degradação acima; não
      // duplicar como falha de fetch a cada poll.
      if (String(err).includes("candles do pool não validam")) {
        // segue p/ último swap abaixo
      } else {
      const cause = `fetch de candles falhou: ${String(err)}`;
      if (!s.dataDegradation?.candlesDegraded) {
        s.dataDegradation = { candlesDegraded: true, sinceMs: Date.now(), cause, candles: null };
        dossierOf(s).event("degradacao_dados_candles", {
          candles: null, cause, quoteSymbol: s.quoteSymbol, pool: s.pool,
          exposed: BigInt(s.position.tokensRaw) > 0n,
          note: "features/contrafactual degradados; gatilhos de quote seguem ativos",
        });
        uiEvent("degradacao_dados_candles", s, cause);
      }
      dossierOf(s).event("candles_falhou", { error: String(err) });
      }
    }
    try {
      const swap = await deps.fetchLastSwap(s.pool, s.mint);
      s.lastSwap = swap ? {
        ...swap,
        divergencePct: s.lastPriceUsd && swap.priceUsd
          ? (s.lastPriceUsd / swap.priceUsd - 1) * 100 : null,
        ageMs: Date.now() - swap.tsMs,
      } : null;
    } catch { s.lastSwap = null; }
  }

  // ------------------------------------------------------- trades externos
  async function applyExternalDelta(
    s: Slot, deltaRaw: bigint, solDeltaSol: number | null,
    signature: string | null, blockTimeMs: number | null
  ) {
    const d = dossierOf(s);
    if (deltaRaw === 0n) return;
    if (deltaRaw > 0n) {
      const isBuy = solDeltaSol != null && solDeltaSol < 0;
      const estValueSol = s.lastPriceUsd && solPriceUsd
        ? (Number(deltaRaw) / 10 ** s.decimals) * s.lastPriceUsd / solPriceUsd : 0;
      const costSol = isBuy ? -solDeltaSol! : estValueSol;
      s.position = applyBuy(s.position, {
        tokensRaw: deltaRaw, costSol, priceUsd: s.lastPriceUsd,
      });
      if (!isBuy) s.position.basisUnknown = true;
      if (!s.firstBuyDone) { s.firstBuyDone = true; s.firstBuyAtMs = s.firstBuyAtMs ?? Date.now(); }
      if (s.status === "aguardando_recuo_primeira_compra") s.status = "em_posicao";
      s.externalBuys++;
      d.event(isBuy ? "external_buy" : "external_transfer_in", {
        signature, blockTimeMs, tokenDeltaRaw: deltaRaw.toString(),
        solDeltaSol, costSol, estimatedBasis: !isBuy, positionAfter: s.position,
      });
      uiEvent(isBuy ? "external_buy" : "external_transfer_in", s, `${deltaRaw} raw`);
      transactions.push({
        ts: new Date().toISOString(), symbol: s.symbol, mint: s.mint,
        type: "COMPRA EXTERNA", lotSol: costSol, priceUsd: s.lastPriceUsd,
        pnlPct: null, pnlSol: null, reason: "carteira_direta",
        signature, mode: opts.mode, dossierId: s.id,
      });
    } else {
      const outRaw = -deltaRaw;
      const isSell = solDeltaSol != null && solDeltaSol > 0;
      if (isSell) {
        const heldNow = BigInt(s.position.tokensRaw);
        const netScaled = outRaw > heldNow && outRaw > 0n
          ? solDeltaSol! * (Number(heldNow) / Number(outRaw)) : solDeltaSol!;
        const applied = applySell(s.position, { tokensRaw: outRaw, netSol: netScaled });
        s.position = applied.position;
        s.externalSells++;
        d.event("external_sell", {
          signature, blockTimeMs, tokenDeltaRaw: deltaRaw.toString(),
          solDeltaSol, basisRemovedSol: applied.basisRemovedSol,
          realizedPnlSol: applied.realizedPnlSol, fraction: applied.fraction,
          positionAfter: s.position,
        });
        transactions.push({
          ts: new Date().toISOString(), symbol: s.symbol, mint: s.mint,
          type: "VENDA EXTERNA", lotSol: solDeltaSol, priceUsd: s.lastPriceUsd,
          pnlPct: applied.basisRemovedSol > 0
            ? (applied.realizedPnlSol / applied.basisRemovedSol) * 100 : null,
          pnlSol: applied.realizedPnlSol, reason: "carteira_direta",
          signature, mode: opts.mode, dossierId: s.id,
        });
        uiEvent("external_sell", s, `${outRaw} raw`);
      } else {
        const applied = applyTransferOut(s.position, outRaw);
        s.position = applied.position;
        d.event("external_transfer_out", {
          signature, blockTimeMs, tokenDeltaRaw: deltaRaw.toString(),
          solDeltaSol, basisRemovedSol: applied.basisRemovedSol,
          positionAfter: s.position,
        });
        uiEvent("external_transfer_out", s, `${outRaw} raw`);
      }
    }
    syncDossier(s); persist(); writeState(true);
    // Venda externa total fecha a oportunidade (resultado realizado).
    if (BigInt(s.position.tokensRaw) === 0n && s.firstBuyDone && !s.busy) {
      const resultSol = s.position.totalSellNetSol - s.position.totalBuyCostSol;
      const result = {
        exitReason: "venda_externa_total", resultSol,
        finalPnlPct: s.position.totalBuyCostSol > 0
          ? (resultSol / s.position.totalBuyCostSol) * 100 : null,
        audited: "deltas_onchain_carteira",
        totalBuyCostSol: s.position.totalBuyCostSol,
        totalSellNetSol: s.position.totalSellNetSol,
        ...excursionStats(s.pnlSamplesPct),
        exposedMs: s.firstBuyAtMs ? Date.now() - s.firstBuyAtMs : null,
      };
      forwards.push({
        dossierId: s.id, mint: s.mint, symbol: s.symbol, pool: s.pool,
        exitPriceUsd: s.lastPriceUsd, exitAtMs: Date.now(),
        horizonsMin: [1, 5, 15, 60], doneMin: [],
      });
      d.event("oportunidade_fechada", { result });
      d.update({ status: "fechado", closedAt: new Date().toISOString(), result, position: { ...s.position } });
      slots.delete(s.id); dossiers.delete(s.id);
      persist(); writeState(true);
    }
  }

  async function processExternalSigs(s: Slot): Promise<void> {
    if (!watchWallet) return;
    s.lastSigPollAtMs = Date.now();
    try {
      const sigs = await deps.walletSignatures(watchWallet, 20);
      if (s.resetSigBaseline) {
        // Baseline: histórico anterior à abertura/fill próprio não é
        // trade externo desta oportunidade.
        s.lastSeenSignature = sigs[0]?.signature ?? s.lastSeenSignature;
        s.resetSigBaseline = false;
        return;
      }
      const fresh = [];
      for (const sig of sigs) {
        if (sig.signature === s.lastSeenSignature) break;
        if (!sig.err) fresh.push(sig);
      }
      s.lastSeenSignature = sigs[0]?.signature ?? s.lastSeenSignature;
      for (const sig of fresh.reverse()) {
        if (s.ownSignatures.includes(sig.signature)) continue;
        const delta = await deps.walletTxDelta(watchWallet, s.mint, sig.signature, sig.blockTimeMs).catch(() => null);
        if (delta && delta.tokenDeltaRaw !== 0n) {
          if (s.walletExpectedRaw != null)
            s.walletExpectedRaw = (BigInt(s.walletExpectedRaw) + delta.tokenDeltaRaw).toString();
          await applyExternalDelta(s, delta.tokenDeltaRaw, delta.solDeltaSol, delta.signature, delta.blockTimeMs);
          if (!slots.has(s.id)) return;
        }
      }
    } catch (err) {
      dossierOf(s).event("external_sig_poll_falhou", { error: String(err) });
    }
  }

  async function checkExternal(s: Slot) {
    if (!watchWallet || s.busy) return;
    // Fill live não confirmado: a diferença saldo × esperado é ajuste
    // da quantidade recebida (quote × real), não trade externo. Custo
    // total não muda; preço médio recalcula pela quantidade real.
    if (s.pendingFillReconcile) {
      const bal = await deps.walletBalanceRaw(watchWallet, s.mint).catch(() => null);
      if (bal == null || s.walletExpectedRaw == null) return;
      const expected = BigInt(s.walletExpectedRaw);
      const diff = bal - expected;
      const recorded = BigInt(s.pendingFillReconcile.recordedRaw);
      // Diferença absurda (>50% do registrado) não é slippage de fill:
      // deixa o fluxo externo classificar, sem esconder trade do dono.
      if (diff !== 0n && (diff > recorded / 2n || diff < -recorded / 2n)) {
        dossierOf(s).event("reconciliacao_fill_diferenca_absurda", {
          diffRaw: diff.toString(), recordedRaw: recorded.toString(),
          note: "diferença grande demais p/ ajuste de fill; seguindo p/ classificação externa",
        });
        s.pendingFillReconcile = null;
        s.positionUnconfirmedOnchain = false;
      } else {
        const heldNow = BigInt(s.position.tokensRaw);
        const adjusted = heldNow + diff > 0n ? heldNow + diff : 0n;
        s.position = { ...s.position, tokensRaw: adjusted.toString() };
        if (adjusted > 0n && solPriceUsd && s.position.costBasisSol > 0) {
          const tokensUi = Number(adjusted) / 10 ** s.decimals;
          if (tokensUi > 0)
            s.position.lastBuyPriceUsd =
              (s.position.costBasisSol * solPriceUsd) / tokensUi;
        }
        dossierOf(s).event("ajuste_fill_reconciliado", {
          diffRaw: diff.toString(), recordedRaw: recorded.toString(),
          actualReceivedRaw: (recorded + diff).toString(),
          quoteOutAmount: s.pendingFillReconcile.quoteOutAmount,
          signature: s.pendingFillReconcile.signature,
          positionAfter: s.position,
          note: "quantidade real recebida reconciliada pelo saldo da ATA; custo total inalterado",
        });
        uiEvent("ajuste_fill_reconciliado", s,
          `diferença ${diff} raw vs quote`);
        s.pendingFillReconcile = null;
        s.positionUnconfirmedOnchain = false;
        s.walletExpectedRaw = bal.toString();
        s.resetSigBaseline = true;
        syncDossier(s); persist(); writeState(true);
        return;
      }
    }
    const now = Date.now();
    // Assinaturas novas: pega buy+sell entre polls que o saldo esconderia.
    if (now - s.lastSigPollAtMs >= Math.min(15_000, pollMs * 3))
      await processExternalSigs(s);
    if (!slots.has(s.id)) return;
    // Backstop por saldo: antes de declarar inexplicado, força a leitura
    // de assinaturas p/ classificar buy/sell com custo real (não transfer).
    let bal = await deps.walletBalanceRaw(watchWallet, s.mint).catch(() => null);
    if (bal == null) return;
    if (s.walletExpectedRaw == null) { s.walletExpectedRaw = bal.toString(); return; }
    if (bal !== BigInt(s.walletExpectedRaw)) {
      await processExternalSigs(s);
      if (!slots.has(s.id)) return;
      bal = await deps.walletBalanceRaw(watchWallet, s.mint).catch(() => null);
      if (bal == null || s.walletExpectedRaw == null) return;
      const expected = BigInt(s.walletExpectedRaw);
      if (bal !== expected) {
        const diff = bal - expected;
        dossierOf(s).event("external_balance_change_unexplained", {
          expectedRaw: expected.toString(), balanceRaw: bal.toString(), diffRaw: diff.toString(),
        });
        s.walletExpectedRaw = bal.toString();
        await applyExternalDelta(s, diff, null, null, null);
      }
    }
  }

  // ------------------------------------------------------------ poll slot
  async function pollSlot(s: Slot) {
    if (s.busy) return;
    const now = Date.now();
    if (now - s.lastPollAtMs < pollMs) return;
    s.lastPollAtMs = now;
    const d = dossierOf(s);
    let poll: PoolPoll;
    try {
      poll = await deps.pollPool(s.pool, s.mint);
    } catch (err) {
      s.deadPolls++;
      s.lastError = String(err);
      d.event("poll_falhou", { error: String(err), deadPolls: s.deadPolls });
      d.snapshot({ kind: "poll_falhou", error: String(err), status: s.status });
      return;
    }
    const prevPrice = s.lastPriceUsd;
    const prevLiq = s.lastLiquidityUsd;
    if (poll.priceUsd && poll.priceUsd > 0) {
      if (poll.priceUsd !== s.lastPriceUsd) s.priceChangedAtMs = Date.now();
      s.lastPriceUsd = poll.priceUsd;
      if (!s.peakPriceUsd || poll.priceUsd > s.peakPriceUsd) s.peakPriceUsd = poll.priceUsd;
      s.deadPolls = 0;
    } else s.deadPolls++;
    if (poll.liquidityUsd != null) {
      s.lastLiquidityUsd = poll.liquidityUsd;
      if (!s.peakLiquidityUsd || poll.liquidityUsd > s.peakLiquidityUsd)
        s.peakLiquidityUsd = poll.liquidityUsd;
    }
    if (poll.symbol) s.symbol = poll.symbol;
    if (prevLiq != null && poll.liquidityUsd != null && prevLiq > 0 &&
        Math.abs(poll.liquidityUsd / prevLiq - 1) >= 0.3)
      d.event("liquidez_mudou", { fromUsd: prevLiq, toUsd: poll.liquidityUsd, priceUsd: poll.priceUsd });

    // Pool morto: re-seleciona; troca só p/ pool vivo com preço.
    if (s.deadPolls >= 3 || (poll.liquidityUsd != null && poll.liquidityUsd <= 0)) {
      try {
        const sel = await deps.selectPool(s.mint);
        if (sel.chosen.pool !== s.pool && sel.chosen.priceUsd) {
          const alerts = sel.alerts ?? sel.chosen.scoreBreakdown?.alerts ?? [];
          // Topo/recuo de referência medidos no pool antigo: se a 1ª
          // compra ainda não saiu, recalcula do pool novo (topo de
          // fachada não pode disparar entrada); em posição, mantém a
          // referência da última compra e marca o topo contaminado.
          const peakBefore = s.peakPriceUsd;
          const peakRecalculated = !s.firstBuyDone;
          d.event("pool_change", {
            from: s.pool, to: sel.chosen.pool, reason: sel.reason,
            fromQuoteSymbol: s.quoteSymbol, toQuoteSymbol: sel.chosen.quoteSymbol,
            chosenScore: sel.chosen.scoreBreakdown ?? null,
            alerts, candidates: sel.candidates,
            triggerImpact: {
              peakPriceBeforeUsd: peakBefore,
              peakPriceAfterUsd: peakRecalculated ? sel.chosen.priceUsd : peakBefore,
              peakRecalculated,
              peakReferenceContaminated: !peakRecalculated,
              note: peakRecalculated
                ? "topo/recuo da 1ª compra recalculados do pool novo"
                : "em posição: recompra segue desde a última compra; topo antigo marcado contaminado",
            },
          });
          if (alerts.length)
            d.event("alerta_selecao_pool", { pool: sel.chosen.pool, alerts, reason: sel.reason });
          s.pool = sel.chosen.pool;
          s.poolAlerts = alerts;
          if (peakRecalculated) s.peakPriceUsd = sel.chosen.priceUsd;
          else s.peakReferenceContaminated = true;
          s.poolLiquidityByPool = Object.fromEntries(
            sel.candidates.map((c) => [c.pool, c.liquidityUsd]));
          s.quoteSymbol = sel.chosen.quoteSymbol;
          s.lastPriceUsd = sel.chosen.priceUsd;
          s.lastLiquidityUsd = sel.chosen.liquidityUsd;
          s.deadPolls = 0;
          d.update({
            pool: { ...sel.chosen, selectionReason: sel.reason, alerts },
            poolCandidates: sel.candidates,
          });
        }
      } catch (err) {
        d.event("pool_reselect_falhou", { error: String(err) });
      }
    }

    if (now - s.lastCandleAtMs >= candleMs) await refreshCandles(s, poll.flow);
    if (now - s.auditAtMs >= 300_000) await refreshRiskAndCounterfactual(s, poll.flow);

    await checkExternal(s);
    if (!slots.has(s.id)) return;

    const held = BigInt(s.position.tokensRaw);
    let quoteSell: ExecutableQuote | null = null;
    let exit: ReturnType<typeof checkExit> | null = null;
    if (held > 0n) {
      quoteSell = await deps.quoteSell(s.mint, held).catch(() => null);
      if (quoteSell?.ok) {
        const net = netSellEstimate(s, quoteSell);
        exit = checkExit({
          netSellSol: net, costBasisSol: s.position.costBasisSol,
          minProfitPct: s.params.minProfitPct, stopLossPct: s.params.stopLossPct,
        });
        s.lastQuoteSell = { ...quoteSell, netSellEstSol: net };
        s.lastExitCheck = { ...exit };
        if (exit.reason !== "lucro_minimo") s.sellWaitingFloor = null;
        if (Number.isFinite(exit.pnlPct)) {
          s.pnlSamplesPct.push(exit.pnlPct);
          if (s.pnlSamplesPct.length > 5000) s.pnlSamplesPct.shift();
        }
      } else {
        s.lastQuoteSell = quoteSell ? { ...quoteSell } : null;
        if (now - (s.lastQuoteFailEventAtMs ?? 0) > 60_000) {
          s.lastQuoteFailEventAtMs = now;
          d.event("quote_venda_indisponivel", { error: quoteSell?.error ?? "sem quote", heldRaw: held.toString() });
        }
      }
    }

    const dipInfo = s.lastPriceUsd && s.peakPriceUsd
      ? firstBuyDipReached({ priceUsd: s.lastPriceUsd, peakPriceUsd: s.peakPriceUsd, dipPct: s.params.firstBuyDipPct })
      : null;
    const rebuyInfo = held > 0n && s.position.lastBuyPriceUsd && s.lastPriceUsd &&
      s.params.rebuyDipMinPct != null && s.params.rebuyDipMaxPct != null
      ? rebuySignal({
          priceUsd: s.lastPriceUsd, lastBuyPriceUsd: s.position.lastBuyPriceUsd,
          dipMinPct: s.params.rebuyDipMinPct, dipMaxPct: s.params.rebuyDipMaxPct,
        })
      : null;

    const m = s.verdict?.metrics;
    const execSellPriceUsd = quoteSell?.ok && solPriceUsd && held > 0n
      ? executableSellPriceUsd({
          outSol: Number(quoteSell.outAmount) / 1e9, solPriceUsd,
          tokensRaw: held, decimals: s.decimals,
        }) : null;
    const snapshotDivergence = divergenceInfo(s, execSellPriceUsd, "quote_venda_snapshot");
    const snapshotRoute = quoteSell
      ? routeAlert({
          priceImpactPct: quoteSell.priceImpactPct,
          monitoredLiquidityUsd: s.lastLiquidityUsd,
          routePools: enrichRoutePools(s, quoteSell),
        }) : null;
    if (snapshotRoute?.alert) s.lastRouteAlert = snapshotRoute;
    d.snapshot({
      kind: "poll", status: s.status, mode: opts.mode,
      priceUsd: s.lastPriceUsd, priceSource: poll.source,
      priceAgeMs: Date.now() - poll.fetchedAtMs,
      priceFetchAgeMs: Date.now() - poll.fetchedAtMs,
      priceDataAgeMs: s.priceChangedAtMs ? Date.now() - s.priceChangedAtMs : null,
      priceUnchangedMs: s.priceChangedAtMs ? Date.now() - s.priceChangedAtMs : null,
      liquidityUsd: s.lastLiquidityUsd,
      reserveBase: poll.reserveBase, reserveQuote: poll.reserveQuote,
      pool: s.pool, quoteSymbol: s.quoteSymbol,
      flow: poll.flow,
      features: m ? {
        trend1Pct: m.trend1Pct, trend5Pct: m.trend5Pct, trend15Pct: m.trend15Pct,
        trend10Pct: m.trend10Pct, amplitudePct: m.amplitudePct,
        amplitude3Pct: m.amplitude3Pct, efficiency3: m.efficiency3,
        lateral: m.efficiency3 < 0.2, posInRange: m.posInRange,
        microDip3Pct: m.microDip3Pct, dipFromHigh10Pct: m.dipFromHigh10Pct,
        vol10Usd: m.vol10Usd, buyPressureM5: m.buyPressureM5,
        volAccel1m: m.volAccel1m, volAccel3m: m.volAccel3m,
        candles: m.candles, verdictAgeMs: Date.now() - s.verdictAtMs,
      } : null,
      lastSwap: s.lastSwap ? {
        ...s.lastSwap,
        ageMs: typeof (s.lastSwap as any).tsMs === "number"
          ? Date.now() - (s.lastSwap as any).tsMs : null,
        divergencePct: divergencePct(s.lastPriceUsd, (s.lastSwap as any).priceUsd),
      } : null,
      divergence: snapshotDivergence,
      routeAlert: snapshotRoute,
      dataDegradation: s.dataDegradation,
      solPriceUsd, solPriceAgeMs: solPriceAtMs ? Date.now() - solPriceAtMs : null,
      position: {
        tokensRaw: s.position.tokensRaw, costBasisSol: s.position.costBasisSol,
        lastBuyPriceUsd: s.position.lastBuyPriceUsd,
      },
      quoteSell: quoteSell ? {
        ok: quoteSell.ok, error: quoteSell.error ?? null,
        outAmount: quoteSell.outAmount, threshold: quoteSell.otherAmountThreshold,
        priceImpactPct: quoteSell.priceImpactPct, route: quoteSell.routeLabel,
        routePools: enrichRoutePools(s, quoteSell),
        netSellEstSol: exit?.netSellSol ?? null,
        executablePriceUsd: execSellPriceUsd,
        fetchedAtMs: quoteSell.fetchedAtMs,
        quoteAgeMs: Date.now() - quoteSell.fetchedAtMs,
        // Snapshot reaproveita o quote do ciclo de decisão (sem chamada
        // extra à Jupiter só p/ registrar).
        reusedForSnapshot: true, source: "ciclo_decisao_poll",
      } : null,
      pnlUnrealized: exit ? { pnlSol: exit.pnlSol, pnlPct: exit.pnlPct } : null,
      distances: {
        toProfitPct: exit?.distanceToProfitPct ?? null,
        toStopPct: exit?.distanceToStopPct ?? null,
        profitTargetSol: exit?.profitTargetSol ?? null,
        stopLossFloorSol: exit?.stopLossFloorSol ?? null,
        toFirstBuyDipPct: dipInfo && !s.firstBuyDone
          ? s.params.firstBuyDipPct - dipInfo.dipFromPeakPct : null,
        toRebuy: rebuyInfo ? {
          dipPoolPct: rebuyInfo.dipPct, kind: rebuyInfo.kind,
          range: [s.params.rebuyDipMinPct, s.params.rebuyDipMaxPct],
          remaining: s.rebuyAutoRemaining,
          distanceToRangeMinPct: (s.params.rebuyDipMinPct ?? 0) - rebuyInfo.dipPct,
          note: "disparo exige recuo também no preço executável (quote de compra)",
        } : null,
      },
      firstBuy: { dipFromPeakPct: dipInfo?.dipFromPeakPct ?? null, peakPriceUsd: s.peakPriceUsd, done: s.firstBuyDone },
      rebuy: rebuyInfo ? { ...rebuyInfo, remaining: s.rebuyAutoRemaining } : null,
      exposedSec: s.firstBuyAtMs ? (Date.now() - s.firstBuyAtMs) / 1000 : null,
    });
    syncDossier(s);

    if (s.status === "aguardando_confirmacao_risco") { writeState(true); return; }

    // Drenagem não espera SL: liquidez desabando do pico + preço artificial
    // ou quote sem valor. Sem tempo de exposição, mas ratoeira fechando sai.
    if (held > 0n && s.peakLiquidityUsd && s.lastLiquidityUsd != null) {
      const liqDropPct = (1 - s.lastLiquidityUsd / s.peakLiquidityUsd) * 100;
      const priceJumpPct = prevPrice && s.lastPriceUsd
        ? (s.lastPriceUsd / prevPrice - 1) * 100 : 0;
      const artificial = exit != null && exit.pnlPct > 100 && liqDropPct >= 30;
      const drained = liqDropPct >= 70 && exit != null && exit.pnlPct <= -50;
      if ((artificial || drained) && Date.now() >= s.sellCooldownUntilMs) {
        d.event("drenagem_detectada", { liqDropPct, priceJumpPct, pnlPct: exit?.pnlPct, artificial, drained });
        await doSellAll(s, "drenagem", { liqDropPct, priceJumpPct, pnlPct: exit?.pnlPct });
        return;
      }
    }

    // Lucro mínimo / stop loss sobre a posição inteira.
    if (held > 0n && exit?.reason && Date.now() >= s.sellCooldownUntilMs) {
      await doSellAll(s, exit.reason, { exitCheck: exit, params: s.params });
      return;
    }

    // Primeira compra (imediata ou no recuo desde o topo pós-start).
    // Freio Muse: entrada nova pausada não compra; saída acima já rodou.
    if (!s.firstBuyDone && !s.params.sellOnly && entriesPaused() && dipInfo?.reached) {
      const key = `${s.id}:primeira_compra`;
      if (!pauseBlockNoted.has(key)) {
        pauseBlockNoted.add(key);
        d.event("entrada_pausada_api_muse", { kind: "primeira_compra", reason: musePause.reason, untilMs: musePause.untilMs });
        uiEvent("entrada_pausada_api_muse", s, "primeira compra bloqueada pelo freio Muse");
      }
      writeState(true);
      return;
    }
    if (!s.firstBuyDone && !s.params.sellOnly && s.lastPriceUsd &&
        Date.now() >= s.buyCooldownUntilMs && s.firstBuyAttempts < 5) {
      if (dipInfo?.reached) {
        s.firstBuyAttempts++;
        const r = await doBuy(s, s.params.firstBuySol!, "primeira_compra", {
          dipFromPeakPct: dipInfo.dipFromPeakPct, peakPriceUsd: s.peakPriceUsd,
          priceUsd: s.lastPriceUsd, attempt: s.firstBuyAttempts,
        });
        if (!r.ok && r.refusedDivergence) {
          s.firstBuyAttempts = Math.max(0, s.firstBuyAttempts - 1);
        } else if (!r.ok) {
          s.buyCooldownUntilMs = Date.now() + 30_000;
          if (s.firstBuyAttempts >= 5) {
            s.lastError = `primeira compra falhou 5x: ${r.error}`;
            d.event("alarme_primeira_compra", { error: r.error });
          }
        }
        return;
      }
    }

    // Recompra automática dentro do range (freio Muse bloqueia; a
    // recompra pelo botão do dono e as saídas seguem livres).
    if (held > 0n && !s.params.sellOnly && s.params.rebuySol && entriesPaused() &&
        s.rebuyAutoRemaining > 0 && rebuyInfo?.kind === "dentro_do_range") {
      const key = `${s.id}:recompra_automatica`;
      if (!pauseBlockNoted.has(key)) {
        pauseBlockNoted.add(key);
        d.event("entrada_pausada_api_muse", { kind: "recompra_automatica", dipPct: rebuyInfo.dipPct, reason: musePause.reason, untilMs: musePause.untilMs });
        uiEvent("entrada_pausada_api_muse", s, "recompra automática bloqueada pelo freio Muse");
      }
      writeState(true);
      return;
    }
    if (held > 0n && !s.params.sellOnly && s.params.rebuySol &&
        s.rebuyAutoRemaining > 0 && rebuyInfo &&
        Date.now() >= s.buyCooldownUntilMs && s.rebuyAttempts < 3) {
      if (rebuyInfo.kind === "dentro_do_range") {
        s.rebuyAttempts++;
        const r = await doBuy(s, s.params.rebuySol, "recompra_automatica", {
          dipPct: rebuyInfo.dipPct, lastBuyPriceUsd: s.position.lastBuyPriceUsd,
          priceUsd: s.lastPriceUsd, remainingBefore: s.rebuyAutoRemaining,
        });
        if (!r.ok && r.refusedDivergence)
          s.rebuyAttempts = Math.max(0, s.rebuyAttempts - 1);
        else if (!r.ok) s.buyCooldownUntilMs = Date.now() + 30_000;
        return;
      }
      if (rebuyInfo.kind === "fora_do_range_alem_do_max" && !s.rebuyOutOfRangeLatch) {
        s.rebuyOutOfRangeLatch = true;
        d.event("recompra_fora_do_range", {
          dipPct: rebuyInfo.dipPct,
          range: [s.params.rebuyDipMinPct, s.params.rebuyDipMaxPct],
          lastBuyPriceUsd: s.position.lastBuyPriceUsd, priceUsd: s.lastPriceUsd,
          note: "salto além do max: não recompra fora do range; só se voltar ao range",
        });
        uiEvent("recompra_fora_do_range", s, `queda ${rebuyInfo.dipPct.toFixed(2)}% além do range`);
      }
      if (rebuyInfo.kind === "aguardando") { s.rebuyOutOfRangeLatch = false; s.rebuyAttempts = 0; }
    }
    writeState(true);
  }

  // ---------------------------------------------------------- adicionar
  const addingMints = new Set<string>();
  async function addOpportunity(cmd: ManualCommand): Promise<void> {
    const v = validateManualParams(cmd.params);
    if (!v.ok) { ack(cmd, "erro", v.error); return; }
    const params = v.params;
    if (entriesPaused() && !params.sellOnly) {
      uiEvent("entrada_pausada_api_muse", null, `add_opportunity ${params.mint} recusado pelo freio Muse`);
      ack(cmd, "erro", "entradas manuais pausadas pela API Muse (freio) — apenas-vender e saídas seguem livres");
      return;
    }
    if (slots.size >= MANUAL_MAX_SLOTS) {
      ack(cmd, "erro", `3 slots manuais ocupados — feche um antes de adicionar`);
      return;
    }
    if ([...slots.values()].some((s) => s.mint === params.mint) || addingMints.has(params.mint)) {
      ack(cmd, "erro", "mint já está em slot manual aberto (duplicado recusado)");
      return;
    }
    if (otherModeSlots.some((s) => s.mint === params.mint)) {
      ack(cmd, "erro", "mint tem slot pausado em outro modo — retome naquele modo em vez de duplicar a posição");
      return;
    }
    addingMints.add(params.mint);
    try {
      await addOpportunityInner(cmd, params);
    } finally {
      addingMints.delete(params.mint);
    }
  }

  async function addOpportunityInner(cmd: ManualCommand, params: ManualParams): Promise<void> {
    let sel: Awaited<ReturnType<typeof market.selectPool>>;
    try {
      sel = await deps.selectPool(params.mint);
    } catch (err) {
      ack(cmd, "erro", String(err instanceof Error ? err.message : err));
      return;
    }
    const [audit, info] = await Promise.all([
      deps.fetchJupiterAudit(params.mint).catch(() => null),
      deps.fetchMintInfo(params.mint).catch(() => null),
    ]);
    const decimals = info?.decimals ?? audit?.decimals ?? null;
    if (decimals == null) {
      ack(cmd, "erro", "decimals do mint desconhecidos (RPC/Jupiter) — recusando sem preço exato");
      return;
    }
    const rentEstSol = rentEstSolForMint(params.mint, info?.program);
    const ataExistedBefore = watchWallet
      ? await deps.walletAtaExists(watchWallet, params.mint).catch(() => null) : null;
    const walletBal = watchWallet
      ? await deps.walletBalanceRaw(watchWallet, params.mint).catch(() => null) : null;

    // Apenas vender: adota saldo; sem saldo/carteira = erro, sem slot fantasma.
    let adopted: { raw: bigint; basisSol: number; source: string; basisUnknown: boolean } | null = null;
    if (params.sellOnly) {
      if (!watchWallet) {
        ack(cmd, "erro", "apenas vender exige carteira conhecida (MANUAL_WATCH_WALLET ou PRIVATE_KEY no .env)");
        return;
      }
      if (walletBal == null || walletBal <= 0n) {
        ack(cmd, "erro", `sem saldo do mint na carteira ${watchWallet} — nada para vender`);
        return;
      }
      const prev = listDossiers(dataDir).find((x) =>
        x.mint === params.mint && x.status !== "fechado" && x.status !== "cancelado" &&
        x.position && BigInt(String((x.position as any).tokensRaw ?? "0")) > 0n);
      if (prev) {
        const prevRaw = BigInt(String((prev.position as any).tokensRaw));
        const prevBasis = Number((prev.position as any).costBasisSol) || 0;
        adopted = {
          raw: walletBal,
          basisSol: prevRaw > 0n ? prevBasis * (Number(walletBal) / Number(prevRaw)) : prevBasis,
          source: `dossie_aberto_anterior:${prev.id}`,
          basisUnknown: !!(prev.position as any).basisUnknown,
        };
      } else {
        const rec = await deps.reconstructBasis(watchWallet, params.mint, walletBal).catch(() => null);
        if (rec?.ok) {
          adopted = { raw: walletBal, basisSol: rec.costBasisSol, source: `reconstrucao_onchain:${rec.detail}`, basisUnknown: false };
        } else {
          const q = await deps.quoteSell(params.mint, walletBal).catch(() => null);
          const net = q?.ok ? Number(q.otherAmountThreshold) / 1e9 - FEE_EST_SOL : 0;
          adopted = { raw: walletBal, basisSol: net, source: "basis_unknown_valor_liquido_atual", basisUnknown: true };
        }
      }
    } else {
      // Honeypot sem rota de venda detectável no quote pré-compra = recusa.
      if (!solPriceUsd) await refreshSolPrice();
      if (solPriceUsd) {
        const qb = await deps.quoteBuy(params.mint, params.firstBuySol!, solPriceUsd).catch(() => null);
        if (!qb?.ok) {
          ack(cmd, "erro", `sem rota de compra detectável (Jupiter): ${qb?.error ?? "quote falhou"}`);
          return;
        }
        const qs = await deps.quoteSell(params.mint, BigInt(qb.outAmount)).catch(() => null);
        if (!qs?.ok) {
          ack(cmd, "erro", `honeypot/sem saída: sem rota de venda detectável no quote pré-compra (${qs?.error ?? "quote falhou"})`);
          return;
        }
      }
    }

    const flags = absoluteRiskFlags({
      freezeAuthorityActive: info?.freezeAuthorityActive ?? null,
      mintAuthorityActive: info?.mintAuthorityActive ?? null,
      jupiterSus: audit?.isSus ?? false,
      topHoldersPct: audit?.topHoldersPct ?? null,
    });
    const id = dossierId(Date.now(), params.mint);
    const needsConfirm = flags.length > 0;
    const slot: Slot = {
      id, mint: params.mint, symbol: sel.chosen.symbol ?? audit?.symbol ?? null,
      mode: opts.mode, params,
      status: needsConfirm ? "aguardando_confirmacao_risco"
        : params.sellOnly ? "em_posicao" : "aguardando_recuo_primeira_compra",
      pool: sel.chosen.pool, quoteSymbol: sel.chosen.quoteSymbol,
      decimals, program: info?.program ?? null, rentEstSol, ataExistedBefore,
      rentPaidInCycleSol: params.sellOnly && ataExistedBefore !== true ? rentEstSol : 0,
      position: adopted ? {
        ...emptyPosition(), tokensRaw: adopted.raw.toString(),
        costBasisSol: adopted.basisSol, totalBuyCostSol: adopted.basisSol,
        buys: 1, lastBuyPriceUsd: sel.chosen.priceUsd,
        basisUnknown: adopted.basisUnknown,
      } : emptyPosition(),
      rebuyAutoRemaining: params.rebuyCount ?? 0,
      rebuyOutOfRangeLatch: false,
      firstBuyDone: !!adopted, firstBuyAttempts: 0, rebuyAttempts: 0,
      peakPriceUsd: sel.chosen.priceUsd, lastPriceUsd: sel.chosen.priceUsd,
      lastLiquidityUsd: sel.chosen.liquidityUsd,
      peakLiquidityUsd: sel.chosen.liquidityUsd, entryLiquidityUsd: null,
      openedAtMs: Date.now(), firstBuyAtMs: adopted ? Date.now() : null,
      walletExpectedRaw: walletBal?.toString() ?? null,
      lastSeenSignature: null, resetSigBaseline: true, ownSignatures: [],
      riskFlags: flags, riskConfirmed: !needsConfirm,
      risk: null, counterfactual: null, verdict: null, verdictAtMs: 0,
      auditAtMs: 0, lastSwap: null, lastQuoteSell: null, lastExitCheck: null,
      pnlSamplesPct: [], externalBuys: 0, externalSells: 0,
      busy: false, buyCooldownUntilMs: 0, sellCooldownUntilMs: 0,
      lastPollAtMs: 0, lastCandleAtMs: 0, lastSigPollAtMs: 0,
      deadPolls: 0, lastError: null, pendingIntent: null,
      basisSource: adopted?.source ?? null,
      poolLiquidityByPool: Object.fromEntries(
        sel.candidates.map((c) => [c.pool, c.liquidityUsd])),
      priceChangedAtMs: Date.now(), lastRouteAlert: null,
      lastDivergence: null, dataDegradation: null, lastRiskMaterial: null,
      poolAlerts: sel.alerts ?? sel.chosen.scoreBreakdown?.alerts ?? [],
      peakReferenceContaminated: false,
    };
    if (watchWallet) {
      const sigs0 = await deps.walletSignatures(watchWallet, 1).catch(() => []);
      slot.lastSeenSignature = sigs0[0]?.signature ?? null;
      slot.resetSigBaseline = false;
    }
    const d = Dossier.create(dataDir, {
      id, mint: params.mint, symbol: slot.symbol, mode: opts.mode,
      status: slot.status, params: { ...params },
      pool: { ...sel.chosen, selectionReason: sel.reason, alerts: slot.poolAlerts },
      poolCandidates: sel.candidates,
      token: {
        decimals, program: info?.program ?? null,
        mintAuthorityActive: info?.mintAuthorityActive ?? null,
        freezeAuthorityActive: info?.freezeAuthorityActive ?? null,
        supplyRaw: info?.supplyRaw ?? null,
        name: audit?.name ?? null, symbol: audit?.symbol ?? slot.symbol,
        holderCount: audit?.holderCount ?? null,
      },
      risk: null, discoveryCounterfactual: null,
      position: { ...slot.position }, result: null, forward: null,
      watchWallet, externalTradesDetectable: !!watchWallet,
    });
    dossiers.set(id, d);
    slots.set(id, slot);
    d.event("oportunidade_criada", {
      params, poolChosen: sel.chosen, poolCandidates: sel.candidates,
      selectionReason: sel.reason, poolErrors: sel.errors,
      poolAlerts: slot.poolAlerts, medianPriceUsd: sel.medianPriceUsd ?? null,
      audit: audit ? { ...audit, raw: audit.raw } : null,
      mintInfo: info, riskFlags: flags, needsRiskConfirmation: needsConfirm,
      adopted: adopted ? { ...adopted, raw: adopted.raw.toString() } : null,
      walletBalanceRaw: walletBal?.toString() ?? null,
      externalDetectable: !!watchWallet,
      semantics: {
        firstBuyDip: "queda % desde o maior preço observado após o start",
        profitStop: "líquido estimado da venda total vs custo total real acumulado",
        exposure: "sem limite de tempo",
      },
    });
    if (slot.poolAlerts?.length)
      d.event("alerta_selecao_pool", {
        pool: sel.chosen.pool, alerts: slot.poolAlerts, reason: sel.reason,
        note: "alerta/registro — não bloqueia a ordem manual",
      });
    d.snapshot({
      kind: "abertura", status: slot.status, priceUsd: slot.lastPriceUsd,
      liquidityUsd: slot.lastLiquidityUsd, pool: slot.pool,
      flow: sel.chosen.flow, solPriceUsd,
    });
    uiEvent("oportunidade_criada", slot,
      needsConfirm ? `aguardando confirmação de risco: ${flags.join(", ")}` : slot.status);
    // Candles/risco/contrafactual já na abertura (features da decisão).
    await refreshCandles(slot, sel.chosen.flow);
    await refreshRiskAndCounterfactual(slot, sel.chosen.flow);
    syncDossier(slot); persist(); writeState(true);
    ack(cmd, needsConfirm ? "aguardando_confirmacao_risco" : "ok",
      needsConfirm
        ? `bandeira(s) absoluta(s): ${flags.join(", ")} — confirme no slot para iniciar`
        : `slot aberto (${slot.status}) pool ${sel.chosen.pool}`,
      id);
  }

  // ------------------------------------------------------------ comandos
  const pendingTasks = new Set<Promise<void>>();
  function launch(task: Promise<void>) {
    pendingTasks.add(task);
    void task.catch((err) => console.error("[manual] tarefa falhou", err))
      .finally(() => pendingTasks.delete(task));
  }

  async function handleCommand(cmd: ManualCommand) {
    if (processedCommandIds.has(cmd.id)) {
      ack(cmd, "duplicado_ignorado", "mesmo id já processado (idempotência)", cmd.slotId);
      return;
    }
    processedCommandIds.add(cmd.id);
    if (Date.now() - cmd.issuedAtMs > MANUAL_COMMAND_TTL_MS) {
      ack(cmd, "expirado", "comando expirado sem aplicação", cmd.slotId);
      persist();
      return;
    }
    persist();
    switch (cmd.command) {
      case "muse_pause_entries": {
        const minutes = cmd.minutes && cmd.minutes > 0 ? cmd.minutes : null;
        musePause = {
          paused: true, sinceMs: Date.now(),
          untilMs: minutes ? Date.now() + minutes * 60_000 : null,
          reason: cmd.reason ?? null,
        };
        pauseBlockNoted.clear();
        for (const s of slots.values())
          dossierOf(s).event("entradas_pausadas_api_muse", { minutes, reason: musePause.reason, untilMs: musePause.untilMs, commandId: cmd.id });
        uiEvent("entradas_pausadas_api_muse", null, musePause.reason ?? (minutes ? `por ${minutes}min` : "até resume"));
        persist(); writeState(true);
        ack(cmd, "ok", minutes ? `entradas manuais pausadas por ${minutes}min (saídas livres)` : "entradas manuais pausadas até resume (saídas livres)");
        return;
      }
      case "muse_resume_entries": {
        musePause = { paused: false, sinceMs: null, untilMs: null, reason: null };
        pauseBlockNoted.clear();
        for (const s of slots.values())
          dossierOf(s).event("entradas_retomadas_api_muse", { reason: cmd.reason ?? null, commandId: cmd.id });
        uiEvent("entradas_retomadas_api_muse", null, cmd.reason ?? "");
        persist(); writeState(true);
        ack(cmd, "ok", "entradas manuais retomadas");
        return;
      }
      case "add_opportunity":
        await addOpportunity(cmd);
        return;
      case "confirm_risk": {
        const s = cmd.slotId ? slots.get(cmd.slotId) : undefined;
        if (!s) { ack(cmd, "erro", "slot não encontrado", cmd.slotId); return; }
        s.riskConfirmed = true;
        if (s.status === "aguardando_confirmacao_risco")
          s.status = s.params.sellOnly || BigInt(s.position.tokensRaw) > 0n
            ? "em_posicao" : "aguardando_recuo_primeira_compra";
        dossierOf(s).event("risco_confirmado_pelo_usuario", { flags: s.riskFlags });
        uiEvent("risco_confirmado", s, s.riskFlags.join(", "));
        syncDossier(s); persist(); writeState(true);
        ack(cmd, "ok", "risco confirmado; executor liberado", s.id);
        return;
      }
      case "cancel_slot": {
        const s = cmd.slotId ? slots.get(cmd.slotId) : undefined;
        if (!s) { ack(cmd, "erro", "slot não encontrado", cmd.slotId); return; }
        if (BigInt(s.position.tokensRaw) > 0n) {
          ack(cmd, "erro", "slot com posição: use Vender agora", s.id);
          return;
        }
        const d = dossierOf(s);
        d.event("slot_cancelado_pelo_usuario", { status: s.status });
        d.update({ status: "cancelado", closedAt: new Date().toISOString() });
        slots.delete(s.id); dossiers.delete(s.id);
        uiEvent("slot_cancelado", s, "");
        persist(); writeState(true);
        ack(cmd, "ok", "slot cancelado", s.id);
        return;
      }
      case "buy_now": {
        const s = cmd.slotId ? slots.get(cmd.slotId) : undefined;
        if (!s) { ack(cmd, "erro", "slot não encontrado", cmd.slotId); return; }
        if (s.params.sellOnly) { ack(cmd, "erro", "apenas vender: Comprar agora desabilitado", s.id); return; }
        if (s.firstBuyDone || BigInt(s.position.tokensRaw) > 0n) {
          ack(cmd, "erro", "primeira compra já executada: use Recompra", s.id);
          return;
        }
        if (s.status === "aguardando_confirmacao_risco") {
          ack(cmd, "erro", "confirme o risco no slot antes de comprar", s.id);
          return;
        }
        if (s.busy) { ack(cmd, "erro", "slot ocupado executando outra operação", s.id); return; }
        // Ordem manual do dono: ignora recuo, divergência e pause Muse.
        const dip = s.peakPriceUsd && s.lastPriceUsd
          ? (1 - s.lastPriceUsd / s.peakPriceUsd) * 100 : null;
        dossierOf(s).event("comando_manual", {
          command: "buy_now", commandId: cmd.id, sol: s.params.firstBuySol,
          dipFromPeakPct: dip, requestedDipPct: s.params.firstBuyDipPct,
          priceUsd: s.lastPriceUsd, entriesPausedByMuse: entriesPaused(),
        });
        const r = await doBuy(s, s.params.firstBuySol!, "primeira_compra_manual", {
          commandId: cmd.id, manualOverride: true,
          dipFromPeakPct: dip, requestedDipPct: s.params.firstBuyDipPct,
          peakPriceUsd: s.peakPriceUsd, priceUsd: s.lastPriceUsd,
        });
        ack(cmd, r.ok ? "ok" : "erro",
          r.ok ? `primeira compra manual de ${s.params.firstBuySol} SOL executada (recuo ignorado)` : r.error, s.id);
        return;
      }
      case "sell_now": {
        const s = cmd.slotId ? slots.get(cmd.slotId) : undefined;
        if (!s) { ack(cmd, "erro", "slot não encontrado", cmd.slotId); return; }
        if (s.busy) { ack(cmd, "erro", "slot ocupado executando outra operação", s.id); return; }
        dossierOf(s).event("comando_manual", { command: "sell_now", commandId: cmd.id });
        const r = await doSellAll(s, "venda_manual", { commandId: cmd.id });
        ack(cmd, r.ok ? "ok" : "erro", r.ok ? "posição vendida" : r.error, s.id);
        return;
      }
      case "rebuy_manual": {
        const s = cmd.slotId ? slots.get(cmd.slotId) : undefined;
        if (!s) { ack(cmd, "erro", "slot não encontrado", cmd.slotId); return; }
        if (s.params.sellOnly) { ack(cmd, "erro", "apenas vender: recompra desabilitada", s.id); return; }
        if (s.busy) { ack(cmd, "erro", "slot ocupado executando outra operação", s.id); return; }
        const v = validateManualRebuySol(cmd.rebuySol);
        if (!v.ok) { ack(cmd, "erro", v.error, s.id); return; }
        const remainingBefore = s.rebuyAutoRemaining;
        dossierOf(s).event("comando_manual", {
          command: "rebuy_manual", commandId: cmd.id, sol: v.sol,
          rebuyAutoRemainingBefore: remainingBefore,
        });
        const r = await doBuy(s, v.sol, "recompra_manual", { commandId: cmd.id });
        if (r.ok) {
          // Manual consome 1 automática restante (floor 0), sem limite
          // p/ manual; automática seguinte mede recuo desde este fill
          // (lastBuyPriceUsd já atualizado no applyBuy).
          dossierOf(s).event("recompra_manual_executada", {
            commandId: cmd.id, sol: v.sol,
            rebuyAutoRemainingBefore: remainingBefore,
            rebuyAutoRemainingAfter: s.rebuyAutoRemaining,
            lastBuyPriceUsd: s.position.lastBuyPriceUsd,
          });
        }
        ack(cmd, r.ok ? "ok" : "erro",
          r.ok ? `recompra manual de ${v.sol} SOL executada (automáticas restantes: ${s.rebuyAutoRemaining})` : r.error, s.id);
        return;
      }
      case "clear_history": {
        // Arquiva dossiês fechados e zera diagnóstico/transações.
        // Slot aberto (este modo + pausado de outro) e forward pendente
        // preservados; posição viva não é tocada.
        const preserve = new Set<string>([
          ...slots.keys(),
          ...otherModeSlots.map((x) => x.id),
          ...forwards.map((f) => f.dossierId),
        ]);
        const stamp = archiveStamp();
        let archived: string[] = [];
        let archiveDir = join(dataDir, "arquivo", stamp);
        try {
          const res = archiveClosedDossiers(dataDir, preserve, stamp);
          archived = res.archived; archiveDir = res.archiveDir;
          if (transactions.length) {
            mkdirSync(archiveDir, { recursive: true });
            writeFileAtomicSync(join(archiveDir, "transactions.json"),
              JSON.stringify(transactions, null, 2), { retries: 6, baseDelayMs: 25 });
          }
        } catch (err) {
          ack(cmd, "erro", `falha ao arquivar histórico: ${String(err)}`);
          return;
        }
        const txCleared = transactions.length;
        transactions.length = 0;
        recentEvents.length = 0;
        commandAcks.length = 0;
        uiEvent("historico_limpo", null,
          `${archived.length} dossiê(s) arquivado(s) em arquivo/${stamp}; ${preserve.size} aberto(s)/forward preservado(s)`);
        persist(); writeState(true);
        ack(cmd, "ok",
          `histórico limpo: ${archived.length} dossiê(s) arquivado(s), ${txCleared} transação(ões) zerada(s), ${preserve.size} slot(s)/forward preservado(s) — arquivo em ${archiveDir}`);
        return;
      }
    }
  }

  function checkCommands() {
    if (!existsSync(commandsPath)) return;
    let queue;
    try {
      queue = parseManualCommandQueue(readFileSync(commandsPath, "utf8"));
    } catch { return; }
    for (const cmd of queue.commands) {
      if (cmd.seq <= lastCommandSeq) continue;
      lastCommandSeq = cmd.seq;
      launch(handleCommand(cmd));
    }
  }

  // -------------------------------------------------------------- forward
  async function checkForwards() {
    const now = Date.now();
    let changed = false;
    for (const f of [...forwards]) {
      for (const h of f.horizonsMin) {
        if (f.doneMin.includes(h)) continue;
        const dueMs = f.exitAtMs + h * 60_000;
        if (now < dueMs) continue;
        const late = now - dueMs > 5 * 60_000;
        let priceUsd: number | null = null;
        let liquidityUsd: number | null = null;
        let error: string | null = null;
        try {
          const poll = await deps.pollPool(f.pool, f.mint);
          priceUsd = poll.priceUsd; liquidityUsd = poll.liquidityUsd;
        } catch (err) { error = String(err); }
        const d = Dossier.load(dataDir, f.dossierId);
        if (d) {
          d.snapshot({
            kind: "forward_pos_saida", horizonMin: h, late,
            priceUsd, liquidityUsd, error,
            returnFromExitPct: priceUsd && f.exitPriceUsd
              ? (priceUsd / f.exitPriceUsd - 1) * 100 : null,
            exitPriceUsd: f.exitPriceUsd,
          });
          d.event("forward_pos_saida", { horizonMin: h, late, priceUsd, liquidityUsd, error });
          const done = [...f.doneMin, h];
          d.update({
            forward: {
              ...(d.summary.forward ?? {}),
              horizonsMin: f.horizonsMin, doneMin: done,
              complete: done.length >= f.horizonsMin.length,
              incompleteAtStop: !!f.incompleteAtStop,
              [`forward${h}mReturnPct`]: priceUsd && f.exitPriceUsd
                ? (priceUsd / f.exitPriceUsd - 1) * 100 : null,
            },
          });
        }
        f.doneMin.push(h);
        changed = true;
      }
      if (f.doneMin.length >= f.horizonsMin.length)
        forwards = forwards.filter((x) => x !== f);
    }
    if (changed) persist();
  }

  // ---------------------------------------------------------------- loop
  let lastSolRefresh = Date.now();
  while (!stopped) {
    if (existsSync(stopPath)) stopped = true;
    if (opts.maxRuntimeMs && Date.now() - startedAtMs >= opts.maxRuntimeMs) stopped = true;
    if (stopped) break;
    if (musePause.paused && musePause.untilMs != null && Date.now() >= musePause.untilMs) {
      musePause = { paused: false, sinceMs: null, untilMs: null, reason: null };
      pauseBlockNoted.clear();
      for (const s of slots.values())
        dossierOf(s).event("entradas_retomadas_api_muse", { reason: "auto-resume por tempo" });
      uiEvent("entradas_retomadas_api_muse", null, "auto-resume por tempo");
      persist();
    }
    checkCommands();
    if (Date.now() - lastSolRefresh > 60_000) {
      lastSolRefresh = Date.now();
      void refreshSolPrice();
    }
    for (const s of [...slots.values()]) {
      try { await pollSlot(s); }
      catch (err) {
        s.lastError = String(err);
        try { dossierOf(s).event("poll_erro_inesperado", { error: String(err) }); } catch {}
      }
    }
    try { await checkForwards(); } catch {}
    writeState(true);
    await sleep(500);
  }

  // Parar: não vende. Slots persistem pausados e retomáveis; forward
  // pendente é marcado incompleto (retomada coleta atrasado, rotulado).
  await Promise.allSettled([...pendingTasks]);
  for (const s of slots.values()) {
    s.statusBeforePause = s.status === "comprando" || s.status === "vendendo"
      ? (BigInt(s.position.tokensRaw) > 0n ? "em_posicao" : "aguardando_recuo_primeira_compra")
      : s.status;
    s.status = "pausado_processo_parado";
    const d = dossierOf(s);
    d.event("processo_parado_sem_vender", { statusBeforePause: s.statusBeforePause, position: s.position });
    d.update({ status: "pausado_processo_parado", position: { ...s.position } });
    uiEvent("processo_parado", s, "monitoramento parado, posição mantida");
  }
  for (const f of forwards) {
    f.incompleteAtStop = true;
    const d = Dossier.load(dataDir, f.dossierId);
    if (d) {
      d.event("forward_incompleto_processo_parado", { doneMin: f.doneMin, horizonsMin: f.horizonsMin });
      d.update({ forward: { horizonsMin: f.horizonsMin, doneMin: f.doneMin, complete: false, incompleteAtStop: true } });
    }
  }
  persist();
  writeState(false);
  console.log(`[manual] parado sem vender; slots pausados=${slots.size} forwards pendentes=${forwards.length}`);
}
