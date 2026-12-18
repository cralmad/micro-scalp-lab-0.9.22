/**
 * Saldo SOL: paper simulado ou RPC (live com key).
 * Live dry-run / sem key também usa o ledger paper (caixa; lucro Auto = custo da op).
 * Nunca loga PRIVATE_KEY.
 */

import { Connection } from "@solana/web3.js";
import { appConfig } from "./config.js";
import { withRetry } from "./market/http-retry.js";
import { hasPrivateKeyConfigured, loadKeypairFromEnv } from "./wallet.js";

/** Estado paper do saldo SOL (mutável na sessão). */
let paperSol = 0;
let paperInitialized = false;

export function resetPaperSol(startSol: number): void {
  paperSol = Math.max(0, startSol);
  paperInitialized = true;
}

export function getPaperSol(): number {
  return paperSol;
}

export function applyPaperSolDelta(deltaSol: number): number {
  paperSol = Math.max(0, paperSol + deltaSol);
  return paperSol;
}

export function isPaperSolReady(): boolean {
  return paperInitialized;
}

/**
 * True quando o saldo SOL é o ledger simulado (paper OU live dry-run/sem key).
 * Live real (key + RPC) lê a carteira on-chain.
 */
export function usesSimulatedSolWallet(): boolean {
  if (appConfig.mode !== "live") return true;
  if (appConfig.liveDryRun) return true;
  if (!hasPrivateKeyConfigured()) return true;
  return false;
}

/** Lê saldo SOL nativo da carteira (live real) ou paper simulado. */
export async function readSolBalance(): Promise<number> {
  if (usesSimulatedSolWallet()) {
    if (!paperInitialized) {
      resetPaperSol(appConfig.autoPaperSolStart);
    }
    return paperSol;
  }

  if (!appConfig.heliusRpcUrl || appConfig.heliusRpcUrl.includes("COLE_SUA_KEY")) {
    throw new Error("readSolBalance live exige HELIUS_RPC_URL");
  }

  const kp = loadKeypairFromEnv();
  const conn = new Connection(appConfig.heliusRpcUrl, "confirmed");
  const lamports = await withRetry(
    async () => conn.getBalance(kp.publicKey),
    { attempts: 3, baseMs: 400, label: "rpc-sol-balance" }
  );
  return lamports / 1e9;
}

/**
 * Como readSolBalance, mas nunca throw em falha transitória de RPC —
 * devolve null p/ callers (auto-manual) retry/backoff sem hard-fail.
 */
export async function readSolBalanceSoft(): Promise<number | null> {
  try {
    return await readSolBalance();
  } catch {
    return null;
  }
}

/** Lamports string (Jupiter outAmount) → SOL sem estourar Number em valores típicos. */
export function lamportsToSol(lamportsStr: string): number {
  try {
    const lamports = BigInt(lamportsStr || "0");
    if (lamports <= 0n) return 0;
    // Divide em inteiro + fração para não perder precisão cedo demais
    const whole = lamports / 1_000_000_000n;
    const frac = lamports % 1_000_000_000n;
    return Number(whole) + Number(frac) / 1e9;
  } catch {
    return 0;
  }
}
