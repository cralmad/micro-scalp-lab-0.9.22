/**
 * Limpar histórico = ARQUIVAR, nunca deletar (ordem Adriano 2026-12-20).
 * Dossiês fechados/cancelados vão para <dataDir>/arquivo/<timestamp>/;
 * slot aberto (qualquer modo) e forward pendente são preservados.
 * Usado pelo runtime manual (processo rodando) e pela UI (parado).
 */
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync,
} from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "../fs-atomic.js";

export const archiveStamp = (now = new Date()): string =>
  now.toISOString().replace(/[:.]/g, "-");

export interface ArchiveResult {
  archiveDir: string;
  archived: string[];
  preserved: string[];
}

function dossierStatus(dir: string): string | null {
  try {
    const j = JSON.parse(readFileSync(join(dir, "dossier.json"), "utf8"));
    return typeof j.status === "string" ? j.status : null;
  } catch { return null; }
}

/**
 * Move dossiês fechados/cancelados de dataDir p/ arquivo/<stamp>/.
 * preserveIds: slots abertos + forwards pendentes (nunca arquiva).
 * Dossiê com status desconhecido/aberto fica onde está (preservado).
 */
export function archiveClosedDossiers(
  dataDir: string,
  preserveIds: ReadonlySet<string>,
  stamp: string = archiveStamp()
): ArchiveResult {
  const archiveDir = join(dataDir, "arquivo", stamp);
  const archived: string[] = [];
  const preserved: string[] = [];
  if (!existsSync(dataDir)) return { archiveDir, archived, preserved };
  for (const name of readdirSync(dataDir)) {
    if (name === "arquivo") continue;
    const full = join(dataDir, name);
    try { if (!statSync(full).isDirectory()) continue; } catch { continue; }
    if (!existsSync(join(full, "dossier.json"))) continue;
    const status = dossierStatus(full);
    if (preserveIds.has(name) || (status !== "fechado" && status !== "cancelado")) {
      preserved.push(name);
      continue;
    }
    mkdirSync(archiveDir, { recursive: true });
    renameSync(full, join(archiveDir, name));
    archived.push(name);
  }
  return { archiveDir, archived, preserved };
}

/**
 * Limpeza com o processo manual PARADO (UI): arquiva dossiês fechados
 * preservando slots persistidos (abertos, qualquer modo) e forwards,
 * e zera transações/eventos/resumo nos arquivos de estado — sem isso o
 * próximo boot recriaria o histórico velho a partir do persistido.
 */
export function clearManualHistoryOffline(dataDir: string): ArchiveResult & {
  transactionsCleared: number;
} {
  const persistPath = join(dataDir, "manual-state.json");
  const statePath = join(dataDir, "state.json");
  const readJson = (p: string): any => {
    try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
  };
  const persisted = existsSync(persistPath) ? readJson(persistPath) : null;
  const preserve = new Set<string>([
    ...((persisted?.slots ?? []).map((s: any) => s.id).filter(Boolean)),
    ...((persisted?.forwards ?? []).map((f: any) => f.dossierId).filter(Boolean)),
  ]);
  const stamp = archiveStamp();
  const result = archiveClosedDossiers(dataDir, preserve, stamp);
  let transactionsCleared = 0;
  if (persisted) {
    transactionsCleared = Array.isArray(persisted.transactions)
      ? persisted.transactions.length : 0;
    if (transactionsCleared) {
      mkdirSync(result.archiveDir, { recursive: true });
      writeFileAtomicSync(join(result.archiveDir, "transactions.json"),
        JSON.stringify(persisted.transactions, null, 2), { retries: 6, baseDelayMs: 25 });
    }
    persisted.transactions = [];
    writeFileAtomicSync(persistPath, JSON.stringify(persisted),
      { retries: 10, baseDelayMs: 50 });
  }
  const state = existsSync(statePath) ? readJson(statePath) : null;
  if (state) {
    state.transactions = [];
    state.events = [];
    if (state.summary) {
      state.summary.realizedPnlSol = 0;
      state.summary.byMode = {
        paper: { realizedPnlSol: 0, closed: 0 },
        "live-dry": { realizedPnlSol: 0, closed: 0 },
        live: { realizedPnlSol: 0, closed: 0 },
        legado_simulacao: { realizedPnlSol: 0, closed: 0 },
      };
    }
    writeFileAtomicSync(statePath, JSON.stringify(state),
      { retries: 6, baseDelayMs: 25 });
  }
  return { ...result, transactionsCleared };
}

/**
 * Histórico do automático (journals + state da última rodada) p/
 * <dataDir>/arquivo/<stamp>/. Só com a rodada parada — a UI recusa
 * com processo automático vivo (journal aberto). Lock preservado.
 */
export function clearAutoHistoryOffline(dataDir: string): ArchiveResult {
  const stamp = archiveStamp();
  const archiveDir = join(dataDir, "arquivo", stamp);
  const archived: string[] = [];
  if (!existsSync(dataDir)) return { archiveDir, archived, preserved: [] };
  for (const name of readdirSync(dataDir)) {
    if (name === "arquivo" || name === "scanner.lock") continue;
    if (!/\.jsonl$/.test(name) && name !== "state.json") continue;
    const full = join(dataDir, name);
    try { if (!statSync(full).isFile()) continue; } catch { continue; }
    mkdirSync(archiveDir, { recursive: true });
    renameSync(full, join(archiveDir, name));
    archived.push(name);
  }
  return { archiveDir, archived, preserved: [] };
}
