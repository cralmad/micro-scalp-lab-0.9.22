/**
 * Inventário externo (compra manual / saldo pré-existente).
 *
 * Detecta ATA mint ↑ além do claimed das fatias e estima SOL gasto:
 *   A) Δ carteira SOL (lastObserved − atual), quando disponível
 *   B) txs recentes do owner com aumento do mint (pre/post balances)
 * Fallback: midUsd × tokens / SOL_PRICE_USD × pad (nunca mid cru).
 *
 * v0.9.19 — confiança de custo:
 *   - trusted só com cobertura tok+ ≈ tokensRaw (≥99,5%) ou SEED_COST_SOL /
 *     SEED_ACCEPT_ESTIMATE.
 *   - Qualquer incerteza → blockProfitSell (HOLD > lucro falso).
 * v0.9.20 — cobertura completa: custo = max(txs, walletΔ); mid×pad NÃO infla
 *   acima das txs (LMEOW: mid×pad bloqueava sell real).
 */

import { randomUUID } from "node:crypto";
import { Connection, PublicKey } from "@solana/web3.js";
import { appConfig } from "../config.js";
import type { Inventory, PaperFill } from "../types.js";
import { claimedTokensRaw, nextBuyLevel, pushSlice } from "./inventory.js";
import { tokensToRaw } from "./breakeven.js";

/** Cobertura tok+/alvo para confiar no custo on-chain (sell liberado). */
export const SEED_TRUST_COVERAGE_RATIO = 0.995;
/** Abaixo disso não usa pro-rata unitário — completa com mid×pad. */
export const SEED_MIN_PRO_RATA_COVERAGE = 0.1;
/** Pad sobre mid quando mid entra no piso (slippage manual / fees). */
export const SEED_MID_PAD_DEFAULT = 1.25;

function tokenDecimals(): number {
  const n = Number(process.env.TOKEN_DECIMALS ?? 6);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 6;
}

function rawToTokens(raw: bigint): number {
  if (raw <= 0n) return 0;
  return Number(raw) / 10 ** tokenDecimals();
}

/** Claimed raw: soma tokensRaw; se alguma fatia sem raw, usa tokensToRaw(tokens). */
export function inventoryClaimedRaw(inv: Inventory): bigint {
  if (inv.slices.length === 0) return 0n;
  let sum = 0n;
  let allRaw = true;
  for (const s of inv.slices) {
    if (s.tokensRaw && s.tokensRaw !== "0") {
      try {
        sum += BigInt(s.tokensRaw);
        continue;
      } catch {
        /* fallthrough */
      }
    }
    allRaw = false;
    try {
      sum += BigInt(tokensToRaw(s.tokens));
    } catch {
      /* ignore */
    }
  }
  if (!allRaw && sum <= 0n) {
    return claimedTokensRaw(inv);
  }
  return sum;
}

export type SolCostEstimateSource =
  | "wallet_delta"
  | "recent_txs"
  | "mid_fallback"
  | "mixed"
  | "manual";

export type SeedCostTrust = "trusted" | "untrusted";

export interface SolCostEstimate {
  costSol: number;
  source: SolCostEstimateSource;
  detail: string;
  signatures?: string[];
  coveredTokenRaw?: string;
  targetTokenRaw?: string;
  partialCoverageScaled?: boolean;
  /** trusted = cobertura on-chain completa ou confirmação UI. */
  trust: SeedCostTrust;
  trustReason: string;
  /**
   * true → Auto NÃO pode sell-all por “lucro” até SEED_COST_SOL /
   * SEED_ACCEPT_ESTIMATE. Preferir HOLD a lucro falso.
   */
  blockProfitSell: boolean;
  coverageRatio: number;
}

/**
 * Se tok+ das txs < tokens alvo, escala SOL gasto pelo ratio alvo/coberto.
 * Cobertura < minRatio: scaled=false (caller completa com mid×pad / bloqueia).
 */
