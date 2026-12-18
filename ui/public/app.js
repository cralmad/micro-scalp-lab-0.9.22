/* UI local — sem PRIVATE_KEY. Paper|live com confirmação explícita. */

const $ = (id) => document.getElementById(id);
const form = $("configForm");
const msg = $("formMsg");
const liveDialog = $("liveConfirm");
const liveAck = $("liveAck");
const btnLiveConfirm = $("btnLiveConfirm");

function setMsg(text, kind) {
  msg.textContent = text || "";
  msg.className = "msg" + (kind ? ` ${kind}` : "");
}

function selectedMode() {
  const mode = form.elements.namedItem("MODE");
  return mode && String(mode.value).toLowerCase() === "live" ? "live" : "paper";
}

function selectedStrategy() {
  const s = form.elements.namedItem("STRATEGY");
  const v = s ? String(s.value).toLowerCase() : "grid";
  return v === "auto" || v === "opportunity" ? v : "grid";
}

function formToConfig() {
  const data = new FormData(form);
  const config = {};
  for (const [k, v] of data.entries()) {
    config[k] = String(v);
  }
  config.MODE = selectedMode();
  config.STRATEGY = selectedStrategy();
  return config;
}

/** Valida min≤max dos ranges Auto no cliente. */
function validateMintConfig(config) {
  const mint = String(config.MINT || "").trim();
  if (!mint) return "MINT obrigatório — cole o mint do token.";
  if (mint.length < 32 || mint.length > 64) {
    return "MINT inválido — use o address Solana (base58) do token.";
  }
  return null;
}

function validateAutoConfig(config) {
  const mintBad = validateMintConfig(config);
  if (mintBad) return mintBad;
  if ((config.STRATEGY || "").toLowerCase() === "opportunity") {
    if (!(Number(config.OPP_BUY_SOL) > 0)) return "OPP_BUY_SOL deve ser > 0";
    if (Number(config.OPP_BUY_SOL_STRONG) < Number(config.OPP_BUY_SOL))
      return "OPP_BUY_SOL_STRONG deve ser ≥ OPP_BUY_SOL";
    if (Number(config.AUTO_MAX_SOL) < Number(config.OPP_BUY_SOL))
      return "AUTO_MAX_SOL (teto) deve ser ≥ OPP_BUY_SOL";
    return null;
  }
  if ((config.STRATEGY || "").toLowerCase() !== "auto") return null;
  const buyMin = Number(config.AUTO_BUY_SOL_MIN);
  const buyMax = Number(config.AUTO_BUY_SOL_MAX);
  const dropMin = Number(config.AUTO_DROP_PCT_MIN);
  const dropMax = Number(config.AUTO_DROP_PCT_MAX);
  const maxOp = Number(config.AUTO_MAX_SOL);
  if (!(buyMin > 0) || !(buyMax > 0)) {
    return "AUTO_BUY_SOL_MIN/MAX (SOL por compra) devem ser > 0";
  }
  if (buyMax < buyMin) {
    return "AUTO_BUY_SOL_MAX deve ser ≥ AUTO_BUY_SOL_MIN (SOL por compra)";
  }
  if (!(dropMin > 0) || !(dropMax > 0)) {
    return "AUTO_DROP_PCT_MIN/MAX devem ser > 0";
  }
  if (dropMax < dropMin) {
    return "AUTO_DROP_PCT_MAX deve ser ≥ AUTO_DROP_PCT_MIN";
  }
  if (!(maxOp > 0)) {
    return "AUTO_MAX_SOL (máx. SOL nesta operação) deve ser > 0";
  }
  if (maxOp < buyMin) {
    return "AUTO_MAX_SOL deve ser ≥ AUTO_BUY_SOL_MIN";
  }
  return null;
}

function setPoolResolveMsg(text, kind) {
  const el = $("poolResolveMsg");
  if (!el) return;
  el.textContent = text || "";
  el.className = "msg" + (kind ? ` ${kind}` : "");
}

