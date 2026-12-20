/**
 * Núcleo puro do trade manual (sem rede, sem execução).
 *
 * Semânticas (decididas com o Adriano, rotuladas na UI):
 * - Recuo da 1ª compra: queda % desde o MAIOR preço observado após o start.
 * - Lucro mínimo % / Stop Loss %: sobre a POSIÇÃO INTEIRA — líquido
 *   estimado da venda (quote executável − taxas de venda + rent do close
 *   de ATA quando o rent foi pago neste ciclo) contra o custo total real
 *   acumulado (compras + recompras + taxas/rent pagos, base proporcional
 *   após venda externa parcial).
 * - Recompra automática: queda desde o preço da última compra dentro do
 *   range [min,max]% medida no pool monitorado E no preço executável
 *   (quote de compra); salto para além do max NÃO recompra fora do range.
 *   Caso RUNES 2026-12-20: recuo 2,51% no pool / 0,56% no fill não recompra.
 * - Sem limite de tempo de exposição.
 */

export const MANUAL_SCHEMA_VERSION = 1;
export const MANUAL_MAX_SLOTS = 3;
export const MANUAL_COMMAND_TTL_MS = 120_000;
/** Teto são por compra/recompra manual (SOL). */
export const MANUAL_MAX_BUY_SOL = 5;

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isBase58Address = (v: unknown): v is string =>
  typeof v === "string" && BASE58.test(v.trim());

export interface ManualParams {
  mint: string;
  /** Valor da primeira compra (SOL). Obrigatório, exceto apenas-vender. */
  firstBuySol: number | null;
  /** % de lucro mínimo sobre o custo total real acumulado. Obrigatório. */
  minProfitPct: number;
  /** % de recuo p/ 1ª compra desde o topo pós-start; 0 = imediata. */
  firstBuyDipPct: number;
  /** Valor de recompra automática (SOL); null = sem recompra automática. */
  rebuySol: number | null;
  /** Quantidade de recompras automáticas. */
  rebuyCount: number | null;
  /** Range % de recuo p/ recompra desde a última compra. */
  rebuyDipMinPct: number | null;
  rebuyDipMaxPct: number | null;
  /** Stop Loss % sobre o custo total real acumulado. Obrigatório. */
  stopLossPct: number;
  /** Apenas vender: adota saldo da carteira, sem entrada/recompra. */
  sellOnly: boolean;
}

type Raw = Record<string, unknown>;

function numField(
  b: Raw,
  key: string
): { present: boolean; value: number } {
  const v = b[key];
  if (v === undefined || v === null || v === "") return { present: false, value: NaN };
  return { present: true, value: Number(v) };
}

