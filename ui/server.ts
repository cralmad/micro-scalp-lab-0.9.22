/**
 * UI local do scanner multi-token (Discovery + Executor, 3 slots).
 * Observa state.json e controla a execução: paper | live-dry | live.
 * PRIVATE_KEY só no .env server-side; live real exige confirmação "LIVE".
 * Bind 127.0.0.1 por padrão; bind externo exige UI_TOKEN (ui/security.ts).
 * Uso: npm run ui → http://127.0.0.1:8787
 */
import { config as loadEnv } from "dotenv";
import express from "express";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { writeFileAtomicSync } from "../src/fs-atomic.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { authorizeUiRequest, SECURITY_HEADERS, validateBind } from "./security.js";
import { createMuseApi } from "./muse-api.js";
import {
  parseManualCommandQueue, validateManualParams, validateManualRebuySol,
  type ManualCommand,
} from "../src/manual/manual-core.js";
import {
  clearAutoHistoryOffline, clearManualHistoryOffline,
} from "../src/manual/history.js";

loadEnv();
const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const PORT = Number(process.env.UI_PORT || 8787);
const HOST = process.env.UI_HOST || "127.0.0.1";
const UI_TOKEN = process.env.UI_TOKEN || "";
const MUSE_API_TOKEN = process.env.MUSE_API_TOKEN || "";
/** SCANNER_DATA_DIR só p/ teste isolado; produção = data-scanner-shadow/. */
const DATA_DIR = process.env.SCANNER_DATA_DIR || join(root, "data-scanner-shadow");
/** Dossiês/estado do trade manual; MANUAL_DATA_DIR só p/ teste isolado. */
const MANUAL_DATA_DIR = process.env.MANUAL_DATA_DIR || join(root, "data-manual");

const bindCheck = validateBind(HOST, UI_TOKEN);
if (!bindCheck.ok) { console.error(`[ui] ${bindCheck.error}`); process.exit(1); }

let child: ChildProcess | null = null;
let childMode: string | null = null;
/** Manual e automático NÃO rodam ao mesmo tempo (mesma carteira/lock). */
let childKind: "auto" | "manual" | null = null;

function lockAlivePid(): number | null {
  const lockPath = join(DATA_DIR, "scanner.lock");
  if (!existsSync(lockPath)) return null;
  const pid = Number(readFileSync(lockPath, "utf8"));
  if (!(pid > 0)) return null;
  try { process.kill(pid, 0); return pid; } catch { return null; }
}

function spawnExecutor(args: string[], env: NodeJS.ProcessEnv, kind: "auto" | "manual", mode: string) {
  const lockPath = join(DATA_DIR, "scanner.lock");
  mkdirSync(DATA_DIR, { recursive: true });
  // Node direto (sem npx): SIGINT/stop precisa chegar ao executor.
  child = spawn(process.execPath,
    [join(root, "node_modules", "tsx", "dist", "cli.mjs"), ...args],
    { cwd: root, env, stdio: "inherit" });
  childMode = mode;
  childKind = kind;
  child.on("error", (err) => { console.error("[ui] spawn falhou", err); child = null; childMode = null; childKind = null; });
  child.on("exit", () => {
    child = null; childMode = null; childKind = null;
    try {
      const pid = Number(readFileSync(lockPath, "utf8"));
      let alive = false;
      try { process.kill(pid, 0); alive = pid > 0; } catch { alive = false; }
      if (!alive) writeFileSync(lockPath, "0");
    } catch {}
  });
}

