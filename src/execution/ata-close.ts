/**
 * Fecha ATA vazia do mint após sell-all flat (recupera rent → wallet).
 *
 * Token / Token-2022: usa o program id da conta on-chain.
 * Jupiter devolve VersionedTransaction opaca (ALT/CU) — append close na
 * mesma tx do swap não é suportado com segurança aqui; usamos follow-up
 * imediato após sell confirmada e saldo mint = 0.
 *
 * Conta de usuário Pump AMM (PDA pAMM): NÃO forçamos close — programa
 * não expõe ix de close estável neste lab; rent Pump fica documentado
 * como skipped.
 */

import {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
  type Keypair,
} from "@solana/web3.js";
import { appConfig } from "../config.js";
import { loadKeypairFromEnv, publicKeyBase58 } from "../wallet.js";
import { heliusConnection } from "./sender.js";

/** SPL Token clássico. */
export const TOKEN_PROGRAM_ID = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);
/** Token-2022. */
export const TOKEN_2022_PROGRAM_ID = new PublicKey(
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
);

/** CloseAccount = índice 9 no Token Program / Token-2022. */
const CLOSE_ACCOUNT_IX = 9;

export interface MintTokenAccountInfo {
  address: string;
  amountRaw: bigint;
  lamports: number;
  /** Program owner da conta (Token ou Token-2022). */
  programId: string;
  isToken2022: boolean;
}

export interface CloseEmptyAtaResult {
  ok: boolean;
  /** true se não havia ATA vazia p/ fechar (já inexistente / ainda com saldo). */
  skipped?: boolean;
  detail: string;
  /** SOL recuperado (lamports da conta → destino). */
  rentRecoveredSol: number;
  signature?: string;
  closedAccounts?: string[];
  /**
   * Conta Pump AMM user NÃO é fechada neste lab (ix/programa não
   * suportados com segurança). Sempre documentado no detail se aplicável.
   */
  pumpUserAccountSkipped: true;
}

function lamportsToSol(lamports: number | bigint): number {
  const n = typeof lamports === "bigint" ? Number(lamports) : lamports;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n / 10 ** appConfig.solDecimals;
}

function isTokenProgramId(owner: PublicKey): boolean {
  return (
    owner.equals(TOKEN_PROGRAM_ID) || owner.equals(TOKEN_2022_PROGRAM_ID)
  );
}

