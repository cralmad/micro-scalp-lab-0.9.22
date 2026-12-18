/** Retry leve p/ feeds públicos (Dex/Gecko) — sem deps. */

/** Timeout padrão de qualquer fetch externo (HTTP_TIMEOUT_MS, default 8s). */
export function httpTimeoutMs(): number {
  const n = Number(process.env.HTTP_TIMEOUT_MS ?? 8_000);
  return Number.isFinite(n) && n >= 100 ? Math.floor(n) : 8_000;
}

/**
 * fetch com deadline duro (AbortSignal.timeout).
 * Sem isso um endpoint pendurado trava o tick e o kill-switch nunca roda.
 */
export async function fetchWithTimeout(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs = httpTimeoutMs()
): Promise<Response> {
  const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
  if (init.signal) signals.push(init.signal);
  const signal =
    signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  return fetch(input, { ...init, signal });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type RetryOpts = {
  /** Tentativas totais (inclui a 1ª). Default 3. */
  attempts?: number;
  /** Backoff base ms; delay = base * 2^(i-1). Default 400. */
  baseMs?: number;
  /** Label p/ log. */
  label?: string;
  /** Se false, não loga retries. Default true. */
  log?: boolean;
};

/**
 * Executa `fn` com backoff exponencial curto.
 * Erros de rede (`fetch failed`, abort, DNS) e HTTP 429/5xx → retry.
 * Outros erros (parse / 4xx de negócio) → falham na hora.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOpts = {}
): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const baseMs = Math.max(50, opts.baseMs ?? 400);
  const label = opts.label ?? "http";
  const doLog = opts.log !== false;
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn(i);
    } catch (err) {
      lastErr = err;
      if (i >= attempts || !isRetryable(err)) throw err;
      const delay = baseMs * 2 ** (i - 1);
      if (doLog) {
        console.warn(
          `[feed] ${label} tentativa ${i}/${attempts} falhou (${fmtErr(err)}); retry em ${delay}ms`
        );
      }
      await sleep(delay);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export function fmtErr(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

/** Rede / 429 / 5xx — retryável (fetch failed, DNS, etc.). */
export function isRetryableHttpError(err: unknown): boolean {
  const msg = fmtErr(err).toLowerCase();
  if (
    msg.includes("fetch failed") ||
    msg.includes("network") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("socket") ||
    msg.includes("aborted") ||
    msg.includes("timeout") ||
    msg.includes("undici") ||
    msg.includes("dns")
  ) {
    return true;
  }
  // HTTP status no throw: "DexScreener HTTP 503" / "Jupiter HTTP 503"
  const m = msg.match(/\bhttp\s+(\d{3})\b/i);
  if (m) {
    const code = Number(m[1]);
    return code === 429 || code >= 500;
  }
  return false;
}

function isRetryable(err: unknown): boolean {
  return isRetryableHttpError(err);
}
