/**
 * UI local Express — formulário HTML + APIs Start/Stop paper|live.
 * Bind 127.0.0.1 por padrão; bind externo exige UI_TOKEN.
 * PRIVATE_KEY nunca no form — só .env server-side.
 * Host/Origin estritos + CSRF header + token opcional (ui/security.ts).
 *
 * Uso: npm run ui
 */

import { config as loadEnv } from "dotenv";
import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import {
  closeDb,
  getAllConfig,
  listOpenSlices,
  listRecentSessions,
  listTrades,
  openDb,
  resetSafetyDefaults,
  upsertConfig,
} from "./db.js";
import {
  sanitizeKnobPayload,
  validateAutoKnobs,
  validateMintKnob,
} from "./knobs.js";
import {
  effectiveMint,
  effectivePoolAddress,
  prepKnobsForMintPool,
} from "./pool-consistency.js";
import {
  getRuntimeSnapshot,
  readLastSessionLog,
  startSession,
  stopSession,
  type SessionMode,
} from "./session-manager.js";
import {
  authorizeUiRequest,
  SECURITY_HEADERS,
  validateBind,
} from "./security.js";
import {
  assertPoolMatchesMint,
  formatPoolMintCheck,
  formatResolvedPool,
  resolveBestSolPool,
} from "../src/market/resolve-pool.js";

loadEnv();

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.UI_PORT || 8787);
const HOST = process.env.UI_HOST || "127.0.0.1";
const UI_TOKEN = process.env.UI_TOKEN || "";

const bindCheck = validateBind(HOST, UI_TOKEN);
if (!bindCheck.ok) {
  console.error(`[ui] ${bindCheck.error}`);
  process.exit(1);
}

openDb();

const app = express();
app.disable("x-powered-by");
// Headers de segurança + no-store nas APIs (config/sessão não cacheáveis).
app.use((req, res, next) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});
// Host/Origin/CSRF/token — antes de qualquer rota (inclusive estática p/ Host).
app.use((req, res, next) => {
  const auth = authorizeUiRequest(
    { method: req.method, path: req.path, headers: req.headers },
    { bindHost: HOST, uiToken: UI_TOKEN }
  );
  if (!auth.ok) {
    res.status(auth.status).json({ ok: false, error: auth.error });
    return;
  }
  next();
});
app.use(express.json({ limit: "64kb" }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(join(__dirname, "public")));

/**
 * Se POOL no BD não contém o MINT, zera POOL (residual SIE+BALUN etc.).
 * Rede DexScreener; falha de rede → não apaga (só log).
 */
async function healStalePoolInDb(): Promise<{
  cleared: boolean;
  reason?: string;
}> {
  const cfg = getAllConfig();
  const mint = (cfg.MINT ?? "").trim();
  const pool = (cfg.POOL_ADDRESS ?? "").trim();
  if (!mint || !pool) return { cleared: false };
  try {
    await assertPoolMatchesMint(pool, mint);
    return { cleared: false };
  } catch (err) {
    const reason = String(err);
    if (!/NÃO contém MINT|não contém|não encontrado/i.test(reason)) {
      console.warn(`[ui] heal pool: rede/API — mantém pool. ${reason}`);
      return { cleared: false, reason };
    }
    upsertConfig({ POOL_ADDRESS: "" });
    console.warn(`[ui] heal pool: limpou POOL stale. ${reason}`);
    return { cleared: true, reason };
  }
}

/** Save/Start: limpa pool se MINT mudou; rejeita pool≠mint. */
async function persistKnobsWithPoolGuard(
  rawKnobs: Record<string, string>
): Promise<
  | {
      ok: true;
      savedKeys: string[];
      clearedPoolForMintChange: boolean;
      poolCheckDetail?: string;
    }
  | { ok: false; error: string; errors: string[] }
> {
  const previous = getAllConfig();
  const prepared = prepKnobsForMintPool(rawKnobs, previous);
  let knobs = prepared.knobs;

  const merged = { ...previous, ...knobs };
  const autoErrs = validateAutoKnobs(merged);
  if (autoErrs.length > 0) {
    return { ok: false, error: autoErrs.join("; "), errors: autoErrs };
  }

  const mint = effectiveMint(knobs, previous);
  const pool = effectivePoolAddress(knobs, previous);
  let poolCheckDetail: string | undefined;

  if (pool && mint) {
    try {
      const check = await assertPoolMatchesMint(pool, mint);
      poolCheckDetail = formatPoolMintCheck(check);
    } catch (err) {
      const msg = String(err);
      return {
        ok: false,
        error: `POOL↔MINT inconsistente — não salvei. ${msg}`,
        errors: [msg],
      };
    }
  }

  upsertConfig(knobs);
  return {
    ok: true,
    savedKeys: Object.keys(knobs),
    clearedPoolForMintChange: prepared.clearedPoolForMintChange,
    poolCheckDetail,
  };
}

/** Estado ao vivo do scanner multi-token (state.json do journal). */
app.get("/api/scanner/state", (_req, res) => {
  const candidates = [
    join(process.cwd(), "data-scanner-shadow", "state.json"),
    join(__dirname, "..", "data-scanner-shadow", "state.json"),
  ];
  const path = candidates.find((c) => existsSync(c));
  if (!path) { res.json({ ok: true, state: null }); return; }
  try { res.json({ ok: true, state: JSON.parse(readFileSync(path, "utf8")) }); }
  catch { res.json({ ok: true, state: null }); }
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "micro-scalp-lab-ui",
    modeDefault: "paper",
    liveUi: true,
  });
});