/** Validação server-side de todos os campos do formulário manual. */
export function validateManualParams(
  body: unknown
): { ok: true; params: ManualParams } | { ok: false; error: string } {
  if (!body || typeof body !== "object")
    return { ok: false, error: "corpo JSON obrigatório" };
  const b = body as Raw;
  const mint = String(b.mint ?? "").trim();
  if (!isBase58Address(mint))
    return { ok: false, error: "mint inválido (base58, 32-44 chars)" };
  const sellOnly = b.sellOnly === true;

  const minProfit = numField(b, "minProfitPct");
  if (!minProfit.present || !Number.isFinite(minProfit.value) || minProfit.value <= 0 || minProfit.value > 1000)
    return { ok: false, error: "% de lucro mínimo obrigatório (>0 até 1000)" };
  const stopLoss = numField(b, "stopLossPct");
  if (!stopLoss.present || !Number.isFinite(stopLoss.value) || stopLoss.value <= 0 || stopLoss.value > 100)
    return { ok: false, error: "Stop Loss % obrigatório (>0 até 100)" };

  if (sellOnly) {
    // Apenas vender ignora primeira compra/recuo/recompra.
    return {
      ok: true,
      params: {
        mint, firstBuySol: null, minProfitPct: minProfit.value,
        firstBuyDipPct: 0, rebuySol: null, rebuyCount: null,
        rebuyDipMinPct: null, rebuyDipMaxPct: null,
        stopLossPct: stopLoss.value, sellOnly: true,
      },
    };
  }

  const firstBuy = numField(b, "firstBuySol");
  if (!firstBuy.present || !Number.isFinite(firstBuy.value) ||
      firstBuy.value <= 0 || firstBuy.value > MANUAL_MAX_BUY_SOL)
    return { ok: false, error: `valor da primeira compra obrigatório (SOL >0 até ${MANUAL_MAX_BUY_SOL})` };

  const dip = numField(b, "firstBuyDipPct");
  const firstBuyDipPct = dip.present ? dip.value : 0;
  if (!Number.isFinite(firstBuyDipPct) || firstBuyDipPct < 0 || firstBuyDipPct >= 100)
    return { ok: false, error: "% de recuo da primeira compra inválido (0 a <100; vazio/0 = imediata)" };

  const rebuy = numField(b, "rebuySol");
  let rebuySol: number | null = null;
  let rebuyCount: number | null = null;
  let rebuyDipMinPct: number | null = null;
  let rebuyDipMaxPct: number | null = null;
  if (rebuy.present && rebuy.value !== 0) {
    if (!Number.isFinite(rebuy.value) || rebuy.value <= 0 || rebuy.value > MANUAL_MAX_BUY_SOL)
      return { ok: false, error: `valor de recompra inválido (SOL >0 até ${MANUAL_MAX_BUY_SOL})` };
    rebuySol = rebuy.value;
    const count = numField(b, "rebuyCount");
    if (!count.present || !Number.isInteger(count.value) || count.value < 1 || count.value > 100)
      return { ok: false, error: "quantidade de recompras obrigatória (inteiro ≥1) quando há valor de recompra" };
    rebuyCount = count.value;
    const dMin = numField(b, "rebuyDipMinPct");
    const dMax = numField(b, "rebuyDipMaxPct");
    if (!dMin.present || !dMax.present ||
        !Number.isFinite(dMin.value) || !Number.isFinite(dMax.value) ||
        dMin.value <= 0 || dMax.value >= 100 || dMin.value >= dMax.value)
      return { ok: false, error: "range de recuo da recompra obrigatório (min<max, ex.: 2 a 5%) quando há valor de recompra" };
    rebuyDipMinPct = dMin.value;
    rebuyDipMaxPct = dMax.value;
  }

  return {
    ok: true,
    params: {
      mint, firstBuySol: firstBuy.value, minProfitPct: minProfit.value,
      firstBuyDipPct, rebuySol, rebuyCount, rebuyDipMinPct, rebuyDipMaxPct,
      stopLossPct: stopLoss.value, sellOnly: false,
    },
  };
}

/** Valor de recompra manual (modal): SOL >0 com teto. */
export function validateManualRebuySol(
  v: unknown
): { ok: true; sol: number } | { ok: false; error: string } {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > MANUAL_MAX_BUY_SOL)
    return { ok: false, error: `valor da recompra inválido (SOL >0 até ${MANUAL_MAX_BUY_SOL})` };
  return { ok: true, sol: n };
}

// ---------------------------------------------------------------- gatilhos

export interface ExitCheck {
  /** Líquido estimado da venda total (quote − taxas + rent close aplicável). */
  netSellSol: number;
  /** Custo total real acumulado da posição restante. */
  costBasisSol: number;
  /** PnL líquido estimado se vender agora (SOL e %). */
  pnlSol: number;
  pnlPct: number;
  profitTargetSol: number;
  stopLossFloorSol: number;
  /** Distância % até o alvo de lucro / até o stop (sobre o líquido atual). */
  distanceToProfitPct: number | null;
  distanceToStopPct: number | null;
  reason: "lucro_minimo" | "stop_loss" | null;
}

/** Conta completa do gatilho de saída (registrada no evento de decisão). */
export function checkExit(opts: {
  netSellSol: number;
  costBasisSol: number;
  minProfitPct: number;
  stopLossPct: number;
}): ExitCheck {
  const { netSellSol, costBasisSol } = opts;
  const profitTargetSol = costBasisSol * (1 + opts.minProfitPct / 100);
  const stopLossFloorSol = costBasisSol * (1 - opts.stopLossPct / 100);
  const pnlSol = netSellSol - costBasisSol;
  const pnlPct = costBasisSol > 0 ? (pnlSol / costBasisSol) * 100 : 0;
  const eps = Math.max(1e-12, costBasisSol * 1e-9);
  const reason =
    costBasisSol > 0 && netSellSol >= profitTargetSol - eps ? "lucro_minimo"
    : costBasisSol > 0 && netSellSol <= stopLossFloorSol + eps ? "stop_loss"
    : null;
  return {
    netSellSol, costBasisSol, pnlSol, pnlPct,
    profitTargetSol, stopLossFloorSol,
    distanceToProfitPct: netSellSol > 0 ? (profitTargetSol / netSellSol - 1) * 100 : null,
    distanceToStopPct: netSellSol > 0 ? (1 - stopLossFloorSol / netSellSol) * 100 : null,
    reason,
  };
}