function applyResolvedPool(poolAddress, detail, kind) {
  const input = form.elements.namedItem("POOL_ADDRESS");
  if (input) {
    input.value = poolAddress || "";
  }
  if (!poolAddress) {
    setPoolResolveMsg(detail || "POOL limpo — auto no Start", kind || "warn");
    return;
  }
  setPoolResolveMsg(
    detail ? `Pool: ${detail}` : `Pool: ${poolAddress}`,
    kind || "ok"
  );
}

/** Só pinta verde “(manual)/(auto)” se o pool veio de resolve/Start OK. */
function applyStartPoolStatus(poolAddress, poolResolvedAuto) {
  if (!poolAddress) return;
  const tag = poolResolvedAuto ? "auto" : "manual";
  applyResolvedPool(poolAddress, `${poolAddress} (${tag})`, "ok");
}

function clearPoolForMintChange(reason) {
  const input = form.elements.namedItem("POOL_ADDRESS");
  if (input) input.value = "";
  setPoolResolveMsg(
    reason || "MINT mudou — POOL limpo (use Resolver ou deixe auto no Start).",
    "warn"
  );
}

let lastKnownMint = "";

function fillForm(config) {
  for (const el of form.elements) {
    if (!el.name) continue;
    if (config[el.name] !== undefined) {
      el.value = config[el.name];
    }
  }
  const mode = form.elements.namedItem("MODE");
  if (mode) {
    mode.value = config.MODE === "live" ? "live" : "paper";
  }
  const strat = form.elements.namedItem("STRATEGY");
  if (strat) {
    strat.value = ["auto", "opportunity"].includes(config.STRATEGY)
      ? config.STRATEGY
      : "grid";
  }
  lastKnownMint = String(config.MINT || "").trim();
  updateStartLabel();
  updateStrategyUi();
}

function updateStartLabel() {
  const btn = $("btnStart");
  if (!btn) return;
  const auto = selectedStrategy() === "auto";
  const opp = selectedStrategy() === "opportunity";
  const live = selectedMode() === "live";
  if (opp) {
    btn.textContent = live ? "Start Oportunidade live…" : "Start Oportunidade paper";
  } else if (auto) {
    btn.textContent = live ? "Start Auto live…" : "Start Auto paper";
  } else {
    btn.textContent = live ? "Start live…" : "Start paper";
  }
  btn.classList.toggle("danger", live);
  btn.classList.toggle("primary", !live);
}

/**
 * MIN_PROFIT_* existe no painel Auto e no de sessão (grade).
 * Desabilita o conjunto inativo p/ FormData não sobrescrever com valor stale.
 */
function syncMinProfitFieldNames(auto) {
  const autoEls = form.querySelectorAll("[data-auto-min-profit]");
  const sessEls = form.querySelectorAll("[data-session-min-profit]");
  if (auto) {
    // Copia sessão → Auto antes de desabilitar sessão
    for (const s of sessEls) {
      const match = [...autoEls].find((a) => a.name === s.name);
      if (match && s.value !== "") match.value = s.value;
    }
  } else {
    for (const a of autoEls) {
      const match = [...sessEls].find((s) => s.name === a.name);
      if (match && a.value !== "") match.value = a.value;
    }
  }
  for (const el of autoEls) el.disabled = !auto;
  for (const el of sessEls) el.disabled = auto;
}

function updateStrategyUi() {
  const opp = selectedStrategy() === "opportunity";
  const auto = selectedStrategy() === "auto" || opp;
  const autoFields = $("autoFields");
  const gridFields = $("gridFields");
  const btnAuto = $("btnAuto");
  const hint = $("strategyHint");
  if (autoFields) autoFields.hidden = !auto;
  const oppFields = $("oppFields");
  if (oppFields) oppFields.hidden = !opp;
  if (gridFields) gridFields.hidden = auto;
  if (btnAuto) btnAuto.classList.toggle("autoOn", auto);
  if (hint) {
    hint.textContent = opp
      ? "Oportunidade (padrão vencedor): só entra com volume10m alto + dip + burst; single-shot; sai em TP/SL/time-stop/trailing. Ajuste AUTO_MAX_SOL (teto) no painel Automático."
      : auto
        ? "Auto: queda % vs última compra; vende se net ≥ lucro mín. (MIN_PROFIT_*) / piso 1%; teto AUTO_MAX_SOL; Rodada única = 1 lucro encerra."
        : "Grade = fatias SELL_%. Auto = queda vs última + lucro por custo da operação.";
  }
  syncMinProfitFieldNames(auto);
  updateStartLabel();
}

