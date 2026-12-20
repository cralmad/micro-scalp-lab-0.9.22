/**
 * Execução live (ou dry-run): quote → /swap/v1/swap → assinar → Helius.
 * Produz um PaperFill-compatível para o ledger + tokensRaw / signature.
 *
 * Após send: confirma via getSignatureStatuses/getTransaction.
 * Se expire/ambíguo: checa saldo do mint antes de declarar falha.
 * Retry: rebuild Jupiter quote+swap fresco (N vezes, backoff curto).
 */

import { randomUUID } from "node:crypto";
import { appConfig, effectiveTokenDecimals } from "../config.js";
import type { PaperFill, Side } from "../types.js";
import {
  buildJupiterSwap,
  fetchJupiterQuoteFull,
} from "./jupiter-build.js";
import {
  cappedJitoTipLamports,
  confirmSignatureStatus,
  fetchTxDeltas,
  getMintBalanceRaw,
  hasMintAccount,
  heliusConnection,
  sendWithTip,
  type TxDeltas,
} from "./sender.js";
import {
  annotateJupiterError,
  classifyLiveError,
  isDefinitiveQuoteOrAmountError,
  isJupiterInsufficientFunds,
  isJupiterNonRetryable,
  isJupiterSlippage,
  liveErrorClassLabel,
  priorityFeeMultiplier,
  suggestedSwapBackoffMs,
  type LiveErrorClass,
} from "./jupiter-errors.js";
import {
  quoteMeetsFloor,
  slippageBpsForFloor,
} from "../manual/manual-core.js";
import {
  hasPrivateKeyConfigured,
  loadKeypairFromEnv,
  publicKeyBase58,
} from "../wallet.js";

/**
 * Gate opcional após quote fresco e antes de build/send (cada attempt).
 * Auto sell-all: revalida custo+margem; se falhar → abort sem re-send.
 */
export type LivePreSendGate = (info: {
  attempt: number;
  side: Side;
  inAmount: string;
  outAmount: string;
  /** Mínimo garantido — gates de lucro devem usar este, não outAmount. */
  otherAmountThreshold: string;
  priceImpactPct: number;
}) => { ok: true } | { ok: false; detail: string };

/** Uma tentativa de execução (quote fresco → envio), p/ dossiê/journal. */
export interface LiveAttemptLog {
  attempt: number;
  /** Quote realmente usado nesta tentativa (não o da decisão). */
  quoteOutAmount?: string;
  quoteThreshold?: string;
  slippageBps?: number;
  minOutLamports?: string;
  outcome:
    | "enviada" | "abaixo_do_piso_sem_envio" | "revertida"
    | "falhou" | "gate_recusou" | "quote_falhou" | "build_falhou";
  signature?: string;
  error?: string;
  /** Fee conhecida da tx revertida/falha on-chain (lamports). */
  feeLamports?: number;
}

export interface LiveExecResult {
  ok: boolean;
  error?: string;
  fill?: PaperFill;
  dryRun?: boolean;
  signature?: string;
  publicKey?: string;
  routeLabel?: string;
  priceImpactPct?: number;
  /** Retries esgotados e falha real (token ainda presente no sell, etc.). */
  terminalFailure?: boolean;
  /** Sucesso inferido pelo saldo (sig ambígua mas mint sumiu / apareceu). */
  inferredFromBalance?: boolean;
  /**
   * Sell live: saldo on-chain do mint = 0 — inventário fantasma;
   * caller deve descartar a fatia (não devolver / não retry).
   */
  ghostInventory?: boolean;
  /**
   * Quote fresco não passou no preSendGate (margem/custo) —
   * hold/abort sem re-send; não é falha terminal de execução.
   */
  abortedGate?: boolean;
  /** Tentativas usadas (1 = primeira). */
  attempts?: number;
  /** Amount raw efetivamente cotado (após clamp ao saldo). */
  effectiveTokensRaw?: string;
  /** Saldo raw do mint antes do swap (baseline p/ resolver amount por delta). */
  balBeforeRaw?: string;
  /** ATA do mint já existia antes da compra (rent não é custo novo). */
  ataExistedBefore?: boolean;
  /** outAmount do quote executado (buy: tokens prometidos; sell: lamports). */
  quoteOutAmount?: string;
  /**
   * Buy live: tokens REALMENTE recebidos (delta da ATA / deltas da tx),
   * não o outAmount do quote — preço mexe entre quote e confirmação e
   * registrar o quote deixava sobra na carteira (FROGBOY 2026-12-20:
   * quote 5.701.826.572 vs recebido 5.759.299.099, sobra de 1,008%).
   */
  actualReceivedRaw?: string;
  /**
   * Fill confirmado on-chain (deltas da tx ou delta de saldo da ATA).
   * false = tokensRaw é o quote, posição NÃO confirmada: caller deve
   * reconciliar pelo saldo antes de vender como se fosse exata.
   */
  fillConfirmedOnchain?: boolean;
  /** Classe de erro p/ recovery distinta no caller (L1 cooldown / circuit). */
  errorClass?: LiveErrorClass;
  /** otherAmountThreshold do quote REALMENTE enviado (não o da decisão). */
  quoteThreshold?: string;
  /** slippageBps do quote realmente enviado. */
  quoteSlippageBps?: number;
  /** Quote fresco ficou abaixo do piso de lucro: nada foi enviado. */
  belowFloor?: boolean;
  /** Tentativas desta execução (quotes, reversões, fees). */
  attemptLog?: LiveAttemptLog[];
}

function decimals(): number {
  return effectiveTokenDecimals();
}

