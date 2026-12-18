/**
 * Triagem pré-compra do mint (anti honeypot/rug básico) + decimals reais.
 *
 * Bloqueia por padrão (override consciente ALLOW_RISKY_MINT=true):
 * - freeze authority ativa (pode congelar sua ATA — compra sem venda)
 * - permanent delegate Token-2022 (pode mover/queimar seus tokens)
 * - transfer hook Token-2022 (pode bloquear/reverter transferências)
 * - default account state frozen (conta nasce congelada)
 * Mint authority ativa = aviso forte (memecoin comum), não bloqueia.
 *
 * Round-trip Jupiter (compra hipotética → venda hipotética pelo mínimo
 * garantido) antes da 1ª compra live: perda estimada acima do limite
 * bloqueia (pool ilíquido / fee escondida / honeypot parcial).
 */

import { Connection, PublicKey } from "@solana/web3.js";
import { appConfig, setTokenDecimals } from "../config.js";
import { fetchJupiterQuoteFull } from "../execution/jupiter-build.js";

export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID =
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export interface MintScreenResult {
  mint: string;
  decimals: number;
  isToken2022: boolean;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** Motivos de bloqueio (sem override). */
  blockers: string[];
  warnings: string[];
}

interface ParsedExtension {
  extension?: string;
  state?: Record<string, unknown>;
}

function authorityOrNull(v: unknown): string | null {
  if (typeof v === "string" && v.trim()) return v.trim();
  return null;
}

/** Avaliação pura a partir do parsed info do mint (testável offline). */
export function evaluateMintAccount(opts: {
  mint: string;
  ownerProgramId: string;
  parsedInfo: Record<string, unknown> | null | undefined;
}): MintScreenResult {
  const info = opts.parsedInfo ?? {};
  const decimalsRaw = Number(info.decimals);
  if (!Number.isInteger(decimalsRaw) || decimalsRaw < 0 || decimalsRaw > 18) {
    throw new Error(
      `mint ${opts.mint}: decimals inválido/ausente no RPC (${String(info.decimals)})`
    );
  }
  const isToken2022 = opts.ownerProgramId === TOKEN_2022_PROGRAM_ID;
  if (
    opts.ownerProgramId !== TOKEN_PROGRAM_ID &&
    !isToken2022
  ) {
    throw new Error(
      `mint ${opts.mint}: owner program inesperado ${opts.ownerProgramId} (não é SPL Token/Token-2022)`
    );
  }

  const mintAuthority = authorityOrNull(info.mintAuthority);
  const freezeAuthority = authorityOrNull(info.freezeAuthority);
  const blockers: string[] = [];
  const warnings: string[] = [];

  if (freezeAuthority) {
    blockers.push(
      `freeze authority ativa (${freezeAuthority}) — pode congelar sua conta e impedir a venda`
    );
  }
  if (mintAuthority) {
    warnings.push(
      `mint authority ativa (${mintAuthority}) — supply pode inflar/rug; aviso forte, não bloqueia memecoin`
    );
  }

  const extensions = Array.isArray(info.extensions)
    ? (info.extensions as ParsedExtension[])
    : [];
  for (const ext of extensions) {
    const name = String(ext.extension ?? "");
    const state = ext.state ?? {};
    if (name === "permanentDelegate") {
      const delegate = authorityOrNull(state.delegate);
      if (delegate) {
        blockers.push(
          `permanent delegate Token-2022 (${delegate}) — pode mover/queimar seus tokens`
        );
      }
    } else if (name === "transferHook") {
      const programId = authorityOrNull(state.programId);
      if (programId) {
        blockers.push(
          `transfer hook Token-2022 (${programId}) — pode bloquear/reverter transferências (honeypot)`
        );
      }
    } else if (name === "defaultAccountState") {
      const accountState = String(state.accountState ?? "").toLowerCase();
      if (accountState === "frozen") {
        blockers.push(
          "default account state = frozen (Token-2022) — ATA nasce congelada"
        );
      }
    } else if (name === "transferFeeConfig") {
      warnings.push(
        "transfer fee Token-2022 presente — recebido líquido pode ser menor que o quote"
      );
    }
  }

  return {
    mint: opts.mint,
    decimals: decimalsRaw,
    isToken2022,
    mintAuthority,
    freezeAuthority,
    blockers,
    warnings,
  };
}

/** Valida base58/PublicKey do mint (lança com mensagem clara). */
export function assertValidMintPubkey(mint: string): PublicKey {
  try {
    return new PublicKey(mint.trim());
  } catch {
    throw new Error(`MINT inválido (não é PublicKey Solana): ${mint}`);
  }
}

export interface MintRpcClient {
  getParsedAccountInfo: (
    pubkey: PublicKey
  ) => Promise<{
    value: {
      owner: PublicKey | string;
      data: unknown;
    } | null;
  }>;
}

/** Inspeção via RPC (cliente injetável p/ testes). */
export async function inspectMint(
  mint: string,
  client: MintRpcClient
): Promise<MintScreenResult> {
  const pubkey = assertValidMintPubkey(mint);
  const res = await client.getParsedAccountInfo(pubkey);
  if (!res.value) {
    throw new Error(`mint ${mint}: conta não encontrada no RPC`);
  }
  const owner =
    typeof res.value.owner === "string"
      ? res.value.owner
      : res.value.owner.toBase58();
  const data = res.value.data as {
    parsed?: { type?: string; info?: Record<string, unknown> };
  } | null;
  const info = data?.parsed?.info;
  if (!info || (data?.parsed?.type && data.parsed.type !== "mint")) {
    throw new Error(
      `mint ${mint}: conta não parseou como mint SPL (type=${data?.parsed?.type ?? "?"})`
    );
  }
  return evaluateMintAccount({
    mint,
    ownerProgramId: owner,
    parsedInfo: info,
  });
}

