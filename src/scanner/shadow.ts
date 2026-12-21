/**
 * Scanner shadow rotativo: discovery DexScreener + watchlist viva +
 * candles/gate GeckoTerminal com orçamento global de requisições.
 *
 * NÃO executa nada (nem paper): registra em journal JSONL onde teria
 * entrado (would_enter) e o retorno forward do sinal. Paper multi-token
 * é a etapa seguinte, com portfólio/posições — fora daqui de propósito.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { writeFileAtomicSync } from "../fs-atomic.js";
import { dirname, join } from "node:path";
import {
  evaluateOpportunity,
  type OpportunityConfig,
} from "../signals/opportunity.js";
import { fetchWithTimeout, sleep } from "../market/http-retry.js";
import { executeLiveSwap, walletMintBalanceRaw } from "../execution/live.js";
import { profitFloor } from "../manual/manual-core.js";
import { closeEmptyMintAta } from "../execution/ata-close.js";
import { appConfig } from "../config.js";
import {
  RateBudget,
  alternativeProfile,
  assessRisk,
  nascimentoProfile,
  type RiskAssessment,
  candidatesFromDexPairs,
  candidatesFromGeckoPools,
  candlesFromGecko,
  candlesMatchSpot,
  pickCandleSide,
  classifyWatchState,
  evictionReason,
  rentEstSolForMint,
  fixedCostWithAtaCloseSol,
  shouldCloseAtaAfterSell,
  ataClosePnlAdjustmentSol,
  resolveSignalProfile,
  fluxoExitReason,
  fastWindow,
  lastSwapFromGecko,
  lastSwapGate,
  shouldReplace,
  slByAmplitude,
  trapVeto,
  toWatchToken,
  type Candidate,
  type WatchToken,
} from "./shadow-core.js";
import {
  MUSE_COMMAND_TTL_MS,
  MUSE_CONTROL_FILE,
  parseMuseControlQueue,
} from "./muse-control.js";

export interface ScannerShadowConfig {
  durationMs: number;
  watchlistSize: number;
  discoveryMs: number;
  dexPollMs: number;
  /** Intervalo de candle p/ WATCH; HOT usa hotCandleMs. */
  candleMs: number;
  hotCandleMs: number;
  geckoBudgetPerMin: number;
  dexBudgetPerMin: number;
  minLiquidityUsd: number;
  minVolumeM5Usd: number;
  /** Páginas de trending_pools + pools do Gecko por discovery. */
  geckoDiscoveryPages: number;
  journalPath: string;
  paper?: boolean;
  live?: boolean;
  /** Fim da rodada: vender tudo | hold (não vende) | continuar até saída automática. */
  endPolicy?: "sell-all" | "hold" | "continue";
  baseLotSol?: number;
  /** Perfis negociáveis; default fluxo-only (replay 2026-12-20 matou os demais). */
  allowedProfiles?: string[];
  /** Alvo de lucro líquido da rodada (SOL); 0/ausente = desligado. */
  profitTargetSol?: number;
  opportunity: OpportunityConfig;
}

export interface ScannerShadowSummary {
  startedAt: string;
  endedAt: string;
  durationMs: number;
  discoveryCycles: number;
  reservoirPeak: number;
  watchlistPeak: number;
  rotations: number;
  evictions: Record<string, number>;
  verdicts: number;
  verdictPass: number;
  gateAttempts: number;
  gatePass: number;
  gateRejects: Record<string, number>;
  signals: {
    symbol: string;
    mint: string;
    pool: string;
    at: string;
    priceUsd: number;
    profile: string;
    swapTxHash: string | null;
  }[];
  forwards: { symbol: string; horizonSec: number; returnPct: number }[];
  api: {
    geckoRequests: number;
    gecko429: number;
    dexRequests: number;
    dex429: number;
  };
  slotsOpened: number;
  slotsClosed: number;
  slotPnlSimSol: number;
  /** PnL que conta p/ meta: paper/shadow = estimativa realizada;
   *  live real = só PnL real confirmado da venda (pnlRealSol). */
  slotPnlMetaSol: number;
  finalWatchlist: { symbol: string; mint: string; state: string }[];
  journalPath: string;
}

const DEX = "https://api.dexscreener.com";
const GT = "https://api.geckoterminal.com/api/v2";
const SIGNAL_COOLDOWN_MS = 90_000;
const GATE_MIN_INTERVAL_MS = 60_000;
const MAX_ROTATIONS_PER_MIN = 3;
const FORWARD_HORIZONS_SEC = [60, 120, 300];

/** SOL_PRICE_USD inválido/NaN/<=0 => 150 (mesmo fallback do executor):
 *  NaN aqui quebrava TP/lote em silêncio (comparações sempre false).
 *  Preço vivo sobrescreve: default 150 com SOL real a US$60 inflou o
 *  entryPriceUsd 2,4× e disparou entry_invalidated instantâneo no
 *  dry-run de revisão 2026-12-19. */
let solPriceLiveUsd: number | null = null;
let solPriceLiveAtMs = 0;
// Env explícito válido conta como preço conhecido (escolha do Adriano);
// default 150 sem fetch vivo NÃO conta: se o Jupiter falhar no boot, o
// scanner rodava com 150 em silêncio e o bug do entryPrice inflado
// voltava (visto em dry-run sem rede, 2026-12-19). Fail-closed:
// sem preço conhecido, gate não aprova entrada.
const solPriceEnvExplicit = (() => {
  const n = Number(process.env.SOL_PRICE_USD);
  return process.env.SOL_PRICE_USD !== undefined && Number.isFinite(n) && n > 0;
})();
function solPriceKnown(): boolean {
  const liveFresh =
    solPriceLiveUsd != null && Date.now() - solPriceLiveAtMs < 5 * 60_000;
  return liveFresh || solPriceEnvExplicit;
}
function solPriceUsd(): number {
  if (solPriceLiveUsd && solPriceLiveUsd > 0) return solPriceLiveUsd;
  const n = Number(process.env.SOL_PRICE_USD ?? 150);
  return Number.isFinite(n) && n > 0 ? n : 150;
}
async function refreshSolPrice(): Promise<boolean> {
  try {
    const r = await fetch(
      "https://lite-api.jup.ag/tokens/v2/search?query=So11111111111111111111111111111111111111112",
      { signal: AbortSignal.timeout(4_000) }
    );
    const d: any = await r.json();
    const x = Array.isArray(d) ? d.find((t: any) => String(t.id).startsWith("So111")) : null;
    const px = Number(x?.usdPrice);
    if (Number.isFinite(px) && px > 0) {
      solPriceLiveUsd = px;
      solPriceLiveAtMs = Date.now();
      // Executor lê SOL_PRICE_USD do env: sincronizar p/ quote amount
      // e entry price usarem o mesmo preço.
      process.env.SOL_PRICE_USD = String(px);
      // appConfig congela solPriceUsd no boot; caminhos paper/quote/
      // breakeven leem dele — sincronizar p/ não divergir do env.
      appConfig.solPriceUsd = px;
      return true;
    }
  } catch { /* mantém env/fallback */ }
  return false;
}

interface PendingForward {
  symbol: string;
  mint: string;
  pool: string;
  profile: string;
  entryPriceUsd: number;
  atMs: number;
  done: Set<number>;
}

