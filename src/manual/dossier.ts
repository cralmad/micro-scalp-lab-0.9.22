/**
 * Dossiê por oportunidade manual: data-manual/<id>/
 *   dossier.json    resumo vivo (parâmetros, pool+candidatos, risco/audit,
 *                   contrafactual do Discovery automático, posição, resultado)
 *   events.jsonl    append-only: decisões com a conta completa, fills,
 *                   trades externos, comandos, erros/retries
 *   snapshots.jsonl série temporal (preço, liquidez, features, PnL líquido,
 *                   distâncias p/ TP/SL/recompra) + forward pós-saída
 *
 * Schema documentado em docs/MANUAL-TRADE.md. Exportação p/ IA:
 * `npm run manual:export` (scripts/manual-export.mjs).
 */
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
} from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "../fs-atomic.js";
import { MANUAL_SCHEMA_VERSION } from "./manual-core.js";

export type DossierStatus =
  | "aguardando_confirmacao_risco"
  | "aguardando_recuo_primeira_compra"
  | "em_posicao"
  | "vendendo"
  | "comprando"
  | "pausado_processo_parado"
  | "fechado"
  | "cancelado"
  | "erro";

export interface DossierSummary {
  schemaVersion: number;
  id: string;
  mint: string;
  symbol: string | null;
  mode: "paper" | "live-dry" | "live";
  status: DossierStatus;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  params: Record<string, unknown>;
  pool: Record<string, unknown> | null;
  poolCandidates: unknown[];
  token: Record<string, unknown> | null;
  risk: Record<string, unknown> | null;
  /** O que o Discovery automático (fluxo-only) faria neste mint agora. */
  discoveryCounterfactual: Record<string, unknown> | null;
  position: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  forward: Record<string, unknown> | null;
  watchWallet: string | null;
  externalTradesDetectable: boolean;
  [key: string]: unknown;
}

export function dossierId(nowMs: number, mint: string): string {
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-");
  return `${stamp}-${mint.slice(0, 8)}`;
}

export class Dossier {
  readonly dir: string;
  summary: DossierSummary;
  private eventSeq = 0;
  private snapshotSeq = 0;
  private readonly monoStart = performance.now();

  constructor(private dataDir: string, summary: DossierSummary) {
    this.summary = summary;
    this.dir = join(dataDir, summary.id);
    mkdirSync(this.dir, { recursive: true });
    // Retomada: continua seq de onde o processo anterior parou.
    this.eventSeq = countLines(join(this.dir, "events.jsonl"));
    this.snapshotSeq = countLines(join(this.dir, "snapshots.jsonl"));
    this.flush();
  }

  static create(
    dataDir: string,
    init: {
      id: string; mint: string; symbol: string | null;
      mode: DossierSummary["mode"]; status: DossierStatus;
      params: Record<string, unknown>; pool: Record<string, unknown> | null;
      poolCandidates: unknown[]; token: Record<string, unknown> | null;
      risk: Record<string, unknown> | null;
      discoveryCounterfactual: Record<string, unknown> | null;
      position: Record<string, unknown> | null;
      result: Record<string, unknown> | null;
      forward: Record<string, unknown> | null;
      watchWallet: string | null; externalTradesDetectable: boolean;
    }
  ): Dossier {
    const now = new Date().toISOString();
    return new Dossier(dataDir, {
      ...init,
      schemaVersion: MANUAL_SCHEMA_VERSION,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
    });
  }

  static load(dataDir: string, id: string): Dossier | null {
    const path = join(dataDir, id, "dossier.json");
    if (!existsSync(path)) return null;
    try {
      const summary = JSON.parse(readFileSync(path, "utf8")) as DossierSummary;
      return new Dossier(dataDir, summary);
    } catch {
      return null;
    }
  }

  private stamp() {
    return {
      ts: new Date().toISOString(),
      tsMs: Date.now(),
      monoMs: Math.round(performance.now() - this.monoStart),
    };
  }

  event(type: string, data: Record<string, unknown> = {}): void {
    const row = {
      schemaVersion: MANUAL_SCHEMA_VERSION,
      seq: ++this.eventSeq,
      ...this.stamp(),
      dossierId: this.summary.id,
      mint: this.summary.mint,
      type,
      ...data,
    };
    appendFileSync(join(this.dir, "events.jsonl"), JSON.stringify(row) + "\n");
  }

  snapshot(data: Record<string, unknown>): void {
    const row = {
      schemaVersion: MANUAL_SCHEMA_VERSION,
      seq: ++this.snapshotSeq,
      ...this.stamp(),
      dossierId: this.summary.id,
      mint: this.summary.mint,
      ...data,
    };
    appendFileSync(join(this.dir, "snapshots.jsonl"), JSON.stringify(row) + "\n");
  }

  update(patch: Partial<DossierSummary>): void {
    Object.assign(this.summary, patch);
    this.flush();
  }

  flush(): void {
    this.summary.updatedAt = new Date().toISOString();
    // EPERM transitório no Windows não derruba o poll: retry + degradação
    // registrada no próprio resumo (próximo flush tenta de novo).
    const r = writeFileAtomicSync(
      join(this.dir, "dossier.json"), JSON.stringify(this.summary, null, 2),
      { retries: 8, baseDelayMs: 50 });
    if (!r.ok)
      console.error(`[manual] dossier.json degradado (${this.summary.id}): ${r.error}`);
  }
}

function countLines(path: string): number {
  try {
    if (!existsSync(path)) return 0;
    const raw = readFileSync(path, "utf8");
    return raw ? raw.split("\n").filter(Boolean).length : 0;
  } catch {
    return 0;
  }
}

/** Todos os dossiês em data-manual/ (resumos), mais recentes primeiro. */
export function listDossiers(dataDir: string): DossierSummary[] {
  if (!existsSync(dataDir)) return [];
  const out: DossierSummary[] = [];
  for (const name of readdirSync(dataDir)) {
    const path = join(dataDir, name, "dossier.json");
    if (!existsSync(path)) continue;
    try {
      out.push(JSON.parse(readFileSync(path, "utf8")) as DossierSummary);
    } catch { /* dossiê corrompido não derruba a listagem */ }
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