export interface ProfitFloor {
  /** Líquido mínimo da venda total: custo real × (1 + lucro mínimo%). */
  targetNetSol: number;
  /**
   * Piso bruto (lamports) que o otherAmountThreshold do quote enviado
   * precisa alcançar: líquido = bruto − taxa estimada + rent recuperado,
   * mesma conta do exitCheck/netSellEstimate.
   */
  floorGrossLamports: string;
  feeEstSol: number;
  rentRecoverySol: number;
}

/**
 * Piso de execução da venda por lucro mínimo (caso InkLaunch live
 * 2026-12-20: decisão +7,05%, fill 19s depois abaixo do custo — a
 * diretriz era cumprida na decisão e violada no fill porque o minOut
 * da tx era o slippage genérico, não o alvo). Com o piso ancorado no
 * alvo, quote fresco abaixo dele não envia e tx que degrada reverte.
 */
export function profitFloor(opts: {
  costBasisSol: number;
  minProfitPct: number;
  feeEstSol: number;
  rentRecoverySol: number;
}): ProfitFloor {
  const targetNetSol = opts.costBasisSol * (1 + opts.minProfitPct / 100);
  const grossSol = targetNetSol + opts.feeEstSol - opts.rentRecoverySol;
  return {
    targetNetSol,
    // Epsilon: 0,101263 SOL × 1e9 em float passa 1 lamport do inteiro.
    floorGrossLamports: String(Math.max(0, Math.ceil(grossSol * 1e9 - 1e-6))),
    feeEstSol: opts.feeEstSol,
    rentRecoverySol: opts.rentRecoverySol,
  };
}

/**
 * Slippage (bps) que faz o otherAmountThreshold do quote cair exatamente
 * no piso: threshold = out × (1 − bps/10000) ≥ piso. null = out abaixo
 * do piso (nem com slippage zero a venda paga o alvo — não enviar).
 */
export function slippageBpsForFloor(
  outAmountRaw: string, floorGrossLamports: string
): number | null {
  let out: bigint, floor: bigint;
  try {
    out = BigInt(outAmountRaw);
    floor = BigInt(floorGrossLamports);
  } catch { return null; }
  if (out <= 0n || floor < 0n || out < floor) return null;
  if (floor === 0n) return 10_000;
  // floor() no bps mantém threshold ≥ piso (bps menor = threshold maior).
  return Number(((out - floor) * 10_000n) / out);
}

/** Quote enviado respeita o piso? (threshold é o mínimo garantido.) */
export function quoteMeetsFloor(
  otherAmountThresholdRaw: string, floorGrossLamports: string
): boolean {
  try {
    return BigInt(otherAmountThresholdRaw) >= BigInt(floorGrossLamports);
  } catch { return false; }
}

/** Recuo da 1ª compra: queda desde o topo observado pós-start. */
export function firstBuyDipReached(opts: {
  priceUsd: number;
  peakPriceUsd: number;
  dipPct: number;
}): { reached: boolean; dipFromPeakPct: number } {
  const dipFromPeakPct =
    opts.peakPriceUsd > 0 ? (1 - opts.priceUsd / opts.peakPriceUsd) * 100 : 0;
  return {
    reached: opts.dipPct <= 0 || dipFromPeakPct >= opts.dipPct - 1e-9,
    dipFromPeakPct,
  };
}

export type RebuySignal =
  | { kind: "dentro_do_range"; dipPct: number }
  | { kind: "fora_do_range_alem_do_max"; dipPct: number }
  | { kind: "aguardando"; dipPct: number };

/**
 * Recompra automática: dispara só com a queda (desde a última compra)
 * DENTRO de [min,max]%. Salto além do max entre polls não recompra:
 * sinaliza fora-do-range uma vez por episódio (caller controla o latch;
 * só volta a poder disparar se o preço retornar ao range).
 */
