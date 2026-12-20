/**
 * Assina e envia tx Jupiter via RPC Helius.
 * Tip Jito já pode vir embutido no build (prioritizationFeeLamports).
 * Nunca loga private key — só signature / pubkey.
 *
 * Confirmação: getSignatureStatuses / getTransaction (não declara falha
 * só porque confirmTransaction lançou TransactionExpiredBlockheightExceededError).
 */

import {
  Connection,
  PublicKey,
  VersionedTransaction,
  type SendOptions,
} from "@solana/web3.js";
import { appConfig } from "../config.js";
import { withRetry } from "../market/http-retry.js";
import { annotateJupiterError } from "./jupiter-errors.js";
import { loadKeypairFromEnv, publicKeyBase58 } from "../wallet.js";
import { parseTxDeltas, type TxDeltas } from "./tx-deltas.js";

export type { TxDeltas };

export interface SendResult {
  ok: boolean;
  /** Deltas reais pós-confirmação (fee/ΔSOL/Δmint), quando mensuráveis. */
  deltas?: TxDeltas;
  error?: string;
  signature?: string;
  publicKey?: string;
  dryRun?: boolean;
  /** true se a sig confirmou on-chain sem err. */
  confirmed?: boolean;
  /**
   * true se o send saiu mas a confirmação expirou/timeout sem status
   * definitivo — caller deve checar saldo do mint antes de falhar.
   */
  confirmationAmbiguous?: boolean;
}

export function heliusConnection(): Connection {
  const url = appConfig.heliusRpcUrl;
  if (!url || url.includes("COLE_SUA_KEY")) {
    throw new Error(
      "HELIUS_RPC_URL obrigatória em MODE=live (RPC mainnet Helius)."
    );
  }
  return new Connection(url, {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: appConfig.liveConfirmTimeoutMs,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isExpiredConfirmError(err: unknown): boolean {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name?: string }).name)
      : "";
  const msg = String(err);
  return (
    name.includes("TransactionExpired") ||
    msg.includes("TransactionExpiredBlockheightExceededError") ||
    msg.includes("TransactionExpiredTimeoutError") ||
    msg.includes("block height exceeded") ||
    msg.includes("has expired")
  );
}

/**
 * Saldo raw (string amount) do mint na carteira (soma todas as ATAs).
 * 0 se não houver conta / saldo zero.
 * Retry/backoff em falha transitória de RPC (não hard-fail no 1º fetch).
 */
export async function getMintBalanceRaw(
  conn: Connection,
  ownerBase58: string,
  mint: string
): Promise<bigint> {
  const owner = new PublicKey(ownerBase58);
  const mintPk = new PublicKey(mint);
  return withRetry(
    async () => {
      const res = await conn.getParsedTokenAccountsByOwner(owner, {
        mint: mintPk,
      });
      let total = 0n;
      for (const { account } of res.value) {
        const parsed = account.data as {
          parsed?: { info?: { tokenAmount?: { amount?: string } } };
        };
        const amt = parsed.parsed?.info?.tokenAmount?.amount;
        if (amt) total += BigInt(amt);
      }
      return total;
    },
    { attempts: 3, baseMs: 400, label: "rpc-mint-balance" }
  );
}

/** ATA do mint existe na carteira? Distingue ATA vazia de inexistente. */
export async function hasMintAccount(
  conn: Connection,
  ownerBase58: string,
  mint: string
): Promise<boolean | null> {
  try {
    const res = await conn.getParsedTokenAccountsByOwner(
      new PublicKey(ownerBase58),
      { mint: new PublicKey(mint) }
    );
    return res.value.length > 0;
  } catch {
    return null;
  }
}

export type SigConfirmOutcome =
  | { status: "confirmed" }
  | { status: "failed"; err: unknown }
  | { status: "ambiguous"; detail: string };

/**
 * Poll getSignatureStatuses (+ getTransaction fallback) até confirmar,
 * falhar on-chain, ou exceder lastValidBlockHeight / timeout.
 */