const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
  next();
});
app.use((req, res, next) => {
  // /api/muse/* autentica com MUSE_API_TOKEN próprio (middleware abaixo),
  // nunca com UI_TOKEN: token Muse não pode iniciar live.
  if (req.path.startsWith("/api/muse/")) return next();
  const auth = authorizeUiRequest(
    { method: req.method, path: req.path, headers: req.headers },
    { bindHost: HOST, uiToken: UI_TOKEN }
  );
  if (!auth.ok) { res.status(auth.status).json({ ok: false, error: auth.error }); return; }
  next();
});
app.use(express.json({ limit: "16kb" }));
// API Muse tem token próprio e escopo de freio (ui/muse-api.ts): monta
// antes da auth da UI p/ o token Muse nunca valer como UI_TOKEN (start live).
const museApi = createMuseApi({
  dataDir: DATA_DIR,
  manualDataDir: MANUAL_DATA_DIR,
  token: MUSE_API_TOKEN,
  processInfo: () => ({ running: !!child, mode: childMode, kind: childKind }),
});
app.use(museApi.middleware);
app.use(express.static(join(__dirname, "public")));

app.get("/api/scanner/state", (_req, res) => {
  const readJson = (path: string): unknown => {
    if (!existsSync(path)) return null;
    try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
  };
  res.json({
    ok: true,
    state: readJson(join(DATA_DIR, "state.json")),
    manual: readJson(join(MANUAL_DATA_DIR, "state.json")),
    process: { running: !!child, mode: childMode, kind: childKind },
  });
});

app.post("/api/scanner/start", (req, res) => {
  if (child) {
    res.status(409).json({ ok: false, error: childKind === "manual"
      ? "processo MANUAL rodando — pare o manual antes do automático (não rodam juntos)"
      : "scanner já rodando" });
    return;
  }
  const mode = String(req.body?.mode || "paper");
  const minutes = Number(req.body?.minutes);
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 240) {
    res.status(400).json({ ok: false, error: "informe o tempo da rodada em minutos (1 a 240)" }); return;
  }
  const durationMs = Math.round(minutes * 60_000);
  const baseLotSol = Number(req.body?.baseLotSol);
  if (!Number.isFinite(baseLotSol) || baseLotSol < 0.01 || baseLotSol > 5) {
    res.status(400).json({ ok: false, error: "informe o lote base em SOL (0,01 a 5)" }); return;
  }
  const profitTargetSol = req.body?.profitTargetSol === "" || req.body?.profitTargetSol == null ? 0 : Number(req.body.profitTargetSol);
  if (!Number.isFinite(profitTargetSol) || profitTargetSol < 0 || profitTargetSol > 100) {
    res.status(400).json({ ok: false, error: "alvo de lucro inválido (SOL)" }); return;
  }
  const endPolicy = String(req.body?.endPolicy || "");
  if (!["sell-all", "hold", "continue"].includes(endPolicy)) {
    res.status(400).json({ ok: false, error: "escolha o que fazer ao fim do tempo" }); return;
  }
  if (!["paper", "live-dry", "live"].includes(mode)) {
    res.status(400).json({ ok: false, error: "mode inválido" }); return;
  }
  if (mode === "live") {
    if (req.body?.confirm !== "LIVE") {
      res.status(400).json({ ok: false, error: "confirme digitando LIVE" }); return;
    }
    if (!process.env.PRIVATE_KEY && !process.env.SOLANA_PRIVATE_KEY) {
      res.status(400).json({ ok: false, error: "PRIVATE_KEY ausente no .env" }); return;
    }
  }
  const env = { ...process.env };
  const args = ["src/scanner-shadow.ts", "--duration-ms", String(durationMs), "--watchlist", "12", "--end-policy", endPolicy, "--base-lot-sol", String(baseLotSol), "--profit-target-sol", String(profitTargetSol)];
  if (process.env.SCANNER_DATA_DIR) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    args.push("--journal", join(DATA_DIR, `shadow-${stamp}.jsonl`));
  }
  if (mode === "paper") args.push("--paper");
  else {
    args.push("--live");
    env.MODE = "live";
    env.SCANNER_LIVE_CONFIRM = "1";
    env.LIVE_DRY_RUN = mode === "live-dry" ? "true" : "false";
  }
  const alivePid = lockAlivePid();
  if (alivePid) { res.status(409).json({ ok: false, error: `executor já rodando (pid ${alivePid})` }); return; }
  spawnExecutor(args, env, "auto", mode);
  res.json({ ok: true, mode, durationMs, endPolicy });
});

