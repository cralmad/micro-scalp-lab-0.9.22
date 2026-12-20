/**
 * API Muse: leitura em tempo real da feature + comandos de freio.
 *
 * Rotas (todas exigem MUSE_API_TOKEN, mesmo em loopback):
 *   GET  /api/muse/health            processo + frescor do state.json
 *   GET  /api/muse/state             state.json completo (slots/watchlist/PnL)
 *   GET  /api/muse/events?sinceSeq=N eventos do journal desde o seq N
 *   GET  /api/muse/journal?tail=N    últimas N linhas do journal da rodada
 *   GET  /api/muse/stream            SSE: state + eventos novos (~0,5s)
 *   POST /api/muse/command           pause/resume/veto/unveto/stop (ver
 *                                    src/scanner/muse-control.ts);
 *                                    pause/resume valem p/ o processo que
 *                                    estiver rodando (auto ou manual)
 *   GET  /api/muse/manual/state      state.json manual + frescor/processo
 *   GET  /api/muse/manual/dossiers   lista de dossiês (resumo, sem snapshots)
 *   GET  /api/muse/manual/dossier?id=&tail=&snapTail=
 *                                    dossier.json + cauda events/snapshots
 *
 * Token próprio, separado do UI_TOKEN: quem tem o token Muse lê tudo e
 * freia a rodada, mas NÃO inicia live, NÃO compra/vende e NÃO muda config
 * (isso continua exigindo a UI + confirmação "LIVE" do dono).
 * Sem MUSE_API_TOKEN forte (>=24 chars) a API responde 503: desligada.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { writeFileAtomicSync } from "../src/fs-atomic.js";
import { basename, join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import {
  MUSE_CONTROL_FILE,
  parseMuseControlQueue,
  validateMuseCommand,
} from "../src/scanner/muse-control.js";
import {
  parseManualCommandQueue,
  type ManualCommand,
} from "../src/manual/manual-core.js";

export interface MuseApiOptions {
  dataDir: string;
  /** Dossiês/estado do trade manual (data-manual/). */
  manualDataDir: string;
  token: string;
  processInfo: () => { running: boolean; mode: string | null; kind?: "auto" | "manual" | null };
}

const MIN_TOKEN_LEN = 24;
const MAX_SSE_CLIENTS = 5;

function timingSafeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) {
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

interface ScannerState {
  updatedAt?: string;
  running?: boolean;
  journalPath?: string;
  events?: Record<string, unknown>[];
  [k: string]: unknown;
}

export function createMuseApi(opts: MuseApiOptions) {
  const statePath = join(opts.dataDir, "state.json");
  const controlPath = join(opts.dataDir, MUSE_CONTROL_FILE);
  const enabled = opts.token.trim().length >= MIN_TOKEN_LEN;
  let sseClients = 0;
  // Freio anti força-bruta de token: falhas por IP numa janela de 1min.
  const authFailures = new Map<string, { count: number; windowStartMs: number }>();

  function readState(): ScannerState | null {
    if (!existsSync(statePath)) return null;
    try {
      return JSON.parse(readFileSync(statePath, "utf8")) as ScannerState;
    } catch {
      return null;
    }
  }

  function stateAgeMs(state: ScannerState | null): number | null {
    const t = state?.updatedAt ? Date.parse(state.updatedAt) : NaN;
    return Number.isFinite(t) ? Date.now() - t : null;
  }

  function readManualState(): (Record<string, unknown> & { updatedAt?: string; running?: boolean }) | null {
    const path = join(opts.manualDataDir, "state.json");
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
  }

  function manualStateAgeMs(state: { updatedAt?: string } | null): number | null {
    const t = state?.updatedAt ? Date.parse(state.updatedAt) : NaN;
    return Number.isFinite(t) ? Date.now() - t : null;
  }

  /** Manual vivo = processo manual da UI ou state fresco dizendo running. */
  function manualRunning(state: { updatedAt?: string; running?: boolean } | null): boolean {
    const proc = opts.processInfo();
    if (proc.running && proc.kind === "manual") return true;
    const age = manualStateAgeMs(state);
    return !!state?.running && age != null && age < 15_000;
  }

  function dossierDirs(): string[] {
    if (!existsSync(opts.manualDataDir)) return [];
    return readdirSync(opts.manualDataDir).filter((name) => {
      try {
        return statSync(join(opts.manualDataDir, name)).isDirectory() &&
          existsSync(join(opts.manualDataDir, name, "dossier.json"));
      } catch { return false; }
    });
  }

  function readJsonlTail(path: string, tail: number): unknown[] {
    if (!existsSync(path)) return [];
    const lines = readFileSync(path, "utf8").trimEnd().split("\n").filter(Boolean);
    const rows: unknown[] = [];
    for (const line of lines.slice(-tail)) {
      try { rows.push(JSON.parse(line)); } catch { /* linha parcial */ }
    }
    return rows;
  }

  /** Rodada viva = state fresco dizendo running (vale p/ UI e terminal). */
  function scannerRunning(state: ScannerState | null): boolean {
    const age = stateAgeMs(state);
    return !!state?.running && age != null && age < 15_000;
  }

  function auth(req: Request, res: Response, next: NextFunction): void {
    if (!enabled) {
      res.status(503).json({
        ok: false,
        error: `API Muse desligada: defina MUSE_API_TOKEN forte (>=${MIN_TOKEN_LEN} chars) no .env e reinicie a UI`,
      });
      return;
    }
    const ip = req.ip || req.socket.remoteAddress || "?";
    const now = Date.now();
    const rec = authFailures.get(ip);
    if (rec && now - rec.windowStartMs < 60_000 && rec.count >= 20) {
      res.status(429).json({ ok: false, error: "muitas tentativas de token; aguarde 1min" });
      return;
    }
    const authHeader = String(req.headers.authorization ?? "");
    const bearer = authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const provided = bearer || String(req.headers["x-muse-token"] ?? "");
    if (!provided || !timingSafeStringEqual(provided, opts.token.trim())) {
      const r = rec && now - rec.windowStartMs < 60_000
        ? rec
        : { count: 0, windowStartMs: now };
      r.count++;
      if (authFailures.size > 1000) authFailures.clear();
      authFailures.set(ip, r);
      res.status(401).json({ ok: false, error: "MUSE_API_TOKEN inválido/ausente (Authorization: Bearer ou X-Muse-Token)" });
      return;
    }
    next();
  }

  /** Middleware p/ montar antes da auth da UI: só trata /api/muse/*. */
  function middleware(req: Request, res: Response, next: NextFunction): void {
    if (!req.path.startsWith("/api/muse/")) return next();
    auth(req, res, () => route(req, res));
  }

  function route(req: Request, res: Response): void {
    const path = req.path.replace(/^\/api\/muse\//, "");
    if (req.method === "GET" && path === "health") {
      const state = readState();
      const manual = readManualState();
      const proc = opts.processInfo();
      res.json({
        ok: true,
        api: "muse",
        process: { running: proc.running, mode: proc.mode, kind: proc.kind ?? null },
        scannerRunning: scannerRunning(state),
        stateAgeMs: stateAgeMs(state),
        mode: state?.mode ?? null,
        muse: state?.muse ?? null,
        manualRunning: manualRunning(manual),
        manualStateAgeMs: manualStateAgeMs(manual),
        manualMode: manual?.mode ?? null,
        manualMuse: manual?.muse ?? null,
      });
      return;
    }
    if (req.method === "GET" && path === "manual/state") {
      const manual = readManualState();
      const proc = opts.processInfo();
      res.json({
        ok: true,
        state: manual,
        process: { running: proc.running, mode: proc.mode, kind: proc.kind ?? null },
        manualRunning: manualRunning(manual),
        manualStateAgeMs: manualStateAgeMs(manual),
      });
      return;
    }
    if (req.method === "GET" && path === "manual/dossiers") {
      const dossiers = dossierDirs().map((id) => {
        try {
          const d = JSON.parse(readFileSync(join(opts.manualDataDir, id, "dossier.json"), "utf8"));
          return {
            id: d.id ?? id, mint: d.mint ?? null, symbol: d.symbol ?? null,
            mode: d.mode ?? null, status: d.status ?? null,
            createdAt: d.createdAt ?? null, updatedAt: d.updatedAt ?? null,
            closedAt: d.closedAt ?? null, result: d.result ?? null,
          };
        } catch {
          return { id, mint: null, symbol: null, mode: null, status: "ilegivel",
            createdAt: null, updatedAt: null, closedAt: null, result: null };
        }
      }).sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
      res.json({ ok: true, dossiers });
      return;
    }
    if (req.method === "GET" && path === "manual/dossier") {
      const id = String(req.query.id ?? "");
      // Anti path-traversal: só id simples que exista como dossiê.
      if (!/^[\w][\w.-]*$/.test(id) || id.includes("..") || !dossierDirs().includes(id)) {
        res.status(404).json({ ok: false, error: "dossiê não encontrado" });
        return;
      }
      const tail = Math.min(500, Math.max(1, Number(req.query.tail ?? 100) || 100));
      const snapTail = Math.min(50, Math.max(0, Number(req.query.snapTail ?? 20) || 0));
      let dossier: unknown = null;
      try {
        dossier = JSON.parse(readFileSync(join(opts.manualDataDir, id, "dossier.json"), "utf8"));
      } catch {
        res.status(404).json({ ok: false, error: "dossiê ilegível" });
        return;
      }
      res.json({
        ok: true,
        dossier,
        events: readJsonlTail(join(opts.manualDataDir, id, "events.jsonl"), tail),
        snapshots: snapTail > 0
          ? readJsonlTail(join(opts.manualDataDir, id, "snapshots.jsonl"), snapTail)
          : [],
      });
      return;
    }
    if (req.method === "GET" && path === "state") {
      const state = readState();
      res.json({
        ok: true,
        state,
        process: opts.processInfo(),
        scannerRunning: scannerRunning(state),
        stateAgeMs: stateAgeMs(state),
      });
      return;
    }
    if (req.method === "GET" && path === "events") {
      const sinceSeq = Number(req.query.sinceSeq ?? 0);
      const limit = Math.min(600, Math.max(1, Number(req.query.limit ?? 300) || 300));
      const state = readState();
      const all = Array.isArray(state?.events) ? state.events : [];
      const events = all
        .filter((e) => Number(e.seq ?? 0) > (Number.isFinite(sinceSeq) ? sinceSeq : 0))
        .slice(-limit);
      const lastSeq = all.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), 0);
      res.json({ ok: true, events, lastSeq, scannerRunning: scannerRunning(state) });
      return;
    }
    if (req.method === "GET" && path === "journal") {
      const tail = Math.min(2000, Math.max(1, Number(req.query.tail ?? 200) || 200));
      const state = readState();
      // Só o journal da rodada atual, dentro do dataDir: state.json
      // adulterado não vira leitura arbitrária de arquivo.
      const name = state?.journalPath ? basename(state.journalPath) : "";
      if (!/^shadow-[\w.-]+\.jsonl$/.test(name)) {
        res.status(404).json({ ok: false, error: "journal da rodada não encontrado" });
        return;
      }
      const file = join(opts.dataDir, name);
      if (!existsSync(file)) {
        res.status(404).json({ ok: false, error: "journal da rodada não encontrado" });
        return;
      }
      const lines = readFileSync(file, "utf8").trimEnd().split("\n");
      const rows: unknown[] = [];
      for (const line of lines.slice(-tail)) {
        try { rows.push(JSON.parse(line)); } catch { /* linha parcial */ }
      }
      res.json({ ok: true, journal: name, rows });
      return;
    }
    if (req.method === "GET" && path === "stream") {
      stream(req, res);
      return;
    }
    if (req.method === "POST" && path === "command") {
      const validated = validateMuseCommand(req.body);
      if (!validated.ok) {
        res.status(400).json({ ok: false, error: validated.error });
        return;
      }
      const state = readState();
      const cmdName = validated.command.command;
      // pause/resume valem p/ o processo rodando: manual recebe o freio
      // equivalente pela fila de comandos dele (ack no state manual);
      // veto/stop_round seguem exclusivos do automático.
      const target = String((req.body as Record<string, unknown>)?.target ?? "");
      const manual = readManualState();
      const toManual = (cmdName === "pause_entries" || cmdName === "resume_entries") &&
        (target === "manual" || (target !== "auto" && manualRunning(manual) && !scannerRunning(state)));
      if (toManual) {
        if (!manualRunning(manual)) {
          res.status(409).json({ ok: false, error: "processo manual não está rodando; comando recusado" });
          return;
        }
        mkdirSync(opts.manualDataDir, { recursive: true });
        const queuePath = join(opts.manualDataDir, "commands.json");
        const queue = existsSync(queuePath)
          ? parseManualCommandQueue(readFileSync(queuePath, "utf8"))
          : { seq: 0, commands: [] as ManualCommand[] };
        const full: ManualCommand = {
          seq: queue.seq + 1,
          id: `muse-${cmdName}-${Date.now()}-${queue.seq + 1}`,
          command: cmdName === "pause_entries" ? "muse_pause_entries" : "muse_resume_entries",
          issuedAtMs: Date.now(),
          minutes: validated.command.minutes,
          reason: validated.command.reason,
        };
        queue.seq = full.seq;
        queue.commands = [...queue.commands.slice(-100), full];
        const wr = writeFileAtomicSync(queuePath, JSON.stringify(queue), { retries: 10, baseDelayMs: 50 });
        if (!wr.ok) {
          res.status(500).json({ ok: false, error: `falha ao enfileirar comando manual: ${wr.error}` });
          return;
        }
        res.json({
          ok: true, target: "manual",
          command: { seq: full.seq, id: full.id, command: cmdName, minutes: full.minutes, reason: full.reason },
          note: "manual aplica em <=1s; ack consultável em GET /api/muse/manual/state (commandAcks). Saídas e botões do dono seguem livres.",
        });
        return;
      }
      if (!scannerRunning(state)) {
        // Comando enfileirado sem rodada viva frearia a rodada seguinte
        // sem contexto: recusar é o comportamento seguro.
        res.status(409).json({ ok: false, error: manualRunning(manual)
          ? "processo MANUAL rodando: veto/stop_round são do automático; pause_entries/resume_entries freiam o manual"
          : "nenhum processo rodando; comando recusado" });
        return;
      }
      mkdirSync(opts.dataDir, { recursive: true });
      const queue = existsSync(controlPath)
        ? parseMuseControlQueue(readFileSync(controlPath, "utf8"))
        : { seq: 0, commands: [] };
      const command = {
        ...validated.command,
        seq: queue.seq + 1,
        issuedAtMs: Date.now(),
      };
      queue.seq = command.seq;
      queue.commands = [...queue.commands, command].slice(-100);
      const wr = writeFileAtomicSync(controlPath, JSON.stringify(queue), { retries: 10, baseDelayMs: 50 });
      if (!wr.ok) {
        res.status(500).json({ ok: false, error: `falha ao enfileirar comando: ${wr.error}` });
        return;
      }
      res.json({ ok: true, command, note: "scanner aplica em <=3s e registra muse_command no journal" });
      return;
    }
    res.status(404).json({ ok: false, error: "rota Muse desconhecida" });
  }

  /** SSE: empurra state quando muda + eventos novos por seq. */
  function stream(req: Request, res: Response): void {
    if (sseClients >= MAX_SSE_CLIENTS) {
      res.status(429).json({ ok: false, error: "stream: clientes demais" });
      return;
    }
    sseClients++;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    let lastSeq = Number(req.query.sinceSeq ?? 0) || 0;
    let lastStateJson = "";
    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const tick = () => {
      const state = readState();
      const events = Array.isArray(state?.events) ? state.events : [];
      for (const e of events) {
        const seq = Number(e.seq ?? 0);
        if (seq > lastSeq) {
          send("journal", e);
          lastSeq = seq;
        }
      }
      const snapshot = JSON.stringify({
        running: state?.running ?? false,
        mode: state?.mode ?? null,
        slots: state?.slots ?? [],
        summary: state?.summary ?? null,
        muse: state?.muse ?? null,
        scannerRunning: scannerRunning(state),
      });
      if (snapshot !== lastStateJson) {
        lastStateJson = snapshot;
        send("state", JSON.parse(snapshot));
      }
    };
    tick();
    const poll = setInterval(tick, 500);
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(poll);
      clearInterval(heartbeat);
      sseClients--;
    });
  }

  return { middleware, enabled };
}
