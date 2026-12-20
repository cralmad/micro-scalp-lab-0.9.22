/**
 * Contrato de controle Muse <-> feature (API em ui/muse-api.ts).
 *
 * A UI grava comandos validados em data-scanner-shadow/muse-control.json;
 * o scanner faz polling do arquivo (mesmo padrão do stop-request.json) e
 * aplica só comandos novos, não expirados, registrando no journal.
 *
 * Escopo deliberadamente estreito: o token da API Muse NÃO inicia rodada,
 * NÃO compra/vende token avulso e NÃO altera lote/configuração. Ele só
 * freia: pausar entradas novas (slots abertos seguem TP/SL), vetar um mint
 * por tempo limitado e parar a rodada (com escolha explícita fechar/hold).
 * Token vazado = no máximo parar de operar; nunca drenar a carteira.
 */

export const MUSE_CONTROL_FILE = "muse-control.json";
/** Comando não aplicado nesse prazo é descartado (não freia rodada futura). */
export const MUSE_COMMAND_TTL_MS = 120_000;
export const MUSE_MAX_PAUSE_MIN = 240;
export const MUSE_MAX_VETO_MIN = 240;

export type MuseCommandName =
  | "pause_entries"
  | "resume_entries"
  | "veto_mint"
  | "unveto_mint"
  | "stop_round";

export interface MuseCommand {
  seq: number;
  command: MuseCommandName;
  issuedAtMs: number;
  /** pause_entries: auto-resume opcional. veto_mint: duração do veto. */
  minutes?: number;
  mint?: string;
  /** stop_round: obrigatório e explícito (true vende tudo, false = hold). */
  closePositions?: boolean;
  reason?: string;
}

export interface MuseControlQueue {
  seq: number;
  commands: MuseCommand[];
}

const BASE58_MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function clampMinutes(v: unknown, fallback: number, max: number): number | null {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > max) return null;
  return n;
}

/**
 * Valida o corpo de POST /api/muse/command. Retorna o comando normalizado
 * (sem seq/issuedAtMs, que a UI carimba) ou o erro p/ responder 400.
 */
export function validateMuseCommand(
  body: unknown
): { ok: true; command: Omit<MuseCommand, "seq" | "issuedAtMs"> } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "corpo JSON obrigatório" };
  const b = body as Record<string, unknown>;
  const name = String(b.command ?? "");
  const reason = typeof b.reason === "string" ? b.reason.slice(0, 200) : undefined;

  switch (name) {
    case "pause_entries": {
      const minutes = clampMinutes(b.minutes, 0, MUSE_MAX_PAUSE_MIN);
      if (minutes === null)
        return { ok: false, error: `minutes inválido (1 a ${MUSE_MAX_PAUSE_MIN}, ou omita p/ pausar até resume)` };
      return { ok: true, command: { command: name, minutes: minutes || undefined, reason } };
    }
    case "resume_entries":
      return { ok: true, command: { command: name, reason } };
    case "veto_mint":
    case "unveto_mint": {
      const mint = String(b.mint ?? "").trim();
      if (!BASE58_MINT.test(mint)) return { ok: false, error: "mint inválido (base58, 32-44 chars)" };
      if (name === "unveto_mint") return { ok: true, command: { command: name, mint, reason } };
      const minutes = clampMinutes(b.minutes, 30, MUSE_MAX_VETO_MIN);
      if (minutes === null)
        return { ok: false, error: `minutes inválido (1 a ${MUSE_MAX_VETO_MIN})` };
      return { ok: true, command: { command: name, mint, minutes, reason } };
    }
    case "stop_round": {
      if (typeof b.closePositions !== "boolean")
        return { ok: false, error: "closePositions obrigatório e explícito (true=vende tudo, false=hold)" };
      return { ok: true, command: { command: name, closePositions: b.closePositions, reason } };
    }
    default:
      return {
        ok: false,
        error: "command inválido: pause_entries | resume_entries | veto_mint | unveto_mint | stop_round",
      };
  }
}

/** Parse defensivo da fila gravada pela UI (arquivo pode estar parcial/velho). */
export function parseMuseControlQueue(raw: string): MuseControlQueue {
  try {
    const j = JSON.parse(raw) as Partial<MuseControlQueue>;
    const commands = Array.isArray(j.commands)
      ? j.commands.filter(
          (c): c is MuseCommand =>
            !!c && typeof c === "object" &&
            Number.isFinite((c as MuseCommand).seq) &&
            typeof (c as MuseCommand).command === "string" &&
            Number.isFinite((c as MuseCommand).issuedAtMs)
        )
      : [];
    const seq = Number.isFinite(j.seq)
      ? Number(j.seq)
      : commands.reduce((m, c) => Math.max(m, c.seq), 0);
    return { seq, commands };
  } catch {
    return { seq: 0, commands: [] };
  }
}