export async function confirmSignatureStatus(
  conn: Connection,
  signature: string,
  opts?: {
    lastValidBlockHeight?: number;
    timeoutMs?: number;
    pollMs?: number;
  }
): Promise<SigConfirmOutcome> {
  const timeoutMs = opts?.timeoutMs ?? appConfig.liveConfirmTimeoutMs;
  const pollMs = opts?.pollMs ?? 1_500;
  const deadline = Date.now() + timeoutMs;
  let lastDetail = "sem status";

  while (Date.now() < deadline) {
    try {
      const { value } = await conn.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      });
      const st = value[0];
      if (st) {
        if (st.err) {
          return { status: "failed", err: st.err };
        }
        const conf = st.confirmationStatus;
        // confirmations === null ⇒ já finalized no RPC Solana
        if (
          conf === "confirmed" ||
          conf === "finalized" ||
          st.confirmations === null
        ) {
          return { status: "confirmed" };
        }
        lastDetail = `status=${conf ?? "unknown"} confirmations=${st.confirmations}`;
      } else {
        lastDetail = "signature status null";
      }
    } catch (err) {
      lastDetail = `getSignatureStatuses: ${String(err)}`;
    }

    // Fallback: getTransaction (se já landou no histórico)
    try {
      const tx = await conn.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (tx) {
        if (tx.meta?.err) {
          return { status: "failed", err: tx.meta.err };
        }
        return { status: "confirmed" };
      }
    } catch (err) {
      lastDetail = `getTransaction: ${String(err)}`;
    }

    if (opts?.lastValidBlockHeight !== undefined) {
      try {
        const height = await conn.getBlockHeight("confirmed");
        const lvbh = opts.lastValidBlockHeight;
        if (height > lvbh) {
          // Mais uma checagem final antes de declarar ambíguo
          const { value } = await conn.getSignatureStatuses([signature], {
            searchTransactionHistory: true,
          });
          const st = value[0];
          if (st && !st.err) {
            const conf = st.confirmationStatus;
            if (conf === "confirmed" || conf === "finalized") {
              return { status: "confirmed" };
            }
          }
          if (st?.err) return { status: "failed", err: st.err };
          try {
            const tx = await conn.getTransaction(signature, {
              commitment: "confirmed",
              maxSupportedTransactionVersion: 0,
            });
            if (tx) {
              if (tx.meta?.err) return { status: "failed", err: tx.meta.err };
              return { status: "confirmed" };
            }
          } catch {
            /* ignore */
          }
          return {
            status: "ambiguous",
            detail: `blockheight exceeded (h=${height} > lv=${lvbh}); ${lastDetail}`,
          };
        }
        // Perto do LVBH: poll mais rápido p/ decidir cedo → re-quote+resend.
        if (lvbh - height <= 15) {
          await sleep(Math.min(600, pollMs));
          continue;
        }
      } catch {
        /* ignore height probe */
      }
    }

    await sleep(pollMs);
  }

  // Timeout: última tentativa
  try {
    const tx = await conn.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (tx) {
      if (tx.meta?.err) return { status: "failed", err: tx.meta.err };
      return { status: "confirmed" };
    }
  } catch {
    /* ignore */
  }

  return {
    status: "ambiguous",
    detail: `timeout ${timeoutMs}ms; ${lastDetail}`,
  };
}

/** Fee payer da tx (1ª conta estática) — deve ser a nossa wallet. */
export function txFeePayer(tx: VersionedTransaction): string | null {
  const key = tx.message.staticAccountKeys[0];
  return key ? key.toBase58() : null;
}

/** Validação pura: fee payer esperado (anti tx drenando outra conta/assinatura cega). */
export function assertFeePayer(
  tx: VersionedTransaction,
  expectedBase58: string
): { ok: true } | { ok: false; error: string } {
  const payer = txFeePayer(tx);
  if (!payer) return { ok: false, error: "tx sem fee payer identificável" };
  if (payer !== expectedBase58) {
    return {
      ok: false,
      error: `fee payer da tx (${payer}) ≠ wallet (${expectedBase58}) — recusando assinar`,
    };
  }
  return { ok: true };
}

/** Deltas reais da tx confirmada via getTransaction (best effort). */
export async function fetchTxDeltas(
  conn: Connection,
  signature: string,
  ownerBase58: string,
  mint: string
): Promise<TxDeltas | null> {
  try {
    const tx = await conn.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (!tx) return null;
    return parseTxDeltas(
      tx as unknown as Parameters<typeof parseTxDeltas>[0],
      ownerBase58,
      mint
    );
  } catch {
    return null;
  }
}

async function withDeltas(
  result: SendResult,
  conn: Connection,
  mint?: string
): Promise<SendResult> {
  if (result.ok && result.confirmed && result.signature && result.publicKey) {
    // Retry + mint do slot: tentativa única com mint global deixava
    // fill sem deltas (rent fora do PnL) e tokenDelta do token errado.
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await sleep(750 * attempt);
      const deltas = await fetchTxDeltas(
        conn,
        result.signature,
        result.publicKey,
        mint ?? appConfig.mint
      );
      if (deltas) return { ...result, deltas };
    }
  }
  return result;
}

