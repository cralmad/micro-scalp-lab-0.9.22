/**
 * Parse/validação pura de respostas Jupiter /swap/v1/quote.
 *
 * ATENÇÃO unidade: `priceImpactPct` da Jupiter é FRAÇÃO decimal 0–1
 * (0.01 = 1%, 0.02 = 2%). Internamente trabalhamos em PERCENTUAL
 * (priceImpactPct: 2 = 2%) para comparar com MAX_IMPACT_PCT.
 * Comparar a fração direto com MAX_IMPACT_PCT=1 desligava o gate.
 */

export interface ParsedJupiterQuote {
  ok: boolean;
  error?: string;
  inAmount: string;
  outAmount: string;
  /** Mínimo garantido on-chain; fallback = outAmount se ausente/inválido. */
  otherAmountThreshold: string;
  /** true se otherAmountThreshold veio válido da Jupiter. */
  hasGuaranteedMin: boolean;
  inputMint?: string;
  outputMint?: string;
  /** Percentual: 2 = 2%. */
  priceImpactPct: number;
  routeLabel: string;
}

export interface ExpectedQuote {
  inputMint: string;
  outputMint: string;
  /** Amount raw pedido (string/bigint). Eco deve bater exatamente. */
  amountRaw: string | bigint;
}

const JUPITER_HOSTS = new Set([
  "lite-api.jup.ag",
  "api.jup.ag",
  "quote-api.jup.ag",
]);

/**
 * Allowlist HTTPS de hosts Jupiter. Override só com
 * ALLOW_UNTRUSTED_JUPITER_HOST=true (documentado, não recomendado):
 * host adulterado pode devolver tx que drena a wallet.
 */
export function validateJupiterUrl(
  url: string,
  kind: "quote" | "swap",
  opts: { allowUntrustedHost?: boolean } = {}
): { ok: true } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, error: `URL Jupiter inválida: ${url}` };
  }
  if (u.protocol !== "https:") {
    return {
      ok: false,
      error: `URL Jupiter deve ser HTTPS (recebido ${u.protocol}//${u.host})`,
    };
  }
  if (!opts.allowUntrustedHost && !JUPITER_HOSTS.has(u.hostname)) {
    return {
      ok: false,
      error:
        `host Jupiter fora da allowlist: ${u.hostname} ` +
        `(permitidos: ${[...JUPITER_HOSTS].join(", ")}; ` +
        `override consciente: ALLOW_UNTRUSTED_JUPITER_HOST=true)`,
    };
  }
  const expectedPath = kind === "quote" ? "/swap/v1/quote" : "/swap/v1/swap";
  if (!opts.allowUntrustedHost && u.pathname !== expectedPath) {
    return {
      ok: false,
      error: `path Jupiter inesperado p/ ${kind}: ${u.pathname} (esperado ${expectedPath})`,
    };
  }
  return { ok: true };
}

function parseRawAmount(v: unknown): bigint | null {
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) return null;
    return BigInt(v);
  }
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!/^\d+$/.test(s)) return null;
  try {
    return BigInt(s);
  } catch {
    return null;
  }
}

function fail(error: string): ParsedJupiterQuote {
  return {
    ok: false,
    error,
    inAmount: "0",
    outAmount: "0",
    otherAmountThreshold: "0",
    hasGuaranteedMin: false,
    priceImpactPct: 0,
    routeLabel: "",
  };
}

/**
 * Valida e normaliza o corpo do /quote.
 * Rejeita: error, in/out ausente ou zero, impacto ausente/inválido/negativo/>1,
 * e eco divergente (inputMint/outputMint/inAmount ≠ pedido).
 */
export function parseJupiterQuoteBody(
  body: unknown,
  expected?: ExpectedQuote
): ParsedJupiterQuote {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail("Jupiter quote: corpo inválido (não é objeto)");
  }
  const b = body as Record<string, unknown>;
  if (b.error) return fail(String(b.error));

  const inAmt = parseRawAmount(b.inAmount);
  if (inAmt === null || inAmt <= 0n) {
    return fail(`Jupiter quote: inAmount ausente/inválido (${String(b.inAmount)})`);
  }
  const outAmt = parseRawAmount(b.outAmount);
  if (outAmt === null || outAmt <= 0n) {
    return fail(
      `Jupiter quote: outAmount ausente/zero/inválido (${String(b.outAmount)}) — sem rota executável`
    );
  }

  if (b.priceImpactPct === undefined || b.priceImpactPct === null || b.priceImpactPct === "") {
    return fail("Jupiter quote: priceImpactPct ausente — impacto desconhecido, não assumir 0");
  }
  const impactFraction = Number(b.priceImpactPct);
  if (!Number.isFinite(impactFraction) || impactFraction < 0 || impactFraction > 1) {
    return fail(
      `Jupiter quote: priceImpactPct inválido (${String(b.priceImpactPct)}); esperado fração 0–1`
    );
  }

  const inputMint = typeof b.inputMint === "string" ? b.inputMint : undefined;
  const outputMint =
    typeof b.outputMint === "string" ? b.outputMint : undefined;

  if (expected) {
    if (inputMint !== expected.inputMint) {
      return fail(
        `Jupiter quote eco divergente: inputMint=${inputMint ?? "?"} ≠ pedido ${expected.inputMint}`
      );
    }
    if (outputMint !== expected.outputMint) {
      return fail(
        `Jupiter quote eco divergente: outputMint=${outputMint ?? "?"} ≠ pedido ${expected.outputMint}`
      );
    }
    let expectedAmt: bigint | null = null;
    try {
      expectedAmt = BigInt(expected.amountRaw);
    } catch {
      expectedAmt = null;
    }
    if (expectedAmt !== null && inAmt !== expectedAmt) {
      return fail(
        `Jupiter quote eco divergente: inAmount=${inAmt} ≠ pedido ${expectedAmt}`
      );
    }
  }

  const threshold = parseRawAmount(b.otherAmountThreshold);
  const hasGuaranteedMin =
    threshold !== null && threshold > 0n && threshold <= outAmt;
  if (threshold !== null && threshold > outAmt) {
    return fail(
      `Jupiter quote: otherAmountThreshold (${threshold}) > outAmount (${outAmt}) — resposta incoerente`
    );
  }

  const routePlan = Array.isArray(b.routePlan) ? b.routePlan : [];
  const routeLabel = routePlan
    .map((r) => {
      const label = (r as { swapInfo?: { label?: unknown } })?.swapInfo?.label;
      return typeof label === "string" ? label : "?";
    })
    .join(">");

  return {
    ok: true,
    inAmount: inAmt.toString(),
    outAmount: outAmt.toString(),
    // Fallback documentado: sem threshold válido, gate usa outAmount esperado
    // (menos conservador) — hasGuaranteedMin=false sinaliza isso p/ log/teste.
    otherAmountThreshold: hasGuaranteedMin
      ? threshold!.toString()
      : outAmt.toString(),
    hasGuaranteedMin,
    inputMint,
    outputMint,
    priceImpactPct: impactFraction * 100,
    routeLabel,
  };
}

/** Gate de impacto em percentual: true = bloqueia. */
export function impactBlocks(priceImpactPct: number, maxImpactPct: number): boolean {
  return !(priceImpactPct >= 0) || priceImpactPct > maxImpactPct;
}