// UI_TOKEN opcional: ?token=... na 1ª visita → localStorage; enviado como Bearer.
(function captureUiToken() {
  try {
    const params = new URLSearchParams(location.search);
    const fromUrl = params.get("token");
    if (fromUrl) {
      localStorage.setItem("uiToken", fromUrl);
      params.delete("token");
      const qs = params.toString();
      history.replaceState(null, "", location.pathname + (qs ? `?${qs}` : ""));
    }
  } catch {
    /* localStorage indisponível */
  }
})();

function uiToken() {
  try {
    return localStorage.getItem("uiToken") || "";
  } catch {
    return "";
  }
}

async function api(path, opts) {
  const method = String(opts?.method || "GET").toUpperCase();
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    ...(opts?.headers || {}),
  };
  // CSRF: header customizado obrigatório em mutáveis (form cross-site não seta).
  if (method !== "GET" && method !== "HEAD") headers["X-CSRF-Token"] = "1";
  const token = uiToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, { ...opts, headers });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json.error || res.statusText || "erro");
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const config = formToConfig();
    const bad = validateAutoConfig(config);
    if (bad) {
      setMsg(bad, "err");
      return;
    }
    const r = await api("/api/config", {
      method: "POST",
      body: JSON.stringify(config),
    });
    fillForm(r.config);
    if (r.clearedPoolForMintChange) {
      setPoolResolveMsg(
        "MINT mudou — POOL antigo apagado (auto no Start / Resolver).",
        "warn"
      );
      setMsg(
        `Config salva (${r.savedKeys.length} knobs). POOL limpo após troca de MINT.`,
        "warn"
      );
    } else if (r.poolCheckDetail) {
      setPoolResolveMsg(`Pool: ${r.poolCheckDetail}`, "ok");
      setMsg(`Config salva (${r.savedKeys.length} knobs) em SQLite.`, "ok");
    } else {
      setMsg(`Config salva (${r.savedKeys.length} knobs) em SQLite.`, "ok");
    }
  } catch (err) {
    setMsg(String(err.message || err), "err");
    setPoolResolveMsg(String(err.message || err), "err");
  }
});

const mintInput = form.elements.namedItem("MINT");
if (mintInput) {
  mintInput.addEventListener("change", () => {
    const mint = String(mintInput.value || "").trim();
    if (
      lastKnownMint &&
      mint &&
      mint.toLowerCase() !== lastKnownMint.toLowerCase()
    ) {
      clearPoolForMintChange();
    }
    lastKnownMint = mint;
  });
}

$("btnResetSafety").addEventListener("click", async () => {
  try {
    const r = await api("/api/config/reset-safety", {
      method: "POST",
      body: "{}",
    });
    fillForm(r.config);
    setMsg(r.message || "Safety defaults aplicados.", "ok");
  } catch (err) {
    setMsg(String(err.message || err), "err");
  }
});

$("modeSelect").addEventListener("change", updateStartLabel);
$("strategySelect").addEventListener("change", updateStrategyUi);

$("btnAuto").addEventListener("click", () => {
  const strat = form.elements.namedItem("STRATEGY");
  if (strat) strat.value = "auto";
  updateStrategyUi();
  setMsg(
    "STRATEGY=auto — ajuste AUTO_BUY_SOL_*, AUTO_DROP_PCT_* e AUTO_MAX_SOL, depois Start.",
    "ok"
  );
});

let sessionBusy = false;
function setSessionBusy(busy) {
  sessionBusy = busy;
  for (const id of ["btnStart", "btnStop", "btnLiveConfirm"]) {
    const el = $(id);
    if (el) el.disabled = busy;
  }
}

async function startWithMode(mode) {
  if (sessionBusy) return;
  setSessionBusy(true);
  try {
    await startWithModeInner(mode);
  } finally {
    setSessionBusy(false);
  }
}