/** Deserializa + assina + sendRawTransaction + confirma (status/tx). */
export async function sendWithTip(opts: {
  swapTransactionBase64: string;
  /** lastValidBlockHeight do Jupiter /swap (preferível ao getLatestBlockhash pós-send). */
  lastValidBlockHeight?: number;
  /** Se true, só valida deserialização — não assina/envia. */
  dryRun?: boolean;
  /** Fee payer esperado (wallet do taker) — conferido antes de assinar. */
  expectedFeePayer?: string;
  /** Mint do slot p/ deltas reais (default mint global). */
  mint?: string;
}): Promise<SendResult> {
  let tx: VersionedTransaction;
  try {
    const raw = Buffer.from(opts.swapTransactionBase64, "base64");
    tx = VersionedTransaction.deserialize(raw);
  } catch (err) {
    return {
      ok: false,
      error: `falha ao deserializar tx: ${String(err)}`,
    };
  }

  if (opts.expectedFeePayer) {
    const payerCheck = assertFeePayer(tx, opts.expectedFeePayer);
    if (!payerCheck.ok) return { ok: false, error: payerCheck.error };
  }

  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      publicKey: "(dry-run — sem assinatura)",
      signature: undefined,
      confirmed: false,
    };
  }

  let kp;
  try {
    kp = loadKeypairFromEnv();
  } catch (err) {
    return { ok: false, error: String(err) };
  }
  const pub = publicKeyBase58(kp);

  const payerCheck = assertFeePayer(tx, pub);
  if (!payerCheck.ok) {
    return { ok: false, error: payerCheck.error, publicKey: pub };
  }

  try {
    tx.sign([kp]);
  } catch (err) {
    return {
      ok: false,
      error: `falha ao assinar (pubkey=${pub}): ${String(err)}`,
      publicKey: pub,
    };
  }

  const conn = heliusConnection();

  // Simulação pré-send: tx que falharia (ou drenaria) não sai daqui.
  // Emergência consciente: SKIP_TX_SIMULATION=true (documentado).
  if (appConfig.skipTxSimulation) {
    console.warn(
      "[live] AVISO: SKIP_TX_SIMULATION=true — enviando sem simular"
    );
  } else {
    try {
      const sim = await conn.simulateTransaction(tx, {
        sigVerify: true,
        commitment: "confirmed",
      });
      if (sim.value.err) {
        return {
          ok: false,
          error: `simulação pré-send falhou: ${annotateJupiterError(sim.value.err)}`,
          publicKey: pub,
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: `simulação pré-send erro RPC: ${String(err)}`,
        publicKey: pub,
      };
    }
  }

  const sendOpts: SendOptions = {
    skipPreflight: false,
    maxRetries: 3,
    preflightCommitment: "confirmed",
  };

  let sig: string;
  try {
    sig = await conn.sendTransaction(tx, sendOpts);
  } catch (err) {
    return {
      ok: false,
      error: `envio RPC: ${annotateJupiterError(err)}`,
      publicKey: pub,
    };
  }

  // Confirma com o blockhash DA tx + LVBH do Jupiter (não getLatestBlockhash pós-send).
  const txBlockhash = tx.message.recentBlockhash;
  const lvbh = opts.lastValidBlockHeight;

  try {
    if (lvbh !== undefined) {
      const conf = await conn.confirmTransaction(
        {
          signature: sig,
          blockhash: txBlockhash,
          lastValidBlockHeight: lvbh,
        },
        "confirmed"
      );
      if (conf.value.err) {
        return {
          ok: false,
          error: `tx confirmada com erro: ${annotateJupiterError(conf.value.err)}`,
          signature: sig,
          publicKey: pub,
          confirmed: false,
        };
      }
      return withDeltas(
          { ok: true, signature: sig, publicKey: pub, confirmed: true },
          conn,
          opts.mint
        );
    }
  } catch (err) {
    if (!isExpiredConfirmError(err)) {
      // Erro não-expire: ainda tenta status antes de falhar
      const outcome = await confirmSignatureStatus(conn, sig, {
        lastValidBlockHeight: lvbh,
        timeoutMs: Math.min(15_000, appConfig.liveConfirmTimeoutMs),
      });
      if (outcome.status === "confirmed") {
        return withDeltas(
            { ok: true, signature: sig, publicKey: pub, confirmed: true },
            conn,
            opts.mint
          );
      }
      if (outcome.status === "failed") {
        return {
          ok: false,
          error: `tx on-chain err: ${annotateJupiterError(outcome.err)}`,
          signature: sig,
          publicKey: pub,
          confirmed: false,
        };
      }
      return {
        ok: false,
        error: `envio/confirm RPC: ${String(err)}`,
        signature: sig,
        publicKey: pub,
        confirmed: false,
        confirmationAmbiguous: true,
      };
    }
    // Expire → poll status / getTransaction
  }

  const outcome = await confirmSignatureStatus(conn, sig, {
    lastValidBlockHeight: lvbh,
    timeoutMs: appConfig.liveConfirmTimeoutMs,
  });

  if (outcome.status === "confirmed") {
    return withDeltas(
        { ok: true, signature: sig, publicKey: pub, confirmed: true },
        conn,
        opts.mint
      );
  }
  if (outcome.status === "failed") {
    return {
      ok: false,
      error: `tx on-chain err: ${annotateJupiterError(outcome.err)}`,
      signature: sig,
      publicKey: pub,
      confirmed: false,
    };
  }

  return {
    ok: false,
    error: `confirm ambígua (expire/timeout): ${outcome.detail}`,
    signature: sig,
    publicKey: pub,
    confirmed: false,
    confirmationAmbiguous: true,
  };
}

/** Cap hard do tip Jito (lamports) — nunca excede JITO_TIP_LAMPORTS_MAX. */
export function cappedJitoTipLamports(): number {
  if (!appConfig.useJitoTip) return 0;
  const requested = Math.max(0, Math.floor(appConfig.jitoTipLamports));
  return Math.min(requested, appConfig.jitoTipLamportsMax);
}
