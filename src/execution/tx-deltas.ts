/**
 * Deltas reais de uma tx confirmada (meta pre/post balances + fee).
 * Fonte da verdade contábil do fill live — quote é só estimativa.
 */

export interface TxDeltas {
  /** Fee de rede total paga (lamports), meta.fee. */
  feeLamports: number;
  /** Δ SOL da wallet (post − pre, lamports; negativo = gastou). */
  solDeltaLamports: number;
  /** Δ raw do mint na wallet (positivo = comprou/recebeu). */
  tokenDeltaRaw: bigint;
}

interface TokenBalanceRow {
  accountIndex?: number;
  mint?: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
}

interface TxLike {
  meta?: {
    fee?: number;
    preBalances?: number[];
    postBalances?: number[];
    preTokenBalances?: TokenBalanceRow[] | null;
    postTokenBalances?: TokenBalanceRow[] | null;
    err?: unknown;
  } | null;
  transaction?: {
    message?: {
      accountKeys?: Array<string | { pubkey?: string | { toBase58?: () => string } }>;
    };
  };
}

function accountKeyToString(
  k: string | { pubkey?: string | { toBase58?: () => string } } | undefined
): string | null {
  if (!k) return null;
  if (typeof k === "string") return k;
  const pk = k.pubkey;
  if (typeof pk === "string") return pk;
  if (pk && typeof pk.toBase58 === "function") return pk.toBase58();
  return null;
}

function tokenSum(
  rows: TokenBalanceRow[] | null | undefined,
  owner: string,
  mint: string
): bigint {
  let total = 0n;
  for (const r of rows ?? []) {
    if (r.owner !== owner || r.mint !== mint) continue;
    const amt = r.uiTokenAmount?.amount;
    if (amt && /^\d+$/.test(amt)) total += BigInt(amt);
  }
  return total;
}

/**
 * Parse puro (testável offline). Retorna null se meta/keys insuficientes
 * ou tx com erro — caller cai no fallback quote+fees conhecidas.
 */
export function parseTxDeltas(
  tx: TxLike | null | undefined,
  ownerBase58: string,
  mint: string
): TxDeltas | null {
  const meta = tx?.meta;
  if (!meta || meta.err) return null;
  const keys = tx?.transaction?.message?.accountKeys ?? [];
  const ownerIdx = keys.findIndex(
    (k) => accountKeyToString(k) === ownerBase58
  );
  if (ownerIdx < 0) return null;
  const pre = meta.preBalances?.[ownerIdx];
  const post = meta.postBalances?.[ownerIdx];
  if (typeof pre !== "number" || typeof post !== "number") return null;
  const fee = typeof meta.fee === "number" && meta.fee >= 0 ? meta.fee : 0;
  const tokenDeltaRaw =
    tokenSum(meta.postTokenBalances, ownerBase58, mint) -
    tokenSum(meta.preTokenBalances, ownerBase58, mint);
  return {
    feeLamports: fee,
    solDeltaLamports: post - pre,
    tokenDeltaRaw,
  };
}
