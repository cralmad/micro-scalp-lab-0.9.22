/**
 * Allowlist de knobs da UI → SQLite → env do child.
 * NUNCA inclui PRIVATE_KEY / SOLANA_PRIVATE_KEY.
 */

export const FORBIDDEN_KEYS = new Set([
  "PRIVATE_KEY",
  "SOLANA_PRIVATE_KEY",
  "SECRET_KEY",
  "API_KEY",
  "HELIUS_API_KEY",
]);

/** Knobs editáveis no formulário (paper|live · grid|auto). */
export const ALLOWED_KNOBS = [
  "MINT",
  "POOL_ADDRESS",
  "MODE",
  "STRATEGY",
  "INITIAL_BUY_USD",
  "REBUY_1_DROP_PCT",
  "REBUY_1_USD",
  "REBUY_2_DROP_PCT",
  "REBUY_2_USD",
  "SELL_1_RISE_PCT",
  "SELL_2_RISE_PCT",
  "SELL_3_RISE_PCT",
  "REENTRY_DROP_PCT",
  "REBUY_COOLDOWN_MS",
  "MAX_REBUYS_PER_DUMP",
  "DUMP_RECOVERY_PCT",
  "AUTO_BUY_SOL_MIN",
  "AUTO_BUY_SOL_MAX",
  "AUTO_DROP_PCT_MIN",
  "AUTO_DROP_PCT_MAX",
  "AUTO_MAX_SOL",
  "AUTO_REBUY_COOLDOWN_MS",
  "AUTO_SOL_RESERVE",
  "AUTO_PAPER_SOL_START",
  "AUTO_SINGLE_ROUND",
  "AUTO_ALLOW_REBUYS",
  "OPP_MIN_VOL10_USD",
  "OPP_MIN_TREND10_PCT",
  "OPP_MIN_DIP_PCT",
  "OPP_MAX_DIP_PCT",
  "OPP_MIN_SCORE",
  "OPP_MIN_BURST_VOL_ACCEL",
  "OPP_MIN_BURST_BUY_PRESSURE",
  "OPP_STOP_COOLDOWN_MS",
  "OPP_POST_STOP_MIN_SCORE",
  "OPP_TP_COOLDOWN_MS",
  "OPP_WEAK_BURST_MIN_SCORE",
  "OPP_REQUIRE_VOL_ACCEL_BURST",
  "OPP_V2",
  "OPP_MIN_AMPLITUDE_PCT",
  "OPP_MIN_MICRO_DIP_PCT",
  "OPP_MAX_MICRO_DIP_PCT",
  "OPP_MAX_POS_IN_RANGE",
  "OPP_STRONG_SCORE",
  "OPP_BUY_SOL",
  "OPP_BUY_SOL_STRONG",
  "OPP_TAKE_PROFIT_PCT",
  "OPP_STOP_LOSS_PCT",
  "OPP_TIME_STOP_MS",
  "OPP_TRAILING_ARM_PCT",
  "OPP_TRAILING_GIVEBACK_PP",
  "OPP_BREAKEVEN_ARM_PCT",
  "OPP_BREAKEVEN_FLOOR_PCT",
  "OPP_REENTRY_WINDOW_MS",
  "OPP_ALLOW_REBUY",
  "SEED_COST_SOL",
  "SEED_ACCEPT_ESTIMATE",
  "SEED_MID_PAD",
  "TRADE_USD_MIN",
  "TRADE_USD_MAX",
  "SESSION_MAX_MS",
  "POLL_INTERVAL_MS",
  "HEARTBEAT_MS",
  "MIN_LIQ_USD",
  "KILL_MIN_QUOTE_SOL",
  "LIQ_DROP_PCT",
  "MAX_DRAWDOWN_USD",
  "RPC_STALE_MS",
  "KILL_FLATTEN",
  "USE_JUPITER_GATE",
  "USE_SELL_BREAKEVEN_GATE",
  "MIN_PROFIT_SOL",
  "MIN_PROFIT_USD",
  "SELL_FEE_BUFFER_SOL",
  "SOL_PRICE_USD",
  "PRICE_SOURCE",
  "FLATTEN_ON_EXIT",
  "FLATTEN_FORCE",
  "LIVE_SWAP_RETRIES",
  "LIVE_EXEC_FAIL_MAX",
  "LIVE_SELL_COOLDOWN_MS",
  "AUTO_L1_RETRY_COOLDOWN_MS",
  "LIVE_PRIORITY_FEE_CAP_LAMPORTS",
] as const;