export function scaleSolCostForPartialCoverage(opts: {
  costSol: number;
  coveredRaw: bigint;
  targetRaw: bigint;
  minCoverageRatio?: number;
}): {
  costSol: number;
  scaled: boolean;
  scale: number;
  coverageRatio: number;
  detail: string;
} {
  const cost = Math.max(0, opts.costSol);
  const covered = opts.coveredRaw;
  const target = opts.targetRaw;
  if (!(cost > 0) || covered <= 0n || target <= 0n) {
    return {
      costSol: cost,
      scaled: false,
      scale: 1,
      coverageRatio: 0,
      detail: "sem base p/ escala",
    };
  }
  if (covered >= target) {
    return {
      costSol: cost,
      scaled: false,
      scale: 1,
      coverageRatio: 1,
      detail: "cobertura completa",
    };
  }
  const coverageRatio = Number(covered) / Number(target);
  const minRatio =
    opts.minCoverageRatio != null && Number.isFinite(opts.minCoverageRatio)
      ? Math.max(0, Math.min(1, opts.minCoverageRatio))
      : SEED_MIN_PRO_RATA_COVERAGE;
  if (!(coverageRatio >= minRatio)) {
    return {
      costSol: cost,
      scaled: false,
      scale: 1,
      coverageRatio,
      detail: `cobertura fraca ${(coverageRatio * 100).toFixed(1)}% (<${(minRatio * 100).toFixed(0)}%) — sem pro-rata`,
    };
  }
  const scale = Number(target) / Number(covered);
  return {
    costSol: cost * scale,
    scaled: true,
    scale,
    coverageRatio,
    detail: `pro-rata ×${scale.toFixed(4)} (tok+ ${covered.toString()}/${target.toString()} = ${(coverageRatio * 100).toFixed(1)}%)`,
  };
}

export function midFallbackCostSol(
  tokenDeltaRaw: bigint,
  midUsd: number | undefined,
  solPriceUsd: number
): number {
  const tokens = rawToTokens(tokenDeltaRaw);
  const mid = midUsd != null && midUsd > 0 ? midUsd : 0;
  const solPx = solPriceUsd > 0 ? solPriceUsd : 150;
  if (!(mid > 0 && tokens > 0 && solPx > 0)) return 0;
  return (mid * tokens) / solPx;
}

export interface FinalizeExternalCostInput {
  walletDeltaSol?: number;
  txSolSum: number;
  coveredRaw: bigint;
  targetRaw: bigint;
  midUsd?: number;
  solPriceUsd: number;
  /** Multiplicador ≥1 sobre mid (default 1.25). */
  midPad?: number;
  /** Piso / unlock manual (SEED_COST_SOL). */
  manualCostSol?: number;
  /** SEED_ACCEPT_ESTIMATE — aceita estimativa conservadora como trusted. */
  acceptEstimate?: boolean;
  /** Cobertura mínima p/ trusted on-chain (default 0.995). */
  trustCoverageRatio?: number;
}

/**
 * Consolida fontes de custo: NUNCA subestima (max das pistas + mid×pad).
 * trusted só com cobertura ≈ completa OU confirmação manual/accept.
 */