app.get("/api/config", async (_req, res) => {
  const heal = await healStalePoolInDb();
  res.json({
    ok: true,
    config: getAllConfig(),
    poolCleared: heal.cleared,
    poolClearReason: heal.reason,
  });
});

app.post("/api/config", async (req, res) => {
  const body =
    req.body && typeof req.body === "object"
      ? (req.body as Record<string, unknown>)
      : {};
  // Descarte explícito de secrets se alguém postar
  const scrubbed = { ...body };
  delete scrubbed.PRIVATE_KEY;
  delete scrubbed.SOLANA_PRIVATE_KEY;
  delete scrubbed.private_key;
  delete scrubbed.solana_private_key;

  const knobs = sanitizeKnobPayload(scrubbed);
  const result = await persistKnobsWithPoolGuard(knobs);
  if (!result.ok) {
    res.status(400).json({
      ok: false,
      error: result.error,
      errors: result.errors,
    });
    return;
  }
  res.json({
    ok: true,
    config: getAllConfig(),
    savedKeys: result.savedKeys,
    clearedPoolForMintChange: result.clearedPoolForMintChange,
    poolCheckDetail: result.poolCheckDetail,
  });
});

/** Reset knobs de safety (SELL≥8, MIN_LIQ≥8000, anti-cascata, KILL_FLATTEN). Não apaga mint/pool. */
app.post("/api/config/reset-safety", (_req, res) => {
  const result = resetSafetyDefaults();
  res.json({
    ok: true,
    changes: result.changes,
    config: result.config,
    message:
      result.changes.length > 0
        ? `Safety defaults: ${result.changes.join(", ")}`
        : "Safety defaults já estavam atualizados",
  });
});

app.get("/api/session", (_req, res) => {
  res.json({ ok: true, ...getRuntimeSnapshot() });
});

/** Log só da última sessão (arquivo data/<id>.log ou fallback events/memory). */
app.get("/api/session/last-log", (_req, res) => {
  // Sempre 200: UI trata ok=false sem throw (mensagem clara no botão).
  res.json(readLastSessionLog());
});

app.get("/api/sessions", (_req, res) => {
  res.json({ ok: true, sessions: listRecentSessions(30) });
});

