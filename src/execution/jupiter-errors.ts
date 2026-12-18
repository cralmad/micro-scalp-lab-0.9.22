/**
 * Decodifica custom program errors do Jupiter Swap Program
 * (JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4).
 *
 * Anchor: code = 6000 + enum_index.
 * Docs: https://developers.jup.ag/docs/swap/v1/common-errors
 *
 * 0x1788 = 6024 = InsufficientFunds (NÃO é slippage — slippage é 6001 / 0x1771).
 */

export const JUPITER_SWAP_PROGRAM =
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

/** Códigos Anchor conhecidos do programa Jupiter (decimal). */
export const JUPITER_ERROR_BY_CODE: Record<
  number,
  { name: string; hint: string }
> = {
  6001: {
    name: "SlippageToleranceExceeded",
    hint: "preço moveu além de slippageBps — re-quote / subir MAX_SLIPPAGE_BPS",
  },
  6008: {
    name: "NotEnoughAccountKeys",
    hint: "tx modificada ou account keys faltando",
  },
  6014: {
    name: "IncorrectTokenProgramID",
    hint: "Token-2022 / program id inesperado na rota",
  },
  6017: {
    name: "ExactOutAmountNotMatched",
    hint: "similar a slippage — re-quote",
  },
  6024: {
    name: "InsufficientFunds",
    hint: "saldo do mint < amount da quote, ou SOL insuficiente p/ fee/rent",
  },
  6025: {
    name: "InvalidTokenAccount",
    hint: "ATA inválida / não inicializada / não esperada",
  },
};