export async function runScannerShadow(
  cfg: ScannerShadowConfig
): Promise<ScannerShadowSummary> {
  const startedAtMs = Date.now();
  let deadlineMs = startedAtMs + cfg.durationMs;
  const endPolicy = cfg.endPolicy ?? "sell-all";
  let pastDeadline = false;
  let targetReached = false; // meta atingida: sem entradas, aguardando slots
  let roundDone = false;
  let entriesInFlight = 0;
  let lastSolPriceWarnMs = 0;
  let sellAbandoned = false;
  // Gecko free pune burst: orçamento baixo + espaçamento de 4s entre calls.
  const geckoBudget = new RateBudget(cfg.geckoBudgetPerMin, 60_000, 5_000);
  const dexBudget = new RateBudget(cfg.dexBudgetPerMin, 60_000, 500);
  const reservoir = new Map<string, Candidate>();
  const watch = new Map<string, WatchToken>();
  const latestPrice = new Map<string, number>();
  const latestPriceAtMs = new Map<string, number>();
  const rotationStamps: number[] = [];
  /** Cooldown pós-expulsão: sem reentrada imediata (loop visto no shadow). */
  const evictedUntilMs = new Map<string, number>();
  const forwards: PendingForward[] = [];
  /** 3 slots de trade: Discovery só trabalha p/ slot livre. */
  const MAX_SLOTS = 3;
  interface Slot {
    symbol: string; mint: string; pool: string; profile: string;
    entryPriceUsd: number; entryLiquidityUsd: number; openedAtMs: number;
    tpPct: number; slPct: number; risk: RiskAssessment;
    samples: { t: number; pnl: number }[]; extendedMin: number; tokensRaw?: string; buyCostSol?: number; entryLiquiditySource?: string;
    /** Saldo raw do mint ANTES da compra: baseline p/ resolver tokensRaw por delta. */
    balBeforeRaw?: string; liveDryRun?: boolean;
    /** Rent ATA estimado do ciclo (pago na compra, recuperado no close). */
    rentEstSol?: number; ataExistedBefore?: boolean;
    /** TP aguardando quote fresco ≥ piso: não redispara até aqui (SL/drenagem livres). */
    tpFloorCooldownUntilMs?: number;
  }
  const slots = new Map<string, Slot>();
  /** TPs por mint na rodada: janela exaurida após repetição. */
  const tpCountByMint = new Map<string, number>();
  /** Vendas live em voo: o processo só encerra depois de todas resolverem. */
  const pendingLiveSells = new Set<Promise<void>>();
  const sellingMints = new Set<string>();
  const quarantinedMints = new Set<string>();
  const mintAuthCache = new Map<string, { mint: boolean | null; freeze: boolean | null; decimals: number | null; program?: string }>();
  let discoveryPausedLogged = false;

  /** Authorities + decimals reais do mint (RPC, cache por mint).
   *  Falha de RPC não cacheia: próxima tentativa relê (decimals null =
   *  desconhecido; quem precisa de preço exato fica fail-closed). */
  async function mintAuthorities(mint: string) {
    const cached = mintAuthCache.get(mint);
    if (cached) return cached;
    let out: { mint: boolean | null; freeze: boolean | null; decimals: number | null; program?: string } =
      { mint: null, freeze: null, decimals: null };
    try {
      const helius = process.env.HELIUS_RPC_URL;
      const rpcUrl = process.env.SOLANA_RPC_URL
        ?? (helius && !helius.includes("COLE_SUA_KEY") ? helius : "https://api.mainnet-beta.solana.com");
      const r = await fetch(rpcUrl, { signal: AbortSignal.timeout(4_000),
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo",
          params: [mint, { encoding: "jsonParsed" }] }),
      });
      const j: any = await r.json();
      const info = j?.result?.value?.data?.parsed?.info;
      if (info) {
        const dec = Number(info.decimals);
        out = { mint: info.mintAuthority != null, freeze: info.freezeAuthority != null,
          decimals: Number.isInteger(dec) && dec >= 0 && dec <= 18 ? dec : null,
          program: j?.result?.value?.owner };
        mintAuthCache.set(mint, out);
      }
    } catch { /* desconhecido = fator de risco, não exclusão */ }
    return out;
  }

  /** tokensRaw utilizável p/ vender: inteiro positivo. "0"/ausente = não vende. */
  function validTokensRaw(raw?: string): string | undefined {
    if (!raw) return undefined;
    try { return BigInt(raw) > 0n ? raw : undefined; } catch { return undefined; }
  }

  /**
   * Fill sem tokensRaw válido: resolve pelo delta on-chain contra o saldo
   * pré-compra. Sem baseline, NÃO chuta o saldo inteiro (pode incluir
   * compra manual do dono no mesmo mint) — retorna undefined p/ alarme.
   */
  async function resolveTokensRaw(mint: string, balBeforeRaw?: string): Promise<string | undefined> {
    if (balBeforeRaw == null) return undefined;
    let before: bigint;
    try { before = BigInt(balBeforeRaw); } catch { return undefined; }
    for (let attempt = 1; attempt <= 3; attempt++) {
      const bal = await walletMintBalanceRaw(mint);
      if (bal != null && bal > before) return (bal - before).toString();
      if (attempt < 3) await sleep(2_000);
    }
    return undefined;
  }

  function checkSlots(nowMs: number, forceReason?: string): void {
    for (const slot of [...slots.values()]) {
      const price = latestPrice.get(slot.mint);
      const token = watch.get(slot.mint);
      const ageMin = (nowMs - slot.openedAtMs) / 60_000;
      const pnlPct = price ? (price / slot.entryPriceUsd - 1) * 100 : 0;
      const liqDropPct = token && slot.entryLiquidityUsd > 0 && token.liquiditySource === slot.entryLiquiditySource
        ? (1 - token.liquidityUsd / slot.entryLiquidityUsd) * 100 : 0;
      slot.samples.push({ t: nowMs, pnl: pnlPct });
      if (slot.samples.length > 400) slot.samples.shift();
      const old = [...slot.samples].reverse().find((x) => nowMs - x.t >= 4 * 60_000) ?? slot.samples[0];
      const trendPnl = old ? pnlPct - old.pnl : 0; // variação do PnL ~4min
      let reason: string | null = null;
      // Pool drenado gera preço artificial astronômico (FOLIO/BANTHROPIC):
      // nunca é take-profit, é armadilha fechando.
      const priceAgeMs = nowMs - (latestPriceAtMs.get(slot.mint) ?? slot.openedAtMs);
      if (pnlPct > 100) reason = "drenagem_preco_artificial";
      else if (forceReason) reason = forceReason;
      // Feed sumiu >90s com slot aberto = drenagem provável (pool morto
      // some do Dex/Gecko): sair tentando vender, não ficar cego até
      // exposição máxima. Venda live usa Jupiter, independe do feed.
      else if (priceAgeMs > 90_000) reason = "preco_stale_feed_sumiu";
      else if (liqDropPct >= 15) reason = `drenagem_liq_drop_${liqDropPct.toFixed(0)}pct`;
      // Salto de preço sem TP proporcional = pool drenando: sair já,
      // antes de virar preço artificial sem rota (GEN 2026-12-19).
      else if (pnlPct > Math.max(25, slot.tpPct * 4)) reason = "salto_preco_suspeito_drenagem";
      // Guarda pós-entrada: TP/SL só com preço fresco e idade mínima,
      // senão divergência feed×fill dispara saída instantânea (copycat
      // OSTR 2026-12-19: TP idade 0, real negativo).
      // Sem tração = tese errada: 40s-2min e já -2% sem recuperar, sair
      // antes do SL cheio (ciclo 0/5: entry_invalidated mediano -6%
      // decisão; Adriano corta perda ~-2% olhando o tick). Fluxo/
      // capitulação têm tese de grind/repique e ficam fora.
      else if (slot.profile === "fluxo" && priceAgeMs <= 30_000) {
        reason = fluxoExitReason(ageMin * 60, pnlPct);
        if (reason === "take_profit" && nowMs < (slot.tpFloorCooldownUntilMs ?? 0))
          reason = null;
      }
      else if (ageMin * 60 >= 30 && ageMin <= 2 && priceAgeMs <= 30_000 && pnlPct <= -1.5 &&
        (slot.profile === "nascimento" || slot.profile === "frenetico" || slot.profile === "oscilante"))
        reason = "sem_tracao_saida_rapida";
      else if (ageMin * 60 >= 20 && priceAgeMs <= 30_000 && pnlPct <= -slot.slPct) reason = ageMin <= 2 ? "entry_invalidated" : "stop_loss";
      else if (ageMin * 60 >= 20 && priceAgeMs <= 30_000 && pnlPct >= Math.max(slot.tpPct - Math.floor(ageMin / 3) * 0.5, 1) &&
        nowMs >= (slot.tpFloorCooldownUntilMs ?? 0)) reason = "take_profit";
      else if (ageMin >= 30) reason = "exposicao_maxima_30min";
      else if (ageMin >= slot.risk.maxExposureMin + slot.extendedMin) {
        // Adriano: tempo não é motivo; sair só com lateral-para-baixo
        // fundamentado. Crescendo ou recuperando (TENEO 29min +0,53%,
        // WHOSRIGHT DCA) estende 5min até teto 30min.
        const priceStale = nowMs - (latestPriceAtMs.get(slot.mint) ?? 0) > 60_000;
        if (!priceStale && ((pnlPct >= -0.5 && trendPnl >= -0.2) || trendPnl >= 0.3)) {
          slot.extendedMin += 5;
          journal("slot_extended", { symbol: slot.symbol, mint: slot.mint, ageMin: Math.round(ageMin), pnlPct: Math.round(pnlPct*100)/100, trendPnl: Math.round(trendPnl*100)/100, extendedMin: slot.extendedMin });
        } else reason = "exposicao_lateral_baixa";
      }
      else if (ageMin >= 8 && pnlPct <= -1 && trendPnl <= -0.5) reason = "lateral_para_baixo";
      if (!reason) continue;
      slots.delete(slot.mint);
      summary.slotsClosed++;
      // Paper: overhead real da carteira ~0,0008 SOL/lado + slippage 0,3%.
      const grossSol = reason === "drenagem_preco_artificial" ? -slot.risk.lotSol : slot.risk.lotSol * pnlPct / 100;
      const pnlSol = cfg.paper ? grossSol - 0.0016 - slot.risk.lotSol * 0.003 : grossSol;
      summary.slotPnlSimSol += pnlSol;
      if (!cfg.live) summary.slotPnlMetaSol += pnlSol; // live: meta só após venda confirmada
      // TP reentra rápido em risco baixo/médio (padrão repetição) e na
      // janela rápida extremo/nascimento (FIDO: repetição dentro da
      // janela; reentrada reavalia veto — amplitude colapsou, veta).
      // Alto/extremo sem janela espera o cooldown do tier — reentrada
      // imediata em ratoeira wash de oscilação pequena drenou na 3ª
      // entrada (OSTR escada 2026-12-19).
      const fastReentry = slot.risk.factors.includes("janela_rapida_amplitude_volume_vivo")
        || slot.profile === "nascimento";
      if (reason === "take_profit") tpCountByMint.set(slot.mint, (tpCountByMint.get(slot.mint) ?? 0) + 1);
      if (token) token.cooldownUntilMs = nowMs + (slot.profile === "fluxo" ? 600_000 : reason === "take_profit" && (slot.risk.tier === "baixo" || slot.risk.tier === "medio" || fastReentry) ? 60_000 : slot.risk.reentryCooldownMin * 60_000);
      journal("slot_released", {
        symbol: slot.symbol, mint: slot.mint, pool: slot.pool, profile: slot.profile,
        reason, pnlPct: Math.round(pnlPct * 100) / 100, pnlSimSol: pnlSol, paper: !!cfg.paper, extendedMin: slot.extendedMin,
        lotSol: slot.risk.lotSol, riskTier: slot.risk.tier, ageMin: Math.round(ageMin * 10) / 10,
        liqDropPct: Math.round(liqDropPct), priceAgeMs: Math.round(priceAgeMs),
      });
      console.log(`[shadow] SLOT_LIBERADO ${slot.symbol} motivo=${reason} pnl=${pnlPct.toFixed(2)}%`);
      if (cfg.live) {
        const solPx = solPriceUsd();
        sellingMints.add(slot.mint);
        // Venda abandonada = posição presa presumida sem valor: PnL/meta
        // contam −custo real da compra, não a estimativa de decisão
        // (rodada 2026-12-19 20:43: journal −0,0062 vs perda −0,1086).
        const countAbandonedLoss = () => {
          if (slot.liveDryRun) return;
          const lossSol = -(slot.buyCostSol ?? slot.risk.lotSol);
          summary.slotPnlSimSol += lossSol - pnlSol;
          summary.slotPnlMetaSol += lossSol;
          journal("live_sell_abandonada_pnl", { symbol: slot.symbol, mint: slot.mint, lossSol });
        };
        const sellPromise = (async () => {
          // Fill sem tokensRaw válido não pode fechar o slot em silêncio:
          // resolve pelo delta on-chain ou alarma como venda abandonada.
          if (!validTokensRaw(slot.tokensRaw)) {
            slot.tokensRaw = await resolveTokensRaw(slot.mint, slot.balBeforeRaw);
            journal(slot.tokensRaw ? "live_tokens_raw_resolvido" : "live_tokens_raw_irresolvivel", {
              symbol: slot.symbol, mint: slot.mint, tokensRaw: slot.tokensRaw, dryRun: slot.liveDryRun,
            });
          }
          if (!slot.tokensRaw) {
            if (!slot.liveDryRun) {
              sellAbandoned = true;
              quarantinedMints.add(slot.mint);
              countAbandonedLoss();
        journal("live_sell_abandonada_ALARME", { symbol: slot.symbol, mint: slot.mint, motivo: "tokens_raw_irresolvivel" });
              console.error(`[shadow] ALARME ${slot.symbol} ${slot.mint} sem tokensRaw resolvível — vender manualmente`);
            }
            return;
          }
          // TP com lucro garantido no fill (mesmo piso do manual,
          // InkLaunch 2026-12-20): alvo líquido = custo real ×
          // (1 + TP efetivo do gatilho); tpPct já inclui drag de
          // custos. SL/drenagem/timeout sem piso — sair é prioridade.
          const tpEffPct = slot.profile === "fluxo" ? 2
            : Math.max(slot.tpPct - Math.floor(ageMin / 3) * 0.5, 1);
          const floor = reason === "take_profit"
            ? profitFloor({
                costBasisSol: slot.buyCostSol ?? slot.risk.lotSol,
                minProfitPct: tpEffPct,
                feeEstSol: 0.00002,
                rentRecoverySol: slot.ataExistedBefore === false
                  ? Math.max(0, (slot.rentEstSol ?? rentEstSolForMint(slot.mint)) - 0.00001)
                  : 0,
              })
            : null;
          for (let attempt = 1; attempt <= 5; attempt++) {
            try {
              const sell = await executeLiveSwap({
                mint: slot.mint, side: "sell", midUsd: price ?? slot.entryPriceUsd,
                notionalUsd: slot.risk.lotSol * solPx, tokensRaw: slot.tokensRaw,
                reason: `scanner_slot_${reason}`,
                minOutLamports: floor?.floorGrossLamports,
              });
              if (floor && (sell.belowFloor || sell.abortedGate)) {
                // Quote fresco degradou abaixo do piso: nada enviado.
                // Restaura o slot (desfaz liberação/resumo/cooldown de
                // reentrada) e reavalia após cooldown curto; SL e
                // drenagem seguem livres durante a espera.
                journal("venda_tp_abaixo_do_piso", {
                  symbol: slot.symbol, mint: slot.mint, reason, attempt,
                  profitFloor: floor, tpEffPct,
                  quoteFrescoPreEnvio: {
                    outAmount: sell.quoteOutAmount ?? null,
                    threshold: sell.quoteThreshold ?? null,
                    slippageBps: sell.quoteSlippageBps ?? null,
                  },
                  attemptLog: sell.attemptLog ?? null,
                  note: "quote fresco abaixo do piso do TP: nada enviado, slot restaurado",
                });
                console.log(`[shadow] TP_ABAIXO_DO_PISO ${slot.symbol} alvo=${floor.targetNetSol.toFixed(6)} SOL — slot restaurado, aguardando quote`);
                slot.tpFloorCooldownUntilMs = Date.now() + 15_000;
                if (!slots.has(slot.mint)) {
                  slots.set(slot.mint, slot);
                  summary.slotsClosed = Math.max(0, summary.slotsClosed - 1);
                  summary.slotPnlSimSol -= pnlSol;
                  const tpN = (tpCountByMint.get(slot.mint) ?? 1) - 1;
                  if (tpN > 0) tpCountByMint.set(slot.mint, tpN);
                  else tpCountByMint.delete(slot.mint);
                  if (token) token.cooldownUntilMs = 0;
                }
                return;
              }
              // Varredura de resíduo: saldo além do baseline pré-compra
              // após a venda total é sobra do fill (recebido > registrado)
              // — vende antes do close da ATA, nunca deixa em silêncio.
              // Baseline protege tokens pré-existentes do dono.
              let sweepNetSol = 0;
              if (sell.ok && !sell.dryRun && slot.balBeforeRaw != null &&
                  validTokensRaw(slot.tokensRaw)) {
                const baseline = BigInt(slot.balBeforeRaw);
                const heldRaw = BigInt(slot.tokensRaw!);
                const bal = await walletMintBalanceRaw(slot.mint);
                const excess = bal !== null && bal > baseline
                  ? bal - baseline : 0n;
                if (excess > 0n && excess * 1000n > heldRaw) {
                  journal("residuo_pos_venda_detectado", {
                    symbol: slot.symbol, mint: slot.mint,
                    residualRaw: excess.toString(), heldRaw: heldRaw.toString(),
                  });
                  const sw = await executeLiveSwap({
                    mint: slot.mint, side: "sell",
                    midUsd: price ?? slot.entryPriceUsd,
                    notionalUsd: slot.risk.lotSol * solPx,
                    tokensRaw: excess.toString(),
                    reason: "scanner_varredura_residuo",
                  }).catch((err) => ({ ok: false, error: String(err) } as const));
                  if (sw.ok && sw.fill?.costSol != null) {
                    sweepNetSol = sw.fill.costSol;
                    journal("varredura_residuo", {
                      symbol: slot.symbol, mint: slot.mint,
                      tokensRaw: excess.toString(), netSol: sweepNetSol,
                      signature: sw.signature,
                    });
                  } else {
                    quarantinedMints.add(slot.mint);
                    journal("residuo_nao_varrido_ALARME", {
                      symbol: slot.symbol, mint: slot.mint,
                      residualRaw: excess.toString(),
                      error: sw.error ?? "varredura falhou",
                    });
                    console.error(`[shadow] ALARME resíduo não varrido ${slot.symbol} ${slot.mint} ${excess} raw — vender manualmente`);
                  }
                } else if (excess > 0n) {
                  journal("residuo_pos_venda_poeira", {
                    symbol: slot.symbol, mint: slot.mint,
                    residualRaw: excess.toString(), heldRaw: heldRaw.toString(),
                  });
                }
              }
              const pnlRealSol = sell.ok && slot.buyCostSol != null && sell.fill?.costSol != null
                ? sell.fill.costSol + sweepNetSol - slot.buyCostSol : null;
              if (pnlRealSol != null) {
                // Estimativa -> real/quote: dry-run também corrige, senão
                // PnL sim diverge do quote (dry-run revisão: sim −0,076
                // vs quote −0,0031).
                summary.slotPnlSimSol += pnlRealSol - pnlSol;
              }
              if (sell.ok) {
                // Meta em live real só com PnL confirmado; dry-run conta a
                // estimativa (como paper) p/ meta seguir testável sem enviar.
                if (!sell.dryRun && pnlRealSol != null) summary.slotPnlMetaSol += pnlRealSol;
                else if (sell.dryRun) summary.slotPnlMetaSol += pnlSol;
              }
              journal(sell.ok ? "live_sell" : "live_sell_failed", {
                symbol: slot.symbol, mint: slot.mint, reason, attempt,
                signature: sell.signature, dryRun: sell.dryRun, error: sell.error,
                pnlRealSol, buyCostSol: slot.buyCostSol, sellNetSol: sell.fill?.costSol,
                profitFloor: floor,
                quoteEnviado: {
                  outAmount: sell.quoteOutAmount ?? null,
                  threshold: sell.quoteThreshold ?? null,
                  slippageBps: sell.quoteSlippageBps ?? null,
                },
                attemptLog: sell.attemptLog ?? null,
              });
              if (sell.ok && shouldCloseAtaAfterSell({ sellOk: sell.ok })) {
                const adj = await closeAtaAfterSell({
                  symbol: slot.symbol, mint: slot.mint,
                  dryRun: !!sell.dryRun,
                  rentEstSol: slot.rentEstSol ?? rentEstSolForMint(slot.mint),
                  pnlRealSol, ataCreatedInCycle: slot.ataExistedBefore === false,
                });
                summary.slotPnlSimSol += adj;
                summary.slotPnlMetaSol += adj;
                return;
              }
            } catch (err) {
              journal("live_sell_failed", { symbol: slot.symbol, mint: slot.mint, reason, attempt, error: String(err) });
            }
            await sleep(attempt * 3_000);
          }
          sellAbandoned = true;
          quarantinedMints.add(slot.mint);
          countAbandonedLoss();
        journal("live_sell_abandonada_ALARME", { symbol: slot.symbol, mint: slot.mint, tokensRaw: slot.tokensRaw });
          console.error(`[shadow] ALARME venda falhou 5x ${slot.symbol} ${slot.mint} — vender manualmente`);
        })().finally(() => sellingMints.delete(slot.mint));
        pendingLiveSells.add(sellPromise);
        void sellPromise.finally(() => pendingLiveSells.delete(sellPromise));
      }
    }
  }
  const summary: ScannerShadowSummary = {
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: "",
    durationMs: cfg.durationMs,
    discoveryCycles: 0,
    reservoirPeak: 0,
    watchlistPeak: 0,
    rotations: 0,
    evictions: {},
    verdicts: 0,
    verdictPass: 0,
    gateAttempts: 0,
    gatePass: 0,
    gateRejects: {},
    signals: [],
    forwards: [],
    slotsOpened: 0,
    slotsClosed: 0,
    slotPnlSimSol: 0,
    slotPnlMetaSol: 0,
    api: { geckoRequests: 0, gecko429: 0, dexRequests: 0, dex429: 0 },
    finalWatchlist: [],
    journalPath: cfg.journalPath,
  };

  mkdirSync(dirname(cfg.journalPath), { recursive: true });
  const recentEvents: Record<string, unknown>[] = [];
  let journalSeq = 0;
  // Freio Muse (API): pausa de entradas + veto por mint. Slots abertos
  // NÃO são afetados: TP/SL/drenagem seguem normais durante a pausa.
  let musePausedUntilMs = 0; // 0 = sem pausa; Infinity = até resume
  const museVetoUntilMs = new Map<string, number>();
  let museLastCommandSeq = 0;
  const museBlockWarnAtMs = new Map<string, number>();
  const profileBlockWarnAtMs = new Map<string, number>();
  const journal = (event: string, data: Record<string, unknown> = {}) => {
    const row = { ts: new Date().toISOString(), event, ...data, seq: ++journalSeq };
    appendFileSync(cfg.journalPath, JSON.stringify(row) + "\n");
    if (event !== "verdict") {
      recentEvents.push(row);
      if (recentEvents.length > 300) recentEvents.splice(0, recentEvents.length - 300);
    }
  };
  /**
   * Fecha ATA vazia após venda TOTAL confirmada, recuperando o rent
   * do ciclo (replay 2026-12-20: rent afundado mudava o sinal do
   * fluxo-only). Não bloqueia slot: roda dentro da promise da venda,
   * com retry; falha registra evento e segue. Parcial/abandonada não
   * fecha (shouldCloseAtaAfterSell + closeEmptyMintAta recusa saldo).
   * Dry-run: simula no journal com rent estimado do programa.
   * Retorna ajuste de PnL (recuperação líquida) p/ summary/meta.
   */
  const closeAtaAfterSell = async (opts: {
    symbol: string; mint: string; dryRun: boolean;
    rentEstSol: number; pnlRealSol: number | null;
    ataCreatedInCycle?: boolean;
  }): Promise<number> => {
    if (opts.dryRun) {
      const rentRecoveredSol = opts.rentEstSol;
      const pnlAdjustmentSol = ataClosePnlAdjustmentSol({
        rentRecoveredSol, rentEstSol: opts.rentEstSol, dryRun: true,
      });
      journal("ata_close", {
        symbol: opts.symbol, mint: opts.mint, dryRun: true, simulated: true,
        rentRecoveredSol, pnlAdjustmentSol,
        pnlRealSolComClose: opts.pnlRealSol != null
          ? opts.pnlRealSol + pnlAdjustmentSol : null,
      });
      return pnlAdjustmentSol;
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await closeEmptyMintAta({ mint: opts.mint, dryRun: false });
        if (res.ok && !res.skipped) {
          const pnlAdjustmentSol = ataClosePnlAdjustmentSol({
            rentRecoveredSol: res.rentRecoveredSol,
            rentEstSol: opts.rentEstSol, dryRun: false,
            ataCreatedInCycle: opts.ataCreatedInCycle,
          });
          journal("ata_close", {
            symbol: opts.symbol, mint: opts.mint, dryRun: false, attempt,
            signature: res.signature, rentRecoveredSol: res.rentRecoveredSol,
            pnlAdjustmentSol,
            pnlRealSolComClose: opts.pnlRealSol != null
              ? opts.pnlRealSol + pnlAdjustmentSol : null,
            detail: res.detail,
          });
          return pnlAdjustmentSol;
        }
        journal(res.skipped ? "ata_close_skipped" : "ata_close_failed", {
          symbol: opts.symbol, mint: opts.mint, attempt, detail: res.detail,
        });
        // skipped pode ser transitório (lag RPC/saldo pós-venda): retry
        // nas tentativas restantes; só desiste no fim (revisão 2026-12-20).
      } catch (err) {
        journal("ata_close_failed", {
          symbol: opts.symbol, mint: opts.mint, attempt, error: String(err),
        });
      }
      await sleep(attempt * 3_000);
    }
    return 0;
  };
  /** Estado ao vivo p/ UI (data-scanner-shadow/state.json), ~1x/2s. */
  let lastStateAtMs = 0;
  const writeState = (running: boolean) => {
    const nowMs = Date.now();
    if (running && nowMs - lastStateAtMs < 2_000) return;
    lastStateAtMs = nowMs;
    try {
      // EPERM transitório no Windows: retry + tmp único, sem derrubar.
      writeFileAtomicSync(join(dirname(cfg.journalPath), "state.json"), JSON.stringify({
        updatedAt: new Date(nowMs).toISOString(), running,
        startedAtMs, deadlineMs, journalPath: cfg.journalPath,
        mode: cfg.live ? "live" : cfg.paper ? "paper" : "shadow",
        dryRun: process.env.LIVE_DRY_RUN === "true",
        liveConfirm: process.env.SCANNER_LIVE_CONFIRM === "1",
        discoveryPaused: slots.size >= MAX_SLOTS, endPolicy, pastDeadline, profitTargetSol: cfg.profitTargetSol ?? 0, targetReached,
        muse: {
          paused: nowMs < musePausedUntilMs,
          pausedUntilMs: musePausedUntilMs === Infinity ? null : musePausedUntilMs || null,
          vetoes: [...museVetoUntilMs.entries()]
            .filter(([, until]) => until > nowMs)
            .map(([mint, untilMs]) => ({ mint, untilMs })),
          lastCommandSeq: museLastCommandSeq,
        },
        slots: [...slots.values()].map((slot) => {
          const price = latestPrice.get(slot.mint) ?? slot.entryPriceUsd;
          return { ...slot, samples: undefined, priceUsd: price,
            pnlPct: (price / slot.entryPriceUsd - 1) * 100,
            ageMin: (nowMs - slot.openedAtMs) / 60_000 };
        }),
        watchlist: [...watch.values()].map((t) => ({
          symbol: t.symbol, mint: t.mint, state: t.state, pool: t.pool,
          liquidityUsd: t.liquidityUsd, flow: t.flow, cheapScore: t.cheapScore,
          priceUsd: latestPrice.get(t.mint) ?? t.priceUsd, signals: t.signals,
          verdict: t.verdict ? { pass: t.verdict.pass, profile: t.verdict.profile,
            score: t.verdict.score, fails: t.verdict.fails } : null,
        })),
        summary: { ...summary, finalWatchlist: undefined,
          api: { geckoRequests: geckoBudget.total, gecko429: geckoBudget.rateLimited,
            dexRequests: dexBudget.total, dex429: dexBudget.rateLimited } },
        events: recentEvents.slice(-600),
      }), { retries: 6, baseDelayMs: 25 });
    } catch { /* UI é observadora: nunca derruba o scanner */ }
  };

  let stopped = false;
  let stopSell = false; // Ctrl+C = hold; vender só pela confirmação da UI
  const stopFile = join(dirname(cfg.journalPath), "stop-request.json");
  try { rmSync(stopFile, { force: true }); } catch {}
  const onSignal = () => {
    stopped = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  // Parar precisa valer também durante espera de orçamento/API:
  // discovery/gate bloqueados em budget não podem atrasar a venda.
  function checkStopFile(): boolean {
    if (stopped) return true;
    if (!existsSync(stopFile)) return false;
    try { stopSell = JSON.parse(readFileSync(stopFile, "utf8")).closePositions !== false; } catch {}
    journal("parada_manual_solicitada", { closePositions: stopSell });
    stopped = true;
    return true;
  }

  // Comandos Muse (ui/muse-api.ts grava muse-control.json). Baseline no
  // boot: fila de rodada anterior nunca freia esta; comando expirado
  // (>TTL sem aplicação) é descartado e registrado.
  const museControlFile = join(dirname(cfg.journalPath), MUSE_CONTROL_FILE);
  try {
    if (existsSync(museControlFile))
      museLastCommandSeq = parseMuseControlQueue(readFileSync(museControlFile, "utf8")).seq;
  } catch {}
  function checkMuseControl(): void {
    let queue;
    try {
      if (!existsSync(museControlFile)) return;
      queue = parseMuseControlQueue(readFileSync(museControlFile, "utf8"));
    } catch { return; }
    const nowMs = Date.now();
    for (const cmd of queue.commands) {
      if (cmd.seq <= museLastCommandSeq) continue;
      museLastCommandSeq = cmd.seq;
      if (nowMs - cmd.issuedAtMs > MUSE_COMMAND_TTL_MS) {
        journal("muse_command_expirado", { commandSeq: cmd.seq, command: cmd.command });
        continue;
      }
      switch (cmd.command) {
        case "pause_entries":
          musePausedUntilMs = cmd.minutes ? nowMs + cmd.minutes * 60_000 : Infinity;
          break;
        case "resume_entries":
          musePausedUntilMs = 0;
          break;
        case "veto_mint":
          if (cmd.mint) museVetoUntilMs.set(cmd.mint, nowMs + (cmd.minutes ?? 30) * 60_000);
          break;
        case "unveto_mint":
          if (cmd.mint) museVetoUntilMs.delete(cmd.mint);
          break;
        case "stop_round":
          stopSell = cmd.closePositions !== false;
          stopped = true;
          break;
      }
      journal("muse_command", {
        commandSeq: cmd.seq, command: cmd.command, mint: cmd.mint,
        minutes: cmd.minutes, closePositions: cmd.closePositions, reason: cmd.reason,
      });
      console.log(`[shadow] comando Muse aplicado: ${cmd.command}${cmd.mint ? " " + cmd.mint : ""}`);
    }
  }

  async function acquire(budget: RateBudget): Promise<boolean> {
    while (!stopped && Date.now() < deadlineMs) {
      checkMuseControl();
      if (checkStopFile()) return false;
      const r = budget.tryAcquire(Date.now());
      if (r.ok) return true;
      if (Date.now() + r.waitMs >= deadlineMs) return false;
      await sleep(Math.min(r.waitMs, 250));
    }
    return false;
  }

  async function fetchJson(
    url: string,
    budget: RateBudget,
    label: string,
    reserve = 0
  ): Promise<unknown | null> {
    // Baixa prioridade (discovery) não consome a reserva de candle/gate.
    if (reserve > 0 && budget.usedInWindow(Date.now()) >= budget.maxPerWindow - reserve)
      return null;
    if (!(await acquire(budget))) return null;
    if (checkStopFile()) return null;
    try {
      const res = await fetchWithTimeout(url, {
        headers: { accept: "application/json" },
      });
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after"));
        budget.trip(
          Date.now(),
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1_000
            : 30_000
        );
        journal("api_rate_limited", { label });
        return null;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      journal("api_error", { label, error: String(err) });
      return null;
    }
  }

  const rotationsInLastMin = (nowMs: number) =>
    rotationStamps.filter((t) => nowMs - t < 60_000).length;

  function addToWatch(c: Candidate, nowMs: number, reason: string): void {
    const slot = watch.size;
    const stagger = Math.floor((60_000 / cfg.watchlistSize) * slot);
    const token = toWatchToken(c, nowMs, nowMs + stagger);
    watch.set(c.mint, token);
    latestPrice.set(c.mint, c.priceUsd); latestPriceAtMs.set(c.mint, Date.now());
    journal("watch_in", {
      symbol: c.symbol, mint: c.mint, pool: c.pool, quoteSymbol: c.quoteSymbol, reason,
      cheapScore: c.cheapScore, liquidityUsd: Math.round(c.liquidityUsd),
      volumeM5Usd: Math.round(c.flow.volumeM5Usd ?? 0),
    });
  }

  function removeFromWatch(token: WatchToken, reason: string): void {
    watch.delete(token.mint);
    evictedUntilMs.set(token.mint, Date.now() + 300_000);
    journal("watch_out", {
      symbol: token.symbol, mint: token.mint, reason,
      state: token.state, signals: token.signals,
      dwellSec: Math.round((Date.now() - token.enteredWatchAtMs) / 1_000),
    });
  }

  function fillSlots(nowMs: number, reason: string): void {
    if (watch.size >= cfg.watchlistSize) return;
    // Reservatório pode ter candidato drenado atualizado pelo dexPoll
    // (liquidez 0): nunca repor token morto na watchlist (MEMEPLOYED
    // reposto com liq 0/cheapScore 0 em 2026-12-19).
    const challengers = [...reservoir.values()]
      .filter((c) => !watch.has(c.mint) && c.liquidityUsd >= cfg.minLiquidityUsd && nowMs >= (evictedUntilMs.get(c.mint) ?? 0))
      .sort((a, b) => b.cheapScore - a.cheapScore);
    for (const c of challengers) {
      if (watch.size >= cfg.watchlistSize) break;
      addToWatch(c, nowMs, reason);
    }
    summary.watchlistPeak = Math.max(summary.watchlistPeak, watch.size);
  }

  function rotateByMerit(nowMs: number): void {
    if (watch.size < cfg.watchlistSize) return;
    const challengers = [...reservoir.values()]
      .filter((c) => !watch.has(c.mint) && c.liquidityUsd >= cfg.minLiquidityUsd && nowMs >= (evictedUntilMs.get(c.mint) ?? 0))
      .sort((a, b) => b.cheapScore - a.cheapScore);
    for (const challenger of challengers) {
      if (rotationsInLastMin(nowMs) >= MAX_ROTATIONS_PER_MIN) return;
      const worst = [...watch.values()]
        .filter((t) => t.state === "WATCH" && !slots.has(t.mint))
        .sort((a, b) => a.cheapScore - b.cheapScore)[0];
      if (!worst || !shouldReplace(worst, challenger, nowMs)) return;
      removeFromWatch(worst, "substituido_por_merito");
      addToWatch(challenger, nowMs, "merito");
      rotationStamps.push(nowMs);
      summary.rotations++;
    }
  }

  function checkEvictions(nowMs: number): void {
    let removed = false;
    for (const token of [...watch.values()]) {
      if (slots.has(token.mint)) continue; // slot aberto nunca expulso
      const reason = evictionReason({ ...token, nowMs });
      if (!reason) continue;
      removeFromWatch(token, reason);
      summary.evictions[reason] = (summary.evictions[reason] ?? 0) + 1;
      removed = true;
    }
    if (removed) fillSlots(nowMs, "reposicao");
  }

  // Majors/stablecoins/liquidez gigante não são micro-scalp: fonte
  // Jupiter top organic/traded encheu a watchlist de SOL/USDC/WBTC/
  // jellyjelly/GIGA/Pnut e expulsou oportunidade real (copy score
  // 79,5 fora, rodada 2026-12-19 21:45 BRT).
  const MAJOR_MINTS = new Set([
    "So11111111111111111111111111111111111111112", // SOL
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
    "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", // WBTC
    "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", // cbBTC
  ]);
  function mergeCandidate(c: Candidate, nowMs: number): void {
    if (!reservoir.has(c.mint) && !watch.has(c.mint) &&
        (MAJOR_MINTS.has(c.mint) || c.liquidityUsd > 400_000)) return;
    const prev = reservoir.get(c.mint);
    reservoir.set(c.mint, {
      ...c,
      discoveredAtMs: prev?.discoveredAtMs ?? c.discoveredAtMs,
    });
    const token = watch.get(c.mint);
    if (token && c.pool !== token.pool) {
      // Pool do token é sticky: só troca p/ pool comprovadamente melhor
      // no score de CONFIANÇA (atividade efetiva anti-wash exótico —
      // volume cru trocava p/ pool de fachada EIM1/OPENAI). Gecko
      // discovery não troca de volta (flip-flop).
      const newScore = c.poolScore?.score ?? 0;
      const curScore = token.poolScore?.score ?? 0;
      if (c.source === "gecko" || newScore < curScore) return;
    }
    latestPrice.set(c.mint, c.priceUsd); latestPriceAtMs.set(c.mint, Date.now());
    if (!token) return;
    if (token.pool !== c.pool) {
      journal("pool_change", {
        symbol: token.symbol, mint: token.mint,
        from: token.pool, to: c.pool,
        fromQuoteSymbol: token.quoteSymbol ?? null, toQuoteSymbol: c.quoteSymbol ?? null,
        fromPoolScore: token.poolScore ?? null, toPoolScore: c.poolScore ?? null,
        reason: "score_confianca_maior",
        // Referências do pool antigo (candles/verdict/picos) descartadas:
        // gatilho não pode herdar topo/preço de pool de fachada.
        referencesReset: ["candles", "verdict", "peakLiquidityUsd", "peakCheapScore", "everHot"],
      });
      token.candles = [];
      token.verdict = null;
      token.nextCandleAtMs = nowMs;
      token.peakLiquidityUsd = c.liquidityUsd;
      token.peakCheapScore = c.cheapScore;
      token.everHot = false;
    }
    if (token.liquiditySource !== c.source) {
      // Liquidez Dex ≠ reserve Gecko: trocar de fonte reseta o pico,
      // senão vira liq_drop falso (visto no 2º shadow real).
      token.liquiditySource = c.source;
      token.peakLiquidityUsd = c.liquidityUsd;
    }
    if (c.poolCreatedAtMs) token.poolCreatedAtMs = c.poolCreatedAtMs;
    token.source = c.source;
    token.symbol = c.symbol;
    token.pool = c.pool;
    token.quoteSymbol = c.quoteSymbol;
    token.quoteMint = c.quoteMint;
    token.poolScore = c.poolScore;
    token.priceUsd = c.priceUsd;
    token.liquidityUsd = c.liquidityUsd;
    token.flow = c.flow;
    token.cheapScore = c.cheapScore;
    token.peakCheapScore = Math.max(c.cheapScore, (token.peakCheapScore ?? 0) * 0.98);
    token.lastSeenAtMs = nowMs;
    token.peakLiquidityUsd = Math.max(token.peakLiquidityUsd, c.liquidityUsd);
  }

  async function discovery(nowMs: number): Promise<void> {
    summary.discoveryCycles++;
    const mints = new Set<string>();
    for (const path of ["/token-boosts/latest/v1", "/token-profiles/latest/v1"]) {
      const data = await fetchJson(`${DEX}${path}`, dexBudget, `dex${path}`);
      if (!Array.isArray(data)) continue;
      for (const t of data as { chainId?: string; tokenAddress?: string }[]) {
        if (t.chainId === "solana" && t.tokenAddress) mints.add(t.tokenAddress);
      }
    }
    // Jupiter top organic/traded: apresenta oportunidade fora do
    // trending Gecko e de boosts (POSEIDON/OPENAI invisível nas duas,
    // presente aqui, 2026-12-19). Mint entra no batch Dex abaixo.
    const jupiterMints: string[] = [];
    // 1h também: token com volH1 forte e volM5 ainda modesto (GLOPSICLE
    // 2026-12-20: volH1 US$34,6k chgH1 +261% volM5 US$2,1k) não entra
    // em top 5m nem boosts/profiles/trending5m — invisível p/ o
    // Discovery. Listas 1h custam dexBudget, não Gecko.
    for (const ep of ["toporganicscore/5m", "toptraded/5m", "toporganicscore/1h", "toptraded/1h", "recent"]) {
      const data = await fetchJson(
        `https://lite-api.jup.ag/tokens/v2/${ep}`, dexBudget, `jupiter/${ep}`
      );
      if (!Array.isArray(data)) continue;
      for (const t of data as { id?: string }[]) {
        if (t.id && !jupiterMints.includes(t.id)) jupiterMints.push(t.id);
        if (t.id) mints.add(t.id);
      }
    }
    // Dex não precifica pool pump.fun contra quote não-SOL (POSEIDON/
    // OPENAI sem preço/volume no Dex): mint Jupiter desconhecido busca
    // pool direto no Gecko, até 5/ciclo p/ não queimar o orçamento.
    let geckoLookups = 0;
    for (const mint of jupiterMints) {
      if (geckoLookups >= 5) break;
      if (reservoir.has(mint) || watch.has(mint)) continue;
      if (MAJOR_MINTS.has(mint)) continue;
      geckoLookups++;
      const data = await fetchJson(
        `${GT}/networks/solana/tokens/${mint}/pools?page=1&include=base_token,quote_token`,
        geckoBudget, "gecko/token-pools", 6
      );
      if (!data) continue;
      const cands = candidatesFromGeckoPools(data, {
        minLiquidityUsd: cfg.minLiquidityUsd,
        minVolumeM5Usd: cfg.minVolumeM5Usd,
        nowMs,
      });
      for (const c of cands) if (c.mint === mint) mergeCandidate(c, nowMs);
    }
    const list = [...mints];
    for (let i = 0; i < list.length; i += 30) {
      const batch = list.slice(i, i + 30).join(",");
      const data = await fetchJson(
        `${DEX}/tokens/v1/solana/${batch}`,
        dexBudget,
        "dex/tokens-batch"
      );
      const cands = candidatesFromDexPairs(data, {
        minLiquidityUsd: cfg.minLiquidityUsd,
        minVolumeM5Usd: cfg.minVolumeM5Usd,
        nowMs,
        allowNonSolQuote: true,
      });
      // Só mints pedidos: par onde o pedido é quote traria base errado.
      const batchSet = new Set(list.slice(i, i + 30));
      for (const c of cands) if (batchSet.has(c.mint)) mergeCandidate(c, nowMs);
    }
    // Gecko trending + pools + new_pools: boosts/profiles sozinhos não
    // enchem a watchlist e pool novo explosivo (PQAI, 2026-12-19: volM5
    // US$52k, reserve US$16,8k) não entra no top de trending/pools nem
    // tem boost/profile — sem new_pools o Discovery nem apresenta.
    // new_pools é firehose (~40 pools/min): 2 páginas cobrem ~1min e o
    // Banthropic (pool de 25min) continuou invisível. 5 páginas/ciclo de
    // 2min cobrem a janela inteira de nascimentos; trending/pools 1 pág.
    const geckoSources: [string, number][] = [
      ["new_pools", 3],
      ["trending_pools?duration=5m", cfg.geckoDiscoveryPages],
      ["trending_pools?duration=1h", 1],
      ["pools", 1],
    ];
    for (const [source, pages] of geckoSources) {
      for (let page = 1; page <= pages; page++) {
        const data = await fetchJson(
          `${GT}/networks/solana/${source}${source.includes("?") ? "&" : "?"}page=${page}&include=base_token,quote_token`,
          geckoBudget,
          `gecko/${source}`,
          6
        );
        if (!data) continue;
        const cands = candidatesFromGeckoPools(data, {
          minLiquidityUsd: cfg.minLiquidityUsd,
          minVolumeM5Usd: cfg.minVolumeM5Usd,
          nowMs,
        });
        for (const c of cands) mergeCandidate(c, nowMs);
      }
    }
    // Poda do reservatório: candidato não visto há 15min e fora da watchlist.
    for (const [mint, c] of reservoir) {
      if (!watch.has(mint) && nowMs - c.lastSeenAtMs > 15 * 60_000)
        reservoir.delete(mint);
    }
    summary.reservoirPeak = Math.max(summary.reservoirPeak, reservoir.size);
    fillSlots(nowMs, summary.discoveryCycles === 1 ? "inicial" : "reposicao");
    rotateByMerit(nowMs);
    journal("discovery", {
      cycle: summary.discoveryCycles,
      reservoir: reservoir.size,
      watchlist: [...watch.values()].map((t) => `${t.symbol}:${t.state}`),
    });
  }

  async function dexPoll(nowMs: number): Promise<void> {
    const mints = new Set<string>([
      ...watch.keys(),
      ...forwards.filter((f) => f.done.size < FORWARD_HORIZONS_SEC.length).map((f) => f.mint),
    ]);
    if (mints.size === 0) return;
    const list = [...mints];
    for (let i = 0; i < list.length; i += 30) {
      const batch = list.slice(i, i + 30).join(",");
      const data = await fetchJson(
        `${DEX}/tokens/v1/solana/${batch}`,
        dexBudget,
        "dex/watch-poll"
      );
      // Sem filtros baratos aqui: token vigiado que morreu precisa aparecer
      // com volume/liquidez baixos p/ a rotação enxergar a morte.
      const cands = candidatesFromDexPairs(data, {
        minLiquidityUsd: 0,
        minVolumeM5Usd: 0,
        nowMs,
        allowNonSolQuote: true,
      });
      // Só mints vigiados: par onde o vigiado é quote traria o token
      // base errado p/ o reservatório.
      for (const c of cands) if (mints.has(c.mint)) mergeCandidate(c, nowMs);
    }
    // Nascimento sem candle não pode ficar cego esperando o Gecko:
    // gate só era chamado após fetch de OHLCV, e 429/sem candle
    // matava a janela de segundos (pendência "sem candle"). Flow Dex
    // basta p/ nascimento; verdict sintético sem candles, gate/veto/
    // risk avaliam como sempre.
    for (const token of watch.values()) {
      if (slots.has(token.mint)) continue;
      if (!nascimentoProfile(token.flow, token.liquidityUsd, token.poolCreatedAtMs, nowMs)) continue;
      const stale = !token.verdict || nowMs - token.lastCandleFetchAtMs > 90_000;
      if (!stale) continue;
      token.verdict = evaluateOpportunity(token.candles, token.flow, cfg.opportunity);
      if (token.state !== "COOLDOWN") token.state = "HOT";
      token.everHot = true;
      await gateAndSignal(token, nowMs);
    }
    for (const f of forwards) {
      const price = latestPrice.get(f.mint);
      if (!price) continue;
      for (const horizon of FORWARD_HORIZONS_SEC) {
        if (f.done.has(horizon)) continue;
        if (nowMs - f.atMs < horizon * 1_000) continue;
        f.done.add(horizon);
        const returnPct = (price / f.entryPriceUsd - 1) * 100;
        summary.forwards.push({ symbol: f.symbol, horizonSec: horizon, returnPct });
        journal("signal_forward", {
          symbol: f.symbol, mint: f.mint, pool: f.pool, profile: f.profile,
          horizonSec: horizon, elapsedSec: Math.round((nowMs - f.atMs) / 1000),
          entryPriceUsd: f.entryPriceUsd, priceUsd: price,
          returnPct: Math.round(returnPct * 100) / 100,
        });
      }
    }
  }

  async function gateAndSignal(token: WatchToken, nowMs: number): Promise<void> {
    const verdict = token.verdict;
    if (!verdict) return;
    // Nascimento não resgata frenético reprovado (tiro1 ciclo2: FuckDario
    // verdict frenetico fail pos0,84 caía p/ nascimento e bloqueava no
    // topo — restrição de nascimento vazando p/ token frenético vivo).
    const alt = alternativeProfile(verdict.metrics);
    const resolvedProfile = resolveSignalProfile({
      verdictPass: verdict.pass, verdictProfile: verdict.profile, altProfile: alt,
      nascimento: nascimentoProfile(token.flow, token.liquidityUsd, token.poolCreatedAtMs, nowMs),
    });
    if (!resolvedProfile) return;
    const allowedProfiles = cfg.allowedProfiles ?? ["fluxo"];
    if (!allowedProfiles.includes(resolvedProfile)) {
      if (nowMs - (profileBlockWarnAtMs.get(token.mint) ?? 0) >= 60_000) {
        profileBlockWarnAtMs.set(token.mint, nowMs);
        journal("entrada_bloqueada_perfil", { symbol: token.symbol, mint: token.mint, profile: resolvedProfile, allowedProfiles });
      }
      return;
    }
    if (pastDeadline || targetReached || sellingMints.has(token.mint) || quarantinedMints.has(token.mint)) return; // sem entradas novas / venda em voo
    checkMuseControl();
    const museBlock = nowMs < musePausedUntilMs
      ? "pausa_muse"
      : (museVetoUntilMs.get(token.mint) ?? 0) > nowMs ? "veto_muse" : null;
    if (museBlock) {
      if (nowMs - (museBlockWarnAtMs.get(token.mint) ?? 0) >= 60_000) {
        museBlockWarnAtMs.set(token.mint, nowMs);
        journal("entrada_bloqueada_muse", { symbol: token.symbol, mint: token.mint, motivo: museBlock });
      }
      return;
    }
    if (!solPriceKnown() && !cfg.paper) {
      // Preço SOL desconhecido (fetch vivo falhou e env é o default):
      // entrar precificaria lote/entry com 150 fictício. Bloqueia e
      // avisa no journal (throttle 60s); timer de 60s tenta de novo.
      if (nowMs - lastSolPriceWarnMs >= 60_000) {
        lastSolPriceWarnMs = nowMs;
        journal("sol_price_indisponivel_entrada_bloqueada", { symbol: token.symbol, mint: token.mint });
      }
      return;
    }
    if (slots.has(token.mint)) return;
    if (slots.size >= MAX_SLOTS) {
      journal("signal_skipped_slots_full", { symbol: token.symbol, mint: token.mint });
      token.cooldownUntilMs = nowMs + SIGNAL_COOLDOWN_MS;
      return;
    }
    const signalProfile = resolvedProfile;
    if (nowMs < token.cooldownUntilMs) return; // antes dos bloqueios: sem spam de journal a cada dexPoll
    // Direção no nascimento (ciclo R2 2026-12-20: 5/5 entradas nascimento,
    // trend1 negativa em todas com candle; perdas entraram com posRange
    // 0,3-0,6 caindo — faca caindo/topinho — e o único TP foi dip fundo
    // posRange 0,1). Checklist Adriano: tendência 1/5/15 antes de entrar;
    // 1min contra só com dip fundo de capitulação, senão aguarda direção.
    // Sem candles, só janela rápida proxy |chgM5|>=8% (pool novo explosivo
    // tipo PQAI); sem isso é cegueira de fetch, não oportunidade — espera
    // o candle em vez de entrar lote cheio sem amplitude/trend (R2 trade1:
    // amplitude 0, SL piso, -10,55% decisão).
    {
      const m = verdict.metrics;
      const chgM5 = token.flow.priceChangeM5Pct ?? 0;
      // BOB copycat tiro8: sem candle entrou e invalidou -4,61% em 20s.
      // Sem candle só explosão positiva forte (>=15%), não |chg|>=8.
      const semCandleCego = signalProfile === "nascimento" && m.candles < 8 && chgM5 < 15;
      // Nascimento sintético (amplitude 0): wins poolAge 1-5min,
      // losses 6-9min (KIN3TIQ 6min -25% quote tiro9; BOB 9min).
      const nascimentoVelho = signalProfile === "nascimento" && m.amplitudePct === 0 &&
        token.poolCreatedAtMs != null && Date.now() - token.poolCreatedAtMs > 5 * 60_000;
      // Nascimento: trend1 contra só em dip fundo. Demais perfis: dip é a
      // tese (micro-dip), mas trend1 < -4% é queda em curso, não dip —
      // LAMPORT frenético R5 entrou trend1 -6,6% pos0,58 e stopou -7,8%.
      const facaCaindo = m.candles > 0 && (
        (m.posInRange > 0.25 &&
          (signalProfile === "nascimento" ? m.trend1Pct < 0 : m.trend1Pct < -4)) ||
        // Frenético é momentum: trend1 < -4% é capitulação, não janela
        // frenética, mesmo no fundo do range (RENTR R10 trend1 -9,8%
        // pos0,11 invalidado em 20s; LAMPORT R5 trend1 -6,6% stop;
        // win frenético LAMPORT trend1 +3,4%). Oscilante mantém dip.
        (signalProfile === "frenetico" && m.trend1Pct < -4) ||
        // Oscilante dip com trend5 em colapso = faca, nao dip (e/opt
        // tiro3b: trend5 -11,5% dip18% entrou e fez -12% em 53s).
        (signalProfile === "oscilante" && m.trend5Pct < -8));
      // Nascimento no topo do range = chasing pós-explosão (ciclo R1-R6:
      // nascimento pos>0,65 foram 3/3 perdas entry_invalidated/stop, wins
      // nascimento todos pos<=0,42). Frenético com tendência viva mantém
      // exceção (LAMPORT TP pos0,78 trend15 +74%).
      const topoNascimento = signalProfile === "nascimento" && m.candles > 0 && m.posInRange > 0.6;
      // Janela exaurida: >=2 TP no mesmo token na rodada e trend1 já
      // negativo = repetição virou colapso (DECLAUDE R12: 2 TP, reentrada
      // oscilante trend1 -0,36% invalidada -20% em 33s, -0,008266 SOL
      // auditado apagou os TPs). Trend1 positivo mantém repetição.
      const janelaExaurida = (tpCountByMint.get(token.mint) ?? 0) >= 2 && m.candles > 0 && m.trend1Pct < 0;
      // Frenético sem aceleração atual é janela morta (KIN3TIQ tiro14
      // volAccel1m 0,16 txnAccel 0,72 sem_tracao -0,00436 auditado).
      const freneticoMorto = signalProfile === "frenetico" && m.candles > 0 &&
        (m.volAccel1m ?? 1) < 0.4 && (m.txnAccel ?? 1) < 1;
      if (semCandleCego || nascimentoVelho || facaCaindo || topoNascimento || janelaExaurida || freneticoMorto) {
        journal("entrada_bloqueada_direcao", {
          symbol: token.symbol, mint: token.mint, profile: signalProfile,
          motivo: freneticoMorto ? "frenetico_sem_aceleracao" : nascimentoVelho ? "nascimento_sintetico_velho" : semCandleCego ? "sem_candle_sem_janela" : topoNascimento ? "nascimento_topo_range" : janelaExaurida ? "janela_exaurida_pos_tp" : "trend1_contra_pos_alta",
          trend1Pct: m.trend1Pct, trend5Pct: m.trend5Pct, trend15Pct: m.trend15Pct,
          posInRange: m.posInRange, candles: m.candles, chgM5Pct: chgM5,
        });
        // 20s: direção vira em segundos no frenético; 60s perdia a
        // janela inteira (KIN3TIQ tiro11b pass repetido bloqueado).
        token.cooldownUntilMs = nowMs + 20_000;
        return;
      }
    }
    // candleTs=0 = verdict sintético sem candles (nascimento): não
    // bloquear pelo cache de candle, o throttle é o lastGateAtMs.
    if (verdict.candleTs > 0 && token.lastGateCandleTs === verdict.candleTs) return;
    if (nowMs - token.lastGateAtMs < GATE_MIN_INTERVAL_MS) return;
    token.lastGateCandleTs = verdict.candleTs;
    token.lastGateAtMs = nowMs;
    summary.gateAttempts++;
    const body = await fetchJson(
      `${GT}/networks/solana/pools/${token.pool}/trades`,
      geckoBudget,
      "gecko/trades"
    );
    let swap = body ? lastSwapFromGecko(body, token.mint) : null;
    // Fallback (INSTAR 2026-12-19): Gecko sem swap parseável não pode
    // cegar o Discovery. Quote Jupiter de 0,01 SOL implica preço real
    // executável; divergência vs feed entra no mesmo gate.
    if (!swap) {
      try {
        const qr = await fetch(
          `https://lite-api.jup.ag/swap/v1/quote?inputMint=So11111111111111111111111111111111111111112&outputMint=${token.mint}&amount=10000000&slippageBps=100`,
          { signal: AbortSignal.timeout(4_000) }
        );
        const q: any = await qr.json();
        const out = Number(q?.outAmount);
        if (out > 0 && token.priceUsd > 0) {
          // preço implícito: 0,01 SOL compra `out` raw; usa ratio vs feed
          // via valor USD da quote quando disponível.
          const usdValue = Number(q?.swapUsdValue ?? q?.inUsdValue ?? 0);
          if (usdValue > 0 && Number.isFinite(usdValue) && Number.isFinite(out)) {
            // Decimals reais do mint: fixo 6 precificava errado token
            // não-pump. Sem decimals do RPC, sem fallback (fail-closed).
            const { decimals } = await mintAuthorities(token.mint);
            if (decimals != null) {
              const priceUsd = usdValue / (out / 10 ** decimals);
              if (Number.isFinite(priceUsd) && priceUsd > 0)
                // volume do gate = volume real do token (flow m5), não o
                // tamanho da quote de 0,01 SOL (~US$0,60): com usdValue o
                // fallback era sempre rejeitado swap_volume_baixo_1usd
                // (MUSK1000 tiro3 ciclo2) — fallback morto por construção.
                swap = { priceUsd, tsMs: Date.now(), txHash: "jupiter_quote_fallback", volumeUsd: token.flow.volumeM5Usd ?? usdValue, kind: "buy" } as any;
            }
          }
        }
      } catch { /* sem fallback, gate fail-closed como antes */ }
    }
    // Amplitude do regime atual manda em janela/veto/risk, não só no
    // SL: média de 10 dilui explosão recente (DECLAUDE 3%→14%/candle).
    const amplitudeRegime = Math.max(
      verdict.metrics.amplitudePct,
      verdict.metrics.amplitude3Pct ?? 0
    );
    // Fallback de quote não aprova perfil alternativo sem janela
    // rápida: quote prova rota, não fluxo real, e fabricava
    // volume/idade p/ passar no gate (3/4 entradas da rodada
    // 2026-12-19 20:43, 2 drenagens). Exceção FIDO: janela rápida
    // (amplitude/chg grande + volume vivo) com Gecko 429 — esperar o
    // gate fechar perde a janela de segundos; veto/risk extremo
    // continuam valendo depois do gate.
    if (alt && swap?.txHash === "jupiter_quote_fallback") {
      const janela = fastWindow({
        profile: signalProfile,
        amplitudePct: amplitudeRegime,
        volAccel3m: verdict.metrics.volAccel3m,
        priceChangeM5Pct: token.flow.priceChangeM5Pct,
      });
      if (janela) {
        journal("gate_fallback_janela_rapida", {
          symbol: token.symbol, mint: token.mint, profile: signalProfile,
          amplitudePct: verdict.metrics.amplitudePct,
          volAccel3m: verdict.metrics.volAccel3m,
          priceChangeM5Pct: token.flow.priceChangeM5Pct,
        });
      } else swap = null;
    }
    // Janela rápida: preço de decisão (poll Dex) fica >2% atrás do
    // swap real em segundos por construção — divergência de 2%
    // rejeitaria a janela inteira. Entrada usa preço do swap/fill;
    // teto de 6% ainda barra feed quebrado/pool errado.
    const janelaGate = fastWindow({
      profile: signalProfile,
      amplitudePct: amplitudeRegime,
      volAccel3m: verdict.metrics.volAccel3m,
      priceChangeM5Pct: token.flow.priceChangeM5Pct,
    });
    const gate = lastSwapGate({
      decisionPriceUsd: token.priceUsd,
      swap,
      nowMs: Date.now(),
      // Fallback quote não ganha divergência larga: quote inflado vs
      // feed foi a entrada OPCAT −5,5% em 22s (2026-12-19). Só swap
      // real prova que o feed ficou para trás.
      // Divergência larga só frenético/nascimento (SINGULARITY
      // oscilante div 3,89% entrou e fez -11% quote tiro9).
      maxDivergencePct: janelaGate && swap?.txHash !== "jupiter_quote_fallback" &&
        (signalProfile === "frenetico" || signalProfile === "nascimento") ? 4 : undefined,
      // Frenético/nascimento: swap de 32s já é passado (tiro1: entrada
      // swapAge 32,8s divergência 3,3%, fill +4,5% sobre gate, -3,17%
      // em 54s). Janela viva exige swap fresco.
      maxAgeMs: 30_000, // tiro3b e/opt oscilante swapAge 33s entrada defasada -12% em 53s
    });
    if (!gate.pass || !swap) {
      summary.gateRejects[gate.reason] =
        (summary.gateRejects[gate.reason] ?? 0) + 1;
      journal("gate_reject", {
        symbol: token.symbol, mint: token.mint, reason: gate.reason,
        divergencePct: gate.divergencePct, swapAgeMs: gate.ageMs,
        decisionPriceUsd: token.priceUsd, swapPriceUsd: swap?.priceUsd ?? null,
        swapTxHash: swap?.txHash ?? null, swapTsMs: swap?.tsMs ?? null,
        profile: signalProfile, detail: verdict.detail,
      });
      return;
    }
    summary.gatePass++;
    token.signals++;
    // Frenético vivo reentra rápido (padrão Adriano: repetição);
    // demais perfis mantêm 90s.
    token.cooldownUntilMs = Date.now() + (signalProfile === "frenetico" ? 30_000 : SIGNAL_COOLDOWN_MS);
    token.state = "COOLDOWN";
    summary.signals.push({
      symbol: token.symbol, mint: token.mint, pool: token.pool,
      at: new Date().toISOString(), priceUsd: swap.priceUsd,
      profile: signalProfile, swapTxHash: swap.txHash,
    });
    forwards.push({
      symbol: token.symbol, mint: token.mint, pool: token.pool, profile: signalProfile,
      entryPriceUsd: swap.priceUsd, atMs: Date.now(), done: new Set(),
    });
    const auth = await mintAuthorities(token.mint);
    let jupiterSus = false;
    let topHoldersPct: number | null = null, devBalancePct: number | null = null, organicScore: number | null = null;
    try {
      const r = await fetch(`https://lite-api.jup.ag/tokens/v2/search?query=${token.mint}`, { signal: AbortSignal.timeout(4_000) });
      const j: any = await r.json();
      const item = Array.isArray(j) ? j.find((x: any) => x?.id === token.mint) : null;
      jupiterSus = item?.audit?.isSus === true;
      topHoldersPct = item?.audit?.topHoldersPercentage ?? null;
      devBalancePct = item?.audit?.devBalancePercentage ?? null;
      organicScore = item?.organicScore ?? null;
    } catch { /* sem Jupiter, risco segue pelos outros fatores */ }
    // Ratoeiras comprovadas = ELIMINAÇÃO (revisão Adriano 2026-12-19):
    // suplantador, freeze/mint authority ativas, concentração total,
    // dev com dump controlado, organic zero+wash em perfil de volume,
    // audit indisponível em perfil de volume.
    const veto = trapVeto({
      mintAuthorityActive: auth.mint, freezeAuthorityActive: auth.freeze,
      liquidityUsd: token.liquidityUsd, vol10Usd: verdict.metrics.vol10Usd,
      profile: signalProfile, jupiterSus, topHoldersPct, devBalancePct, organicScore,
      amplitudePct: amplitudeRegime,
      volAccel3m: verdict.metrics.volAccel3m,
      priceChangeM5Pct: token.flow.priceChangeM5Pct,
    });
    if (veto) {
      journal("trap_veto", {
        symbol: token.symbol, mint: token.mint, pool: token.pool,
        profile: signalProfile, reason: veto,
        topHoldersPct, devBalancePct, organicScore,
        amplitudePct: verdict.metrics.amplitudePct,
        volAccel3m: verdict.metrics.volAccel3m,
      });
      token.cooldownUntilMs = Date.now() + 30 * 60_000;
      return;
    }
    const risk = assessRisk({
      mintAuthorityActive: auth.mint, freezeAuthorityActive: auth.freeze,
      liquidityUsd: token.liquidityUsd, vol10Usd: verdict.metrics.vol10Usd,
      amplitudePct: amplitudeRegime, profile: signalProfile, jupiterSus, baseLotSol: cfg.baseLotSol, topHoldersPct, devBalancePct, organicScore,
      quoteSymbol: token.quoteSymbol,
      volAccel3m: verdict.metrics.volAccel3m,
    });
    // TP/SL por perfil da oportunidade (Adriano): fluxo paga TP curto
    // repetido; nascimento precisa TP largo p/ movimento grande e SL
    // apertado; capitulação/frenético cortam rápido.
    // TP curto estilo Adriano (realiza +1 a 2,5% líquido e reentra):
    // ciclo 0/5 nascimento TP5 virava espera — 4 TP +0,0051 vs 14 perdas
    // -0,0308 no perfil. Amplitude 8-18% paga TP curto repetido; TP
    // largo só compra gap contra. Drag entra no gatilho (tpPct final).
    const profileTpSl: Record<string, { tp: number; sl: number }> = {
      fluxo: { tp: 2, sl: 3 },
      nascimento: { tp: 2.5, sl: 3 },
      capitulacao: { tp: 2.5, sl: 3 },
      frenetico: { tp: 2, sl: 4 },
      oscilante: { tp: 2, sl: 3.5 },
      calmo: { tp: 2, sl: 3 },
    };
    const tpsl = profileTpSl[signalProfile] ?? { tp: verdict.takeProfitPct, sl: verdict.stopLossPct };
    // SL pela amplitude real, sem aperto de risco (SANTABALLS 2026-12-19:
    // amplitude 15,5%/candle, SL antigo ~1-2% = stop dentro do ruído).
    // SL mais largo => lote menor proporcional, perda máxima em SOL igual.
    // Amplitude do regime atual (3 candles) manda sobre a média de 10:
    // DECLAUDE explodiu de 3% p/ 14%/candle e o SL pelo piso stopou
    // dentro do ruído novo. Nascimento sem candles: |chgM5|/2 proxy.
    const amplitudeSl = Math.max(
      verdict.metrics.amplitudePct,
      verdict.metrics.amplitude3Pct ?? 0,
      signalProfile === "nascimento" && verdict.metrics.amplitudePct === 0
        ? Math.abs(token.flow.priceChangeM5Pct ?? 0) / 2 : 0
    );
    // TP escala com amplitude no frenético/nascimento (tiro1: ampl
    // 16-19% com TP2% x tier extremo 0,45 = alvo 0,00018 << rent;
    // oscilação grande paga alvo maior sem esperar TP largo fixo).
    // Todos perfis: Akame oscilante extremo tiro12 TP2% alvo
    // 0,00016 << rent, bloqueado economia.
    const isFluxo = signalProfile === "fluxo";
    const tpProfilePct = isFluxo ? 2 : Math.min(4.5, Math.max(tpsl.tp, amplitudeSl * 0.22));
    const slPct = isFluxo ? 3 : slByAmplitude(tpsl.sl, amplitudeSl);
    if (!isFluxo && slPct > tpsl.sl) risk.lotSol *= tpsl.sl / slPct;
    if (isFluxo) { risk.lotSol = cfg.baseLotSol ?? 0.10; risk.maxExposureMin = 5; }
    // Freio Muse pode ter chegado durante o gate (fetch de segundos):
    // rechecar imediatamente antes de comprar, não só no início do sinal.
    checkMuseControl();
    if (stopped || Date.now() < musePausedUntilMs ||
        (museVetoUntilMs.get(token.mint) ?? 0) > Date.now()) {
      journal("entrada_bloqueada_muse", {
        symbol: token.symbol, mint: token.mint,
        motivo: stopped ? "parada" : Date.now() < musePausedUntilMs ? "pausa_muse" : "veto_muse",
      });
      return;
    }
    // Gate econômico (rodada ciclo R1 2026-12-20: Σ pnlReal ≈ 0 e o rent
    // fixo comeu a rodada; lote extremo 0,0094 SOL c/ TP 2,5% tinha alvo
    // bruto 0,00011 SOL contra rent 0,000787 — prejuízo por construção,
    // mesmo com TP perfeito). Alvo bruto (lote × TP efetivo do tier) tem
    // que cobrir os custos fixos estimados (rent ATA + fees), senão
    // não entra: risco regula lote, mas lote abaixo do econômico é veto
    // de matemática, não de oportunidade.
    // Rent real pelo programa do mint (auth já lido): assumir SPL
    // 0,002039 p/ todo mint não-pump bloqueou nascimento novo legítimo
    // (TPB R4: alvo 0,0025 barrado por rent presumido). Fator 1,0x:
    // alvo bruto >= custos fixos é o mínimo matemático; 1,5x zerou a
    // rodada R4 (0 trades/30min) — TP com overshoot cobre a folga.
    // Sem candles não há amplitude/trend p/ calibrar lote: teto metade
    // do lote base (R13: DECLAUDE/RENTR nascimento sem candle lote
    // 0,041/0,05, SL piso, saídas -7,3%/-4,8% decisão).
    if ((token.verdict?.metrics.candles ?? 0) === 0) risk.lotSol = Math.min(risk.lotSol, (cfg.baseLotSol ?? 0.05) * 0.5);
    const rentEstSol = rentEstSolForMint(token.mint, auth.program);
    // Close de ATA após venda total recupera o rent: custo fixo do
    // ciclo = fees + buffer de falha do close, não rent cheio
    // (replay 2026-12-20). Reentrada recria ATA e paga rent de novo,
    // recuperado no close seguinte — custo por ciclo, não grátis.
    const fixedCostSol = fixedCostWithAtaCloseSol(rentEstSol);
    const tpRiskMultPre = isFluxo ? 1 : risk.tier === "extremo" ? 0.6 : risk.tier === "alto" ? 0.6 : 1;
    const targetGrossSol = risk.lotSol * (tpProfilePct * tpRiskMultPre) / 100;
    // Lote mínimo econômico: se falta pouco (<=25% do lote do tier e
    // <= lote base), sobe o lote até o alvo cobrir o fixo em vez de
    // descartar a oportunidade (R8: POOP alto lote 0,025 alvo 0,00075
    // vs fixo 0,000807 — barrado por 7%). Extremo longe do mínimo
    // continua bloqueado: risco não sobe 4x por economia.
    if (!isFluxo && targetGrossSol < fixedCostSol) {
      const neededLotSol = fixedCostSol / ((tpProfilePct * tpRiskMultPre) / 100);
      // Extremo não sobe 3x por economia (PEPEMAS top47/dev10 lote
      // 0,056 sem_tracao -0,00296 auditado tiro13): teto 1,5x no extremo.
      if (neededLotSol <= risk.lotSol * (risk.tier === "extremo" ? 1.5 : 3) &&
          neededLotSol <= (cfg.baseLotSol ?? 0.05)) {
        journal("entrada_lote_economico", {
          symbol: token.symbol, mint: token.mint, profile: signalProfile,
          riskTier: risk.tier, lotFromSol: risk.lotSol, lotToSol: neededLotSol,
          targetGrossSol, fixedCostSol,
        });
        risk.lotSol = neededLotSol;
      }
    }
    if (risk.lotSol * (tpProfilePct * tpRiskMultPre) / 100 < fixedCostSol) {
      journal("entrada_bloqueada_economia", {
        symbol: token.symbol, mint: token.mint, profile: signalProfile,
        riskTier: risk.tier, lotSol: risk.lotSol, tpProfilePct,
        targetGrossSol, fixedCostSol,
      });
      token.cooldownUntilMs = Date.now() + 60_000;
      return;
    }
    entriesInFlight++;
    let liveTokensRaw: string | undefined;
    let balBeforeRaw: string | undefined;
    let liveDryRun: boolean | undefined;
    let entryPriceUsd = swap.priceUsd;
    let buyCostSol: number | undefined;
    let ataExistedBefore: boolean | undefined;
    if (cfg.live) {
      if (process.env.SCANNER_LIVE_CONFIRM !== "1") {
        journal("live_blocked", { symbol: token.symbol, mint: token.mint, reason: "SCANNER_LIVE_CONFIRM!=1" });
        entriesInFlight--; return;
      }
      const solPx = solPriceUsd();
      let buy;
      try {
        buy = await executeLiveSwap({
          mint: token.mint, side: "buy", midUsd: swap.priceUsd,
          notionalUsd: risk.lotSol * solPx, reason: `scanner_slot_${signalProfile}`,
        });
      } catch (err) {
        journal("live_buy_failed", { symbol: token.symbol, mint: token.mint, error: String(err) });
        token.cooldownUntilMs = Date.now() + 5 * 60_000; entriesInFlight--; return;
      }
      liveDryRun = buy.dryRun;
      ataExistedBefore = buy.ataExistedBefore;
      // Baseline pré-compra vem do executor: se o fill vier sem tokensRaw
      // válido, o amount da venda sai do delta on-chain, nunca do saldo inteiro.
      balBeforeRaw = buy.balBeforeRaw;
      liveTokensRaw = validTokensRaw(buy.fill?.tokensRaw);
      // Posição = recebido real (delta ATA), não o quote: fill sem
      // confirmação on-chain resolve pelo delta antes de abrir o slot
      // (sobra FROGBOY manual 2026-12-20, mesmo executor).
      if (buy.ok && !buy.dryRun &&
          (!liveTokensRaw || buy.fillConfirmedOnchain === false)) {
        const resolved = await resolveTokensRaw(token.mint, balBeforeRaw);
        journal(resolved ? "live_tokens_raw_resolvido" : "live_tokens_raw_irresolvivel", {
          symbol: token.symbol, mint: token.mint, tokensRaw: resolved,
          quoteOutAmount: buy.quoteOutAmount,
          fillConfirmedOnchain: buy.fillConfirmedOnchain ?? null,
        });
        if (resolved) liveTokensRaw = resolved;
      }
      journal(buy.ok ? "live_buy" : "live_buy_failed", {
        symbol: token.symbol, mint: token.mint, lotSol: risk.lotSol,
        signature: buy.signature, dryRun: buy.dryRun, error: buy.error,
        tokensRaw: liveTokensRaw ?? buy.fill?.tokensRaw,
        quoteOutAmount: buy.quoteOutAmount,
        actualReceivedRaw: buy.actualReceivedRaw,
        fillConfirmedOnchain: buy.fillConfirmedOnchain ?? null,
      });
      if (!buy.ok) { token.cooldownUntilMs = Date.now() + 5 * 60_000; entriesInFlight--; return; }
      buyCostSol = buy.fill?.costSol;
      // Fill sem deltas on-chain exclui rent ATA do custo: PnL real
      // inflava ~0,00077 SOL/token novo (cruzamento 2026-12-19 22:41
      // BRT). ATA nova (saldo pré-compra zero) soma rent estimado.
      if (buyCostSol != null && !buy.dryRun && !buy.fill?.costSolIncludesFeesAndRent &&
          buy.ataExistedBefore === false) {
        const { program } = await mintAuthorities(token.mint);
        const rentSol = rentEstSolForMint(token.mint, program);
        buyCostSol += rentSol;
        journal("buy_cost_rent_estimado", {
          symbol: token.symbol, mint: token.mint, rentSol, buyCostSol,
        });
      }
      // Preço de entrada = fill real, não o preço do gate: lote SOL
      // (sem overhead/rent, que já entra no drag do TP — sem dupla
      // contagem) / tokens recebidos com decimals reais do mint.
      // Sem tokensRaw/decimals ou razão absurda vs gate (>5x, erro de
      // decimals/dado), mantém o preço do gate.
      if (liveTokensRaw) {
        const { decimals } = await mintAuthorities(token.mint);
        if (decimals != null) {
          const tokens = Number(BigInt(liveTokensRaw)) / 10 ** decimals;
          const fillPriceUsd = tokens > 0 ? (risk.lotSol * solPx) / tokens : NaN;
          const ratio = fillPriceUsd / swap.priceUsd;
          if (Number.isFinite(fillPriceUsd) && fillPriceUsd > 0 && ratio >= 0.2 && ratio <= 5) {
            entryPriceUsd = fillPriceUsd;
          } else {
            journal("entry_price_fill_descartado", {
              symbol: token.symbol, mint: token.mint, fillPriceUsd,
              gatePriceUsd: swap.priceUsd, decimals, tokensRaw: liveTokensRaw,
            });
          }
        }
      }
    }
    entriesInFlight--;
    if (targetReached || pastDeadline || stopped) {
      journal("entrada_descartada_encerrando", { symbol: token.symbol, mint: token.mint });
      if (cfg.live) {
        const solPx = solPriceUsd();
        sellingMints.add(token.mint);
        const sp = (async () => {
          const raw = liveTokensRaw ?? await resolveTokensRaw(token.mint, balBeforeRaw);
          if (!raw) {
            if (!liveDryRun) {
              sellAbandoned = true;
              quarantinedMints.add(token.mint);
              const lossSol = -(buyCostSol ?? risk.lotSol);
              summary.slotPnlSimSol += lossSol;
              summary.slotPnlMetaSol += lossSol;
              journal("live_sell_abandonada_pnl", { symbol: token.symbol, mint: token.mint, lossSol });
        journal("live_sell_abandonada_ALARME", { symbol: token.symbol, mint: token.mint, motivo: "tokens_raw_irresolvivel_entrada_descartada" });
              console.error(`[shadow] ALARME ${token.symbol} ${token.mint} sem tokensRaw resolvível — vender manualmente`);
            }
            return;
          }
          const sell = await executeLiveSwap({ mint: token.mint, side: "sell", midUsd: entryPriceUsd,
            notionalUsd: risk.lotSol * solPx, tokensRaw: raw, reason: "scanner_entrada_descartada" });
          // Varredura de resíduo além do baseline, igual à venda de slot.
          let sweepNetSol = 0;
          if (sell.ok && !sell.dryRun && balBeforeRaw != null) {
            const baseline = BigInt(balBeforeRaw);
            const bal = await walletMintBalanceRaw(token.mint);
            const excess = bal !== null && bal > baseline ? bal - baseline : 0n;
            if (excess > 0n && excess * 1000n > BigInt(raw)) {
              journal("residuo_pos_venda_detectado", {
                symbol: token.symbol, mint: token.mint,
                residualRaw: excess.toString(), heldRaw: raw,
                reason: "entrada_descartada",
              });
              const sw = await executeLiveSwap({ mint: token.mint, side: "sell",
                midUsd: entryPriceUsd, notionalUsd: risk.lotSol * solPx,
                tokensRaw: excess.toString(), reason: "scanner_varredura_residuo" })
                .catch((err) => ({ ok: false, error: String(err) } as const));
              if (sw.ok && sw.fill?.costSol != null) {
                sweepNetSol = sw.fill.costSol;
                journal("varredura_residuo", {
                  symbol: token.symbol, mint: token.mint,
                  tokensRaw: excess.toString(), netSol: sweepNetSol,
                  signature: sw.signature,
                });
              } else {
                quarantinedMints.add(token.mint);
                journal("residuo_nao_varrido_ALARME", {
                  symbol: token.symbol, mint: token.mint,
                  residualRaw: excess.toString(),
                  error: sw.error ?? "varredura falhou",
                });
              }
            }
          }
          const pnlRealSol = sell.ok && !sell.dryRun && buyCostSol != null && sell.fill?.costSol != null
            ? sell.fill.costSol + sweepNetSol - buyCostSol : null;
          if (pnlRealSol != null) {
            summary.slotPnlSimSol += pnlRealSol;
            summary.slotPnlMetaSol += pnlRealSol;
          }
          journal(sell.ok ? "live_sell" : "live_sell_failed",
            { symbol: token.symbol, mint: token.mint, reason: "entrada_descartada", dryRun: sell.dryRun, error: sell.error, pnlRealSol });
          if (sell.ok && shouldCloseAtaAfterSell({ sellOk: sell.ok })) {
            const adj = await closeAtaAfterSell({
              symbol: token.symbol, mint: token.mint,
              dryRun: !!sell.dryRun, rentEstSol, pnlRealSol,
            });
            summary.slotPnlSimSol += adj;
            summary.slotPnlMetaSol += adj;
          }
          if (!sell.ok && !sell.dryRun) {
            sellAbandoned = true;
            const lossSol = -(buyCostSol ?? risk.lotSol);
            summary.slotPnlSimSol += lossSol;
            summary.slotPnlMetaSol += lossSol;
            journal("live_sell_abandonada_pnl", { symbol: token.symbol, mint: token.mint, lossSol });
          }
        })()
          .catch((err) => journal("live_sell_failed", { symbol: token.symbol, mint: token.mint, error: String(err) }))
          .finally(() => sellingMints.delete(token.mint));
        pendingLiveSells.add(sp); void sp.finally(() => pendingLiveSells.delete(sp));
      }
      return;
    }
    // TP líquido de custos (Adriano): gatilho de preço precisa cobrir
    // overhead real da compra (rent ATA/taxas) + custo estimado da venda,
    // senão TP vira prejuízo (GEN 2026-12-19: +2,22% preço = -0,000254 SOL).
    // Overhead líquido da recuperação esperada do rent no close da
    // ATA: rent volta após venda total, não é drag do TP.
    const rentInCycle = ataExistedBefore === false && (!balBeforeRaw || balBeforeRaw === "0");
    const buyOverheadSol = Math.max(0,
      (buyCostSol != null ? Math.max(0, buyCostSol - risk.lotSol) : risk.lotSol * 0.016) - (rentInCycle ? rentEstSol : 0));
    const sellCostPct = 0.8 + Math.min(3, (risk.lotSol * solPriceUsd() / Math.max(1, token.liquidityUsd)) * 100);
    const dragPct = (buyOverheadSol / risk.lotSol) * 100 + sellCostPct;
    const tpRiskMult = isFluxo ? 1 : risk.tier === "extremo" ? 0.6 : risk.tier === "alto" ? 0.6 : 1;
    const tpPctNet = isFluxo ? 2 : tpProfilePct * tpRiskMult + dragPct;
    slots.set(token.mint, {
      symbol: token.symbol, mint: token.mint, pool: token.pool, profile: signalProfile,
      entryPriceUsd, entryLiquidityUsd: token.liquidityUsd, entryLiquiditySource: token.liquiditySource,
      openedAtMs: Date.now(), tpPct: tpPctNet,
      slPct, risk, samples: [], extendedMin: 0, tokensRaw: liveTokensRaw, buyCostSol,
      balBeforeRaw, liveDryRun, rentEstSol, ataExistedBefore,
    });
    summary.slotsOpened++;
    journal("slot_occupied", {
      symbol: token.symbol, mint: token.mint, pool: token.pool, profile: signalProfile,
      riskTier: risk.tier, riskScore: risk.score, riskFactors: risk.factors,
      lotSol: risk.lotSol, maxExposureMin: risk.maxExposureMin,
      entryPriceUsd, gatePriceUsd: swap.priceUsd,
      slPct, slProfilePct: tpsl.sl, amplitudePct: verdict.metrics.amplitudePct,
      amplitude3Pct: verdict.metrics.amplitude3Pct, amplitudeSlPct: amplitudeSl,
      tpPct: tpPctNet, tpProfilePct, dragPct,
      poolAgeMin: token.poolCreatedAtMs ? Math.round((Date.now() - token.poolCreatedAtMs) / 60_000) : null,
      mintProgram: auth.program ?? null, rentEstSol,
      slotsUsed: slots.size,
    });
    journal("would_enter", {
      symbol: token.symbol, mint: token.mint, pool: token.pool,
      profile: signalProfile, score: verdict.score,
      stopLossPct: slPct, takeProfitPct: tpPctNet, lotSol: risk.lotSol, riskTier: risk.tier,
      decisionPriceUsd: token.priceUsd, swapPriceUsd: swap.priceUsd,
      divergencePct: gate.divergencePct, swapAgeMs: gate.ageMs,
      swapTxHash: swap.txHash, swapTsMs: swap.tsMs, swapKind: swap.kind,
      swapVolumeUsd: swap.volumeUsd,
      metrics: verdict.metrics, detail: verdict.detail,
    });
    console.log(
      `[shadow] WOULD_ENTER ${token.symbol} perfil=${signalProfile} mint=${token.mint} ` +
        `div=${gate.divergencePct?.toFixed(2)}% swapAge=${Math.round((gate.ageMs ?? 0) / 1000)}s`
    );
  }

  async function refreshCandles(token: WatchToken, nowMs: number): Promise<void> {
    // Candle por mérito: cheapScore alto é volume vivo esperando
    // verdict — 150s de WATCH faz a janela passar antes do HOT
    // existir (tiro4: 10min 0 pass). Orçamento Gecko é o limite:
    // topo da watchlist 45s, meio 90s, resto 150s.
    token.nextCandleAtMs = nowMs + (
      token.state === "HOT" || token.cheapScore >= 75 ? cfg.hotCandleMs
      : token.cheapScore >= 65 ? 90_000 : cfg.candleMs);
    const fetchSide = async (side: "base" | "quote") => {
      const body = await fetchJson(
        `${GT}/networks/solana/pools/${token.pool}/ohlcv/minute?aggregate=1&limit=30&currency=usd&token=${side}`,
        geckoBudget,
        "gecko/ohlcv",
        1
      );
      return body ? candlesFromGecko(body) : null;
    };
    // Mint pode ser o quote do pool na visão do Gecko (ex.: ETHCH/WETH
    // com base=WETH): o OHLCV padrão vem no preço do outro token. Lado
    // já validado fica cacheado no token; magnitude fora da tolerância
    // busca o outro lado e só aceita validando contra o spot.
    let pick;
    if (token.candleSide === "quote") {
      const quote = await fetchSide("quote");
      if (!quote || quote.length === 0) return;
      pick = candlesMatchSpot(quote, token.priceUsd)
        ? { candles: quote, side: "quote" as const, normalized: true, valid: true, ratioBase: null, ratio: null }
        : null;
      if (!pick) token.candleSide = undefined; // lado mudou: redescobrir
    }
    if (!pick) {
      const base = await fetchSide("base");
      if (!base || base.length === 0) return;
      pick = pickCandleSide(base, null, token.priceUsd);
      if (!pick.valid) {
        const quote = await fetchSide("quote");
        pick = pickCandleSide(base, quote, token.priceUsd);
        if (pick.valid && pick.side === "quote") {
          token.candleSide = "quote";
          journal("candles_normalizados_lado_quote", {
            symbol: token.symbol, mint: token.mint, pool: token.pool,
            ratioBase: pick.ratioBase, ratio: pick.ratio,
          });
        }
      }
    }
    if (!pick.valid) {
      if (!token.candleInvertidoJournaled) {
        token.candleInvertidoJournaled = true;
        journal("candle_pool_invertido", {
          symbol: token.symbol, mint: token.mint,
          ratio: pick.ratioBase, ratioQuote: pick.ratio,
        });
      }
      return;
    }
    token.candleInvertidoJournaled = false;
    const candles = pick.candles;
    token.candles = candles;
    token.lastCandleFetchAtMs = Date.now();
    const verdict = evaluateOpportunity(candles, token.flow, cfg.opportunity);
    token.verdict = verdict;
    summary.verdicts++;
    if (verdict.pass) summary.verdictPass++;
    token.lowVolChecks =
      verdict.metrics.candles >= 8 &&
      verdict.metrics.vol10Usd < cfg.opportunity.minVol10Usd
        ? token.lowVolChecks + 1
        : 0;
    const lateral =
      verdict.metrics.efficiency3 < 0.2 && verdict.metrics.amplitudePct < 4;
    token.lateralSinceMs = lateral
      ? token.lateralSinceMs ?? Date.now()
      : null;
    token.state = classifyWatchState(verdict, Date.now(), token.cooldownUntilMs);
    if (token.state === "HOT") {
      token.everHot = true;
      token.nextCandleAtMs = Math.min(
        token.nextCandleAtMs,
        Date.now() + cfg.hotCandleMs
      );
    }
    journal("verdict", {
      symbol: token.symbol, mint: token.mint, state: token.state,
      pass: verdict.pass, profile: verdict.profile,
      altProfile: alternativeProfile(verdict.metrics), score: verdict.score,
      fails: verdict.fails, metrics: verdict.metrics,
    });
    await gateAndSignal(token, Date.now());
  }

  const slotTimer = setInterval(() => { try {
      checkMuseControl();
      checkSlots(Date.now());
      const target = cfg.profitTargetSol ?? 0;
      if (target > 0 && !targetReached && summary.slotPnlMetaSol >= target) {
        targetReached = true;
        journal("meta_lucro_atingida", { targetSol: target, pnlSol: summary.slotPnlMetaSol, pnlSimSol: summary.slotPnlSimSol, slotsOpen: slots.size });
      }
      if (targetReached && slots.size === 0 && sellingMints.size === 0 && entriesInFlight === 0 && !sellAbandoned) {
        if (summary.slotPnlMetaSol >= target) {
          journal("meta_lucro_confirmada_encerrando", { targetSol: target, pnlSol: summary.slotPnlMetaSol, pnlSimSol: summary.slotPnlSimSol });
          roundDone = true;
        } else {
          targetReached = false;
          journal("meta_lucro_perdida_retomando", { targetSol: target, pnlSol: summary.slotPnlMetaSol, pnlSimSol: summary.slotPnlSimSol });
        }
      }
      writeState(true);
    } catch {} }, 3_000);
  // Boot: retry curto do preço vivo antes de abrir o gate; sem ele e
  // sem env explícito, entradas ficam bloqueadas (fail-closed).
  for (let i = 0; i < 5 && !(await refreshSolPrice()); i++) await sleep(1_500);
  const solPriceTimer = setInterval(() => { void refreshSolPrice(); }, 60_000);
  journal("start", {
    solPriceUsd: solPriceUsd(),
    solPriceKnown: solPriceKnown(),
    durationMs: cfg.durationMs,
    watchlistSize: cfg.watchlistSize,
    geckoBudgetPerMin: cfg.geckoBudgetPerMin,
    dexBudgetPerMin: cfg.dexBudgetPerMin,
    opportunity: cfg.opportunity,
    allowedProfiles: cfg.allowedProfiles ?? ["fluxo"],
    baseLotSol: cfg.baseLotSol ?? 0.10,
    mode: cfg.live ? "live" : cfg.paper ? "paper" : "shadow",
  });
  console.log(
    `[shadow] início duração=${Math.round(cfg.durationMs / 1000)}s ` +
      `watchlist=${cfg.watchlistSize} journal=${cfg.journalPath}`
  );

  let nextDiscoveryAtMs = startedAtMs;
  let nextDexPollAtMs = startedAtMs + cfg.dexPollMs;
  let nextHeartbeatAtMs = startedAtMs + 30_000;

  while (!stopped && !roundDone && (Date.now() < deadlineMs || (endPolicy === "continue" && slots.size > 0))) {
    const nowMs = Date.now();
    checkMuseControl();
    if (checkStopFile()) break;
    if (!pastDeadline && nowMs >= deadlineMs) {
      pastDeadline = true;
      journal("fim_tempo_rodada", { endPolicy, slotsOpen: slots.size });
      if (endPolicy === "continue") deadlineMs = nowMs + 24 * 3_600_000;
    }
    checkSlots(nowMs);
    writeState(true);
    if (nowMs >= nextDiscoveryAtMs) {
      if (slots.size >= MAX_SLOTS) {
        if (!discoveryPausedLogged) {
          discoveryPausedLogged = true;
          journal("discovery_paused_slots_full", { slotsUsed: slots.size });
        }
        nextDiscoveryAtMs = nowMs + cfg.discoveryMs;
        continue;
      }
      discoveryPausedLogged = false;
      await discovery(nowMs);
      nextDiscoveryAtMs = Date.now() + cfg.discoveryMs;
      if (summary.discoveryCycles === 1) {
        console.log(
          `[shadow] watchlist inicial: ${[...watch.values()]
            .map((t) => `${t.symbol}(${t.mint.slice(0, 6)}…)`)
            .join(", ") || "(vazia)"}`
        );
      }
      continue;
    }
    if (nowMs >= nextDexPollAtMs) {
      await dexPoll(nowMs);
      nextDexPollAtMs = Date.now() + cfg.dexPollMs;
      continue;
    }
    checkEvictions(nowMs);
    const due = [...watch.values()]
      .filter((t) => nowMs >= t.nextCandleAtMs)
      .sort((a, b) => {
        const prio = (t: WatchToken) => (slots.has(t.mint) ? 0 : t.state === "HOT" ? 1 : 2);
        return prio(a) - prio(b) || b.cheapScore - a.cheapScore || a.nextCandleAtMs - b.nextCandleAtMs;
      })[0];
    if (due) {
      await refreshCandles(due, nowMs);
      continue;
    }
    if (nowMs >= nextHeartbeatAtMs) {
      nextHeartbeatAtMs = nowMs + 30_000;
      console.log(
        `[shadow] ${Math.round((deadlineMs - nowMs) / 1000)}s restantes | ` +
          `watch=${[...watch.values()].map((t) => `${t.symbol}:${t.state}`).join(" ")} | ` +
          `sinais=${summary.signals.length} slots=${slots.size}/3 rotações=${summary.rotations} ` +
          `gecko=${geckoBudget.total}req dex=${dexBudget.total}req`
      );
    }
    await sleep(250);
  }

  // Fim da rodada conforme política escolhida (dinheiro real: explícito).
  // sell-all: vende tudo a mercado. hold: não vende, posição fica na carteira.
  // continue: loop só sai com slots vazios; Parar manual vende tudo (segurança).
  clearInterval(slotTimer);
  clearInterval(solPriceTimer);
  const openAtEnd = [...slots.values()];
  const flatten = stopped ? stopSell : endPolicy === "sell-all";
  if (flatten) checkSlots(Date.now(), stopped ? "parada_manual" : "fim_rodada_vender_tudo");
  else checkSlots(Date.now());
  for (const slot of openAtEnd)
    journal("slot_open_at_end", { symbol: slot.symbol, mint: slot.mint, profile: slot.profile, flattened: flatten, endPolicy });
  if (pendingLiveSells.size > 0) {
    journal("aguardando_vendas_live", { pending: pendingLiveSells.size });
    await Promise.allSettled([...pendingLiveSells]);
  }
  summary.endedAt = new Date().toISOString();
  summary.api = {
    geckoRequests: geckoBudget.total,
    gecko429: geckoBudget.rateLimited,
    dexRequests: dexBudget.total,
    dex429: dexBudget.rateLimited,
  };
  summary.finalWatchlist = [...watch.values()].map((t) => ({
    symbol: t.symbol, mint: t.mint, state: t.state,
  }));
  journal("summary", { ...summary });
  writeState(false);
  process.removeListener("SIGINT", onSignal);
  process.removeListener("SIGTERM", onSignal);
  return summary;
}