export function rebuySignal(opts: {
  priceUsd: number;
  lastBuyPriceUsd: number;
  dipMinPct: number;
  dipMaxPct: number;
}): RebuySignal {
  const dipPct =
    opts.lastBuyPriceUsd > 0
      ? (1 - opts.priceUsd / opts.lastBuyPriceUsd) * 100
      : 0;
  if (dipPct >= opts.dipMinPct - 1e-9 && dipPct <= opts.dipMaxPct + 1e-9)
    return { kind: "dentro_do_range", dipPct };
  if (dipPct > opts.dipMaxPct)
    return { kind: "fora_do_range_alem_do_max", dipPct };
  return { kind: "aguardando", dipPct };
}

// ------------------------------------------------------------- contabilidade

export interface PositionAccounting {
  /** Tokens raw da posição (string bigint). */
  tokensRaw: string;
  /** Custo total real acumulado da posição RESTANTE (SOL). */
  costBasisSol: number;
  /** Σ custos de todas as compras (incl. base adotada) — p/ resultado final. */
  totalBuyCostSol: number;
  /** Σ líquidos de todas as vendas (parciais externas + final). */
  totalSellNetSol: number;
  /** PnL realizado em vendas parciais (externas). */
  realizedPnlSol: number;
  buys: number;
  sells: number;
  /** Preço USD da última compra (referência da recompra). */
  lastBuyPriceUsd: number | null;
  /** Base adotada sem custo conhecido (apenas-vender sem histórico). */
  basisUnknown: boolean;
}

export const emptyPosition = (): PositionAccounting => ({
  tokensRaw: "0", costBasisSol: 0, totalBuyCostSol: 0, totalSellNetSol: 0,
  realizedPnlSol: 0, buys: 0, sells: 0, lastBuyPriceUsd: null,
  basisUnknown: false,
});

/** Compra (executor ou externa): soma tokens e custo real à base. */
export function applyBuy(
  pos: PositionAccounting,
  opts: { tokensRaw: bigint; costSol: number; priceUsd: number | null }
): PositionAccounting {
  return {
    ...pos,
    tokensRaw: (BigInt(pos.tokensRaw) + opts.tokensRaw).toString(),
    costBasisSol: pos.costBasisSol + opts.costSol,
    totalBuyCostSol: pos.totalBuyCostSol + opts.costSol,
    buys: pos.buys + 1,
    lastBuyPriceUsd: opts.priceUsd ?? pos.lastBuyPriceUsd,
  };
}

/**
 * Venda (parcial ou total): realiza PnL proporcional e reduz a base na
 * mesma proporção. Retorna a posição nova + a conta da realização.
 */
export function applySell(
  pos: PositionAccounting,
  opts: { tokensRaw: bigint; netSol: number }
): { position: PositionAccounting; basisRemovedSol: number; realizedPnlSol: number; fraction: number } {
  const held = BigInt(pos.tokensRaw);
  const sold = opts.tokensRaw > held ? held : opts.tokensRaw;
  const fraction = held > 0n ? Number(sold) / Number(held) : 0;
  const basisRemovedSol = pos.costBasisSol * fraction;
  const realizedPnlSol = opts.netSol - basisRemovedSol;
  return {
    position: {
      ...pos,
      tokensRaw: (held - sold).toString(),
      costBasisSol: Math.max(0, pos.costBasisSol - basisRemovedSol),
      totalSellNetSol: pos.totalSellNetSol + opts.netSol,
      realizedPnlSol: pos.realizedPnlSol + realizedPnlSol,
      sells: pos.sells + 1,
    },
    basisRemovedSol,
    realizedPnlSol,
    fraction,
  };
}

/** Transferência de saída (sem SOL recebido): reduz base proporcional, sem PnL. */
export function applyTransferOut(
  pos: PositionAccounting,
  tokensRaw: bigint
): { position: PositionAccounting; basisRemovedSol: number } {
  const held = BigInt(pos.tokensRaw);
  const out = tokensRaw > held ? held : tokensRaw;
  const fraction = held > 0n ? Number(out) / Number(held) : 0;
  const basisRemovedSol = pos.costBasisSol * fraction;
  return {
    position: {
      ...pos,
      tokensRaw: (held - out).toString(),
      costBasisSol: Math.max(0, pos.costBasisSol - basisRemovedSol),
      // Base removida sem venda conta como custo afundado no resultado:
      // totalBuyCost permanece, totalSellNet não recebe nada.
    },
    basisRemovedSol,
  };
}