/** Extrai código decimal de "0x1788", "6024", InstructionError Custom, etc. */
export function extractCustomProgramErrorCode(
  err: unknown
): number | null {
  if (err == null) return null;
  if (typeof err === "number" && Number.isFinite(err)) return err;

  const s = typeof err === "string" ? err : JSON.stringify(err);

  const hex = s.match(/custom program error:\s*0x([0-9a-fA-F]+)/i);
  if (hex?.[1]) {
    const n = parseInt(hex[1], 16);
    return Number.isFinite(n) ? n : null;
  }

  const dec = s.match(/Custom["\s:]+(\d+)/);
  if (dec?.[1]) {
    const n = Number(dec[1]);
    return Number.isFinite(n) ? n : null;
  }

  const bare = s.match(/\b(60\d{2})\b/);
  if (bare?.[1]) {
    const n = Number(bare[1]);
    if (n >= 6000 && n < 6100) return n;
  }

  return null;
}

export function describeJupiterError(code: number): {
  code: number;
  hex: string;
  name: string;
  hint: string;
  isInsufficientFunds: boolean;
  isSlippage: boolean;
} {
  const known = JUPITER_ERROR_BY_CODE[code];
  return {
    code,
    hex: `0x${code.toString(16)}`,
    name: known?.name ?? `UnknownJupiterError_${code}`,
    hint: known?.hint ?? "ver IDL Jupiter / Solscan",
    isInsufficientFunds: code === 6024,
    isSlippage: code === 6001 || code === 6017,
  };
}

/**
 * Se a mensagem/erro carrega um custom code Jupiter conhecido,
 * devolve string anotada; senão devolve a mensagem original.
 */
export function annotateJupiterError(err: unknown): string {
  const raw =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : JSON.stringify(err);
  const code = extractCustomProgramErrorCode(err);
  if (code == null) return raw;
  const d = describeJupiterError(code);
  if (!JUPITER_ERROR_BY_CODE[code]) return raw;
  return `${raw} → Jupiter ${d.name} (${d.code}/${d.hex}): ${d.hint}`;
}

export function isJupiterInsufficientFunds(err: unknown): boolean {
  const code = extractCustomProgramErrorCode(err);
  return code === 6024;
}

export function isJupiterSlippage(err: unknown): boolean {
  const code = extractCustomProgramErrorCode(err);
  return code === 6001 || code === 6017;
}

/**
 * Erros definitivos: retry cego só queima priority/Jito fee.
 * Slippage (6001/6017) NÃO entra — quote fresco ainda pode passar.
 */
export function isJupiterNonRetryable(err: unknown): boolean {
  const code = extractCustomProgramErrorCode(err);
  if (code == null) return false;
  // InsufficientFunds, InvalidTokenAccount, IncorrectTokenProgramID, NotEnoughAccountKeys
  return code === 6024 || code === 6025 || code === 6014 || code === 6008;
}

/** True se a mensagem indica amount/raw inválido (sem tx on-chain). */
export function isDefinitiveQuoteOrAmountError(err: unknown): boolean {
  const s =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : JSON.stringify(err);
  const low = s.toLowerCase();
  return (
    low.includes("tokenamountraw obrigatório") ||
    low.includes("amount=0") ||
    low.includes("amount raw") ||
    low.includes("tokensraw inválido") ||
    low.includes("sem tokens") ||
    low.includes("fatia fantasma") ||
    low.includes("saldo mint=0")
  );
}

/**
 * Classes de erro live p/ recovery distinta (buy L1 / sell).
 * Ambíguo/timeout/RPC no buy NÃO devem matar a sessão em silêncio.
 */
export type LiveErrorClass =
  | "ambiguous"
  | "slippage"
  | "insufficient_funds"
  | "rpc"
  | "impact"
  | "gate"
  | "definitive"
  | "amount"
  | "unknown";

function errText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** Classifica mensagem/erro live em bucket de recovery. */
export function classifyLiveError(err: unknown): LiveErrorClass {
  const s = errText(err);
  const low = s.toLowerCase();

  if (low.includes("gate margem") || low.includes("abort pré-send")) {
    return "gate";
  }
  if (low.includes("impact ") && low.includes("> max")) {
    return "impact";
  }
  if (isDefinitiveQuoteOrAmountError(err)) {
    return "amount";
  }
  if (
    low.includes("confirm ambígua") ||
    low.includes("confirmationambiguous") ||
    low.includes("blockheight exceeded") ||
    low.includes("block height exceeded") ||
    low.includes("transactionexpired") ||
    low.includes("has expired") ||
    (low.includes("timeout") &&
      (low.includes("confirm") || low.includes("sig")))
  ) {
    return "ambiguous";
  }
  if (isJupiterSlippage(err)) {
    return "slippage";
  }
  if (isJupiterInsufficientFunds(err)) {
    return "insufficient_funds";
  }
  if (isJupiterNonRetryable(err)) {
    return "definitive";
  }
  if (
    low.includes("envio rpc") ||
    low.includes("fetch failed") ||
    low.includes("econnreset") ||
    low.includes("etimedout") ||
    low.includes("socket") ||
    low.includes("http 5") ||
    low.includes("http 429") ||
    low.includes("getsignaturestatuses") ||
    low.includes("gettransaction") ||
    low.includes("jupiter quote http") ||
    low.includes("jupiter swap http") ||
    low.includes("network") ||
    low.includes("503") ||
    low.includes("502")
  ) {
    return "rpc";
  }
  return "unknown";
}

/**
 * Conta no circuit LIVE_EXEC_FAIL_MAX?
 * Buy ambíguo/slip/rpc: NÃO — L1 Auto retenta com cooldown.
 * Sell terminal / 0x1788 / definitivos: SIM.
 */
export function liveErrorCountsTowardCircuit(
  cls: LiveErrorClass,
  side: "buy" | "sell"
): boolean {
  if (cls === "gate" || cls === "impact") return false;
  if (side === "buy") {
    return (
      cls === "insufficient_funds" ||
      cls === "definitive" ||
      cls === "amount" ||
      cls === "unknown"
    );
  }
  // sell: ambíguo/slip/rpc ainda podem retry; circuit só em terminal duro
  return (
    cls === "insufficient_funds" ||
    cls === "definitive" ||
    cls === "amount" ||
    cls === "unknown"
  );
}

/** Backoff sugerido entre attempts internas do swap (ms). */
export function suggestedSwapBackoffMs(
  cls: LiveErrorClass,
  baseMs: number,
  attempt: number
): number {
  const base = Math.max(200, baseMs);
  const n = Math.max(1, attempt);
  switch (cls) {
    case "ambiguous":
      // Caminho curto p/ re-quote+resend (blockhash fresco).
      return Math.min(2_500, Math.floor(base * 0.45 * n));
    case "slippage":
      return Math.min(3_000, Math.floor(base * 0.6 * n));
    case "rpc":
      return Math.min(8_000, Math.floor(base * 1.5 * n));
    case "insufficient_funds":
      return Math.min(4_000, base * n);
    default:
      return base * Math.max(1, n - 1 || 1);
  }
}

/**
 * Multiplicador de priority fee no retry (cap externo no caller).
 * Ambíguo/expire → sobe rápido p/ landar na re-send.
 */
export function priorityFeeMultiplier(
  cls: LiveErrorClass,
  attempt: number
): number {
  const a = Math.max(1, attempt);
  if (cls === "ambiguous" || cls === "rpc") {
    return Math.min(4, 1 + a);
  }
  if (cls === "slippage") {
    return Math.min(2.5, 1 + (a - 1) * 0.5);
  }
  return Math.min(2, 1 + (a - 1) * 0.25);
}

export function liveErrorClassLabel(cls: LiveErrorClass): string {
  switch (cls) {
    case "ambiguous":
      return "ambíguo/timeout/blockheight";
    case "slippage":
      return "slippage";
    case "insufficient_funds":
      return "0x1788 InsufficientFunds";
    case "rpc":
      return "RPC/rede/Jupiter HTTP";
    case "impact":
      return "impact";
    case "gate":
      return "gate margem";
    case "definitive":
      return "Jupiter definitivo";
    case "amount":
      return "amount/raw";
    default:
      return "desconhecido";
  }
}