async function startWithModeInner(mode) {
  const config = formToConfig();
  config.MODE = mode;
  const bad = validateAutoConfig(config);
  if (bad) {
    setMsg(bad, "err");
    return;
  }
  await api("/api/config", {
    method: "POST",
    body: JSON.stringify(config),
  });
  const body = { mode, config };
  if (mode === "live") body.confirmLive = true;
  const r = await api("/api/session/start", {
    method: "POST",
    body: JSON.stringify(body),
  });
  if (r.poolAddress) {
    applyStartPoolStatus(r.poolAddress, r.poolResolvedAuto);
  }
  const strat = config.STRATEGY === "auto" ? "Auto " : "";
  const poolNote = r.poolAddress
    ? ` · pool ${r.poolResolvedAuto ? "auto" : "manual"} ${r.poolAddress}`
    : "";
  setMsg(
    `${strat}${mode === "live" ? "Live" : "Paper"} iniciado: ${r.sessionId}${poolNote}`,
    mode === "live" ? "warn" : "ok"
  );
  await refresh();
}

$("btnResolvePool")?.addEventListener("click", async () => {
  const mint = String(form.elements.namedItem("MINT")?.value || "").trim();
  const mintBad = validateMintConfig({ MINT: mint });
  if (mintBad) {
    setPoolResolveMsg(mintBad, "err");
    return;
  }
  setPoolResolveMsg("Resolvendo pool SOL…", "");
  try {
    const r = await api("/api/pool/resolve", {
      method: "POST",
      body: JSON.stringify({ mint, save: true }),
    });
    applyResolvedPool(
      r.resolved.poolAddress,
      `${r.detail} (auto)`,
      "ok"
    );
    if (r.config) fillForm(r.config);
  } catch (err) {
    setPoolResolveMsg(String(err.message || err), "err");
  }
});

$("btnStart").addEventListener("click", async () => {
  const mode = selectedMode();
  if (mode === "live") {
    liveAck.checked = false;
    btnLiveConfirm.disabled = true;
    liveDialog.showModal();
    return;
  }
  try {
    await startWithMode("paper");
  } catch (err) {
    setMsg(String(err.message || err), "err");
  }
});

liveAck.addEventListener("change", () => {
  btnLiveConfirm.disabled = !liveAck.checked;
});

$("liveConfirmForm").addEventListener("submit", async (e) => {
  const submitter = e.submitter;
  const value = submitter ? submitter.value : "cancel";
  if (value !== "ok") return;
  e.preventDefault();
  if (!liveAck.checked) {
    setMsg("Marque a confirmação de dinheiro real / carteira dedicada.", "err");
    return;
  }
  liveDialog.close();
  try {
    await startWithMode("live");
  } catch (err) {
    setMsg(String(err.message || err), "err");
  }
});

$("btnStop").addEventListener("click", async () => {
  if (sessionBusy) return;
  setSessionBusy(true);
  try {
    await api("/api/session/stop", { method: "POST", body: "{}" });
    setMsg("Stop confirmado (SIGINT · sem flatten lossy).", "ok");
    await refresh();
  } catch (err) {
    setMsg(String(err.message || err), "err");
  } finally {
    setSessionBusy(false);
  }
});

function fmtJson(v) {
  return JSON.stringify(v, null, 2);
}

function updateLiveEnvHint(liveEnv) {
  const el = $("liveEnvHint");
  if (!el || !liveEnv) return;
  const parts = [
    liveEnv.heliusConfigured ? "Helius OK" : "Helius ausente no .env",
    liveEnv.hasPrivateKey
      ? "PRIVATE_KEY presente (.env)"
      : "PRIVATE_KEY ausente",
    liveEnv.liveDryRun ? "LIVE_DRY_RUN=true" : null,
  ].filter(Boolean);
  el.textContent = "Live env: " + parts.join(" · ");
  el.className =
    "envHint" +
    (liveEnv.heliusConfigured && (liveEnv.hasPrivateKey || liveEnv.liveDryRun)
      ? " ok"
      : "");
}

const logsBox = $("logsBox");
const logsCopyMsg = $("logsCopyMsg");
const NEAR_BOTTOM_PX = 48;

