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
import { existsSync, readFileSync } from "node:fs";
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
  const durationMs = Math.min(3_600_000, Math.max(60_000, Number(req.body?.durationMs) || 1_800_000));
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
  const args = ["src/scanner-shadow.ts", "--duration-ms", String(durationMs), "--watchlist", "12"];
  if (mode === "paper") args.push("--paper");
  else {
    args.push("--live");
    env.MODE = "live";
    env.SCANNER_LIVE_CONFIRM = "1";
    env.LIVE_DRY_RUN = mode === "live-dry" ? "true" : "false";
  }
  child = spawn("npx", ["tsx", ...args], { cwd: root, env, stdio: "inherit" });
  childMode = mode;
  child.on("exit", () => { child = null; childMode = null; });
  res.json({ ok: true, mode, durationMs });
});

app.post("/api/scanner/stop", (_req, res) => {
  if (!child) { res.json({ ok: true, stopped: false }); return; }
  child.kill("SIGINT");
  res.json({ ok: true, stopped: true });
});

app.listen(PORT, HOST, () => console.log(`[ui] http://${HOST}:${PORT}`));
