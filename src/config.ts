/**
 * Carrega configuração: .env (prioritário) + config.json opcional.
 * Grade DCA: INITIAL_BUY + REBUY_N_* + SELL_N_RISE_PCT.
 * Defaults hard-coded sensatos (lab + live micro). Paper continua default.
 */

import { readFileSync, existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { config as loadEnv } from "dotenv";
import type { Mode, RebuyLevel } from "./types.js";
import { hasPrivateKeyConfigured } from "./wallet.js";

loadEnv();

/**
 * Scripts npm forçam o modo (cross-platform).
 * `npm run paper` → MODE=paper mesmo se .env tiver MODE=live
 * (dotenv já carregou; aqui sobrescrevemos de propósito).
 * Prefixo MODE= no package.json reforça no Unix; este bloco cobre Windows.
 */
const npmScript = process.env.npm_lifecycle_event;
if (npmScript === "paper" || npmScript === "smoke:paper") {
  process.env.MODE = "paper";
} else if (npmScript === "live" || npmScript === "smoke:live-dry") {
  process.env.MODE = "live";
}

/** Hard stop absoluto de sessão (60 min). */
const SESSION_HARD_CAP_MS = 3_600_000;
/**
 * Default seguro de teto USD por ordem (live + Auto).
 * Configurável via TRADE_USD_MAX (env/UI) — ex. 4 p/ AUTO_BUY 0.04 SOL ≈ $2.8.
 * Sem override absoluto acima do valor do usuário.
 */
const DEFAULT_TRADE_USD_MAX = 2;
/** Drawdown default / teto sensato de lab. */
const HARD_MAX_DRAWDOWN_USD_DEFAULT = 5;
/** Cap absoluto de tip Jito (lamports) — ~0.0001 SOL. */
const HARD_JITO_TIP_LAMPORTS_MAX = 100_000;
/** Máx. de níveis de recompra / sell escaneados no .env. */
const MAX_LADDER_LEVELS = 20;

type JsonBag = Record<string, unknown>;

function loadOptionalJson(): JsonBag {
  const candidates = [
    process.env.CONFIG_PATH,
    "config.json",
    "config.yaml",
    "config.yml",
  ].filter(Boolean) as string[];

  for (const rel of candidates) {
    const full = isAbsolute(rel) ? rel : resolve(process.cwd(), rel);
    if (!existsSync(full)) continue;
    if (rel.endsWith(".yaml") || rel.endsWith(".yml")) {
      console.warn(
        `[config] ${rel} encontrado, mas YAML nativo não é suportado nesta versão. Use config.json ou .env.`
      );
      continue;
    }
    try {
      const rawText = readFileSync(full, "utf8");
      const parsed = JSON.parse(rawText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        console.log(`[config] carregou ${full}`);
        return parsed as JsonBag;
      }
    } catch (err) {
      throw new Error(`Falha ao ler ${full}: ${String(err)}`);
    }
  }
  return {};
}

const fileCfg = loadOptionalJson();

function raw(name: string): string | undefined {
  const envVal = process.env[name];
  if (envVal !== undefined && envVal !== "") return envVal;
  const key = name;
  const alt = name
    .toLowerCase()
    .replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
  const fromFile = fileCfg[key] ?? fileCfg[alt] ?? fileCfg[name.toLowerCase()];
  if (fromFile === undefined || fromFile === null) return undefined;
  return String(fromFile);
}

function str(name: string, fallback: string): string {
  return raw(name) ?? fallback;
}

function num(name: string, fallback: number): number {
  const v = raw(name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw new Error(`Variável ${name} inválida: ${v}`);
  }
  return n;
}

/** Lê primary; se ausente, alias (ex. KILL_MIN_QUOTE_SOL → MIN_QUOTE_SOL). */
function numAlias(primary: string, alias: string, fallback: number): number {
  const v = raw(primary);
  if (v !== undefined) {
    const n = Number(v);
    if (!Number.isFinite(n)) {
      throw new Error(`Variável ${primary} inválida: ${v}`);
    }
    return n;
  }
  return num(alias, fallback);
}

function bool(name: string, fallback: boolean): boolean {
  const v = raw(name);
  if (v === undefined) return fallback;
  const s = v.toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

function modeFrom(): Mode {
  const m = (raw("MODE") ?? "paper").toLowerCase();
  if (m === "paper" || m === "shadow" || m === "live") return m;
  throw new Error(`MODE inválido: ${m} (use paper|shadow|live)`);
}

export type Strategy = "grid" | "auto" | "opportunity";

function strategyFrom(): Strategy {
  const s = (raw("STRATEGY") ?? "grid").toLowerCase();
  if (s === "auto" || s === "automatico" || s === "automático") return "auto";
  if (["opportunity", "oportunidade", "sniper", "opp", "vencedor"].includes(s))
    return "opportunity";
  if (s === "grid" || s === "grade" || s === "manual") return "grid";
  throw new Error(`STRATEGY inválida: ${s} (use grid|auto|opportunity)`);
}

function clampSessionMs(ms: number): number {
  if (ms <= 0) {
    throw new Error("SESSION_MAX_MS deve ser > 0");
  }
  if (ms > SESSION_HARD_CAP_MS) {
    console.warn(
      `[config] SESSION_MAX_MS=${ms} > 60min — forçando hard cap ${SESSION_HARD_CAP_MS}ms`
    );
    return SESSION_HARD_CAP_MS;
  }
  return ms;
}

/** Arredonda USD para 6 casas (evita lixo float em notional). */
export function roundUsd(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1e6) / 1e6;
}

const mode = modeFrom();
const strategy = strategyFrom();
/**
 * Padrão vencedor: token da oportunidade é lixo por definição — afrouxa os
 * defaults de "entrada segura" que matariam o trade (liq/quote/impacto/
 * round-trip/slippage), SÓ quando o usuário não definiu o valor. O que NÃO
 * afrouxa: triagem que impede a SAÍDA (freeze/delegate/hook), simulação,
 * allowlist Jupiter, tetos SOL da operação e as saídas cirúrgicas OPP_*.
 */
const isOpp = strategy === "opportunity";
function oppDefault(name: string, normal: number, loosened: number): number {
  if (!isOpp) return normal;
  const v = raw(name);
  // UI injeta os defaults legados como env: valor == legado conta como ausente.
  // P/ forçar mais rigor no opp, defina um valor diferente do legado.
  if (v === undefined || Number(v) === normal) return loosened;
  return normal;
}
const tradeMin = num("TRADE_USD_MIN", 1);
/**
 * Teto USD por ordem (live + Auto). Default $2 (seguro).
 * Subir via env/UI (ex. TRADE_USD_MAX=4) para lotes Auto maiores.
 */
let tradeMax = num("TRADE_USD_MAX", DEFAULT_TRADE_USD_MAX);
if (!(tradeMax > 0)) {
  throw new Error(`TRADE_USD_MAX deve ser > 0 (recebido ${tradeMax})`);
}
if (!(tradeMin > 0)) {
  throw new Error(`TRADE_USD_MIN deve ser > 0 (recebido ${tradeMin})`);
}
if (tradeMax < tradeMin) {
  throw new Error(
    `TRADE_USD_MAX (${tradeMax}) < TRADE_USD_MIN (${tradeMin})`
  );
}

/**
 * Clampa notional de uma ordem (initial / rebuy) em [MIN, MAX] e hard live.
 */
export function clampTradeUsd(usd: number, label = "notional"): number {
  let v = roundUsd(usd);
  if (!(v > 0)) {
    throw new Error(`${label}: valor USD inválido (${usd})`);
  }
  if (v < tradeMin) {
    console.warn(`[config] ${label}=${v} < MIN ${tradeMin} — clamp ↑`);
    v = tradeMin;
  }
  if (v > tradeMax) {
    console.warn(`[config] ${label}=${v} > MAX ${tradeMax} — clamp ↓`);
    v = tradeMax;
  }
  return roundUsd(v);
}

/** TRADE_USD legado = fallback do lote inicial se INITIAL_BUY_USD ausente. */
const legacyTradeUsd = num("TRADE_USD", 1.5);
const initialBuyUsd = clampTradeUsd(
  num("INITIAL_BUY_USD", legacyTradeUsd),
  "INITIAL_BUY_USD"
);

let maxDrawdownUsd = num("MAX_DRAWDOWN_USD", HARD_MAX_DRAWDOWN_USD_DEFAULT);
if (maxDrawdownUsd <= 0) {
  throw new Error("MAX_DRAWDOWN_USD deve ser > 0");
}

let jitoTipLamportsMax = num(
  "JITO_TIP_LAMPORTS_MAX",
  HARD_JITO_TIP_LAMPORTS_MAX
);
if (jitoTipLamportsMax > HARD_JITO_TIP_LAMPORTS_MAX) {
  console.warn(
    `[config] JITO_TIP_LAMPORTS_MAX clamp → ${HARD_JITO_TIP_LAMPORTS_MAX}`
  );
  jitoTipLamportsMax = HARD_JITO_TIP_LAMPORTS_MAX;
}

/**
 * Lê REBUY_1_DROP_PCT / REBUY_1_USD, REBUY_2_*, … em sequência.
 * Para no primeiro N sem DROP (USD opcional → fallback INITIAL_BUY_USD).
 */
function parseRebuyLadder(): RebuyLevel[] {
  const levels: RebuyLevel[] = [];
  for (let n = 1; n <= MAX_LADDER_LEVELS; n++) {
    const dropRaw = raw(`REBUY_${n}_DROP_PCT`);
    if (dropRaw === undefined) break;
    const dropPct = Number(dropRaw);
    if (!Number.isFinite(dropPct) || dropPct <= 0) {
      throw new Error(`REBUY_${n}_DROP_PCT inválido: ${dropRaw}`);
    }
    const usdRaw = raw(`REBUY_${n}_USD`);
    const usd =
      usdRaw !== undefined
        ? clampTradeUsd(Number(usdRaw), `REBUY_${n}_USD`)
        : initialBuyUsd;
    levels.push({ n, dropPct, usd });
  }
  return levels;
}

/**
 * SELL_N_RISE_PCT (alias EXIT_SLICE_N_RISE_PCT).
 * Nível N alinha à fatia de nível N (1=initial, 2=rebuy1, …).
 * Default 8% se não definido (BE Jupiter ~6% + folga; mid 5% era curto).
 */
function parseSellRisePct(maxLevel: number, defaultRise: number): number[] {
  const rises: number[] = [];
  for (let n = 1; n <= maxLevel; n++) {
    const rawVal =
      raw(`SELL_${n}_RISE_PCT`) ?? raw(`EXIT_SLICE_${n}_RISE_PCT`);
    if (rawVal !== undefined) {
      const pct = Number(rawVal);
      if (!Number.isFinite(pct) || pct <= 0) {
        throw new Error(`SELL_${n}_RISE_PCT inválido: ${rawVal}`);
      }
      rises.push(pct);
    } else {
      rises.push(defaultRise);
    }
  }
  return rises;
}

const rebuyLadder = parseRebuyLadder();
/** Default se a ladder estiver vazia no .env — grade mínima legível. */
const defaultRebuys: RebuyLevel[] =
  rebuyLadder.length > 0
    ? rebuyLadder
    : [
        { n: 1, dropPct: 4, usd: clampTradeUsd(1.5, "REBUY_1_USD") },
        { n: 2, dropPct: 6, usd: clampTradeUsd(2, "REBUY_2_USD") },
      ];

const defaultSellRise = num(
  "SELL_RISE_PCT",
  num("EXIT_THRESHOLD_PCT", 8)
);
/** sellRiseByLevel[0] = SELL_1 (fatia initial); [1] = SELL_2 (rebuy1); … */
const sellRiseByLevel = parseSellRisePct(
  1 + defaultRebuys.length,
  defaultSellRise
);

/** Auto: SOL min/max por compra (defaults micro ≈ ≤$2 @ SOL_PRICE). */
const autoBuySolMin = Math.max(0.0001, num("AUTO_BUY_SOL_MIN", 0.01));
let autoBuySolMax = Math.max(autoBuySolMin, num("AUTO_BUY_SOL_MAX", 0.013));
const autoDropPctMin = Math.max(0.1, num("AUTO_DROP_PCT_MIN", 3));
let autoDropPctMax = Math.max(autoDropPctMin, num("AUTO_DROP_PCT_MAX", 8));
/** Auto: teto SOL da operação (compras + fees no custo). Default 0.05. */
let autoMaxSol = Math.max(autoBuySolMin, num("AUTO_MAX_SOL", 0.05));
if (autoBuySolMax < autoBuySolMin) autoBuySolMax = autoBuySolMin;
if (autoDropPctMax < autoDropPctMin) autoDropPctMax = autoDropPctMin;
if (autoMaxSol < autoBuySolMin) autoMaxSol = autoBuySolMin;

export const appConfig = {
  mode,
  /** grade DCA (default) | auto (P&L por custo da operação). */
  strategy,
  heliusRpcUrl: str("HELIUS_RPC_URL", ""),
  heliusWsUrl: str("HELIUS_WS_URL", ""),
  /** Mint Solana do token a observar / tradear. */
  mint: str("MINT", "9CpKSjqL3dgfoZoiWKLo3cJZdAEHTHVL2m1XsSqxsbXd"),
  /**
   * Pool do feed (Dex/Gecko). Vazio = resolver automaticamente o melhor par SOL
   * no boot (DexScreener/Gecko). Override manual se o usuário colar o address.
   */
  poolAddress: str("POOL_ADDRESS", ""),
  /** true se pool veio do auto-resolve (não colado pelo usuário). */
  poolResolvedAuto: false as boolean,
  /** Hard stop de sessão (ms), teto absoluto 60 min. */
  sessionMaxMs: clampSessionMs(num("SESSION_MAX_MS", SESSION_HARD_CAP_MS)),
  heartbeatMs: num("HEARTBEAT_MS", 15_000),
  /** Intervalo de poll do feed de preço (ms). */
  pollIntervalMs: num("POLL_INTERVAL_MS", 2_000),
  /** Lote inicial (compra imediata no start). */
  initialBuyUsd,
  /** Auto: SOL por compra (min = 1ª compra; max = teto do sorteio no rebuy). */
  autoBuySolMin,
  autoBuySolMax,
  /**
   * Auto: % queda desde fill da ÚLTIMA compra.
   * Alvo sorteado em [min,max] após cada compra (não vs âncora inicial).
   */
  autoDropPctMin,
  autoDropPctMax,
  /** Auto: máximo de SOL nesta operação (Σ compras+fees). */
  autoMaxSol,
  /** Auto: cooldown anti-spam entre compras (ms). */
  autoRebuyCooldownMs: Math.max(
    0,
    Math.floor(num("AUTO_REBUY_COOLDOWN_MS", 8_000))
  ),
  /** Auto: reserva mínima de SOL (fees) — não gasta em compra. */
  autoSolReserve: Math.max(0, num("AUTO_SOL_RESERVE", 0.005)),
  /** Auto paper: saldo SOL simulado no start (caixa; não é âncora de lucro). */
  autoPaperSolStart: Math.max(0.01, num("AUTO_PAPER_SOL_START", 0.1)),
  /**
   * Auto: rodada única — após 1 sell-all lucrativo (LUCRO OP OK / gate ok)
   * encerra a sessão (sem reentrada / novas compras). false = FLAT + wait reentry.
   */
  autoSingleRound: bool("AUTO_SINGLE_ROUND", false),
  /**
   * Auto: permitir recompras após start com saldo ATA pré-existente.
   * false (default) + saldo>0 no boot → sell-only com lucro até ligar.
   * Start flat (sem saldo): L1 + rebuys seguem normais (flag só trava rebuy
   * quando a sessão nasceu com inventário seed).
   */
  autoAllowRebuys: bool("AUTO_ALLOW_REBUYS", false),
  /**
   * OPPORTUNITY (padrão vencedor): entrada só com oscilação viva + dip.
   * Defaults da análise 10d; todos configuráveis OPP_*.
   */
  oppMinVol10Usd: Math.max(0, num("OPP_MIN_VOL10_USD", 15_000)),
  oppMinTrend10Pct: num("OPP_MIN_TREND10_PCT", -5),
  oppMinDipPct: Math.max(0, num("OPP_MIN_DIP_PCT", 5)),
  oppMaxDipPct: Math.max(5, num("OPP_MAX_DIP_PCT", 45)),
  oppMinScore: Math.min(100, Math.max(0, num("OPP_MIN_SCORE", 60))),
  oppStrongScore: Math.min(100, Math.max(0, num("OPP_STRONG_SCORE", 75))),
  /** Burst mínimo de entrada: volAccel1m ≥ 0.8x OU buy pressure m5 ≥ 55%. */
  oppMinBurstVolAccel: Math.max(0, num("OPP_MIN_BURST_VOL_ACCEL", 0.8)),
  oppMinBurstBuyPressure: Math.min(
    1,
    Math.max(0, num("OPP_MIN_BURST_BUY_PRESSURE", 0.55))
  ),
  /** Pós hard-stop: cooldown sem reentrada + score mínimo p/ reentrar. */
  oppStopCooldownMs: Math.max(
    0,
    Math.floor(num("OPP_STOP_COOLDOWN_MS", 60_000))
  ),
  oppPostStopMinScore: Math.min(
    100,
    Math.max(0, num("OPP_POST_STOP_MIN_SCORE", 0))
  ),
  /** Pós take-profit: cooldown anti chasing pós-win (paper LUIGI T3). */
  oppTpCooldownMs: Math.max(
    0,
    Math.floor(num("OPP_TP_COOLDOWN_MS", 0))
  ),
  /** Score mínimo c/ burst só de buy pressure (sem aceleração de volume). */
  oppWeakBurstMinScore: Math.min(
    100,
    Math.max(0, num("OPP_WEAK_BURST_MIN_SCORE", 65))
  ),
  /** Burst só por aceleração de volume (buy pressure anti-preditiva). */
  oppRequireVolAccelBurst: bool("OPP_REQUIRE_VOL_ACCEL_BURST", true),
  /** V2: repetição frenética, gates físicos, sem score/cooldown longo. */
  oppV2: bool("OPP_V2", true),
  oppMinAmplitudePct: Math.max(0, num("OPP_MIN_AMPLITUDE_PCT", 4)),
  oppMinMicroDipPct: Math.max(0, num("OPP_MIN_MICRO_DIP_PCT", 12)),
  oppMaxMicroDipPct: Math.max(5, num("OPP_MAX_MICRO_DIP_PCT", 35)),
  oppMaxPosInRange: Math.min(1, Math.max(0, num("OPP_MAX_POS_IN_RANGE", 0.6))),
  /** Lote padrão / lote forte (score alto). Teto duro continua AUTO_MAX_SOL. */
  oppBuySol: Math.max(0.001, num("OPP_BUY_SOL", 0.05)),
  oppBuySolStrong: Math.max(0.001, num("OPP_BUY_SOL_STRONG", 0.1)),
  /** Saídas cirúrgicas (% líquido vs custo da operação). */
  oppTakeProfitPct: Math.max(0.5, num("OPP_TAKE_PROFIT_PCT", 5.5)),
  oppStopLossPct: Math.max(1, num("OPP_STOP_LOSS_PCT", 8)),
  oppTimeStopMs: Math.max(0, Math.floor(num("OPP_TIME_STOP_MS", 150_000))),
  oppTrailingArmPct: Math.max(1, num("OPP_TRAILING_ARM_PCT", 8)),
  oppTrailingGivebackPp: Math.max(0.5, num("OPP_TRAILING_GIVEBACK_PP", 4)),
  oppBreakevenArmPct: Math.max(0.5, num("OPP_BREAKEVEN_ARM_PCT", 4)),
  oppBreakevenFloorPct: num("OPP_BREAKEVEN_FLOOR_PCT", 0.5),
  /** Reentrada no mesmo mint: janela viva pós-flat (ms). 0 = sem limite. */
  oppReentryWindowMs: Math.max(
    0,
    Math.floor(num("OPP_REENTRY_WINDOW_MS", 30 * 60_000))
  ),
  /** Recompra no modo opp: OFF por padrão (single-shot; DCA não salvou). */
  oppAllowRebuy: bool("OPP_ALLOW_REBUY", false),
  /**
   * Seed/manual: piso de custo SOL confirmado pelo operador.
   * Se >0 → max(estimado, este) e libera sell (trust).
   */
  seedCostSol: Math.max(0, num("SEED_COST_SOL", 0)),
  /**
   * Seed/manual: aceitar estimativa conservadora (max txs/pro-rata/mid×pad)
   * como trusted. Default false — HOLD até confirmação (anti lucro falso).
   */
  seedAcceptEstimate: bool("SEED_ACCEPT_ESTIMATE", false),
  /**
   * Pad ≥1 sobre mid quando mid entra no piso de custo seed/manual.
   * Default 1.25 (slippage/fees manuais acima do mid).
   */
  seedMidPad: Math.max(1, num("SEED_MID_PAD", 1.25)),
  /**
   * Alias legado: mesmo valor do lote inicial (clamps TRADE_USD_*).
   * Preferir INITIAL_BUY_USD / REBUY_N_USD na grade.
   */
  tradeUsd: initialBuyUsd,
  tradeUsdMin: tradeMin,
  tradeUsdMax: tradeMax,
  /** Ladder de recompras (queda desde a ÚLTIMA compra). */
  rebuyLadder: defaultRebuys,
  /**
   * % de alta por nível de fatia (índice 0 = nível 1 / initial).
   * Ver `sellRisePctForLevel(level)`.
   */
  sellRiseByLevel,
  /** Liquidez mínima USD — abaixo disso: kill-switch. */
  minLiqUsd: num("MIN_LIQ_USD", oppDefault("MIN_LIQ_USD", 8_000, 1_500)),
  /**
   * Reserva SOL (quote) mínima do pool — kill `min_quote_sol`.
   * UI/env: `KILL_MIN_QUOTE_SOL` (alias legado `MIN_QUOTE_SOL`). Default 30.
   * É SOL do lado quote do pool, **não** USD.
   */
  minQuoteSol: Math.max(
    0,
    numAlias(
      "KILL_MIN_QUOTE_SOL",
      "MIN_QUOTE_SOL",
      isOpp &&
        (raw("KILL_MIN_QUOTE_SOL") === undefined ||
          Number(raw("KILL_MIN_QUOTE_SOL")) === 30) &&
        raw("MIN_QUOTE_SOL") === undefined
        ? 5
        : 30
    )
  ),
  /** Queda % de liquidez que dispara kill (ex. 25 = −25%). */
  liqDropPct: num("LIQ_DROP_PCT", oppDefault("LIQ_DROP_PCT", 25, 45)),
  liqDropWindowMs: num("LIQ_DROP_WINDOW_MS", 30_000),
  maxDrawdownUsd,
  maxLossesStreak: num("MAX_LOSSES_STREAK", oppDefault("MAX_LOSSES_STREAK", 3, 6)),
  maxImpactPct: num("MAX_IMPACT_PCT", oppDefault("MAX_IMPACT_PCT", 1.0, 3.0)),
  maxSlippageBps: num("MAX_SLIPPAGE_BPS", oppDefault("MAX_SLIPPAGE_BPS", 100, 300)),
  /** Deadline de fetch externo (ms). */
  httpTimeoutMs: Math.max(100, Math.floor(num("HTTP_TIMEOUT_MS", 8_000))),
  /** Idade máxima de tick p/ comprar (ms); acima = stale, só sell/hold. */
  tickMaxAgeMs: Math.max(1_000, Math.floor(num("TICK_MAX_AGE_MS", 15_000))),
  /**
   * Decimals reais do mint (triagem RPC no boot). null = ainda não inspecionado;
   * TOKEN_DECIMALS do env é só fallback manual.
   */
  tokenDecimals: (() => {
    const v = raw("TOKEN_DECIMALS");
    if (v === undefined) return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 && n <= 18 ? n : null;
  })() as number | null,
  /** Override explícito p/ mint com freeze/permanent-delegate/transfer-hook/frozen. */
  allowRiskyMint: bool("ALLOW_RISKY_MINT", false),
  /** Perda máx. estimada no round-trip Jupiter antes da 1ª compra live (%). */
  roundTripMaxLossPct: Math.max(0, num("ROUND_TRIP_MAX_LOSS_PCT", oppDefault("ROUND_TRIP_MAX_LOSS_PCT", 10, 15))),
  /** Desliga round-trip pré-compra live (não recomendado). */
  skipRoundTripCheck: bool("SKIP_ROUND_TRIP_CHECK", false),
  /** Permite host Jupiter fora da allowlist HTTPS (não recomendado). */
  allowUntrustedJupiterHost: bool("ALLOW_UNTRUSTED_JUPITER_HOST", false),
  /** Emergência: pula simulateTransaction antes do send live (não recomendado). */
  skipTxSimulation: bool("SKIP_TX_SIMULATION", false),
  /** Kill se RPC sem OK há mais que este (ms). Default 60s. */
  rpcStaleMs: num("RPC_STALE_MS", 60_000),
  /**
   * Com inventário aberto: multiplica RPC_STALE_MS antes de soft-pause.
   * Nunca kill `rpc_stale` enquanto holding (KILL_FLATTEN permanece false).
   */
  rpcStaleHoldMultiplier: Math.max(
    1,
    num("RPC_STALE_HOLD_MULTIPLIER", 3)
  ),
  /** Tentativas quote Jupiter (rede/429/5xx). Default 3. */
  jupiterQuoteRetries: Math.max(
    1,
    Math.floor(num("JUPITER_QUOTE_RETRIES", 3))
  ),
  /** Backoff base (ms) entre retries de quote Jupiter. */
  jupiterQuoteRetryBaseMs: Math.max(
    50,
    Math.floor(num("JUPITER_QUOTE_RETRY_BASE_MS", 400))
  ),
  /**
   * Razão máx. |fill/mid| ao gravar fatia. Acima → rejeita/corrige (anti 20–80×).
   * Default 10 (permite mid≠fill tipico ~1.3×; bloqueia absurdo).
   */
  fillSanityMaxRatio: Math.max(2, num("FILL_SANITY_MAX_RATIO", 10)),
  /**
   * Cooldown mínimo entre compras de rebuy (ms). Evita L2+L3 no mesmo dump.
   * Não bloqueia a compra inicial do start.
   */
  rebuyCooldownMs: Math.max(0, Math.floor(num("REBUY_COOLDOWN_MS", 15_000))),
  /**
   * Máx. de rebuys desde o último sell (ou recovery). 1 = só um rebuy por dump.
   * 0 = sem limite (legado).
   */
  maxRebuysPerDump: Math.max(0, Math.floor(num("MAX_REBUYS_PER_DUMP", 1))),
  /**
   * Se mid sobe este % desde o fill da última compra, zera contador de dump.
   */
  dumpRecoveryPct: Math.max(0, num("DUMP_RECOVERY_PCT", 2)),
  /**
   * Kill-switch: default NÃO flatten (só para + loga posição, igual SIGINT).
   * KILL_FLATTEN=true → flatten lossy (legado / emergência explícita).
   */
  killFlatten: bool("KILL_FLATTEN", false),
  /**
   * @deprecated grade DCA substitui dump-desde-high.
   * Mantido só p/ compat de .env antigos / logs.
   */
  entryThresholdPct: num("ENTRY_THRESHOLD_PCT", 6),
  /**
   * @deprecated use SELL_N_RISE_PCT. Fallback default de rise se SELL_N ausente.
   */
  exitThresholdPct: defaultSellRise,
  /** Stop loss global % desde o preço da ÚLTIMA fatia. 0 = desliga. Flatten total. */
  stopLossPct: num("STOP_LOSS_PCT", 0),
  /**
   * Após flat (última fatia vendida): queda % desde o fill da última venda
   * para reabrir L1 (INITIAL_BUY_USD). Default 4.
   */
  reentryDropPct: Math.max(0, num("REENTRY_DROP_PCT", 4)),
  /** Tempo máximo da fatia mais antiga (ms). 0 = desliga (recomendado na grade). */
  maxHoldMs: num("MAX_HOLD_MS", 0),

  /**
   * Fee floor / BE — informativo na grade (entrada inicial é imediata).
   */
  feeFloorPct: num("FEE_FLOOR_PCT", 5.9),
  bePct: num("BE_PCT", num("FEE_FLOOR_PCT", 5.9)),
  /** Fee venue modelada por lado (PumpSwap mcap baixa = 1,25%). */
  venueFeePct: num("VENUE_FEE_PCT", oppDefault("VENUE_FEE_PCT", 1.25, 0.35)),
  /** Slip modelo por lado (%). */
  modelSlipPct: num("MODEL_SLIP_PCT", oppDefault("MODEL_SLIP_PCT", 0.4, 0.3)),
  /** Fonte de preço: dexscreener | geckoterminal | jupiter */
  priceSource: (str("PRICE_SOURCE", "dexscreener").toLowerCase() as
    | "dexscreener"
    | "geckoterminal"
    | "jupiter"),
  /** Usar quote Jupiter no gate de compra (impacto). */
  useJupiterGate: (raw("USE_JUPITER_GATE") ?? "true").toLowerCase() !== "false",
  /**
   * Gate de breakeven na venda (paper+live): quote Jupiter sell → só vende
   * se lucro líquido ≥ MIN_PROFIT_SOL (e MIN_PROFIT_USD se > 0).
   * Se SELL_N bateu % mas quote não passa → HOLD. Flatten ignora o gate.
   * Auto sell-all: mesmo gate via operationProfitGate (lucro mín. p/ venda do total).
   */
  useSellBreakevenGate:
    (raw("USE_SELL_BREAKEVEN_GATE") ?? "true").toLowerCase() !== "false",
  /**
   * Lucro líquido mínimo em SOL p/ liberar venda / sell-all Auto
   * (após custo + buffer fee). Default 0 → grade: BE estrito; Auto: piso 1% do custo.
   * Ex.: 0.001 = exige net ≥ 0.001 SOL (não só o piso %).
   */
  minProfitSol: Math.max(0, num("MIN_PROFIT_SOL", 0)),
  /**
   * Lucro líquido mínimo em USD p/ venda / sell-all Auto. 0 = desliga checagem USD.
   * Se > 0, exige netUsd ≥ este além do MIN_PROFIT_SOL.
   */
  minProfitUsd: Math.max(0, num("MIN_PROFIT_USD", 0)),
  /**
   * Buffer de fee de rede/tip estimado na venda (SOL), somado ao custo.
   * Default ~0.0001 SOL (priority + margem).
   */
  sellFeeBufferSol: Math.max(0, num("SELL_FEE_BUFFER_SOL", 0.0001)),
  /** SOL em USD p/ converter notional ↔ lamports / breakeven paper. */
  solPriceUsd: (() => {
    // Inválido/NaN/<=0 => 150, mesmo fallback do executor/scanner.
    // (num() lançaria no boot antes do fallback valer.)
    const v = raw("SOL_PRICE_USD");
    const n = v === undefined ? 150 : Number(v);
    return Number.isFinite(n) && n > 0 ? n : 150;
  })(),
  jupiterQuoteUrl: str(
    "JUPITER_QUOTE_URL",
    "https://lite-api.jup.ag/swap/v1/quote"
  ),
  /**
   * POST build swap — /swap/v1/swap (NÃO /order).
   * Tokens &lt;24h no Ultra /order costumam ter fee de plataforma alta.
   */
  jupiterSwapUrl: str(
    "JUPITER_SWAP_URL",
    "https://lite-api.jup.ag/swap/v1/swap"
  ),
  /** SOL mint (WSOL) para quotes. */
  solMint: "So11111111111111111111111111111111111111112",
  solDecimals: 9,
  dataDir: str("DATA_DIR", "data"),
  /**
   * Presença de chave — valor NUNCA é exposto via appConfig para evitar logs acidentais.
   * Use hasPrivateKeyConfigured() / loadKeypairFromEnv().
   */
  hasPrivateKey: hasPrivateKeyConfigured(),
  /** Dry-run live: monta quote+/swap, não assina/envia. */
  liveDryRun: bool("LIVE_DRY_RUN", false),
  /** Tip Jito opcional (default off). */
  useJitoTip: bool("USE_JITO_TIP", false),
  jitoTipLamports: num("JITO_TIP_LAMPORTS", 10_000),
  jitoTipLamportsMax: jitoTipLamportsMax,
  /** Priority fee max quando tip Jito off (lamports). */
  priorityFeeMaxLamports: num("PRIORITY_FEE_MAX_LAMPORTS", 50_000),
  /**
   * Teto de priority fee nos retries (escalate após expire/ambíguo).
   * Default 200k lamports — free RPC / Jupiter constraints.
   */
  livePriorityFeeCapLamports: Math.max(
    50_000,
    Math.floor(num("LIVE_PRIORITY_FEE_CAP_LAMPORTS", 200_000))
  ),
  /**
   * Tentativas live (quote+swap fresco) após expire/falha ambígua.
   * Default 3; backoff curto entre tentativas.
   */
  liveSwapRetries: Math.max(1, Math.floor(num("LIVE_SWAP_RETRIES", 3))),
  /** Backoff base (ms) entre retries live — classificado por tipo de erro. */
  liveRetryBackoffMs: Math.max(
    200,
    Math.floor(num("LIVE_RETRY_BACKOFF_MS", 1_500))
  ),
  /** Timeout de confirmação de sig (ms) via getSignatureStatuses/getTransaction. */
  liveConfirmTimeoutMs: Math.max(
    5_000,
    Math.floor(num("LIVE_CONFIRM_TIMEOUT_MS", 45_000))
  ),
  /**
   * Circuit breaker: N falhas terminais live (buy/sell) seguidas → kill sem flatten.
   * Evita loop de tick que re-tenta Jupiter e drena priority fee.
   * Buy ambíguo/slip/rpc NÃO conta (L1 Auto retenta com cooldown).
   */
  liveExecFailMax: Math.max(1, Math.floor(num("LIVE_EXEC_FAIL_MAX", 3))),
  /**
   * Após sell terminal (não-fantasma), pausa tentativas de venda por este ms.
   * Default 12s — cobre ≥1 poll e evita re-quote/re-send imediato.
   */
  liveSellCooldownMs: Math.max(
    0,
    Math.floor(num("LIVE_SELL_COOLDOWN_MS", 12_000))
  ),
  /**
   * Auto FLAT: cooldown entre tentativas de L1 após falha (ambíguo/RPC/etc.).
   * Nunca “gruda” em FLAT só com heartbeat — retenta no cadência.
   */
  autoL1RetryCooldownMs: Math.max(
    0,
    Math.floor(num("AUTO_L1_RETRY_COOLDOWN_MS", 10_000))
  ),
  /**
   * Ctrl+C / SIGINT: por padrão NÃO faz flatten (não vende no prejuízo).
   * FLATTEN_ON_EXIT=true → flatten no exit (ciente do risco).
   * FLATTEN_FORCE=true → mesmo efeito (força liquidação).
   * Segundo Ctrl+C também força flatten (ver index.ts).
   */
  flattenOnExit: bool("FLATTEN_ON_EXIT", false),
  flattenForce: bool("FLATTEN_FORCE", false),
};

/** Fee floor efetivo: BE_PCT se explícito, senão FEE_FLOOR_PCT. */
export function effectiveFeeFloorPct(): number {
  const beRaw = raw("BE_PCT");
  if (beRaw !== undefined) return Number(beRaw);
  return appConfig.feeFloorPct;
}

/** % de alta para vender a fatia de nível `level` (1-based). */
export function sellRisePctForLevel(level: number): number {
  const idx = level - 1;
  if (idx >= 0 && idx < appConfig.sellRiseByLevel.length) {
    return appConfig.sellRiseByLevel[idx]!;
  }
  return appConfig.exitThresholdPct;
}

/** Resumo legível da grade p/ logs / docs. */
export function formatGridSummary(): string {
  const parts = [
    `INITIAL_BUY_USD=$${appConfig.initialBuyUsd}→fatia1/SELL_1=${sellRisePctForLevel(1)}%`,
  ];
  for (const r of appConfig.rebuyLadder) {
    const sellLvl = r.n + 1;
    parts.push(
      `REBUY_${r.n}: −${r.dropPct}% / $${r.usd} → fatia${sellLvl}/SELL_${sellLvl}=${sellRisePctForLevel(sellLvl)}%`
    );
  }
  return parts.join(" | ");
}

/** Resumo do modo Auto (custo da operação + teto + lucro mín. venda total). */
export function formatAutoSummary(): string {
  return (
    `AUTO buy SOL ${appConfig.autoBuySolMin}–${appConfig.autoBuySolMax} | ` +
    `drop ${appConfig.autoDropPctMin}–${appConfig.autoDropPctMax}% | ` +
    `maxOp=${appConfig.autoMaxSol} SOL | ` +
    `minLucroVenda=${appConfig.minProfitSol} SOL` +
    (appConfig.minProfitUsd > 0 ? `/$${appConfig.minProfitUsd}` : "") +
    ` | rodadaUnica=${appConfig.autoSingleRound ? "ON" : "OFF"} | ` +
    `permitirRecompras=${appConfig.autoAllowRebuys ? "ON" : "OFF"} | ` +
    `cooldown=${appConfig.autoRebuyCooldownMs}ms | reserve=${appConfig.autoSolReserve} SOL | ` +
    `paperStart=${appConfig.autoPaperSolStart} SOL`
  );
}

/** Resumo do modo Opportunity (padrão vencedor). */
export function formatOpportunitySummary(): string {
  const c = appConfig;
  return (
    `OPP vol10≥$${c.oppMinVol10Usd} trend10>${c.oppMinTrend10Pct}% dip ${c.oppMinDipPct}–${c.oppMaxDipPct}% ` +
    `score≥${c.oppMinScore} (forte≥${c.oppStrongScore}) | lote ${c.oppBuySol}/${c.oppBuySolStrong} SOL tetoOp=${c.autoMaxSol} | ` +
    `TP +${c.oppTakeProfitPct}% SL −${c.oppStopLossPct}% time-stop ${Math.round(c.oppTimeStopMs / 1000)}s ` +
    `trailing arma +${c.oppTrailingArmPct}%/−${c.oppTrailingGivebackPp}pp BE arma +${c.oppBreakevenArmPct}% | ` +
    `burst volAccel≥${c.oppMinBurstVolAccel}x ou buyPress≥${Math.round(c.oppMinBurstBuyPressure * 100)}% | ` +
    `pós-stop cooldown ${Math.round(c.oppStopCooldownMs / 60000)}min + score≥${c.oppPostStopMinScore} | ` +
    `pós-TP cooldown ${Math.round(c.oppTpCooldownMs / 60000)}min | burst fraco score≥${c.oppWeakBurstMinScore} | ` +
    `rebuy=${c.oppAllowRebuy ? "ON" : "OFF"} reentrada≤${Math.round(c.oppReentryWindowMs / 60000)}min | ` +
    `defaults afrouxados: MIN_LIQ=$${c.minLiqUsd} MIN_QUOTE=${c.minQuoteSol}SOL IMPACT≤${c.maxImpactPct}% SLIP=${c.maxSlippageBps}bps`
  );
}

/**
 * Converte SOL → USD p/ fills. Em live, clamp a TRADE_USD_MAX (default $2).
 * Auto não usa TRADE_USD_MIN (trabalha em SOL).
 */
export function autoSolToNotionalUsd(solAmount: number): number {
  const px = appConfig.solPriceUsd > 0 ? appConfig.solPriceUsd : 150;
  let usd = roundUsd(solAmount * px);
  if (!(usd > 0)) {
    throw new Error(`auto notional inválido: ${solAmount} SOL`);
  }
  const maxUsd = appConfig.tradeUsdMax;
  // Opportunity: teto é em SOL (OPP_BUY_SOL*/AUTO_MAX_SOL), não TRADE_USD_MAX —
  // senão o clamp USD cortaria o lote do padrão (0,05 SOL) silenciosamente.
  if (
    appConfig.strategy !== "opportunity" &&
    appConfig.mode === "live" &&
    usd > maxUsd
  ) {
    console.warn(
      `[config] auto ${solAmount} SOL ≈ $${usd} > TRADE_USD_MAX $${maxUsd} — clamp ↓`
    );
    usd = maxUsd;
  }
  return usd;
}

/**
 * SOL efetivo da ordem Auto após clamp USD (live → TRADE_USD_MAX).
 * Usar em custoOp / free-check — nunca o lote planejado pré-clamp.
 */
export function autoEffectiveBuySol(plannedSol: number): number {
  const px = appConfig.solPriceUsd > 0 ? appConfig.solPriceUsd : 150;
  const usd = autoSolToNotionalUsd(plannedSol);
  return usd / px;
}

function heliusConfigured(): boolean {
  return (
    !!appConfig.heliusRpcUrl &&
    !appConfig.heliusRpcUrl.includes("COLE_SUA_KEY")
  );
}

/**
 * Define POOL_ADDRESS em runtime (auto-resolve no boot ou override).
 * `auto=true` marca origem automática p/ logs/UI.
 */
export function setPoolAddress(pool: string, opts: { auto?: boolean } = {}): void {
  const p = (pool || "").trim();
  appConfig.poolAddress = p;
  appConfig.poolResolvedAuto = !!opts.auto && !!p;
}

/** Registra decimals reais lidos do mint (triagem RPC) p/ todo o processo. */
export function setTokenDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`token decimals inválido: ${decimals}`);
  }
  appConfig.tokenDecimals = decimals;
  process.env.TOKEN_DECIMALS = String(decimals);
}

