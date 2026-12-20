/**
 * Escrita atômica resiliente (Windows): rename sobre arquivo aberto por
 * outro processo (UI lendo state.json, antivírus, indexador) falha com
 * EPERM/EBUSY/EACCES de forma transitória. Retry curto com backoff +
 * tmp único por escrita (pid+contador) resolve sem derrubar o ciclo.
 * Nunca lança: devolve resultado p/ o chamador registrar degradação.
 */
import { renameSync, rmSync, writeFileSync } from "node:fs";

const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
let counter = 0;

export interface AtomicWriteResult {
  ok: boolean;
  attempts: number;
  error?: string;
  code?: string;
}

export interface AtomicWriteOptions {
  /** Tentativas totais de rename (default 6). */
  retries?: number;
  /** Backoff inicial ms, dobra a cada tentativa (default 25). */
  baseDelayMs?: number;
  /** Injeção p/ smoke: substitui renameSync. */
  renameImpl?: (from: string, to: string) => void;
  /** Injeção p/ smoke: substitui a espera síncrona. */
  sleepImpl?: (ms: number) => void;
}

function sleepSync(ms: number): void {
  // Espera síncrona curta: chamadores são ciclos de poll/escrita de estado.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeFileAtomicSync(
  path: string,
  data: string,
  opts: AtomicWriteOptions = {}
): AtomicWriteResult {
  const retries = Math.max(1, opts.retries ?? 6);
  const baseDelay = opts.baseDelayMs ?? 25;
  const rename = opts.renameImpl ?? renameSync;
  const sleep = opts.sleepImpl ?? sleepSync;
  const tmp = `${path}.tmp-${process.pid}-${++counter}`;
  try {
    writeFileSync(tmp, data);
  } catch (err: any) {
    return { ok: false, attempts: 0, error: String(err), code: err?.code };
  }
  let lastErr: any = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      rename(tmp, path);
      return { ok: true, attempts: attempt };
    } catch (err: any) {
      lastErr = err;
      if (!RETRYABLE.has(String(err?.code)) || attempt === retries) break;
      sleep(baseDelay * 2 ** (attempt - 1));
    }
  }
  try { rmSync(tmp, { force: true }); } catch { /* tmp órfão é inofensivo */ }
  return {
    ok: false, attempts: retries,
    error: String(lastErr), code: lastErr?.code,
  };
}