export type ManualMode = "paper" | "live-dry" | "live";
export interface ModeSummary { realizedPnlSol: number; closed: number }
export type SummaryByMode = Record<ManualMode | "legado_simulacao", ModeSummary>;

/**
 * Diagnóstico realizado SEPARADO por modo — simulação nunca soma com
 * live (ordem Adriano 2026-12-20). Conta vendas finais (type VENDA);
 * transação antiga sem `mode`: dryRun=false é live, dryRun=true cai em
 * legado_simulacao (paper × live-dry não dá p/ distinguir no registro
 * velho — não inventar modo).
 */
export function summarizeByMode(
  transactions: Array<{ type?: string; pnlSol?: number | null; mode?: string; dryRun?: boolean }>
): SummaryByMode {
  const out: SummaryByMode = {
    paper: { realizedPnlSol: 0, closed: 0 },
    "live-dry": { realizedPnlSol: 0, closed: 0 },
    live: { realizedPnlSol: 0, closed: 0 },
    legado_simulacao: { realizedPnlSol: 0, closed: 0 },
  };
  for (const t of transactions) {
    if (t.type !== "VENDA") continue;
    const key = t.mode === "paper" || t.mode === "live-dry" || t.mode === "live"
      ? t.mode
      : t.dryRun === false ? "live" : "legado_simulacao";
    out[key].realizedPnlSol += Number(t.pnlSol) || 0;
    out[key].closed++;
  }
  return out;
}

// ----------------------------------------------------------------- comandos

export type ManualCommandName =
  | "add_opportunity"
  /** Botão do dono: compra a 1ª compra agora, ignorando recuo/divergência. */
  | "buy_now"
  | "sell_now"
  | "rebuy_manual"
  | "confirm_risk"
  | "cancel_slot"
  /** Limpar histórico: arquiva dossiês fechados e zera diagnóstico/
   *  transações; slot aberto e forward pendente são preservados. */
  | "clear_history"
  /** Freio da API Muse: pausa entradas novas (add/1ª compra/recompra
   *  automática) sem bloquear saídas nem botões do dono. */
  | "muse_pause_entries"
  | "muse_resume_entries";

export interface ManualCommand {
  seq: number;
  /** Idempotência: mesmo id nunca executa duas vezes. */
  id: string;
  command: ManualCommandName;
  issuedAtMs: number;
  slotId?: string;
  params?: ManualParams;
  rebuySol?: number;
  /** muse_pause_entries: auto-resume opcional em minutos. */
  minutes?: number;
  /** muse_pause_entries/resume: motivo registrado no dossiê/state. */
  reason?: string;
}

export interface ManualCommandQueue {
  seq: number;
  commands: ManualCommand[];
}

export function parseManualCommandQueue(raw: string): ManualCommandQueue {
  try {
    const j = JSON.parse(raw) as Partial<ManualCommandQueue>;
    const commands = Array.isArray(j.commands)
      ? j.commands.filter(
          (c): c is ManualCommand =>
            !!c && typeof c === "object" &&
            Number.isFinite((c as ManualCommand).seq) &&
            typeof (c as ManualCommand).id === "string" &&
            typeof (c as ManualCommand).command === "string" &&
            Number.isFinite((c as ManualCommand).issuedAtMs)
        )
      : [];
    const seq = Number.isFinite(j.seq)
      ? Number(j.seq)
      : commands.reduce((m, c) => Math.max(m, c.seq), 0);
    return { seq, commands };
  } catch {
    return { seq: 0, commands: [] };
  }
}

/** Bandeiras absolutas: exigem confirmação extra na UI (não bloqueiam). */
export function absoluteRiskFlags(risk: {
  freezeAuthorityActive: boolean | null;
  mintAuthorityActive: boolean | null;
  jupiterSus: boolean;
  topHoldersPct: number | null;
}): string[] {
  const flags: string[] = [];
  if (risk.freezeAuthorityActive) flags.push("freeze_authority_ativa");
  if (risk.mintAuthorityActive) flags.push("mint_authority_ativa");
  if (risk.jupiterSus) flags.push("jupiter_isSus_suplantador");
  if (risk.topHoldersPct != null && risk.topHoldersPct >= 60)
    flags.push(`top_holders_${Math.round(risk.topHoldersPct)}pct`);
  return flags;
}