export function finalizeExternalSolCost(
  input: FinalizeExternalCostInput
): Omit<SolCostEstimate, "signatures"> {
  const target = input.targetRaw > 0n ? input.targetRaw : 0n;
  const covered = input.coveredRaw > 0n ? input.coveredRaw : 0n;
  const coverageRatio =
    target > 0n && covered > 0n ? Number(covered) / Number(target) : 0;
  const trustNeed =
    input.trustCoverageRatio != null && Number.isFinite(input.trustCoverageRatio)
      ? Math.min(1, Math.max(0, input.trustCoverageRatio))
      : SEED_TRUST_COVERAGE_RATIO;
  const midPad = Math.max(
    1,
    input.midPad != null && Number.isFinite(input.midPad)
      ? input.midPad
      : SEED_MID_PAD_DEFAULT
  );
  const parts: string[] = [];
  let partialCoverageScaled = false;

  const midRaw = midFallbackCostSol(
    target > 0n ? target : 0n,
    input.midUsd,
    input.solPriceUsd
  );
  const midPadded = midRaw > 0 ? midRaw * midPad : 0;

  let txCost = Math.max(0, input.txSolSum);
  if (txCost > 0 && target > 0n) {
    const adj = scaleSolCostForPartialCoverage({
      costSol: txCost,
      coveredRaw: covered,
      targetRaw: target,
    });
    if (adj.scaled) {
      txCost = adj.costSol;
      partialCoverageScaled = true;
      parts.push(`txs→${adj.detail}`);
    } else if (covered > 0n && covered < target) {
      const uncovered = target - covered;
      const gap =
        midFallbackCostSol(uncovered, input.midUsd, input.solPriceUsd) * midPad;
      if (gap > 0) {
        txCost = txCost + gap;
        partialCoverageScaled = true;
        parts.push(
          `txs ${input.txSolSum.toFixed(9)} + mid×pad gap ≈${gap.toFixed(9)} (${adj.detail})`
        );
      } else {
        parts.push(`txs ${input.txSolSum.toFixed(9)} (${adj.detail})`);
      }
    } else {
      parts.push(`txs ${txCost.toFixed(9)}`);
    }
  }

  const wallet =
    input.walletDeltaSol != null &&
    Number.isFinite(input.walletDeltaSol) &&
    input.walletDeltaSol > 0
      ? input.walletDeltaSol
      : 0;
  if (wallet > 0) parts.push(`walletΔ ${wallet.toFixed(9)}`);

  // Cobertura on-chain completa (tok+ ≈ alvo + txs > 0): custo = max(txs, walletΔ).
  // NÃO forçar mid×pad acima — mid é marca/liq, não fill; inflava e bloqueava
  // sells reais (LMEOW session-20261203-160214: txs 0.108 vs mid×pad 0.152).
  const coverageComplete =
    target > 0n && coverageRatio >= trustNeed && txCost > 0;

  let costSol = 0;
  let source: SolCostEstimateSource = "mid_fallback";
  const cand: Array<{ v: number; src: SolCostEstimateSource }> = [];
  if (wallet > 0) cand.push({ v: wallet, src: "wallet_delta" });
  if (txCost > 0) cand.push({ v: txCost, src: "recent_txs" });
  // mid×pad só quando cobertura incompleta / sem txs confiáveis.
  if (!coverageComplete && midPadded > 0) {
    cand.push({ v: midPadded, src: "mid_fallback" });
    parts.push(`mid×pad(${midPad}) ≈${midPadded.toFixed(9)}`);
  } else if (coverageComplete && midPadded > 0) {
    parts.push(
      `mid×pad(${midPad}) ≈${midPadded.toFixed(9)} ignorado (cobertura completa → txs/walletΔ)`
    );
  }

  if (cand.length > 0) {
    cand.sort((a, b) => b.v - a.v);
    costSol = cand[0]!.v;
    source = cand[0]!.src;
    const used = new Set(cand.filter((c) => c.v >= costSol * 0.98).map((c) => c.src));
    if (used.size > 1) source = "mixed";
  }

  const manual =
    input.manualCostSol != null &&
    Number.isFinite(input.manualCostSol) &&
    input.manualCostSol > 0
      ? input.manualCostSol
      : 0;
  if (manual > 0) {
    if (manual > costSol) {
      costSol = manual;
      source = "manual";
      parts.push(`SEED_COST_SOL ${manual.toFixed(9)}`);
    } else {
      parts.push(`SEED_COST_SOL ${manual.toFixed(9)} ≤ estimado`);
    }
  }

  // walletΔ sozinho sem tok+ completo NÃO é trusted (pode perder txs / deposit).
  const onChainTrusted = coverageComplete;

  let trust: SeedCostTrust = "untrusted";
  let trustReason = "";
  let blockProfitSell = true;

  if (manual > 0) {
    trust = "trusted";
    blockProfitSell = false;
    trustReason = "SEED_COST_SOL confirma piso de custo";
    if (source !== "manual" && manual <= costSol) source = source;
    else if (manual >= costSol) source = "manual";
  } else if (onChainTrusted) {
    trust = "trusted";
    blockProfitSell = false;
    trustReason = `cobertura on-chain ${(coverageRatio * 100).toFixed(1)}% ≥ ${(trustNeed * 100).toFixed(1)}%`;
  } else if (input.acceptEstimate && costSol > 0) {
    trust = "trusted";
    blockProfitSell = false;
    trustReason =
      "SEED_ACCEPT_ESTIMATE — aceita estimativa conservadora (max pistas+mid×pad)";
  } else if (!(costSol > 0)) {
    trust = "untrusted";
    blockProfitSell = true;
    trustReason = "custo=0 — impossível gate de lucro seguro";
  } else {
    trust = "untrusted";
    blockProfitSell = true;
    if (coverageRatio > 0 && coverageRatio < trustNeed) {
      trustReason = `cobertura parcial ${(coverageRatio * 100).toFixed(1)}% < ${(trustNeed * 100).toFixed(1)}% — HOLD até SEED_COST_SOL / SEED_ACCEPT_ESTIMATE`;
    } else if (source === "mid_fallback") {
      trustReason =
        "só mid×pad (sem txs/walletΔ completos) — HOLD até confirmação";
    } else {
      trustReason =
        "custo incerto — HOLD até SEED_COST_SOL / SEED_ACCEPT_ESTIMATE";
    }
  }

  return {
    costSol: Math.max(0, costSol),
    source,
    detail: parts.join(" | ") || "sem estimativa",
    coveredTokenRaw: covered.toString(),
    targetTokenRaw: target.toString(),
    partialCoverageScaled:
      partialCoverageScaled === true ? true : undefined,
    trust,
    trustReason,
    blockProfitSell,
    coverageRatio,
  };
}