/** Monta ix CloseAccount (Token ou Token-2022). */
export function buildCloseAccountIx(opts: {
  tokenAccount: PublicKey;
  destination: PublicKey;
  owner: PublicKey;
  programId: PublicKey;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: opts.programId,
    keys: [
      { pubkey: opts.tokenAccount, isSigner: false, isWritable: true },
      { pubkey: opts.destination, isSigner: false, isWritable: true },
      { pubkey: opts.owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([CLOSE_ACCOUNT_IX]),
  });
}

/**
 * Lista contas de token do mint na carteira (Token + Token-2022).
 * Usa getParsedTokenAccountsByOwner — cobre ATA e contas não-associadas.
 */
export async function listMintTokenAccounts(
  conn: Connection,
  ownerBase58: string,
  mint: string
): Promise<MintTokenAccountInfo[]> {
  const owner = new PublicKey(ownerBase58);
  const mintPk = new PublicKey(mint);
  const res = await conn.getParsedTokenAccountsByOwner(owner, {
    mint: mintPk,
  });
  const out: MintTokenAccountInfo[] = [];
  for (const { pubkey, account } of res.value) {
    const programId = account.owner;
    if (!isTokenProgramId(programId)) continue;
    const parsed = account.data as {
      parsed?: { info?: { tokenAmount?: { amount?: string } } };
    };
    const amtStr = parsed.parsed?.info?.tokenAmount?.amount ?? "0";
    let amountRaw = 0n;
    try {
      amountRaw = BigInt(amtStr);
    } catch {
      amountRaw = 0n;
    }
    out.push({
      address: pubkey.toBase58(),
      amountRaw,
      lamports: account.lamports,
      programId: programId.toBase58(),
      isToken2022: programId.equals(TOKEN_2022_PROGRAM_ID),
    });
  }
  return out;
}

/** true se já existe conta de token do mint (mesmo vazia). */
export async function mintAtaExists(
  conn: Connection,
  ownerBase58: string,
  mint: string
): Promise<boolean> {
  const accts = await listMintTokenAccounts(conn, ownerBase58, mint);
  return accts.length > 0;
}

/**
 * Rent preso em contas do mint (lamports → SOL).
 * Usado p/ incluir 1ª perna no custoOp quando a buy cria ATA nova.
 */
export async function mintTokenAccountsRentSol(
  conn: Connection,
  ownerBase58: string,
  mint: string
): Promise<{ rentSol: number; accounts: MintTokenAccountInfo[] }> {
  const accounts = await listMintTokenAccounts(conn, ownerBase58, mint);
  let lamports = 0;
  for (const a of accounts) {
    if (a.lamports > 0) lamports += a.lamports;
  }
  return { rentSol: lamportsToSol(lamports), accounts };
}

/**
 * Fecha ATAs vazias (amount=0) do mint; rent volta para a wallet.
 * Só chama após sell-all flat confirmado. Pump user account: skipped.
 */
export async function closeEmptyMintAta(opts?: {
  mint?: string;
  dryRun?: boolean;
  /** Connection injetável (testes). */
  connection?: Connection;
  /** Keypair injetável (testes). */
  keypair?: Keypair;
}): Promise<CloseEmptyAtaResult> {
  const mint = opts?.mint ?? appConfig.mint;
  const dryRun =
    opts?.dryRun ??
    (appConfig.liveDryRun || appConfig.mode !== "live");

  const pumpNote =
    "Pump AMM user account: close NÃO tentado (ix/programa sem suporte seguro neste lab)";

  let kp: Keypair;
  try {
    kp = opts?.keypair ?? loadKeypairFromEnv();
  } catch (err) {
    return {
      ok: false,
      skipped: true,
      detail: `sem keypair p/ close ATA: ${String(err)} | ${pumpNote}`,
      rentRecoveredSol: 0,
      pumpUserAccountSkipped: true,
    };
  }
  const ownerBase58 = publicKeyBase58(kp);

  let conn: Connection;
  try {
    conn = opts?.connection ?? heliusConnection();
  } catch (err) {
    return {
      ok: false,
      skipped: true,
      detail: `sem RPC p/ close ATA: ${String(err)} | ${pumpNote}`,
      rentRecoveredSol: 0,
      pumpUserAccountSkipped: true,
    };
  }

  let accounts: MintTokenAccountInfo[];
  try {
    accounts = await listMintTokenAccounts(conn, ownerBase58, mint);
  } catch (err) {
    return {
      ok: false,
      detail: `falha ao listar ATAs: ${String(err)} | ${pumpNote}`,
      rentRecoveredSol: 0,
      pumpUserAccountSkipped: true,
    };
  }

  const empty = accounts.filter((a) => a.amountRaw === 0n);
  const nonEmpty = accounts.filter((a) => a.amountRaw > 0n);

  if (nonEmpty.length > 0) {
    return {
      ok: false,
      skipped: true,
      detail:
        `ATA ainda com saldo (${nonEmpty.map((a) => a.amountRaw.toString()).join(",")}) — não fecha | ${pumpNote}`,
      rentRecoveredSol: 0,
      pumpUserAccountSkipped: true,
    };
  }

  if (empty.length === 0) {
    return {
      ok: true,
      skipped: true,
      detail: `nenhuma ATA vazia do mint p/ fechar | ${pumpNote}`,
      rentRecoveredSol: 0,
      pumpUserAccountSkipped: true,
    };
  }

  const rentLamports = empty.reduce((s, a) => s + a.lamports, 0);
  const rentSol = lamportsToSol(rentLamports);
  const dest = new PublicKey(ownerBase58);

  if (dryRun) {
    return {
      ok: true,
      skipped: false,
      detail:
        `dry-run: fecharia ${empty.length} ATA(s) vazia(s) ≈ ${rentSol.toFixed(9)} SOL | ${pumpNote}`,
      rentRecoveredSol: rentSol,
      closedAccounts: empty.map((a) => a.address),
      pumpUserAccountSkipped: true,
    };
  }

  const tx = new Transaction();
  for (const a of empty) {
    tx.add(
      buildCloseAccountIx({
        tokenAccount: new PublicKey(a.address),
        destination: dest,
        owner: dest,
        programId: new PublicKey(a.programId),
      })
    );
  }

  try {
    const { blockhash, lastValidBlockHeight } =
      await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = dest;
    tx.sign(kp);
    const sig = await conn.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,
      preflightCommitment: "confirmed",
      maxRetries: 3,
    });
    const conf = await conn.confirmTransaction(
      { signature: sig, blockhash, lastValidBlockHeight },
      "confirmed"
    );
    if (conf.value.err) {
      return {
        ok: false,
        detail: `close ATA on-chain err: ${JSON.stringify(conf.value.err)} | ${pumpNote}`,
        rentRecoveredSol: 0,
        signature: sig,
        closedAccounts: empty.map((a) => a.address),
        pumpUserAccountSkipped: true,
      };
    }
    return {
      ok: true,
      detail:
        `ATA fechada (${empty.length}): +${rentSol.toFixed(9)} SOL rent → wallet` +
        ` (${empty.map((a) => `${a.address.slice(0, 8)}…${a.isToken2022 ? " T22" : ""}`).join(", ")})` +
        ` | ${pumpNote}`,
      rentRecoveredSol: rentSol,
      signature: sig,
      closedAccounts: empty.map((a) => a.address),
      pumpUserAccountSkipped: true,
    };
  } catch (err) {
    return {
      ok: false,
      detail: `close ATA falhou: ${String(err)} | ${pumpNote}`,
      rentRecoveredSol: 0,
      closedAccounts: empty.map((a) => a.address),
      pumpUserAccountSkipped: true,
    };
  }
}