app.post("/api/scanner/stop", (req, res) => {
  if (!child) { res.json({ ok: true, stopped: false }); return; }
  const closePositions = req.body?.closePositions === true;
  const dir = DATA_DIR;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "stop-request.json"), JSON.stringify({ closePositions }));
  res.json({ ok: true, stopped: true, closePositions });
});

// ------------------------------------------------------------- manual
// Mesma proteção da UI (auth/CSRF/Host no middleware acima). Comandos vão
// por fila de arquivo idempotente (data-manual/commands.json), padrão
// muse-control/stop-request; ack/resultado aparece no state manual.
app.post("/api/manual/start", (req, res) => {
  if (child) {
    res.status(409).json({ ok: false, error: childKind === "auto"
      ? "processo AUTOMÁTICO rodando — pare o automático antes do manual (não rodam juntos)"
      : "processo manual já rodando" });
    return;
  }
  const mode = String(req.body?.mode || "paper");
  if (!["paper", "live-dry", "live"].includes(mode)) {
    res.status(400).json({ ok: false, error: "mode inválido" }); return;
  }
  if (mode === "live") {
    if (req.body?.confirm !== "LIVE") {
      res.status(400).json({ ok: false, error: "confirme digitando LIVE" }); return;
    }
    if (!process.env.PRIVATE_KEY && !process.env.SOLANA_PRIVATE_KEY) {
      res.status(400).json({ ok: false, error: "PRIVATE_KEY ausente no .env" }); return;
    }
  }
  const alivePid = lockAlivePid();
  if (alivePid) { res.status(409).json({ ok: false, error: `executor já rodando (pid ${alivePid})` }); return; }
  mkdirSync(MANUAL_DATA_DIR, { recursive: true });
  const env = { ...process.env, MANUAL_DATA_DIR, SCANNER_DATA_DIR: DATA_DIR };
  spawnExecutor(["src/manual-trade.ts", "--mode", mode], env, "manual", mode);
  res.json({ ok: true, mode, kind: "manual" });
});

app.post("/api/manual/stop", (_req, res) => {
  if (!child || childKind !== "manual") { res.json({ ok: true, stopped: false }); return; }
  mkdirSync(MANUAL_DATA_DIR, { recursive: true });
  // Parar manual = para de monitorar, NÃO vende (dossiê retomável).
  writeFileSync(join(MANUAL_DATA_DIR, "stop-request.json"),
    JSON.stringify({ at: new Date().toISOString() }));
  res.json({ ok: true, stopped: true, note: "monitoramento parado sem vender; dossiê aberto e retomável" });
});