/**
 * Estima SOL gasto p/ um aumento de tokens do mint.
 * Sempre passa por finalizeExternalSolCost (nunca subestima; trust explícito).
 */
export async function estimateSolSpentForMintIncrease(opts: {
  conn: Connection;
  ownerBase58: string;
  mint: string;
  tokenDeltaRaw: bigint;
  solBefore?: number | null;
  solNow?: number | null;
  midUsd?: number;
  sigLimit?: number;
  manualCostSol?: number;
  acceptEstimate?: boolean;
  midPad?: number;
}): Promise<SolCostEstimate> {
  let walletDelta: number | undefined;
  if (
    opts.solBefore != null &&
    opts.solNow != null &&
    Number.isFinite(opts.solBefore) &&
    Number.isFinite(opts.solNow) &&
    opts.solBefore > opts.solNow
  ) {
    const d = opts.solBefore - opts.solNow;
    if (d > 0) walletDelta = d;
  }

  const txEst = await estimateSolFromRecentMintBuys({
    conn: opts.conn,
    ownerBase58: opts.ownerBase58,
    mint: opts.mint,
    minTokenDeltaRaw: opts.tokenDeltaRaw,
    sigLimit: opts.sigLimit ?? 80,
  });

  let coveredRaw = 0n;
  try {
    coveredRaw = BigInt(txEst.coveredTokenRaw ?? "0");
  } catch {
    coveredRaw = 0n;
  }

  const solPx = appConfig.solPriceUsd > 0 ? appConfig.solPriceUsd : 150;
  const midPad =
    opts.midPad != null && opts.midPad >= 1
      ? opts.midPad
      : appConfig.seedMidPad;
  const manual =
    opts.manualCostSol != null && opts.manualCostSol > 0
      ? opts.manualCostSol
      : appConfig.seedCostSol;
  const accept =
    opts.acceptEstimate != null
      ? opts.acceptEstimate
      : appConfig.seedAcceptEstimate;

  const fin = finalizeExternalSolCost({
    walletDeltaSol: walletDelta,
    txSolSum: Math.max(0, txEst.costSol),
    coveredRaw,
    targetRaw: opts.tokenDeltaRaw,
    midUsd: opts.midUsd,
    solPriceUsd: solPx,
    midPad,
    manualCostSol: manual > 0 ? manual : undefined,
    acceptEstimate: accept,
  });

  const detailParts = [txEst.detail, fin.detail, fin.trustReason].filter(
    (s) => s && s.length > 0
  );

  return {
    ...fin,
    detail: detailParts.join(" · "),
    signatures: txEst.signatures,
  };
}

interface MintBuyTxHit {
  signature: string;
  tokenDeltaRaw: bigint;
  solSpent: number;
}

/** Extrai accountKeys base58 de ParsedTransactionWithMeta (legacy / v0). */
function extractAccountKeysBase58(tx: {
  transaction: { message: unknown };
  meta: {
    loadedAddresses?: { writable?: PublicKey[]; readonly?: PublicKey[] };
  } | null;
}): string[] {
  const out: string[] = [];
  const msg = tx.transaction.message as {
    getAccountKeys?: (opts?: {
      accountKeysFromLookups?: {
        writable: PublicKey[];
        readonly: PublicKey[];
      };
    }) => { length: number; get: (i: number) => PublicKey };
    accountKeys?: Array<
      | string
      | PublicKey
      | { pubkey: PublicKey | string; toString?: () => string }
    >;
  };

  try {
    if (typeof msg.getAccountKeys === "function") {
      const keys = msg.getAccountKeys({
        accountKeysFromLookups: tx.meta?.loadedAddresses as
          | { writable: PublicKey[]; readonly: PublicKey[] }
          | undefined,
      });
      for (let i = 0; i < keys.length; i++) {
        out.push(keys.get(i)!.toBase58());
      }
      if (out.length > 0) return out;
    }
  } catch {
    /* fallback abaixo */
  }

  for (const k of msg.accountKeys ?? []) {
    if (typeof k === "string") {
      out.push(k);
      continue;
    }
    if (k && typeof (k as PublicKey).toBase58 === "function") {
      out.push((k as PublicKey).toBase58());
      continue;
    }
    if (k && typeof k === "object" && "pubkey" in k) {
      const pk = (k as { pubkey: PublicKey | string }).pubkey;
      out.push(typeof pk === "string" ? pk : pk.toBase58());
    }
  }
  return out;
}