export type AllowedKnob = (typeof ALLOWED_KNOBS)[number];

export const DEFAULT_KNOBS: Record<AllowedKnob, string> = {
  MINT: "9CpKSjqL3dgfoZoiWKLo3cJZdAEHTHVL2m1XsSqxsbXd",
  /** Vazio = auto-resolve do melhor par SOL no Start (0.9.15+). */
  POOL_ADDRESS: "",
  MODE: "paper",
  STRATEGY: "grid",
  INITIAL_BUY_USD: "1.5",
  REBUY_1_DROP_PCT: "4",
  REBUY_1_USD: "1.5",
  REBUY_2_DROP_PCT: "6",
  REBUY_2_USD: "2",
  SELL_1_RISE_PCT: "8",
  SELL_2_RISE_PCT: "8",
  SELL_3_RISE_PCT: "8",
  REENTRY_DROP_PCT: "4",
  REBUY_COOLDOWN_MS: "15000",
  MAX_REBUYS_PER_DUMP: "1",
  DUMP_RECOVERY_PCT: "2",
  AUTO_BUY_SOL_MIN: "0.01",
  AUTO_BUY_SOL_MAX: "0.013",
  AUTO_DROP_PCT_MIN: "3",
  AUTO_DROP_PCT_MAX: "8",
  AUTO_MAX_SOL: "0.05",
  AUTO_REBUY_COOLDOWN_MS: "8000",
  AUTO_SOL_RESERVE: "0.005",
  AUTO_PAPER_SOL_START: "0.1",
  AUTO_SINGLE_ROUND: "false",
  AUTO_ALLOW_REBUYS: "false",
  OPP_MIN_VOL10_USD: "15000",
  OPP_MIN_TREND10_PCT: "-5",
  OPP_MIN_DIP_PCT: "5",
  OPP_MAX_DIP_PCT: "45",
  OPP_MIN_SCORE: "60",
  OPP_MIN_BURST_VOL_ACCEL: "0.8",
  OPP_MIN_BURST_BUY_PRESSURE: "0.55",
  OPP_STOP_COOLDOWN_MS: "60000",
  OPP_POST_STOP_MIN_SCORE: "0",
  OPP_TP_COOLDOWN_MS: "0",
  OPP_WEAK_BURST_MIN_SCORE: "65",
  OPP_REQUIRE_VOL_ACCEL_BURST: "true",
  OPP_V2: "true",
  OPP_MIN_AMPLITUDE_PCT: "4",
  OPP_MIN_MICRO_DIP_PCT: "12",
  OPP_MAX_MICRO_DIP_PCT: "35",
  OPP_MAX_POS_IN_RANGE: "0.6",
  OPP_STRONG_SCORE: "75",
  OPP_BUY_SOL: "0.05",
  OPP_BUY_SOL_STRONG: "0.1",
  OPP_TAKE_PROFIT_PCT: "5.5",
  OPP_STOP_LOSS_PCT: "8",
  OPP_TIME_STOP_MS: "150000",
  OPP_TRAILING_ARM_PCT: "8",
  OPP_TRAILING_GIVEBACK_PP: "4",
  OPP_BREAKEVEN_ARM_PCT: "4",
  OPP_BREAKEVEN_FLOOR_PCT: "0.5",
  OPP_REENTRY_WINDOW_MS: "1800000",
  OPP_ALLOW_REBUY: "false",
  SEED_COST_SOL: "0",
  SEED_ACCEPT_ESTIMATE: "false",
  SEED_MID_PAD: "1.25",
  TRADE_USD_MIN: "1",
  TRADE_USD_MAX: "2",
  SESSION_MAX_MS: "3600000",
  POLL_INTERVAL_MS: "2000",
  HEARTBEAT_MS: "15000",
  MIN_LIQ_USD: "8000",
  /** Reserva SOL (lado quote do pool) — kill min_quote_sol. Não é USD. */
  KILL_MIN_QUOTE_SOL: "30",
  LIQ_DROP_PCT: "25",
  MAX_DRAWDOWN_USD: "5",
  RPC_STALE_MS: "60000",
  KILL_FLATTEN: "false",
  USE_JUPITER_GATE: "true",
  USE_SELL_BREAKEVEN_GATE: "true",
  MIN_PROFIT_SOL: "0",
  MIN_PROFIT_USD: "0",
  SELL_FEE_BUFFER_SOL: "0.0001",
  SOL_PRICE_USD: "150",
  PRICE_SOURCE: "dexscreener",
  FLATTEN_ON_EXIT: "false",
  FLATTEN_FORCE: "false",
  LIVE_SWAP_RETRIES: "3",
  LIVE_EXEC_FAIL_MAX: "3",
  LIVE_SELL_COOLDOWN_MS: "12000",
  AUTO_L1_RETRY_COOLDOWN_MS: "10000",
  LIVE_PRIORITY_FEE_CAP_LAMPORTS: "200000",
};

