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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { authorizeUiRequest, SECURITY_HEADERS, validateBind } from "./security.js";

loadEnv();
const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const PORT = Number(process.env.UI_PORT || 8787);
const HOST = process.env.UI_HOST || "127.0.0.1";
const UI_TOKEN = process.env.UI_TOKEN || "";

const bindCheck = validateBind(HOST, UI_TOKEN);
if (!bindCheck.ok) { console.error(`[ui] ${bindCheck.error}`); process.exit(1); }

const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
  next();
});
app.use((req, res, next) => {
  const auth = authorizeUiRequest(
    { method: req.method, path: req.path, headers: req.headers },
    { bindHost: HOST, uiToken: UI_TOKEN }
  );
  if (!auth.ok) { res.status(auth.status).json({ ok: false, error: auth.error }); return; }
  next();
});
app.use(express.json({ limit: "16kb" }));
app.use(express.static(join(__dirname, "public")));

let child: ChildProcess | null = null;
let childMode: string | null = null;

app.get("/api/scanner/state", (_req, res) => {
  const path = join(root, "data-scanner-shadow", "state.json");
  let state: unknown = null;
  if (existsSync(path)) {
    try { state = JSON.parse(readFileSync(path, "utf8")); } catch { state = null; }
  }
  res.json({ ok: true, state, process: { running: !!child, mode: childMode } });
});

app.post("/api/scanner/start", (req, res) => {
  if (child) { res.status(409).json({ ok: false, error: "scanner já rodando" }); return; }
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
  if (mode === "paper") args.push("--paper");
  else {
    args.push("--live");
    env.MODE = "live";
    env.SCANNER_LIVE_CONFIRM = "1";
    env.LIVE_DRY_RUN = mode === "live-dry" ? "true" : "false";
  }
  const lockPath = join(root, "data-scanner-shadow", "scanner.lock");
  mkdirSync(join(root, "data-scanner-shadow"), { recursive: true });
  if (existsSync(lockPath)) {
    const pid = Number(readFileSync(lockPath, "utf8"));
    let alive = false;
    try { process.kill(pid, 0); alive = pid > 0; } catch { alive = false; }
    if (alive) { res.status(409).json({ ok: false, error: `scanner já rodando (pid ${pid})` }); return; }
  }
  // Node direto (sem npx): o SIGINT do Parar precisa chegar ao scanner
  // p/ ele fechar os slots e vender posições live antes de sair.
  child = spawn(process.execPath,
    [join(root, "node_modules", "tsx", "dist", "cli.mjs"), ...args],
    { cwd: root, env, stdio: "inherit" });
  childMode = mode;
  child.on("error", (err) => { console.error("[ui] spawn falhou", err); child = null; childMode = null; });
  child.on("exit", () => {
    child = null; childMode = null;
    // Só limpa lock órfão: se outro executor assumiu (pid vivo), não toca.
    try {
      const pid = Number(readFileSync(lockPath, "utf8"));
      let alive = false;
      try { process.kill(pid, 0); alive = pid > 0; } catch { alive = false; }
      if (!alive) writeFileSync(lockPath, "0");
    } catch {}
  });
  res.json({ ok: true, mode, durationMs, endPolicy });
});

app.post("/api/scanner/stop", (req, res) => {
  if (!child) { res.json({ ok: true, stopped: false }); return; }
  const closePositions = req.body?.closePositions === true;
  const dir = join(root, "data-scanner-shadow");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "stop-request.json"), JSON.stringify({ closePositions }));
  res.json({ ok: true, stopped: true, closePositions });
});

app.listen(PORT, HOST, () => console.log(`[ui] http://${HOST}:${PORT}`));