/**
 * Token Δ do mint p/ o owner nesta tx.
 * Aceita Token / Token-2022 (owner opcional no pre — não descarta se ausente).
 */
function tokenDeltaForMintInTx(
  tx: {
    meta: {
      preTokenBalances?: Array<{
        mint: string;
        owner?: string;
        accountIndex: number;
        uiTokenAmount: { amount: string };
      }> | null;
      postTokenBalances?: Array<{
        mint: string;
        owner?: string;
        accountIndex: number;
        uiTokenAmount: { amount: string };
      }> | null;
    } | null;
  },
  mint: string,
  ownerBase58: string
): bigint {
  if (!tx.meta) return 0n;
  const preTok = tx.meta.preTokenBalances ?? [];
  const postTok = tx.meta.postTokenBalances ?? [];
  let tokenDelta = 0n;
  const preByIdx = new Map<number, bigint>();
  for (const b of preTok) {
    if (b.mint !== mint) continue;
    if (b.owner && b.owner !== ownerBase58) continue;
    try {
      preByIdx.set(b.accountIndex, BigInt(b.uiTokenAmount.amount));
    } catch {
      /* ignore */
    }
  }
  for (const b of postTok) {
    if (b.mint !== mint) continue;
    if (b.owner && b.owner !== ownerBase58) continue;
    let postAmt = 0n;
    try {
      postAmt = BigInt(b.uiTokenAmount.amount);
    } catch {
      continue;
    }
    const preAmt = preByIdx.get(b.accountIndex) ?? 0n;
    const d = postAmt - preAmt;
    if (d > 0n) tokenDelta += d;
  }
  if (tokenDelta <= 0n) {
    for (const b of postTok) {
      if (b.mint !== mint) continue;
      if (b.owner && b.owner !== ownerBase58) continue;
      const hadPre = preTok.some(
        (p) => p.accountIndex === b.accountIndex && p.mint === mint
      );
      if (hadPre) continue;
      try {
        const amt = BigInt(b.uiTokenAmount.amount);
        if (amt > 0n) tokenDelta += amt;
      } catch {
        /* ignore */
      }
    }
  }
  return tokenDelta;
}