/**
 * Versão de knobs de safety no SQLite (v0.7.1+).
 * INSERT OR IGNORE sozinho NÃO atualiza SELL/MIN_LIQ antigos — migrate força mínimos.
 * v0.8.0: knobs AUTO_* entram via seed INSERT OR IGNORE (sem overwrite).
 * v0.9.0: AUTO_MAX_SOL via seed INSERT OR IGNORE (schema 3).
 * v0.9.2: LIVE_EXEC_FAIL_MAX / LIVE_SELL_COOLDOWN_MS / LIVE_SWAP_RETRIES (schema 4).
 * v0.9.7: MIN_PROFIT_* já allowlisted — painel Auto expõe lucro mín. venda total (sem bump schema).
 * v0.9.8: RPC_STALE_MS allowlisted (default 60s) via seed INSERT OR IGNORE (sem bump schema).
 * v0.9.9: AUTO_SINGLE_ROUND (rodada única) via seed INSERT OR IGNORE (sem bump schema).
 * v0.9.10: TRADE_USD_MAX já allowlisted — teto hard live deixou de ser $2 fixo (sem bump schema).
 * v0.9.12: AUTO_ALLOW_REBUYS (Permitir recompras) via seed INSERT OR IGNORE (sem bump schema).
 * v0.9.13: AUTO_L1_RETRY_COOLDOWN_MS / LIVE_PRIORITY_FEE_CAP_LAMPORTS via seed (sem bump schema).
 * v0.9.14: sell/RPC hold — JUPITER_QUOTE_* / RPC_STALE_HOLD_MULTIPLIER / FILL_SANITY_MAX_RATIO env-only (sem bump schema).
 * v0.9.15: POOL_ADDRESS opcional (vazio = auto SOL) — seed default "" só em DB novo (sem bump schema).
 * v0.9.17: pool stale — limpar POOL ao mudar MINT / heal no GET (sem bump schema).
 * v0.9.18: seed custoOp pro-rata se tok+ parcial (external-inventory; sem bump schema).
 * v0.9.19: SEED_COST_SOL / SEED_ACCEPT_ESTIMATE / SEED_MID_PAD — trust seed (sem bump schema).
 * v0.9.20: cov completa → custo=txs; mid×pad só gap/incerto (sem bump schema).
 * v0.9.21: UI Sessão/Trades <details> fechados (sem bump schema).
 * v0.9.22: KILL_MIN_QUOTE_SOL na UI + tooltips PT-BR (sem bump schema).
 */
export const CONFIG_SCHEMA_VERSION = 4;

/** Chave meta em `config` (não é knob de trading). */
export const SCHEMA_VERSION_KEY = "_schema_version";

/**
 * Knobs de safety: bump mínimo numérico ou fill se ausente.
 * Não toca MINT / POOL / notionals / MODE / STRATEGY / AUTO_*.
 */
export const SAFETY_KNOB_FLOOR: Partial<
  Record<AllowedKnob, { min?: number; fill: string }>
> = {
  SELL_1_RISE_PCT: { min: 8, fill: "8" },
  SELL_2_RISE_PCT: { min: 8, fill: "8" },
  SELL_3_RISE_PCT: { min: 8, fill: "8" },
  MIN_LIQ_USD: { min: 8000, fill: "8000" },
  REBUY_COOLDOWN_MS: { fill: "15000" },
  MAX_REBUYS_PER_DUMP: { fill: "1" },
  DUMP_RECOVERY_PCT: { fill: "2" },
  KILL_FLATTEN: { fill: "false" },
  REENTRY_DROP_PCT: { fill: "4" },
  LIVE_EXEC_FAIL_MAX: { fill: "3" },
  LIVE_SELL_COOLDOWN_MS: { fill: "12000" },
  LIVE_SWAP_RETRIES: { fill: "3" },
  // Calibração paper SAKURA: score 55 era borderline — piso 60 na UI.
  OPP_MIN_SCORE: { min: 60, fill: "60" },
};

/** Lista de keys de safety para reset manual. */
export const SAFETY_KNOB_KEYS = Object.keys(
  SAFETY_KNOB_FLOOR
) as AllowedKnob[];