function logsNearBottom() {
  if (!logsBox) return true;
  return (
    logsBox.scrollHeight - logsBox.scrollTop - logsBox.clientHeight <=
    NEAR_BOTTOM_PX
  );
}

function updateLogsBox(text) {
  if (!logsBox) return;
  const stick = logsNearBottom();
  const next = text || "(sem logs)";
  if (logsBox.textContent !== next) {
    logsBox.textContent = next;
    if (stick) {
      logsBox.scrollTop = logsBox.scrollHeight;
    }
  }
}

function flashCopyMsg(text, ok) {
  if (!logsCopyMsg) return;
  logsCopyMsg.textContent = text;
  logsCopyMsg.className = ok ? "msg ok" : "msg err";
  if (ok) {
    const snap = text;
    setTimeout(() => {
      if (logsCopyMsg.textContent === snap) {
        logsCopyMsg.textContent = "";
        logsCopyMsg.className = "msg";
      }
    }, 2500);
  }
}

$("btnCopyLogs").addEventListener("click", async () => {
  const text = logsBox?.textContent || "";
  try {
    await navigator.clipboard.writeText(text);
    flashCopyMsg("Console copiado", true);
  } catch (err) {
    flashCopyMsg("Falha ao copiar: " + (err.message || err), false);
  }
});

$("btnCopyLastSession").addEventListener("click", async () => {
  try {
    const r = await api("/api/session/last-log");
    if (!r.ok || !r.text) {
      flashCopyMsg(r.error || "Sem log da última sessão", false);
      return;
    }
    await navigator.clipboard.writeText(r.text);
    flashCopyMsg(
      `Log da sessão ${r.sessionId} copiado (${r.source})`,
      true
    );
  } catch (err) {
    flashCopyMsg(
      "Falha ao copiar log da sessão: " + (err.message || err),
      false
    );
  }
});

async function refresh() {
  try {
    const [session, trades, slices] = await Promise.all([
      api("/api/session"),
      api("/api/trades"),
      api("/api/slices"),
    ]);
    const badge = $("statusBadge");
    if (session.running) {
      const m = session.mode || "paper";
      const st = session.strategy || "grid";
      badge.textContent = `running · ${m} · ${st}`;
      badge.className = "badge running" + (m === "live" ? " live" : "");
    } else {
      badge.textContent = "parado";
      badge.className = "badge";
    }
    updateLiveEnvHint(session.liveEnv);
    $("sessionInfo").textContent = fmtJson({
      running: session.running,
      mode: session.mode,
      strategy: session.strategy,
      sessionId: session.sessionId,
      lastSessionId: session.lastSessionId,
      startedAt: session.startedAt,
      pid: session.pid,
      liveEnv: session.liveEnv,
      dbSession: session.dbSession,
    });
    $("slicesBox").textContent =
      slices.slices && slices.slices.length
        ? fmtJson(slices.slices)
        : "(nenhuma fatia aberta no SQLite)";
    $("tradesBox").textContent =
      trades.trades && trades.trades.length
        ? fmtJson(trades.trades.slice(0, 20))
        : "(sem trades ainda)";
    updateLogsBox(
      session.logs && session.logs.length
        ? session.logs.join("\n")
        : "(sem logs)"
    );
  } catch (err) {
    $("sessionInfo").textContent = String(err.message || err);
  }
}

async function boot() {
  try {
    const r = await api("/api/config");
    fillForm(r.config);
    if (r.poolCleared) {
      setPoolResolveMsg(
        "POOL stale removido do BD (não batia com o MINT). Use Resolver ou deixe auto.",
        "warn"
      );
      setMsg(
        "Config carregada — POOL incompatível foi limpo automaticamente.",
        "warn"
      );
    } else if (!(r.config.POOL_ADDRESS || "").trim()) {
      setPoolResolveMsg("POOL vazio — auto no Start / Resolver.", "");
    }
  } catch (err) {
    setMsg("Falha ao carregar config: " + err.message, "err");
  }
  updateStrategyUi();
  await refresh();
  setInterval(refresh, 2500);
}

boot();