function solPriceUsd(): number {
  const n = Number(process.env.SOL_PRICE_USD ?? 150);
  return Number.isFinite(n) && n > 0 ? n : 150;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Saldo raw do mint na carteira configurada, ou null sem chave/RPC.
 * Scanner usa como baseline pré-compra p/ resolver tokensRaw pelo delta
 * quando o fill vem sem amount válido — nunca chutar o saldo inteiro,
 * que pode incluir tokens comprados manualmente pelo dono.
 */
export async function walletMintBalanceRaw(mint: string): Promise<bigint | null> {
  if (!hasPrivateKeyConfigured()) return null;
  try {
    const owner = publicKeyBase58(loadKeypairFromEnv());
    return await getMintBalanceRaw(heliusConnection(), owner, mint);
  } catch {
    return null;
  }
}

/** Cap de priority fee no retry (free RPC — não explode fee). */
function cappedPriorityFeeLamports(mult: number): number {
  const base = Math.max(0, Math.floor(appConfig.priorityFeeMaxLamports));
  const cap = Math.max(
    base,
    Math.floor(appConfig.livePriorityFeeCapLamports)
  );
  return Math.min(cap, Math.floor(base * Math.max(1, mult)));
}

/**
 * Após confirm ambígua: poll sig + saldo mint antes de declarar falha.
 * Buy: tokens ↑ → OK (parcial = delta real). Sell: tokens ↓/0 → OK.
 */
async function resolveAmbiguousByChain(opts: {
  mint?: string;
  side: Side;
  userPublicKey: string;
  balBefore: bigint | null;
  signature?: string;
  lastValidBlockHeight?: number;
  probes?: number;
}): Promise<{
  resolved: "bought" | "sold" | "unchanged" | "unknown";
  balAfter: bigint | null;
  sigConfirmed: boolean;
  detail: string;
}> {
  const probes = Math.max(2, opts.probes ?? 4);
  const conn = heliusConnection();
  let balAfter: bigint | null = null;
  let sigConfirmed = false;
  let lastDetail = "sem probe";

  for (let i = 0; i < probes; i++) {
    if (i > 0) await sleep(500 + i * 200);

    if (opts.signature) {
      try {
        const outcome = await confirmSignatureStatus(conn, opts.signature, {
          lastValidBlockHeight: opts.lastValidBlockHeight,
          timeoutMs: 2_500,
          pollMs: 400,
        });
        if (outcome.status === "confirmed") {
          sigConfirmed = true;
          lastDetail = "sig confirmed";
        } else if (outcome.status === "failed") {
          lastDetail = `sig failed: ${annotateJupiterError(outcome.err)}`;
        } else {
          lastDetail = `sig ${outcome.detail}`;
        }
      } catch (err) {
        lastDetail = `sig probe: ${String(err)}`;
      }
    }

    try {
      balAfter = await getMintBalanceRaw(
        conn,
        opts.userPublicKey,
        (opts.mint ?? appConfig.mint)
      );
    } catch (err) {
      lastDetail = `bal probe: ${String(err)}`;
      continue;
    }

    if (opts.side === "buy") {
      if (opts.balBefore !== null && balAfter > opts.balBefore) {
        return {
          resolved: "bought",
          balAfter,
          sigConfirmed,
          detail: `mint ↑ ${opts.balBefore}→${balAfter} (${lastDetail})`,
        };
      }
      // balBefore desconhecido: sig OK + saldo >0 → assume landed (seed/partial)
      if (opts.balBefore === null && sigConfirmed && balAfter > 0n) {
        return {
          resolved: "bought",
          balAfter,
          sigConfirmed,
          detail: `sig OK + mint=${balAfter} (balBefore unknown) (${lastDetail})`,
        };
      }
    } else {
      const sold =
        balAfter === 0n ||
        (opts.balBefore !== null && balAfter < opts.balBefore / 2n) ||
        (opts.balBefore !== null && balAfter < opts.balBefore);
      if (sold) {
        return {
          resolved: "sold",
          balAfter,
          sigConfirmed,
          detail: `mint ↓ ${opts.balBefore ?? "?"}→${balAfter} (${lastDetail})`,
        };
      }
    }
  }

  if (balAfter === null) {
    return {
      resolved: "unknown",
      balAfter,
      sigConfirmed,
      detail: lastDetail,
    };
  }
  return {
    resolved: "unchanged",
    balAfter,
    sigConfirmed,
    detail: `mint=${balAfter} before=${opts.balBefore ?? "?"} (${lastDetail})`,
  };
}

function buildFill(opts: {
  side: Side;
  midUsd: number;
  notionalUsd: number;
  tokensRaw?: string;
  reason: string;
  quoteIn: string;
  quoteOut: string;
  signature?: string;
  dryRun: boolean;
  /** Deltas reais pós-confirmação (fee/ΔSOL/Δmint) — fonte da verdade. */
  deltas?: TxDeltas | null;
  /**
   * Fallback sem meta: fee conhecida/estimada (base 5000 + tip +
   * prioritizationFeeLamports reportado). NUNCA fee venue modelada:
   * outAmount Jupiter já é líquido de fee de AMM (dupla contagem antiga).
   */
  knownFeeLamports?: number;
}): PaperFill {
  const solPx = solPriceUsd();
  const feeLamports =
    opts.deltas?.feeLamports ?? Math.max(0, opts.knownFeeLamports ?? 5_000);
  const feeSol = feeLamports / 10 ** appConfig.solDecimals;
  const feeUsd = feeSol * solPx;

  if (opts.side === "buy") {
    const actualRaw =
      opts.deltas && opts.deltas.tokenDeltaRaw > 0n
        ? opts.deltas.tokenDeltaRaw.toString()
        : opts.quoteOut;
    const tokens = Number(BigInt(actualRaw)) / 10 ** decimals();
    const inLamports = Number(opts.quoteIn);
    const quoteInSol =
      Number.isFinite(inLamports) && inLamports > 0
        ? inLamports / 10 ** appConfig.solDecimals
        : opts.notionalUsd / solPx;
    // ΔSOL real inclui swap + fee + priority/tip + rent ATA da tx.
    const costSol =
      opts.deltas && opts.deltas.solDeltaLamports < 0
        ? -opts.deltas.solDeltaLamports / 10 ** appConfig.solDecimals
        : quoteInSol + feeSol;
    const fillUsd = tokens > 0 ? (costSol * solPx) / tokens : opts.midUsd;
    return {
      id: randomUUID(),
      ts: Date.now(),
      side: "buy",
      midUsd: opts.midUsd,
      fillUsd,
      notionalUsd: opts.notionalUsd,
      feePct: opts.notionalUsd > 0 ? feeUsd / opts.notionalUsd : 0,
      feeUsd,
      slipPct: 0,
      tokens,
      tokensRaw: actualRaw,
      costSol,
      costSolIncludesFeesAndRent: !!(opts.deltas && opts.deltas.solDeltaLamports < 0),
      networkFeeLamports: feeLamports,
      reason: opts.reason,
      signature: opts.signature,
      mode: opts.dryRun ? "shadow" : "live",
    };
  }

  const actualInRaw =
    opts.deltas && opts.deltas.tokenDeltaRaw < 0n
      ? (-opts.deltas.tokenDeltaRaw).toString()
      : (opts.tokensRaw ?? opts.quoteIn);
  const inRaw = BigInt(actualInRaw);
  const tokens = Number(inRaw) / 10 ** decimals();
  const quoteOutSol =
    Number(opts.quoteOut) / 10 ** appConfig.solDecimals;
  // Bruto = ΔSOL + fee; líquido recebido = ΔSOL (já desconta fee da tx).
  const grossSol =
    opts.deltas && opts.deltas.solDeltaLamports + feeLamports > 0
      ? (opts.deltas.solDeltaLamports + feeLamports) /
        10 ** appConfig.solDecimals
      : quoteOutSol;
  const netSol = opts.deltas
    ? opts.deltas.solDeltaLamports / 10 ** appConfig.solDecimals
    : grossSol - feeSol;
  const notional = grossSol * solPx;
  const fillUsd = tokens > 0 ? (netSol * solPx) / tokens : opts.midUsd;
  return {
    id: randomUUID(),
    ts: Date.now(),
    side: "sell",
    midUsd: opts.midUsd,
    fillUsd,
    notionalUsd: notional,
    feePct: notional > 0 ? feeUsd / notional : 0,
    feeUsd,
    slipPct: 0,
    tokens,
    tokensRaw: inRaw.toString(),
    costSol: netSol,
    costSolIncludesFeesAndRent: !!opts.deltas,
    networkFeeLamports: feeLamports,
    reason: opts.reason,
    signature: opts.signature,
    mode: opts.dryRun ? "shadow" : "live",
  };
}

/** buildFill buscando deltas reais da sig (best effort) p/ caminhos inferidos. */
async function buildFillWithDeltas(
  opts: Parameters<typeof buildFill>[0] & { ownerBase58: string; mint?: string }
): Promise<{ fill: PaperFill; deltas: TxDeltas | null }> {
  let deltas: TxDeltas | null = opts.deltas ?? null;
  if (!deltas && opts.signature && !opts.dryRun) {
    // Retry: getTransaction logo após confirm costuma voltar null e o
    // fallback quote exclui rent ATA do custo (rodada 2026-12-19
    // 22:30 BRT: journal +0,00119 vs on-chain −0,00010).
    for (let attempt = 0; attempt < 4 && !deltas; attempt++) {
      if (attempt > 0) await sleep(750 * attempt);
      try {
        deltas = await fetchTxDeltas(
          heliusConnection(),
          opts.signature,
          opts.ownerBase58,
          (opts.mint ?? appConfig.mint)
        );
      } catch {
        deltas = null;
      }
    }
  }
  return { fill: buildFill({ ...opts, deltas }), deltas };
}

/** Reescreve quantidade/preço do fill com o amount real on-chain. */
function adjustFillTokens(fill: PaperFill, actualRaw: bigint): PaperFill {
  const tokens = Number(actualRaw) / 10 ** decimals();
  return {
    ...fill,
    tokensRaw: actualRaw.toString(),
    tokens,
    fillUsd: tokens > 0 && fill.costSol != null
      ? (Math.abs(fill.costSol) * solPriceUsd()) / tokens
      : fill.fillUsd,
  };
}

/**
 * Executa (ou dry-run) um swap live.
 * Buy: SOL → mint no notional TRADE_USD.
 * Sell: mint (tokensRaw) → SOL.
 *
 * Live real: até LIVE_SWAP_RETRIES tentativas com quote+swap fresco.
 * Em confirmação ambígua (expire), consulta saldo do mint:
 *   sell + saldo ≈ 0 → venda OK; sell + saldo ainda lá → retry/falha;
 *   buy  + saldo aumentou → compra OK.
 */
export async function executeLiveSwap(opts: {
  /** Mint do slot (scanner multi-token); default (opts.mint ?? appConfig.mint). */
  mint?: string;
  side: Side;
  midUsd: number;
  notionalUsd: number;
  tokensRaw?: string;
  reason: string;
  /**
   * Sell: raw reservado às OUTRAS fatias — não vender tokens delas no clamp.
   * Sem isso, wanted > bal com multi-fatia podia zerar o mint e órfão o resto.
   */
  reserveTokensRaw?: string | bigint;
  /**
   * Após cada quote fresco (attempt 1..N), antes de build/send.
   * Se `{ ok:false }` → aborta sem enviar (não reusa tx/quote antigo).
   */
  preSendGate?: LivePreSendGate;
  /**
   * Sell com lucro mínimo garantido no fill: piso bruto (lamports) que
   * o otherAmountThreshold do quote enviado precisa alcançar. Quote
   * fresco abaixo do piso NÃO envia (abortedGate/belowFloor, caller
   * mantém a posição e reavalia); slippage é apertado para o threshold
   * cair no piso, então degradação entre quote e execução reverte em
   * vez de preencher abaixo do alvo (InkLaunch live 2026-12-20).
   * SL/drenagem/venda manual NÃO passam piso — sair é prioridade.
   */
  minOutLamports?: string;
}): Promise<LiveExecResult> {
  const dryRun =
    appConfig.liveDryRun ||
    appConfig.mode !== "live" ||
    !hasPrivateKeyConfigured();

  let userPublicKey: string;
  if (dryRun && !hasPrivateKeyConfigured()) {
    // Pubkey ed25519 válido só para montar o build (Jupiter exige taker).
    // Sem assinatura — dry-run nunca envia.
    userPublicKey = "BuK6L1ULGYhKGBZFuA55D6G177h863D6o8bse7kQ9V4Q";
  } else {
    try {
      userPublicKey = publicKeyBase58(loadKeypairFromEnv());
    } catch (err) {
      return { ok: false, error: String(err), dryRun, terminalFailure: true };
    }
  }

  const maxAttempts = dryRun ? 1 : Math.max(1, appConfig.liveSwapRetries);
  const backoffMs = Math.max(200, appConfig.liveRetryBackoffMs);

  let balBefore: bigint | null = null;
  let ataExistedBefore: boolean | undefined;
  if (!dryRun) {
    try {
      const conn = heliusConnection();
      balBefore = await getMintBalanceRaw(conn, userPublicKey, (opts.mint ?? appConfig.mint));
      if (opts.side === "buy") {
        ataExistedBefore =
          (await hasMintAccount(conn, userPublicKey, (opts.mint ?? appConfig.mint))) ?? undefined;
      }
    } catch {
      balBefore = null;
    }
  }

  /** Amount raw do sell após clamp ao saldo on-chain (evita Jupiter 6024). */
  let sellAmountRaw = opts.tokensRaw;

  let reserveRaw = 0n;
  if (opts.reserveTokensRaw !== undefined && opts.reserveTokensRaw !== null) {
    try {
      const r = BigInt(opts.reserveTokensRaw);
      if (r > 0n) reserveRaw = r;
    } catch {
      reserveRaw = 0n;
    }
  }

  /** Cap de sell: min(wanted, bal, max(0, bal - reserve)). Nunca amount=0 se bal>0 e wanted>0. */
  function clampSellToBalance(wanted: bigint, bal: bigint): bigint {
    if (wanted <= 0n || bal <= 0n) return 0n;
    let available = bal;
    if (reserveRaw > 0n) {
      // Reserva tokens das outras fatias; se inconsistente (reserve≥bal),
      // ainda permite vender o que sobra p/ esta fatia e reconciliar depois.
      const afterReserve = bal > reserveRaw ? bal - reserveRaw : 0n;
      if (afterReserve > 0n) {
        available = afterReserve;
      }
      // se afterReserve=0 mas bal>0 e wanted>bal era o bug antigo —
      // aqui available fica bal só quando reserve engoliu tudo; caller reconcilia.
      else if (wanted <= bal) {
        available = wanted; // fatia cabe no bal; reserve claims estão inflados
      } else {
        available = bal; // inconsistência total — vende bal; reconcile orphans
      }
    }
    return wanted <= available ? wanted : available;
  }

  // Preflight sell: saldo mint vs tokensRaw da fatia.
  // 0x1788/6024 InsufficientFunds aborta cedo (~1k CU) se amount > saldo.
  if (!dryRun && opts.side === "sell") {
    if (balBefore === null) {
      /* RPC falhou — segue e deixa quote/swap falhar com erro claro */
    } else if (balBefore === 0n) {
      return {
        ok: false,
        error:
          "saldo mint=0 on-chain — fatia fantasma (não há token p/ vender; Jupiter 6024/0x1788 InsufficientFunds)",
        dryRun: false,
        publicKey: userPublicKey,
        terminalFailure: true,
        ghostInventory: true,
        attempts: 0,
      };
    } else if (opts.tokensRaw) {
      try {
        const wanted = BigInt(opts.tokensRaw);
        if (wanted <= 0n) {
          return {
            ok: false,
            error: "sell amount=0 (tokensRaw inválido) — aborta sem retry",
            dryRun: false,
            publicKey: userPublicKey,
            terminalFailure: true,
            attempts: 0,
          };
        }
        const capped = clampSellToBalance(wanted, balBefore);
        if (capped <= 0n) {
          return {
            ok: false,
            error:
              "sell amount=0 após reserva de outras fatias — inventário inconsistente (reconciliação necessária)",
            dryRun: false,
            publicKey: userPublicKey,
            terminalFailure: true,
            attempts: 0,
          };
        }
        if (capped !== wanted) {
          console.log(
            `[live] clamp sell tokensRaw ${wanted.toString()} → ${capped.toString()}` +
              ` (bal=${balBefore.toString()} reserve=${reserveRaw.toString()}; evita 0x1788 + órfãos)`
          );
          sellAmountRaw = capped.toString();
        }
      } catch {
        /* tokensRaw inválido — fetchJupiterQuoteFull rejeita */
      }
    }
  }

  let lastError = "sem tentativa";
  let lastErrorClass: LiveErrorClass = "unknown";
  let lastSig: string | undefined;
  let lastLvbh: number | undefined;
  let lastRoute: string | undefined;
  let lastImpact: number | undefined;
  let lastQuoteIn = "0";
  let lastQuoteOut = "0";
  let lastQuoteThreshold: string | undefined;
  let lastQuoteSlippageBps: number | undefined;
  const attemptLog: LiveAttemptLog[] = [];
  const minOut = opts.side === "sell" ? opts.minOutLamports : undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      const waitMs = suggestedSwapBackoffMs(
        lastErrorClass,
        backoffMs,
        attempt - 1
      );
      console.log(
        `[live] retry ${attempt}/${maxAttempts} side=${opts.side}` +
          ` class=${liveErrorClassLabel(lastErrorClass)} backoff=${waitMs}ms` +
          (lastSig ? ` lastSig=${lastSig.slice(0, 8)}…` : "")
      );
      await sleep(waitMs);

      // Anti double-buy / late land / manual mid-retry: checa ATA antes de re-send.
      if (!dryRun) {
        try {
          const conn = heliusConnection();
          const bal = await getMintBalanceRaw(
            conn,
            userPublicKey,
            (opts.mint ?? appConfig.mint)
          );

          if (opts.side === "buy") {
            const arrived =
              (balBefore !== null && bal > balBefore) ||
              (balBefore === null && lastSig != null && bal > 0n);
            if (arrived) {
              const delta =
                balBefore !== null && bal > balBefore
                  ? bal - balBefore
                  : bal;
              const outRaw =
                delta > 0n
                  ? delta.toString()
                  : lastQuoteOut !== "0"
                    ? lastQuoteOut
                    : "0";
              const fill = buildFill({
                side: opts.side,
                midUsd: opts.midUsd,
                notionalUsd: opts.notionalUsd,
                reason: opts.reason,
                quoteIn: lastQuoteIn !== "0" ? lastQuoteIn : "0",
                quoteOut: outRaw,
                signature: lastSig,
                dryRun: false,
              });
              console.log(
                `[live] buy OK via saldo no retry (antes=${balBefore ?? "?"} depois=${bal}) — aborta re-send (anti double-buy)`
              );
              return {
                ok: true,
                balBeforeRaw: balBefore?.toString(),
            ataExistedBefore,
                fill,
                dryRun: false,
                signature: lastSig,
                publicKey: userPublicKey,
                routeLabel: lastRoute,
                priceImpactPct: lastImpact,
                inferredFromBalance: true,
                attempts: attempt,
              };
            }
          } else {
            // sell — token sumiu entre tentativas?
            if (bal === 0n) {
              if (lastSig) {
                const fill = buildFill({
                  side: opts.side,
                  midUsd: opts.midUsd,
                  notionalUsd: opts.notionalUsd,
                  tokensRaw: sellAmountRaw ?? opts.tokensRaw,
                  reason: opts.reason,
                  quoteIn:
                    lastQuoteIn !== "0"
                      ? lastQuoteIn
                      : (sellAmountRaw ?? opts.tokensRaw ?? "0"),
                  quoteOut: lastQuoteOut !== "0" ? lastQuoteOut : "0",
                  signature: lastSig,
                  dryRun: false,
                });
                console.log(
                  `[live] sell OK via saldo (mint→0) no retry; sig=${lastSig}`
                );
                return {
                  ok: true,
                  balBeforeRaw: balBefore?.toString(),
            ataExistedBefore,
                  fill,
                  dryRun: false,
                  signature: lastSig,
                  publicKey: userPublicKey,
                  routeLabel: lastRoute,
                  priceImpactPct: lastImpact,
                  inferredFromBalance: true,
                  attempts: attempt,
                  effectiveTokensRaw: sellAmountRaw,
                };
              }
              return {
                ok: false,
                error:
                  "saldo mint=0 on-chain no retry — fatia fantasma (Jupiter 6024/0x1788)",
                dryRun: false,
                publicKey: userPublicKey,
                terminalFailure: true,
                ghostInventory: true,
                attempts: attempt,
                errorClass: "amount",
              };
            }
            balBefore = bal;
            if (sellAmountRaw) {
              const wanted = BigInt(sellAmountRaw);
              const capped = clampSellToBalance(wanted, bal);
              if (capped <= 0n) {
                return {
                  ok: false,
                  error:
                    "sell amount=0 no retry após clamp/reserva — aborta (sem queimar fee)",
                  dryRun: false,
                  publicKey: userPublicKey,
                  terminalFailure: true,
                  attempts: attempt,
                  errorClass: "amount",
                };
              }
              if (capped !== wanted) {
                console.log(
                  `[live] re-clamp sell ${wanted.toString()} → ${capped.toString()} no retry`
                );
                sellAmountRaw = capped.toString();
              }
            }
          }
        } catch {
          /* ignore — segue re-quote */
        }
      }
    }

    let quote = await fetchJupiterQuoteFull({
      side: opts.side,
      mint: (opts.mint ?? appConfig.mint),
      notionalUsd: opts.notionalUsd,
      solPriceUsd: solPriceUsd(),
      tokenAmountRaw: opts.side === "sell" ? sellAmountRaw : opts.tokensRaw,
    });
    if (!quote.ok) {
      attemptLog.push({ attempt, outcome: "quote_falhou", error: quote.error, minOutLamports: minOut });
      lastError = `quote: ${quote.error}`;
      lastErrorClass = classifyLiveError(quote.error ?? lastError);
      // Quote fail (ex.: sem tokens no sell) — checa saldo se sell
      if (!dryRun && opts.side === "sell" && balBefore !== null) {
        try {
          const conn = heliusConnection();
          const bal = await getMintBalanceRaw(
            conn,
            userPublicKey,
            (opts.mint ?? appConfig.mint)
          );
          if (bal === 0n || bal < balBefore / 2n) {
            // Token sumiu sem quote — venda anterior provavelmente landou
            const fill = buildFill({
              side: opts.side,
              midUsd: opts.midUsd,
              notionalUsd: opts.notionalUsd,
              tokensRaw: sellAmountRaw ?? opts.tokensRaw,
              reason: opts.reason,
              quoteIn:
                lastQuoteIn !== "0"
                  ? lastQuoteIn
                  : (sellAmountRaw ?? opts.tokensRaw ?? "0"),
              quoteOut: lastQuoteOut !== "0" ? lastQuoteOut : "0",
              signature: lastSig,
              dryRun: false,
            });
            console.log(
              `[live] sell OK via saldo (mint→0) após quote fail; sig=${lastSig ?? "(n/a)"}`
            );
            return {
              ok: true,
              balBeforeRaw: balBefore?.toString(),
            ataExistedBefore,
              fill,
              dryRun: false,
              signature: lastSig,
              publicKey: userPublicKey,
              routeLabel: lastRoute,
              priceImpactPct: lastImpact,
              inferredFromBalance: true,
              attempts: attempt,
              effectiveTokensRaw: sellAmountRaw,
            };
          }
        } catch {
          /* ignore */
        }
      }
      // Amount/raw inválido: não faz sentido retry (0 fee, mas atrasa e mascara bug).
      if (
        isDefinitiveQuoteOrAmountError(quote.error) ||
        isJupiterNonRetryable(quote.error)
      ) {
        return {
          ok: false,
          error: lastError,
          dryRun,
          publicKey: userPublicKey,
          terminalFailure: true,
          attempts: attempt,
          effectiveTokensRaw: sellAmountRaw,
          errorClass: lastErrorClass,
        };
      }
      continue;
    }

    // Piso de lucro mínimo: requote imediato com slippage apertado p/
    // o threshold cair no piso (o quote genérico de 300bps deixava o
    // fill degradar abaixo do alvo). Quote fresco que não alcança o
    // piso não envia — posição fica e o caller reavalia no próximo ciclo.
    if (minOut) {
      for (let requote = 0; requote < 2; requote++) {
        if (quoteMeetsFloor(quote.otherAmountThreshold, minOut) &&
            (quote.slippageBps ?? appConfig.maxSlippageBps) <=
              (slippageBpsForFloor(quote.outAmount, minOut) ?? -1)) break;
        const bps = slippageBpsForFloor(quote.outAmount, minOut);
        if (bps === null) break;
        const fresh = await fetchJupiterQuoteFull({
          side: opts.side,
          mint: (opts.mint ?? appConfig.mint),
          notionalUsd: opts.notionalUsd,
          solPriceUsd: solPriceUsd(),
          tokenAmountRaw: sellAmountRaw,
          slippageBps: Math.min(bps, appConfig.maxSlippageBps),
        });
        if (!fresh.ok) break;
        quote = fresh;
      }
      if (!quoteMeetsFloor(quote.otherAmountThreshold, minOut)) {
        const detail =
          `quote fresco abaixo do piso de lucro: threshold ${quote.otherAmountThreshold} ` +
          `< piso ${minOut} lamports (out ${quote.outAmount}) — não envia, mantém posição`;
        attemptLog.push({
          attempt, outcome: "abaixo_do_piso_sem_envio",
          quoteOutAmount: quote.outAmount,
          quoteThreshold: quote.otherAmountThreshold,
          slippageBps: quote.slippageBps, minOutLamports: minOut,
          error: detail,
        });
        console.log(`[live] abort pré-send attempt=${attempt}/${maxAttempts} side=${opts.side}: ${detail}`);
        return {
          ok: false,
          error: `gate piso lucro: ${detail}`,
          dryRun,
          publicKey: userPublicKey,
          priceImpactPct: quote.priceImpactPct,
          routeLabel: quote.routeLabel,
          terminalFailure: false,
          abortedGate: true,
          belowFloor: true,
          attempts: attempt,
          effectiveTokensRaw: sellAmountRaw,
          errorClass: "gate",
          quoteOutAmount: quote.outAmount,
          quoteThreshold: quote.otherAmountThreshold,
          quoteSlippageBps: quote.slippageBps,
          attemptLog,
        };
      }
    }

    lastQuoteIn = quote.inAmount;
    lastQuoteOut = quote.outAmount;
    lastQuoteThreshold = quote.otherAmountThreshold;
    lastQuoteSlippageBps = quote.slippageBps;
    lastRoute = quote.routeLabel;
    lastImpact = quote.priceImpactPct;

    // Saída não pode ser refém do impacto: vender com impacto alto é
    // melhor que ficar preso em token drenando (revisão 2026-12-19).
    const impactLimit = opts.side === "sell" ? Math.max(appConfig.maxImpactPct, 15) : appConfig.maxImpactPct;
    if (quote.priceImpactPct > impactLimit) {
      lastError = `impact ${quote.priceImpactPct.toFixed(3)}% > max ${appConfig.maxImpactPct}%`;
      lastErrorClass = "impact";
      return {
        ok: false,
        error: lastError,
        dryRun,
        priceImpactPct: quote.priceImpactPct,
        routeLabel: quote.routeLabel,
        terminalFailure: true,
        attempts: attempt,
        errorClass: "impact",
      };
    }

    // Quote fresco desta attempt — nunca reusar tx/quote antigo no retry.
    // Auto: se margem não cobre custo → abort hold (sem re-send lossy).
    if (opts.preSendGate) {
      const gate = opts.preSendGate({
        attempt,
        side: opts.side,
        inAmount: quote.inAmount,
        outAmount: quote.outAmount,
        otherAmountThreshold: quote.otherAmountThreshold,
        priceImpactPct: quote.priceImpactPct,
      });
      if (!gate.ok) {
        attemptLog.push({
          attempt, outcome: "gate_recusou",
          quoteOutAmount: quote.outAmount,
          quoteThreshold: quote.otherAmountThreshold,
          slippageBps: quote.slippageBps, minOutLamports: minOut,
          error: gate.detail,
        });
        lastError = `gate margem: ${gate.detail}`;
        lastErrorClass = "gate";
        console.log(
          `[live] abort pré-send attempt=${attempt}/${maxAttempts} side=${opts.side}: ${gate.detail}`
        );
        return {
          ok: false,
          error: lastError,
          dryRun,
          publicKey: userPublicKey,
          priceImpactPct: quote.priceImpactPct,
          routeLabel: quote.routeLabel,
          terminalFailure: false,
          abortedGate: true,
          attempts: attempt,
          effectiveTokensRaw: sellAmountRaw,
          errorClass: "gate",
          quoteOutAmount: quote.outAmount,
          quoteThreshold: quote.otherAmountThreshold,
          quoteSlippageBps: quote.slippageBps,
          attemptLog,
        };
      }
    }

    const tip = cappedJitoTipLamports();
    const feeMult = priorityFeeMultiplier(
      attempt === 1 ? "unknown" : lastErrorClass,
      attempt
    );
    const priorityFee =
      tip > 0 ? 0 : cappedPriorityFeeLamports(feeMult);
    const priorityLevel =
      attempt >= 2 &&
      (lastErrorClass === "ambiguous" || lastErrorClass === "rpc")
        ? "veryHigh"
        : attempt >= 2
          ? "high"
          : "high";
    if (attempt > 1 && tip === 0) {
      console.log(
        `[live] priority fee attempt=${attempt} maxLamports=${priorityFee} level=${priorityLevel} (×${feeMult.toFixed(2)})`
      );
    }
    const built = await buildJupiterSwap({
      quote,
      userPublicKey,
      jitoTipLamports: tip,
      priorityFeeMaxLamports: priorityFee,
      priorityLevel,
    });
    if (!built.ok || !built.swapTransactionBase64) {
      attemptLog.push({
        attempt, outcome: "build_falhou",
        quoteOutAmount: quote.outAmount,
        quoteThreshold: quote.otherAmountThreshold,
        slippageBps: quote.slippageBps, minOutLamports: minOut,
        error: built.error ?? "build falhou",
      });
      lastError = annotateJupiterError(built.error ?? "build falhou");
      lastError = `build: ${lastError}`;
      lastErrorClass = classifyLiveError(built.error ?? lastError);
      // simulationError com 6024/6025/etc. — retry cego queima tempo; sem tip ainda.
      if (
        isJupiterNonRetryable(built.error) ||
        isJupiterInsufficientFunds(built.error) ||
        isDefinitiveQuoteOrAmountError(built.error)
      ) {
        return {
          ok: false,
          error: lastError,
          dryRun,
          publicKey: userPublicKey,
          priceImpactPct: quote.priceImpactPct,
          routeLabel: quote.routeLabel,
          terminalFailure: true,
          attempts: attempt,
          effectiveTokensRaw: sellAmountRaw,
          errorClass: lastErrorClass,
        };
      }
      continue;
    }

    if (built.lastValidBlockHeight != null) {
      lastLvbh = built.lastValidBlockHeight;
    }

    const sent = await sendWithTip({
      swapTransactionBase64: built.swapTransactionBase64,
      lastValidBlockHeight: built.lastValidBlockHeight,
      dryRun,
      expectedFeePayer: userPublicKey,
      mint: opts.mint,
    });
    const knownFeeLamports =
      5_000 + tip + Math.max(0, built.prioritizationFeeLamports ?? 0);

    if (sent.signature) lastSig = sent.signature;

    if (sent.ok && (sent.dryRun || sent.confirmed)) {
      attemptLog.push({
        attempt, outcome: "enviada",
        quoteOutAmount: quote.outAmount,
        quoteThreshold: quote.otherAmountThreshold,
        slippageBps: quote.slippageBps, minOutLamports: minOut,
        signature: sent.signature,
      });
      const isDry = !!sent.dryRun || dryRun;
      // Live real: fill pelos deltas da tx (retry de getTransaction).
      // Sem deltas, o fallback era o outAmount do quote — e o preço
      // mexe entre quote e confirmação: registrar o quote deixava
      // sobra de tokens na carteira e rent preso (FROGBOY live
      // 2026-12-20, +1,008% recebido a mais que o quote).
      const { fill: rawFill, deltas } = isDry
        ? {
            fill: buildFill({
              side: opts.side, midUsd: opts.midUsd,
              notionalUsd: opts.notionalUsd,
              tokensRaw: opts.side === "sell" ? sellAmountRaw : opts.tokensRaw,
              reason: opts.reason, quoteIn: quote.inAmount,
              quoteOut: quote.outAmount, signature: sent.signature,
              dryRun: true, deltas: null, knownFeeLamports,
            }),
            deltas: null,
          }
        : await buildFillWithDeltas({
            mint: opts.mint, ownerBase58: userPublicKey,
            side: opts.side, midUsd: opts.midUsd,
            notionalUsd: opts.notionalUsd,
            tokensRaw: opts.side === "sell" ? sellAmountRaw : opts.tokensRaw,
            reason: opts.reason, quoteIn: quote.inAmount,
            quoteOut: quote.outAmount, signature: sent.signature,
            dryRun: false, deltas: sent.deltas ?? null, knownFeeLamports,
          });
      let fill = rawFill;
      let fillConfirmedOnchain = isDry
        ? undefined
        : !!(deltas && deltas.tokenDeltaRaw !== 0n);
      // Sem deltas da tx: delta real da ATA (saldo pós − pré) com retry
      // curto. Só assim a posição é o que entrou, não o que o quote
      // prometeu. Falhando tudo, fillConfirmedOnchain=false e o caller
      // reconcilia pelo saldo (nunca vender o quote como se fosse exato).
      if (!isDry && !fillConfirmedOnchain && balBefore !== null) {
        for (let i = 1; i <= 3 && !fillConfirmedOnchain; i++) {
          if (i > 1) await sleep(750 * i);
          try {
            const balAfter = await getMintBalanceRaw(
              heliusConnection(), userPublicKey, (opts.mint ?? appConfig.mint)
            );
            const delta = opts.side === "buy"
              ? balAfter - balBefore
              : balBefore - balAfter;
            if (delta > 0n) {
              fill = adjustFillTokens(fill, delta);
              fillConfirmedOnchain = true;
              console.log(
                `[live] ${opts.side} fill pelo delta da ATA: ${delta} raw ` +
                `(quote out=${quote.outAmount}, sem deltas da tx)`
              );
            }
          } catch { /* retry */ }
        }
      }
      if (sent.signature) {
        console.log(
          `[live] ${opts.side} confirmada sig=${sent.signature} attempt=${attempt}`
        );
      }
      return {
        ok: true,
        balBeforeRaw: balBefore?.toString(),
            ataExistedBefore,
        fill,
        dryRun: isDry,
        signature: sent.signature,
        publicKey: sent.publicKey ?? userPublicKey,
        routeLabel: quote.routeLabel,
        priceImpactPct: quote.priceImpactPct,
        attempts: attempt,
        effectiveTokensRaw: sellAmountRaw,
        quoteOutAmount: quote.outAmount,
        quoteThreshold: quote.otherAmountThreshold,
        quoteSlippageBps: quote.slippageBps,
        attemptLog,
        actualReceivedRaw: opts.side === "buy" && fillConfirmedOnchain
          ? fill.tokensRaw : undefined,
        fillConfirmedOnchain,
      };
    }

    attemptLog.push({
      attempt,
      outcome: sent.signature && !sent.confirmationAmbiguous ? "revertida" : "falhou",
      quoteOutAmount: quote.outAmount,
      quoteThreshold: quote.otherAmountThreshold,
      slippageBps: quote.slippageBps, minOutLamports: minOut,
      signature: sent.signature,
      error: sent.error ?? "envio falhou",
      feeLamports: sent.signature ? knownFeeLamports : undefined,
    });
    lastError = annotateJupiterError(sent.error ?? "envio falhou");
    lastErrorClass = sent.confirmationAmbiguous
      ? "ambiguous"
      : classifyLiveError(lastError);

    // Confirmação ambígua (expire) ou fail com sig → poll sig + ATA antes de falhar.
    if (!dryRun && (sent.confirmationAmbiguous || sent.signature)) {
      try {
        const resolved = await resolveAmbiguousByChain({
          mint: opts.mint,
          side: opts.side,
          userPublicKey,
          balBefore,
          signature: sent.signature,
          lastValidBlockHeight: built.lastValidBlockHeight ?? lastLvbh,
          probes: sent.confirmationAmbiguous ? 5 : 3,
        });
        console.log(
          `[live] pós-send chain check: ${resolved.resolved} — ${resolved.detail}`
        );

        if (opts.side === "sell" && resolved.resolved === "sold") {
          const { fill } = await buildFillWithDeltas({
            mint: opts.mint,
            side: opts.side,
            midUsd: opts.midUsd,
            notionalUsd: opts.notionalUsd,
            tokensRaw: sellAmountRaw ?? opts.tokensRaw,
            reason: opts.reason,
            quoteIn: quote.inAmount,
            quoteOut: quote.outAmount,
            signature: sent.signature,
            dryRun: false,
            ownerBase58: userPublicKey,
          });
          console.log(
            `[live] sell OK via sig/ATA (${resolved.detail}) sig=${sent.signature ?? "(n/a)"}`
          );
          return {
            ok: true,
            balBeforeRaw: balBefore?.toString(),
            ataExistedBefore,
            fill,
            dryRun: false,
            signature: sent.signature,
            publicKey: sent.publicKey ?? userPublicKey,
            routeLabel: quote.routeLabel,
            priceImpactPct: quote.priceImpactPct,
            inferredFromBalance: true,
            attempts: attempt,
            effectiveTokensRaw: sellAmountRaw,
          };
        }

        if (opts.side === "buy" && resolved.resolved === "bought") {
          // Partial fill: tokensRaw = delta real on-chain (não só quote).
          let outRaw = quote.outAmount;
          if (
            resolved.balAfter != null &&
            balBefore !== null &&
            resolved.balAfter > balBefore
          ) {
            outRaw = (resolved.balAfter - balBefore).toString();
          } else if (
            resolved.balAfter != null &&
            balBefore === null &&
            resolved.balAfter > 0n
          ) {
            outRaw = resolved.balAfter.toString();
          }
          const { fill } = await buildFillWithDeltas({
            mint: opts.mint,
            side: opts.side,
            midUsd: opts.midUsd,
            notionalUsd: opts.notionalUsd,
            reason: opts.reason,
            quoteIn: quote.inAmount,
            quoteOut: outRaw,
            signature: sent.signature,
            dryRun: false,
            ownerBase58: userPublicKey,
          });
          console.log(
            `[live] buy OK via sig/ATA (${resolved.detail}) sig=${sent.signature ?? "(n/a)"} outRaw=${outRaw}`
          );
          return {
            ok: true,
            balBeforeRaw: balBefore?.toString(),
            ataExistedBefore,
            fill,
            dryRun: false,
            signature: sent.signature,
            publicKey: sent.publicKey ?? userPublicKey,
            routeLabel: quote.routeLabel,
            priceImpactPct: quote.priceImpactPct,
            inferredFromBalance: true,
            attempts: attempt,
          };
        }

        if (opts.side === "sell" && resolved.resolved === "unchanged") {
          console.log(
            `[live] sell ambígua/expire mas mint ainda presente; retry se houver tentativas`
          );
        } else if (opts.side === "buy" && resolved.resolved === "unchanged") {
          console.log(
            `[live] buy ambígua/expire sem tokens novos; re-quote+resend com fee↑ se houver tentativas`
          );
        }
      } catch (err) {
        console.log(`[live] checagem sig/ATA falhou: ${String(err)}`);
        lastErrorClass = "rpc";
      }
    }

    // InsufficientFunds (6024/0x1788): um re-clamp + 1 retry; senão terminal.
    // Slippage (6001): retry com quote fresco ainda faz sentido.
    if (isJupiterInsufficientFunds(lastError)) {
      lastErrorClass = "insufficient_funds";
      let ghost = false;
      if (!dryRun && opts.side === "sell") {
        try {
          const conn = heliusConnection();
          const bal = await getMintBalanceRaw(
            conn,
            userPublicKey,
            (opts.mint ?? appConfig.mint)
          );
          ghost = bal === 0n;
          if (!ghost && sellAmountRaw) {
            const wanted = BigInt(sellAmountRaw);
            const capped = clampSellToBalance(wanted, bal);
            if (capped > 0n && capped < wanted) {
              sellAmountRaw = capped.toString();
              console.log(
                `[live] 0x1788 InsufficientFunds — clamp para ${sellAmountRaw} e retry (1×)`
              );
              continue;
            }
          }
        } catch {
          /* ignore */
        }
      }
      // Buy 0x1788: pode ser race ATA/SOL wrap — 1 retry interno; senão terminal p/ cooldown L1.
      if (opts.side === "buy" && attempt < maxAttempts) {
        console.log(
          `[live] buy 0x1788 — re-quote+resend (attempt ${attempt}/${maxAttempts})`
        );
        continue;
      }
      return {
        ok: false,
        error: lastError,
        dryRun,
        signature: sent.signature,
        publicKey: sent.publicKey ?? userPublicKey,
        priceImpactPct: quote.priceImpactPct,
        routeLabel: quote.routeLabel,
        terminalFailure: true,
        ghostInventory: ghost,
        attempts: attempt,
        effectiveTokensRaw: sellAmountRaw,
        errorClass: "insufficient_funds",
      };
    }

    // Outros erros Jupiter definitivos (6025/6014/6008) — sem retry (evita fee drain).
    if (isJupiterNonRetryable(lastError)) {
      lastErrorClass = "definitive";
      return {
        ok: false,
        error: lastError,
        dryRun,
        signature: sent.signature,
        publicKey: sent.publicKey ?? userPublicKey,
        priceImpactPct: quote.priceImpactPct,
        routeLabel: quote.routeLabel,
        terminalFailure: true,
        attempts: attempt,
        effectiveTokensRaw: sellAmountRaw,
        errorClass: "definitive",
      };
    }

    // Falha on-chain definitiva (não ambígua) — não faz sentido retry cego
    // (exceto slippage: quote fresco pode passar).
    if (
      !sent.confirmationAmbiguous &&
      (sent.signature || lastError.includes("envio RPC")) &&
      (sent.error?.includes("on-chain err") ||
        (!isJupiterSlippage(lastError) &&
          lastError.includes("custom program error")))
    ) {
      lastErrorClass = classifyLiveError(lastError);
      return {
        ok: false,
        error: lastError,
        dryRun,
        signature: sent.signature,
        publicKey: sent.publicKey ?? userPublicKey,
        priceImpactPct: quote.priceImpactPct,
        routeLabel: quote.routeLabel,
        terminalFailure: true,
        attempts: attempt,
        effectiveTokensRaw: sellAmountRaw,
        errorClass: lastErrorClass,
      };
    }
  }

  // Retries esgotados — última checagem ATA (late land) antes de falhar.
  if (!dryRun && lastSig) {
    try {
      const late = await resolveAmbiguousByChain({
          mint: opts.mint,
        side: opts.side,
        userPublicKey,
        balBefore,
        signature: lastSig,
        lastValidBlockHeight: lastLvbh,
        probes: 3,
      });
      if (
        (opts.side === "buy" && late.resolved === "bought") ||
        (opts.side === "sell" && late.resolved === "sold")
      ) {
        let outRaw = lastQuoteOut !== "0" ? lastQuoteOut : "0";
        if (
          opts.side === "buy" &&
          late.balAfter != null &&
          balBefore !== null &&
          late.balAfter > balBefore
        ) {
          outRaw = (late.balAfter - balBefore).toString();
        }
        const { fill } = await buildFillWithDeltas({
            mint: opts.mint,
          ownerBase58: userPublicKey,
          side: opts.side,
          midUsd: opts.midUsd,
          notionalUsd: opts.notionalUsd,
          tokensRaw:
            opts.side === "sell"
              ? sellAmountRaw ?? opts.tokensRaw
              : undefined,
          reason: opts.reason,
          quoteIn:
            lastQuoteIn !== "0"
              ? lastQuoteIn
              : opts.side === "sell"
                ? (sellAmountRaw ?? opts.tokensRaw ?? "0")
                : "0",
          quoteOut: opts.side === "buy" ? outRaw : lastQuoteOut,
          signature: lastSig,
          dryRun: false,
        });
        console.log(
          `[live] ${opts.side} OK late-land após retries esgotados (${late.detail})`
        );
        return {
          ok: true,
          balBeforeRaw: balBefore?.toString(),
            ataExistedBefore,
          fill,
          dryRun: false,
          signature: lastSig,
          publicKey: userPublicKey,
          routeLabel: lastRoute,
          priceImpactPct: lastImpact,
          inferredFromBalance: true,
          attempts: maxAttempts,
          effectiveTokensRaw: sellAmountRaw,
        };
      }
    } catch {
      /* ignore */
    }
  }

  // Token ainda presente (ou buy sem tokens) = não marcar FLAT / não fingir sucesso.
  return {
    ok: false,
    error: lastError,
    dryRun,
    signature: lastSig,
    publicKey: userPublicKey,
    routeLabel: lastRoute,
    priceImpactPct: lastImpact,
    terminalFailure: true,
    attempts: maxAttempts,
    effectiveTokensRaw: sellAmountRaw,
    errorClass: lastErrorClass,
    quoteOutAmount: lastQuoteOut !== "0" ? lastQuoteOut : undefined,
    quoteThreshold: lastQuoteThreshold,
    quoteSlippageBps: lastQuoteSlippageBps,
    attemptLog,
  };
}