async function estimateSolFromRecentMintBuys(opts: {
  conn: Connection;
  ownerBase58: string;
  mint: string;
  minTokenDeltaRaw: bigint;
  sigLimit: number;
}): Promise<SolCostEstimate> {
  const owner = new PublicKey(opts.ownerBase58);
  const mint = opts.mint;
  const emptyUntrusted = (
    detail: string
  ): SolCostEstimate => ({
    costSol: 0,
    source: "recent_txs",
    detail,
    coveredTokenRaw: "0",
    targetTokenRaw: opts.minTokenDeltaRaw.toString(),
    trust: "untrusted",
    trustReason: detail,
    blockProfitSell: true,
    coverageRatio: 0,
  });

  let sigs: Array<{ signature: string }> = [];
  try {
    sigs = await opts.conn.getSignaturesForAddress(owner, {
      limit: Math.max(5, Math.min(100, opts.sigLimit)),
    });
  } catch {
    return emptyUntrusted("getSignatures falhou");
  }

  const hits: MintBuyTxHit[] = [];
  for (const s of sigs) {
    if (s.signature == null) continue;
    try {
      const tx = await opts.conn.getParsedTransaction(s.signature, {
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      });
      if (!tx?.meta || tx.meta.err) continue;

      const accountKeys = extractAccountKeysBase58(tx);
      const ownerIdx = accountKeys.indexOf(opts.ownerBase58);
      if (ownerIdx < 0) continue;

      const preSol = (tx.meta.preBalances?.[ownerIdx] ?? 0) / 1e9;
      const postSol = (tx.meta.postBalances?.[ownerIdx] ?? 0) / 1e9;
      const solSpent = preSol - postSol;

      const tokenDelta = tokenDeltaForMintInTx(
        tx,
        mint,
        opts.ownerBase58
      );
      // Compra paga: SOL ↓ e tok ↑. Transfer-in (SOL≈0) não entra em hits
      // de custo — coverage fica baixa → untrusted (correto).
      if (tokenDelta > 0n && solSpent > 0) {
        hits.push({
          signature: s.signature,
          tokenDeltaRaw: tokenDelta,
          solSpent,
        });
      }
    } catch {
      /* próxima sig */
    }
  }

  if (hits.length === 0) {
    return emptyUntrusted("nenhuma tx mint+ com SOL gasto recente");
  }

  let covered = 0n;
  let solSum = 0;
  const used: string[] = [];
  const target =
    opts.minTokenDeltaRaw > 0n ? opts.minTokenDeltaRaw : 0n;
  for (const h of hits) {
    solSum += h.solSpent;
    covered += h.tokenDeltaRaw;
    used.push(h.signature.slice(0, 8) + "…");
    if (target > 0n && covered >= target) break;
  }

  const coverageRatio =
    target > 0n && covered > 0n ? Number(covered) / Number(target) : 0;
  const partial =
    target > 0n && covered > 0n && covered < target
      ? ` parcial ${covered.toString()}/${target.toString()}`
      : "";

  // Trust definitivo é do finalizeExternalSolCost; aqui só reporta raw.
  return {
    costSol: solSum,
    source: "recent_txs",
    detail: `Σ ${used.length} tx(s) ≈ ${solSum.toFixed(9)} SOL (tok+ ${covered.toString()}${partial})`,
    signatures: hits.slice(0, used.length).map((h) => h.signature),
    coveredTokenRaw: covered.toString(),
    targetTokenRaw: target.toString(),
    trust: coverageRatio >= SEED_TRUST_COVERAGE_RATIO ? "trusted" : "untrusted",
    trustReason:
      coverageRatio >= SEED_TRUST_COVERAGE_RATIO
        ? "cobertura raw completa"
        : "cobertura raw parcial",
    blockProfitSell: coverageRatio < SEED_TRUST_COVERAGE_RATIO,
    coverageRatio,
  };
}

/** Monta PaperFill sintético p/ compra manual / seed de saldo. */
export function buildExternalBuyFill(opts: {
  tokensRaw: bigint;
  costSol: number;
  midUsd: number;
  reason: string;
  signature?: string;
}): PaperFill {
  const tokens = rawToTokens(opts.tokensRaw);
  const solPx = appConfig.solPriceUsd > 0 ? appConfig.solPriceUsd : 150;
  const notionalUsd =
    opts.costSol > 0 ? opts.costSol * solPx : Math.max(0, opts.midUsd * tokens);
  const fillUsd =
    tokens > 0 && notionalUsd > 0
      ? notionalUsd / tokens
      : opts.midUsd > 0
        ? opts.midUsd
        : 0;
  return {
    id: randomUUID(),
    ts: Date.now(),
    side: "buy",
    midUsd: opts.midUsd > 0 ? opts.midUsd : fillUsd,
    fillUsd,
    notionalUsd,
    feePct: 0,
    feeUsd: 0,
    slipPct: 0,
    tokens,
    tokensRaw: opts.tokensRaw.toString(),
    costSol: opts.costSol > 0 ? opts.costSol : notionalUsd / solPx,
    reason: opts.reason,
    signature: opts.signature,
    mode: "live",
  };
}

export interface AbsorbResult {
  absorbed: boolean;
  sliceLevel?: number;
  tokenDeltaRaw?: string;
  costSol?: number;
  source?: SolCostEstimateSource;
  detail?: string;
}

/**
 * Se bal on-chain > claimed, cria fatia com o delta + custo estimado.
 */
export function absorbExternalTokens(
  inv: Inventory,
  balRaw: bigint,
  fill: PaperFill
): AbsorbResult {
  const claimed = inventoryClaimedRaw(inv);
  if (balRaw <= claimed) {
    return { absorbed: false, detail: "sem surplus on-chain" };
  }
  const delta = balRaw - claimed;
  const adjusted: PaperFill = {
    ...fill,
    tokensRaw: delta.toString(),
    tokens: rawToTokens(delta),
  };
  if (adjusted.tokens > 0 && adjusted.notionalUsd > 0) {
    adjusted.fillUsd = adjusted.notionalUsd / adjusted.tokens;
  }
  const level = nextBuyLevel(inv);
  const slice = pushSlice(inv, adjusted, level);
  return {
    absorbed: true,
    sliceLevel: slice.level,
    tokenDeltaRaw: delta.toString(),
    costSol: slice.costSol,
  };
}