export function sanitizeKnobPayload(
  body: Record<string, unknown>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ALLOWED_KNOBS) {
    if (!(key in body)) continue;
    if (FORBIDDEN_KEYS.has(key)) continue;
    const raw = body[key];
    if (raw === undefined || raw === null) continue;
    const s = String(raw).trim();
    // POOL_ADDRESS vazio = auto-resolve (precisa persistir "" p/ limpar override).
    if (s === "" && key !== "POOL_ADDRESS") continue;
    out[key] = s;
  }
  if ("MODE" in out) {
    const m = out.MODE.toLowerCase();
    out.MODE = m === "live" ? "live" : "paper";
  }
  if ("STRATEGY" in out) {
    const s = out.STRATEGY.toLowerCase();
    out.STRATEGY =
      s === "auto" || s === "automatico" || s === "automático"
        ? "auto"
        : ["opportunity", "oportunidade", "sniper", "opp", "vencedor"].includes(s)
          ? "opportunity"
          : "grid";
  }
  return out;
}

/**
 * Valida ranges Auto (min≤max). Usa knobs do payload mesclados com defaults.
 * Retorna [] se ok.
 */
/** Valida MINT obrigatório (qualquer estratégia). */
export function validateMintKnob(knobs: Record<string, string>): string[] {
  const mint = (knobs.MINT ?? "").trim();
  if (!mint) return ["MINT obrigatório — cole o mint do token."];
  if (mint.length < 32 || mint.length > 64) {
    return ["MINT inválido — use o address Solana (base58) do token."];
  }
  return [];
}

export function validateAutoKnobs(
  knobs: Record<string, string>
): string[] {
  const num = (k: AllowedKnob, fallback: string): number => {
    const raw = knobs[k] ?? DEFAULT_KNOBS[k] ?? fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : Number.NaN;
  };
  const errs = validateMintKnob(knobs);
  const strategy = (knobs.STRATEGY ?? DEFAULT_KNOBS.STRATEGY).toLowerCase();
  if (strategy === "opportunity") {
    const buy = num("OPP_BUY_SOL", "0.05");
    const strong = num("OPP_BUY_SOL_STRONG", "0.1");
    const maxOp = num("AUTO_MAX_SOL", "0.05");
    if (!(buy > 0)) errs.push("OPP_BUY_SOL deve ser > 0");
    if (!(strong >= buy)) errs.push("OPP_BUY_SOL_STRONG deve ser ≥ OPP_BUY_SOL");
    if (!(maxOp >= buy))
      errs.push("AUTO_MAX_SOL (teto da operação) deve ser ≥ OPP_BUY_SOL");
    if (!(num("OPP_MIN_VOL10_USD", "15000") >= 0))
      errs.push("OPP_MIN_VOL10_USD deve ser ≥ 0");
    if (!(num("OPP_STOP_LOSS_PCT", "8") > 0))
      errs.push("OPP_STOP_LOSS_PCT deve ser > 0");
    return errs;
  }
  if (strategy !== "auto") return errs;

  const buyMin = num("AUTO_BUY_SOL_MIN", "0.01");
  const buyMax = num("AUTO_BUY_SOL_MAX", "0.013");
  const dropMin = num("AUTO_DROP_PCT_MIN", "3");
  const dropMax = num("AUTO_DROP_PCT_MAX", "8");
  const maxOp = num("AUTO_MAX_SOL", "0.05");
  if (!(buyMin > 0)) errs.push("AUTO_BUY_SOL_MIN deve ser > 0");
  if (!(buyMax > 0)) errs.push("AUTO_BUY_SOL_MAX deve ser > 0");
  if (!(buyMax >= buyMin)) {
    errs.push("AUTO_BUY_SOL_MAX deve ser ≥ AUTO_BUY_SOL_MIN (SOL por compra)");
  }
  if (!(dropMin > 0)) errs.push("AUTO_DROP_PCT_MIN deve ser > 0");
  if (!(dropMax > 0)) errs.push("AUTO_DROP_PCT_MAX deve ser > 0");
  if (!(dropMax >= dropMin)) {
    errs.push("AUTO_DROP_PCT_MAX deve ser ≥ AUTO_DROP_PCT_MIN");
  }
  if (!(maxOp > 0)) errs.push("AUTO_MAX_SOL deve ser > 0");
  if (!(maxOp >= buyMin)) {
    errs.push("AUTO_MAX_SOL (máx. SOL nesta operação) deve ser ≥ AUTO_BUY_SOL_MIN");
  }
  return errs;
}