/** Resolve melhor pool SOL p/ mint (preview / preencher UI). */
app.post("/api/pool/resolve", async (req, res) => {
  const body =
    req.body && typeof req.body === "object"
      ? (req.body as Record<string, unknown>)
      : {};
  const mint = String(body.mint ?? body.MINT ?? "").trim();
  const mintErrs = validateMintKnob({ MINT: mint });
  if (mintErrs.length > 0) {
    res.status(400).json({ ok: false, error: mintErrs.join("; ") });
    return;
  }
  try {
    const resolved = await resolveBestSolPool(mint);
    const save = body.save === true || body.persist === true;
    if (save) {
      upsertConfig({ POOL_ADDRESS: resolved.poolAddress });
    }
    res.json({
      ok: true,
      resolved,
      detail: formatResolvedPool(resolved),
      saved: save,
      config: save ? getAllConfig() : undefined,
    });
  } catch (err) {
    res.status(404).json({
      ok: false,
      error: String(err),
    });
  }
});

app.post("/api/session/start", async (req, res) => {
  const modeRaw = String(req.body?.mode ?? "paper").toLowerCase();
  if (modeRaw !== "paper" && modeRaw !== "live") {
    res.status(400).json({
      ok: false,
      error: "MODE inválido — use paper ou live.",
    });
    return;
  }
  const mode = modeRaw as SessionMode;

  if (mode === "live") {
    const ack = req.body?.confirmLive === true || req.body?.confirmAck === true;
    if (!ack) {
      res.status(400).json({
        ok: false,
        error:
          "Live exige confirmação explícita (confirmLive=true): dinheiro real / carteira dedicada.",
      });
      return;
    }
  }

  // Se o body trouxe knobs junto, salva antes (sem secrets) — com guard pool↔mint.
  if (req.body && typeof req.body === "object" && req.body.config) {
    const knobs = sanitizeKnobPayload(
      req.body.config as Record<string, unknown>
    );
    const saved = await persistKnobsWithPoolGuard(knobs);
    if (!saved.ok) {
      res.status(400).json({
        ok: false,
        error: saved.error,
        errors: saved.errors,
      });
      return;
    }
  } else {
    // Heal residual antes do Start se só usa config do BD.
    await healStalePoolInDb();
    const autoErrs = validateAutoKnobs(getAllConfig());
    if (autoErrs.length > 0) {
      res.status(400).json({
        ok: false,
        error: autoErrs.join("; "),
        errors: autoErrs,
      });
      return;
    }
  }

  const result = await startSession(mode);
  if (!result.ok) {
    const status = result.error?.includes("Já existe") ? 409 : 400;
    res.status(status).json(result);
    return;
  }
  res.json({
    ok: true,
    ...getRuntimeSnapshot(),
    sessionId: result.sessionId,
    poolAddress: result.poolAddress,
    poolResolvedAuto: result.poolResolvedAuto,
  });
});

app.post("/api/session/stop", async (_req, res) => {
  const result = await stopSession();
  if (!result.ok) {
    res.status(500).json(result);
    return;
  }
  res.json({ ok: true, ...getRuntimeSnapshot() });
});

app.get("/api/trades", (req, res) => {
  const sessionId =
    typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
  res.json({ ok: true, trades: listTrades(sessionId, 100) });
});

app.get("/api/slices", (req, res) => {
  const snap = getRuntimeSnapshot();
  const sessionId =
    (typeof req.query.sessionId === "string" ? req.query.sessionId : null) ||
    snap.sessionId;
  if (!sessionId) {
    res.json({ ok: true, slices: [] });
    return;
  }
  res.json({ ok: true, sessionId, slices: listOpenSlices(sessionId) });
});

const server = app.listen(PORT, HOST, () => {
  console.log(
    `[ui] micro-scalp-lab UI em http://${HOST}:${PORT} (paper|live · SQLite data/lab.sqlite)`
  );
  console.log(
    "[ui] PRIVATE_KEY nunca é aceita pelo formulário — só .env server-side."
  );
  console.log(
    "[ui] Live: confirmação explícita + HELIUS_RPC_URL + PRIVATE_KEY (ou LIVE_DRY_RUN) no .env."
  );
});

function shutdown(): void {
  console.log("[ui] encerrando…");
  void stopSession().finally(() => {
    closeDb();
    server.close(() => process.exit(0));
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