/** Decimals efetivos: RPC (boot) > TOKEN_DECIMALS env > 6 (legado). */
export function effectiveTokenDecimals(): number {
  if (appConfig.tokenDecimals !== null) return appConfig.tokenDecimals;
  const n = Number(process.env.TOKEN_DECIMALS ?? 6);
  return Number.isInteger(n) && n >= 0 && n <= 18 ? n : 6;
}

/** Valida modo no boot. Paper default; live exige Helius (+ key ou dry-run). */
export function assertModeSafe(): void {
  if (appConfig.pollIntervalMs < 500) {
    throw new Error("POLL_INTERVAL_MS mínimo recomendado: 500ms (rate limit).");
  }

  if (appConfig.strategy === "grid" && appConfig.rebuyLadder.length === 0) {
    console.warn("[aviso] Nenhuma REBUY_* definida — só lote inicial.");
  }
  if (appConfig.strategy === "opportunity") {
    if (appConfig.oppBuySolStrong < appConfig.oppBuySol) {
      throw new Error("OPP_BUY_SOL_STRONG deve ser ≥ OPP_BUY_SOL");
    }
    if (appConfig.oppBuySol > appConfig.autoMaxSol) {
      console.warn(
        `[config] OPP_BUY_SOL=${appConfig.oppBuySol} > AUTO_MAX_SOL=${appConfig.autoMaxSol} — lote será cortado pelo teto da operação`
      );
    }
    console.warn(
      "[aviso] STRATEGY=opportunity (padrão vencedor): entrada afrouxada p/ token lixo com oscilação viva; " +
        "proteção migra p/ saída cirúrgica (TP/SL/time-stop/trailing) + tetos SOL. Valide em paper antes de live."
    );
  }
  if (appConfig.strategy === "auto" || appConfig.strategy === "opportunity") {
    if (appConfig.autoBuySolMax < appConfig.autoBuySolMin) {
      throw new Error("AUTO_BUY_SOL_MAX deve ser ≥ AUTO_BUY_SOL_MIN");
    }
    if (appConfig.autoDropPctMax < appConfig.autoDropPctMin) {
      throw new Error("AUTO_DROP_PCT_MAX deve ser ≥ AUTO_DROP_PCT_MIN");
    }
    if (!(appConfig.autoMaxSol >= appConfig.autoBuySolMin)) {
      throw new Error("AUTO_MAX_SOL deve ser ≥ AUTO_BUY_SOL_MIN");
    }
  }

  if (appConfig.mode === "paper") {
    if (appConfig.hasPrivateKey) {
      console.warn(
        "[aviso] PRIVATE_KEY/SOLANA_PRIVATE_KEY preenchida — MODE=paper IGNORA a chave e nunca assina. Remova do .env se não for usar live."
      );
    }
    if (!heliusConfigured()) {
      console.warn(
        "[aviso] HELIUS_RPC_URL não configurada de verdade. Paper sobe com feeds públicos (DexScreener); health RPC fica desligado."
      );
    }
  }

  if (appConfig.mode === "shadow") {
    console.warn(
      "[aviso] MODE=shadow: monta quote+/swap/v1 (sem /order) mas NÃO envia; fills do loop continuam paper salvo dry-run de build."
    );
    if (!heliusConfigured()) {
      console.warn(
        "[aviso] HELIUS_RPC_URL ausente — shadow de build ainda funciona (só Jupiter); envio continuaria bloqueado."
      );
    }
  }

  if (appConfig.mode === "live") {
    console.warn(
      "╔════════════════════════════════════════════════════════════╗"
    );
    console.warn(
      "║  MODE=live — DINHEIRO REAL. Carteira dedicada + risco.   ║"
    );
    console.warn(
      "║  Aceite zerar a carteira. Paper continua o default.      ║"
    );
    console.warn(
      "║  Nunca logamos PRIVATE_KEY. Não cole a key no chat.      ║"
    );
    console.warn(
      "╚════════════════════════════════════════════════════════════╝"
    );

    if (!heliusConfigured()) {
      throw new Error(
        "MODE=live exige HELIUS_RPC_URL real (mainnet Helius). Configure no .env."
      );
    }

    const dry = appConfig.liveDryRun || !appConfig.hasPrivateKey;
    if (!appConfig.hasPrivateKey && !appConfig.liveDryRun) {
      console.warn(
        "[aviso] MODE=live sem PRIVATE_KEY/SOLANA_PRIVATE_KEY — entrando em LIVE_DRY_RUN parcial (quote+/swap build, sem assinar/enviar)."
      );
    }
    if (appConfig.liveDryRun) {
      console.warn(
        "[aviso] LIVE_DRY_RUN=true — nenhuma tx será assinada/enviada."
      );
    }
    // Notionals já passaram por clampTradeUsd → ≤ TRADE_USD_MAX (default $2).
    console.warn(
      `[aviso] live TRADE_USD_MAX=$${appConfig.tradeUsdMax} (teto por ordem; suba no .env/UI se precisar de lotes Auto maiores).`
    );
    if (appConfig.useJitoTip) {
      console.warn(
        `[aviso] USE_JITO_TIP=true — tip capped em ${appConfig.jitoTipLamportsMax} lamports (pedido=${appConfig.jitoTipLamports}).`
      );
    }
  }
}

/** @deprecated use assertModeSafe */
export const assertPaperSafe = assertModeSafe;