export interface RoundTripResult {
  ok: boolean;
  lossPct: number;
  detail: string;
}

/** Avaliação pura do round-trip (testável offline). */
export function evaluateRoundTrip(opts: {
  inLamports: bigint;
  /** SOL garantido na venda hipotética (otherAmountThreshold). */
  sellGuaranteedLamports: bigint;
  maxLossPct: number;
}): RoundTripResult {
  if (opts.inLamports <= 0n) {
    return { ok: false, lossPct: 100, detail: "round-trip: entrada ≤ 0" };
  }
  const lossPct =
    (1 - Number(opts.sellGuaranteedLamports) / Number(opts.inLamports)) * 100;
  const ok = lossPct <= opts.maxLossPct;
  return {
    ok,
    lossPct,
    detail:
      `round-trip perda estimada ${lossPct.toFixed(2)}% ` +
      `(entra ${opts.inLamports} lamports, volta garantido ${opts.sellGuaranteedLamports}; ` +
      `limite ${opts.maxLossPct}%)`,
  };
}

type QuoteFn = typeof fetchJupiterQuoteFull;

/** Round-trip via Jupiter (quote injetável p/ testes). */
export async function checkRoundTrip(opts: {
  mint: string;
  notionalUsd: number;
  maxLossPct?: number;
  quoteFn?: QuoteFn;
}): Promise<RoundTripResult> {
  const quoteFn = opts.quoteFn ?? fetchJupiterQuoteFull;
  const maxLossPct = opts.maxLossPct ?? appConfig.roundTripMaxLossPct;
  const buy = await quoteFn({
    side: "buy",
    mint: opts.mint,
    notionalUsd: opts.notionalUsd,
    solPriceUsd: appConfig.solPriceUsd,
  });
  if (!buy.ok) {
    return {
      ok: false,
      lossPct: 100,
      detail: `round-trip: quote de compra falhou (${buy.error ?? "?"})`,
    };
  }
  const sell = await quoteFn({
    side: "sell",
    mint: opts.mint,
    notionalUsd: 0,
    solPriceUsd: appConfig.solPriceUsd,
    tokenAmountRaw: buy.outAmount,
  });
  if (!sell.ok) {
    return {
      ok: false,
      lossPct: 100,
      detail:
        `round-trip: quote de VENDA falhou (${sell.error ?? "?"}) — ` +
        `possível honeypot/sem rota de saída`,
    };
  }
  return evaluateRoundTrip({
    inLamports: BigInt(buy.inAmount),
    sellGuaranteedLamports: BigInt(sell.otherAmountThreshold),
    maxLossPct,
  });
}

function heliusConfigured(): boolean {
  const url = appConfig.heliusRpcUrl;
  return !!url && !url.includes("COLE_SUA_KEY");
}

/**
 * Boot: triagem do mint + decimals reais + (live) round-trip.
 * - live: falha de RPC/triagem/round-trip = hard fail antes de comprar.
 * - paper com RPC configurado: inspeciona; risco bloqueia, erro de RPC só avisa.
 * - paper sem RPC: pula (sem dinheiro em risco), decimals = fallback env/6.
 */
export async function screenMintBeforeTrading(log: (msg: string) => void): Promise<void> {
  const mint = appConfig.mint.trim();
  assertValidMintPubkey(mint);
  const isLive = appConfig.mode === "live";

  if (!heliusConfigured()) {
    if (isLive) {
      throw new Error("triagem de mint: HELIUS_RPC_URL ausente em live");
    }
    log(
      "[mint-screen] paper sem RPC — triagem pulada (decimals=fallback env/6). Configure HELIUS_RPC_URL p/ inspecionar."
    );
    return;
  }

  let result: MintScreenResult;
  try {
    const conn = new Connection(appConfig.heliusRpcUrl, "confirmed");
    result = await inspectMint(mint, conn);
  } catch (err) {
    if (isLive) throw err;
    log(`[mint-screen] paper: inspeção RPC falhou (${String(err)}) — segue sem triagem`);
    return;
  }

  setTokenDecimals(result.decimals);
  log(
    `[mint-screen] mint=${mint} decimals=${result.decimals} ` +
      `program=${result.isToken2022 ? "Token-2022" : "SPL Token"} ` +
      `mintAuth=${result.mintAuthority ?? "revogada"} freezeAuth=${result.freezeAuthority ?? "revogada"}`
  );
  for (const w of result.warnings) log(`[mint-screen] AVISO: ${w}`);

  if (result.blockers.length > 0) {
    const msg =
      `[mint-screen] MINT DE RISCO: ${result.blockers.join("; ")}. ` +
      `Bloqueado por padrão — override consciente: ALLOW_RISKY_MINT=true`;
    if (!appConfig.allowRiskyMint) throw new Error(msg);
    log(`${msg} — ALLOW_RISKY_MINT=true, seguindo por sua conta e risco`);
  }

  if (isLive && !appConfig.skipRoundTripCheck) {
    const rt = await checkRoundTrip({
      mint,
      notionalUsd: appConfig.initialBuyUsd,
    });
    log(`[mint-screen] ${rt.detail}`);
    if (!rt.ok) {
      throw new Error(
        `[mint-screen] round-trip reprovado — não comprar. ${rt.detail}. ` +
          `Ajuste ROUND_TRIP_MAX_LOSS_PCT ou SKIP_ROUND_TRIP_CHECK=true (não recomendado).`
      );
    }
  } else if (isLive && appConfig.skipRoundTripCheck) {
    log("[mint-screen] AVISO: SKIP_ROUND_TRIP_CHECK=true — round-trip pulado");
  }
}