app.post("/api/manual/command", (req, res) => {
  if (!child || childKind !== "manual") {
    res.status(409).json({ ok: false, error: "processo manual não está rodando — inicie Paper/Live-dry/LIVE na aba Manual" });
    return;
  }
  const name = String(req.body?.command || "");
  if (!["add_opportunity", "buy_now", "sell_now", "rebuy_manual", "confirm_risk", "cancel_slot", "clear_history"].includes(name)) {
    res.status(400).json({ ok: false, error: "command inválido" }); return;
  }
  const id = String(req.body?.id || "").slice(0, 80);
  if (!id) { res.status(400).json({ ok: false, error: "id de idempotência obrigatório" }); return; }
  const cmd: Omit<ManualCommand, "seq" | "issuedAtMs"> = {
    id, command: name as ManualCommand["command"],
  };
  if (name === "add_opportunity") {
    const v = validateManualParams(req.body?.params);
    if (!v.ok) { res.status(400).json({ ok: false, error: v.error }); return; }
    cmd.params = v.params;
  } else if (name === "clear_history") {
    // sem slotId: limpa o histórico manual inteiro (arquivando)
  } else {
    const slotId = String(req.body?.slotId || "");
    if (!slotId) { res.status(400).json({ ok: false, error: "slotId obrigatório" }); return; }
    cmd.slotId = slotId;
    if (name === "rebuy_manual") {
      const v = validateManualRebuySol(req.body?.rebuySol);
      if (!v.ok) { res.status(400).json({ ok: false, error: v.error }); return; }
      cmd.rebuySol = v.sol;
    }
  }
  mkdirSync(MANUAL_DATA_DIR, { recursive: true });
  const queuePath = join(MANUAL_DATA_DIR, "commands.json");
  const queue = existsSync(queuePath)
    ? parseManualCommandQueue(readFileSync(queuePath, "utf8"))
    : { seq: 0, commands: [] as ManualCommand[] };
  const existing = queue.commands.find((c) => c.id === id);
  if (existing) {
    res.json({ ok: true, seq: existing.seq, duplicated: true });
    return;
  }
  const full: ManualCommand = { ...cmd, seq: queue.seq + 1, issuedAtMs: Date.now() };
  queue.seq = full.seq;
  queue.commands = [...queue.commands.slice(-100), full];
  // rename atômico com retry EPERM: executor nunca lê fila parcial.
  const wr = writeFileAtomicSync(queuePath, JSON.stringify(queue), { retries: 10, baseDelayMs: 50 });
  if (!wr.ok) {
    res.status(500).json({ ok: false, error: `falha ao enfileirar comando: ${wr.error}` });
    return;
  }
  res.json({ ok: true, seq: full.seq, command: name });
});

// Limpar histórico = arquivar (nunca deletar). Manual: rodando vai por
// comando ao executor (ele detém transações em memória); parado, a UI
// arquiva direto preservando slots persistidos/forwards. Automático:
// só parado (journal da rodada aberta não se arquiva no meio).
app.post("/api/manual/clear-history", (req, res) => {
  if (child && childKind === "manual") {
    const id = String(req.body?.id || "").slice(0, 80) || `clear-${Date.now()}`;
    mkdirSync(MANUAL_DATA_DIR, { recursive: true });
    const queuePath = join(MANUAL_DATA_DIR, "commands.json");
    const queue = existsSync(queuePath)
      ? parseManualCommandQueue(readFileSync(queuePath, "utf8"))
      : { seq: 0, commands: [] as ManualCommand[] };
    const full: ManualCommand = {
      id, command: "clear_history", seq: queue.seq + 1, issuedAtMs: Date.now(),
    };
    queue.seq = full.seq;
    queue.commands = [...queue.commands.slice(-100), full];
    const wr = writeFileAtomicSync(queuePath, JSON.stringify(queue), { retries: 10, baseDelayMs: 50 });
    if (!wr.ok) {
      res.status(500).json({ ok: false, error: `falha ao enfileirar limpeza: ${wr.error}` });
      return;
    }
    res.json({ ok: true, queued: true, seq: full.seq,
      note: "limpeza enfileirada; resultado no ack do state manual" });
    return;
  }
  try {
    const r = clearManualHistoryOffline(MANUAL_DATA_DIR);
    res.json({ ok: true, archived: r.archived, preserved: r.preserved,
      transactionsCleared: r.transactionsCleared, archiveDir: r.archiveDir });
  } catch (err) {
    res.status(500).json({ ok: false, error: `falha ao limpar histórico manual: ${String(err)}` });
  }
});

app.post("/api/scanner/clear-history", (_req, res) => {
  if (child && childKind === "auto") {
    res.status(409).json({ ok: false,
      error: "rodada automática em execução — pare a rodada antes de limpar o histórico" });
    return;
  }
  try {
    const r = clearAutoHistoryOffline(DATA_DIR);
    res.json({ ok: true, archived: r.archived, archiveDir: r.archiveDir });
  } catch (err) {
    res.status(500).json({ ok: false, error: `falha ao limpar histórico automático: ${String(err)}` });
  }
});

app.listen(PORT, HOST, () =>
  console.log(`[ui] http://${HOST}:${PORT} apiMuse=${museApi.enabled ? "on" : "off (MUSE_API_TOKEN ausente/fraco)"}`));