/** MFE/MAE/drawdown a partir da série de PnL % não-realizado líquido. */
export function excursionStats(pnlPcts: number[]): {
  mfePct: number | null;
  maePct: number | null;
  maxDrawdownPct: number | null;
} {
  if (!pnlPcts.length) return { mfePct: null, maePct: null, maxDrawdownPct: null };
  let peak = -Infinity;
  let maxDd = 0;
  for (const p of pnlPcts) {
    if (p > peak) peak = p;
    if (peak - p > maxDd) maxDd = peak - p;
  }
  return {
    mfePct: Math.max(...pnlPcts),
    maePct: Math.min(...pnlPcts),
    maxDrawdownPct: maxDd,
  };
}

// ------------------------------------------- divergência pool × executável

/** Limiares de alerta de rota (não bloqueiam a ordem manual do dono). */
export const ROUTE_IMPACT_ALERT_PCT = 1;
export const ROUTE_LIQ_ALERT_RATIO = 0.1;

/** Divergência % do preço executável contra o pool monitorado. */
export function divergencePct(
  poolPriceUsd: number | null | undefined,
  executablePriceUsd: number | null | undefined
): number | null {
  if (!poolPriceUsd || !executablePriceUsd || poolPriceUsd <= 0) return null;
  return (executablePriceUsd / poolPriceUsd - 1) * 100;
}

/** Preço implícito USD/token de um quote de compra (SOL -> tokens). */
export function executableBuyPriceUsd(opts: {
  sol: number; solPriceUsd: number; outAmountRaw: string; decimals: number;
}): number | null {
  const tokensUi = Number(opts.outAmountRaw) / 10 ** opts.decimals;
  if (!(tokensUi > 0) || !(opts.sol > 0) || !(opts.solPriceUsd > 0)) return null;
  return (opts.sol * opts.solPriceUsd) / tokensUi;
}

/** Preço implícito USD/token de um quote de venda (tokens -> SOL). */
export function executableSellPriceUsd(opts: {
  outSol: number; solPriceUsd: number; tokensRaw: bigint; decimals: number;
}): number | null {
  const tokensUi = Number(opts.tokensRaw) / 10 ** opts.decimals;
  if (!(tokensUi > 0) || !(opts.outSol > 0) || !(opts.solPriceUsd > 0)) return null;
  return (opts.outSol * opts.solPriceUsd) / tokensUi;
}

export interface RoutePoolInfo {
  ammKey: string | null;
  label: string | null;
  inputMint: string | null;
  outputMint: string | null;
  percent: number | null;
  /** Liquidez USD do pool da rota quando conhecida (candidatos), senão null. */
  liquidityUsd: number | null;
}

export interface RouteAlert {
  alert: boolean;
  reasons: string[];
  priceImpactPct: number | null;
  monitoredLiquidityUsd: number | null;
  minRouteLiquidityUsd: number | null;
  routePools: RoutePoolInfo[];
}

/**
 * Alerta de rota: impacto >1% ou pool da rota com liquidez conhecida
 * <10% da liquidez do pool monitorado. Alerta e registro, nunca bloqueio
 * da ordem manual.
 */
export function routeAlert(opts: {
  priceImpactPct: number | null | undefined;
  monitoredLiquidityUsd: number | null | undefined;
  routePools: RoutePoolInfo[];
}): RouteAlert {
  const reasons: string[] = [];
  const impact = opts.priceImpactPct ?? null;
  if (impact != null && impact > ROUTE_IMPACT_ALERT_PCT)
    reasons.push(`impacto_${impact.toFixed(2)}pct_acima_de_${ROUTE_IMPACT_ALERT_PCT}pct`);
  const known = opts.routePools
    .map((p) => p.liquidityUsd)
    .filter((v): v is number => v != null && Number.isFinite(v));
  const minRoute = known.length ? Math.min(...known) : null;
  const monitored = opts.monitoredLiquidityUsd ?? null;
  if (minRoute != null && monitored != null && monitored > 0 &&
      minRoute < monitored * ROUTE_LIQ_ALERT_RATIO)
    reasons.push(
      `pool_rota_liq_usd_${Math.round(minRoute)}_abaixo_de_10pct_do_monitorado_${Math.round(monitored)}`
    );
  return {
    alert: reasons.length > 0, reasons, priceImpactPct: impact,
    monitoredLiquidityUsd: monitored, minRouteLiquidityUsd: minRoute,
    routePools: opts.routePools,
  };
}

