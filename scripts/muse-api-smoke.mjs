#!/usr/bin/env node
/**
 * Smoke da API Muse (ui/muse-api.ts): auth, leitura, comandos, SSE e a
 * garantia central — token Muse NÃO inicia rodada (isso é UI_TOKEN+LIVE).
 * Sobe a UI em porta de teste com SCANNER_DATA_DIR temporário e state falso.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = mkdtempSync(join(tmpdir(), "muse-api-smoke-"));
const manualDir = mkdtempSync(join(tmpdir(), "muse-api-manual-smoke-"));
const DOSSIER_ID = "2026-12-20T19-00-00-000Z-AAAAAAAA";
function writeManualState(running = true) {
  writeFileSync(join(manualDir, "state.json"), JSON.stringify({
    updatedAt: new Date().toISOString(), running, kind: "manual", mode: "live-dry",
    slots: [{ id: DOSSIER_ID, symbol: "TA", mint: "A".repeat(40), status: "em_posicao" }],
    muse: { entriesPaused: false, pauseReason: null },
    commandAcks: [], transactions: [], events: [],
  }));
}
writeManualState();
mkdirSync(join(manualDir, DOSSIER_ID), { recursive: true });
writeFileSync(join(manualDir, DOSSIER_ID, "dossier.json"), JSON.stringify({
  id: DOSSIER_ID, mint: "A".repeat(40), symbol: "TA", mode: "live-dry",
  status: "em_posicao", createdAt: "2026-12-20T19:00:00.000Z",
  updatedAt: new Date().toISOString(), closedAt: null, result: null,
}));
writeFileSync(join(manualDir, DOSSIER_ID, "events.jsonl"),
  '{"seq":1,"type":"oportunidade_criada"}\n{"seq":2,"type":"fill_compra"}\n');
writeFileSync(join(manualDir, DOSSIER_ID, "snapshots.jsonl"),
  '{"seq":1,"kind":"poll","priceUsd":1}\n');
const MUSE_TOKEN = "smoke-muse-token-0123456789abcdef";
const UI_TOKEN = "smoke-ui-token-0123456789abcdef";
let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? "ok" : "FAIL"} ${name}`);
  if (!cond) failures++;
};

function writeState(running = true, extraEvents = []) {
  writeFileSync(join(dataDir, "state.json"), JSON.stringify({
    updatedAt: new Date().toISOString(),
    running,
    mode: "live",
    journalPath: join(dataDir, "shadow-smoke.jsonl"),
    slots: [{ symbol: "TEST", mint: "11111111111111111111111111111111", pnlPct: 1.5 }],
    summary: { slotPnlMetaSol: 0.001 },
    muse: { paused: false, vetoes: [], lastCommandSeq: 0 },
    events: [
      { ts: new Date().toISOString(), seq: 1, event: "start" },
      { ts: new Date().toISOString(), seq: 2, event: "slot_occupied", symbol: "TEST" },
      ...extraEvents,
    ],
  }));
}
writeState();
writeFileSync(join(dataDir, "shadow-smoke.jsonl"),
  '{"seq":1,"event":"start"}\n{"seq":2,"event":"slot_occupied"}\n');

function startUi(port, env) {
  const child = spawn(process.execPath,
    [join(root, "node_modules", "tsx", "dist", "cli.mjs"), "ui/server.ts"],
    { cwd: root, env: { ...process.env, UI_HOST: "127.0.0.1", UI_PORT: String(port),
        SCANNER_DATA_DIR: dataDir, MANUAL_DATA_DIR: manualDir, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("UI não subiu")), 15_000);
    child.stdout.on("data", (d) => {
      if (String(d).includes("[ui]")) { clearTimeout(timer); resolve(child); }
    });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`UI saiu ${code}`)); });
  });
}

const req = async (port, path, { token, method = "GET", body, headers = {} } = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5_000),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const ui = await startUi(18787, { UI_TOKEN, MUSE_API_TOKEN: MUSE_TOKEN });
try {
  check("sem token = 401", (await req(18787, "/api/muse/health")).status === 401);
  check("token errado = 401", (await req(18787, "/api/muse/health", { token: "x".repeat(32) })).status === 401);
  check("UI_TOKEN não vale na API Muse", (await req(18787, "/api/muse/health", { token: UI_TOKEN })).status === 401);

  const health = await req(18787, "/api/muse/health", { token: MUSE_TOKEN });
  check("health ok + scannerRunning", health.status === 200 && health.body.scannerRunning === true);

  const state = await req(18787, "/api/muse/state", { token: MUSE_TOKEN });
  check("state traz slots", state.body.state?.slots?.[0]?.symbol === "TEST");

  const events = await req(18787, "/api/muse/events?sinceSeq=1", { token: MUSE_TOKEN });
  check("events sinceSeq filtra", events.body.events.length === 1 && events.body.lastSeq === 2);

  check("health traz kind/manualRunning", health.body.manualRunning === true && "kind" in health.body.process);
  check("manual/state sem token = 401", (await req(18787, "/api/muse/manual/state")).status === 401);
  const mState = await req(18787, "/api/muse/manual/state", { token: MUSE_TOKEN });
  check("manual/state traz slot + frescor", mState.body.state?.slots?.[0]?.symbol === "TA" && mState.body.manualRunning === true && mState.body.manualStateAgeMs < 15000);
  const dossiers = await req(18787, "/api/muse/manual/dossiers", { token: MUSE_TOKEN });
  check("manual/dossiers lista resumo", dossiers.body.dossiers?.length === 1 && dossiers.body.dossiers[0].id === DOSSIER_ID && dossiers.body.dossiers[0].status === "em_posicao");
  const dossier = await req(18787, `/api/muse/manual/dossier?id=${DOSSIER_ID}&tail=1`, { token: MUSE_TOKEN });
  check("manual/dossier detalhe+cauda", dossier.body.dossier?.id === DOSSIER_ID && dossier.body.events.length === 1 && dossier.body.events[0].type === "fill_compra" && dossier.body.snapshots.length === 1);
  const traversal = await req(18787, "/api/muse/manual/dossier?id=" + encodeURIComponent("../../etc"), { token: MUSE_TOKEN });
  check("manual/dossier traversal recusado", traversal.status === 404);
  const missing = await req(18787, "/api/muse/manual/dossier?id=nao-existe", { token: MUSE_TOKEN });
  check("manual/dossier inexistente = 404", missing.status === 404);
  const mPause = await req(18787, "/api/muse/command", { token: MUSE_TOKEN, method: "POST",
    body: { command: "pause_entries", target: "manual", minutes: 15, reason: "smoke manual" } });
  check("pause target manual enfileirado", mPause.status === 200 && mPause.body.target === "manual");
  const mQueue = JSON.parse(readFileSync(join(manualDir, "commands.json"), "utf8"));
  check("fila manual recebe muse_pause_entries", mQueue.commands.at(-1).command === "muse_pause_entries" && mQueue.commands.at(-1).minutes === 15);

  const journal = await req(18787, "/api/muse/journal?tail=1", { token: MUSE_TOKEN });
  check("journal tail", journal.body.rows.length === 1 && journal.body.rows[0].event === "slot_occupied");

  const bad = await req(18787, "/api/muse/command", { token: MUSE_TOKEN, method: "POST",
    body: { command: "buy", mint: "11111111111111111111111111111111" } });
  check("comando buy recusado (fora do escopo)", bad.status === 400);

  const stopSemEscolha = await req(18787, "/api/muse/command", { token: MUSE_TOKEN, method: "POST",
    body: { command: "stop_round" } });
  check("stop sem closePositions recusado", stopSemEscolha.status === 400);

  const pause = await req(18787, "/api/muse/command", { token: MUSE_TOKEN, method: "POST",
    body: { command: "pause_entries", minutes: 10, reason: "smoke" } });
  check("pause enfileirado seq=1", pause.status === 200 && pause.body.command.seq === 1);
  const queue = JSON.parse(readFileSync(join(dataDir, "muse-control.json"), "utf8"));
  check("fila gravada p/ scanner", queue.commands[0].command === "pause_entries");

  const veto = await req(18787, "/api/muse/command", { token: MUSE_TOKEN, method: "POST",
    body: { command: "veto_mint", mint: "11111111111111111111111111111111" } });
  check("veto enfileirado seq=2", veto.status === 200 && veto.body.command.seq === 2);

  // Garantia central: token Muse não inicia rodada live.
  const start = await req(18787, "/api/scanner/start", { token: MUSE_TOKEN, method: "POST",
    headers: { "x-csrf-token": "1" },
    body: { mode: "live", minutes: 10, baseLotSol: 0.05, endPolicy: "hold", confirm: "LIVE" } });
  check("token Muse NÃO inicia live (401)", start.status === 401);

  // SSE: evento novo no state chega no stream.
  const ctrl = new AbortController();
  const sse = await fetch("http://127.0.0.1:18787/api/muse/stream?sinceSeq=2", {
    headers: { authorization: `Bearer ${MUSE_TOKEN}` }, signal: ctrl.signal });
  check("stream abre", sse.status === 200);
  const reader = sse.body.getReader();
  writeState(true, [{ ts: new Date().toISOString(), seq: 3, event: "live_sell", symbol: "TEST" }]);
  let buf = "";
  const deadline = Date.now() + 5_000;
  while (!buf.includes("live_sell") && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
  }
  check("stream entrega evento novo", buf.includes("live_sell"));
  ctrl.abort();

  // Só manual vivo: pause sem target freia o manual; veto é do automático.
  writeState(false);
  writeManualState(true);
  const autoPause = await req(18787, "/api/muse/command", { token: MUSE_TOKEN, method: "POST",
    body: { command: "resume_entries", reason: "smoke" } });
  check("resume sem target vai p/ manual vivo", autoPause.status === 200 && autoPause.body.target === "manual");
  const vetoManual = await req(18787, "/api/muse/command", { token: MUSE_TOKEN, method: "POST",
    body: { command: "veto_mint", mint: "11111111111111111111111111111111" } });
  check("veto com só manual vivo = 409", vetoManual.status === 409);

  // Sem rodada viva, comando é recusado (não freia rodada futura).
  writeManualState(false);
  const orphan = await req(18787, "/api/muse/command", { token: MUSE_TOKEN, method: "POST",
    body: { command: "pause_entries" } });
  check("comando sem rodada viva = 409", orphan.status === 409);
} finally {
  ui.kill("SIGTERM");
}

// Sem MUSE_API_TOKEN: API desligada (503), UI segue normal.
const ui2 = await startUi(18788, { UI_TOKEN, MUSE_API_TOKEN: "" });
try {
  const off = await req(18788, "/api/muse/health", { token: MUSE_TOKEN });
  check("sem MUSE_API_TOKEN = 503 desligada", off.status === 503);
} finally {
  ui2.kill("SIGTERM");
}

console.log(failures ? `\n${failures} FAIL` : "\nmuse-api smoke OK");
process.exit(failures ? 1 : 0);