/**
 * Recompra automática no preço executável: o recuo desde o último fill,
 * medido no quote de compra atual, precisa estar dentro do range.
 * Recuo executável abaixo do min (caso RUNES) recusa sem consumir.
 */
export function executableRebuyCheck(opts: {
  executablePriceUsd: number | null;
  lastBuyPriceUsd: number | null;
  dipMinPct: number;
  dipMaxPct: number;
}): { ok: boolean; dipExecutablePct: number | null; reason: string } {
  if (!opts.executablePriceUsd || !opts.lastBuyPriceUsd)
    return { ok: false, dipExecutablePct: null, reason: "sem_preco_executavel" };
  const dip = (1 - opts.executablePriceUsd / opts.lastBuyPriceUsd) * 100;
  if (dip < opts.dipMinPct - 1e-9)
    return { ok: false, dipExecutablePct: dip, reason: "recuo_executavel_abaixo_do_range" };
  if (dip > opts.dipMaxPct + 1e-9)
    return { ok: false, dipExecutablePct: dip, reason: "recuo_executavel_alem_do_max" };
  return { ok: true, dipExecutablePct: dip, reason: "dentro_do_range_executavel" };
}

/**
 * 1ª compra com recuo: se o preço executável estimado está acima do topo
 * de referência (recuo executável negativo), não compra neste ciclo.
 * Recuo 0 (imediata) não é recusado por divergência.
 */
export function firstBuyExecutableCheck(opts: {
  executablePriceUsd: number | null;
  peakPriceUsd: number | null;
  dipPct: number;
}): { ok: boolean; dipExecutablePct: number | null; reason: string } {
  if (opts.dipPct <= 0)
    return { ok: true, dipExecutablePct: null, reason: "imediata_sem_recuo" };
  if (!opts.executablePriceUsd || !opts.peakPriceUsd)
    return { ok: false, dipExecutablePct: null, reason: "sem_preco_executavel" };
  const dip = (1 - opts.executablePriceUsd / opts.peakPriceUsd) * 100;
  if (dip < 0)
    return { ok: false, dipExecutablePct: dip, reason: "recuo_executavel_negativo_acima_do_topo" };
  return { ok: true, dipExecutablePct: dip, reason: "recuo_executavel_nao_negativo" };
}

/** Campos materiais p/ deduplicar risco_e_contrafactual. */
export function riskMaterialSnapshot(input: {
  tier: string | null; score: number | null; absoluteFlags: string[];
  isSus: boolean; organicScore: number | null; topHoldersPct: number | null;
  mintAuthorityActive: boolean | null; freezeAuthorityActive: boolean | null;
  profile: string | null; verdictPass: boolean | null;
  wouldEnterAuto: boolean; trapVeto: string | null;
}): Record<string, unknown> {
  const bucket = (v: number | null, step: number) =>
    v == null ? null : Math.round(v / step) * step;
  return {
    tier: input.tier, score: input.score,
    absoluteFlags: [...input.absoluteFlags].sort(),
    isSus: input.isSus,
    organicScoreBucket: bucket(input.organicScore, 5),
    topHoldersBucket: bucket(input.topHoldersPct, 5),
    mintAuthorityActive: input.mintAuthorityActive,
    freezeAuthorityActive: input.freezeAuthorityActive,
    profile: input.profile, verdictPass: input.verdictPass,
    wouldEnterAuto: input.wouldEnterAuto, trapVeto: input.trapVeto,
  };
}

export function changedMaterialFields(
  prev: Record<string, unknown> | null,
  next: Record<string, unknown>
): string[] {
  if (!prev) return Object.keys(next);
  return Object.keys(next).filter(
    (k) => JSON.stringify(prev[k]) !== JSON.stringify(next[k])
  );
}
