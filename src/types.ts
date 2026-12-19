/** Tipos compartilhados do micro-scalp-lab (paper / live) — grade DCA por fatias. */

export type Mode = "paper" | "shadow" | "live";

export type Side = "buy" | "sell";

export type KillReason =
  | "session_max"
  | "min_liq"
  | "liq_drop"
  | "min_quote_sol"
  | "max_drawdown"
  | "losses_streak"
  | "rpc_stale"
  | "jupiter_fail"
  | "live_exec_fail"
  | "max_impact"
  | "auto_single_round"
  | "manual"
  | "sigint"
  | "sigterm";

export interface MarketTick {
  ts: number;
  priceUsd: number;
  liquidityUsd: number;
  /** false = fonte não trouxe liquidez confiável (ex.: quote Jupiter). Compras bloqueadas. */
  liquidityKnown?: boolean;
  /** true = tick reusado/stale; ts é o original, nunca re-carimbado como fresco. */
  stale?: boolean;
  quoteReserveSol: number | null;
  volumeH1Usd: number | null;
  /** Fluxo DexScreener (padrão vencedor / burst). null = fonte sem o dado. */
  volumeM5Usd?: number | null;
  buysM5?: number | null;
  sellsM5?: number | null;
  buysH1?: number | null;
  sellsH1?: number | null;
  priceChangeM5Pct?: number | null;
  priceChangeH1Pct?: number | null;
  pairAddress: string | null;
  source: "dexscreener" | "geckoterminal" | "jupiter" | "jupiter-price";
}

export interface JupiterQuoteSnapshot {
  ts: number;
  side: Side;
  inAmount: string;
  outAmount: string;
  /** Mínimo garantido (otherAmountThreshold) — usar nos gates de lucro. */
  otherAmountThreshold: string;
  inputMint?: string;
  outputMint?: string;
  /** Impacto em PERCENTUAL (2 = 2%), convertido da fração Jupiter (0.02). */
  priceImpactPct: number;
  routeLabel: string;
  ok: boolean;
  error?: string;
}

export interface PaperFill {
  id: string;
  ts: number;
  side: Side;
  /** Preço mid usado na cotação. */
  midUsd: number;
  /** Preço efetivo após slip modelo (ou implícito do quote live). */
  fillUsd: number;
  /** Notional em USD (antes de fee). */
  notionalUsd: number;
  /** Fee venue modelada (fração, ex. 0.0125). */
  feePct: number;
  feeUsd: number;
  /** Slip modelo (fração). */
  slipPct: number;
  tokens: number;
  /** Amount raw on-chain (string bigint) — live buy/sell. */
  tokensRaw?: string;
  /**
   * SOL gasto (buy) ou recebido (sell), quando conhecido.
   * Live buy: lamports do quoteIn / 1e9; paper: notional(+fee)/SOL_PRICE_USD.
   */
  costSol?: number;
  /** costSol já inclui fee de rede/priority/tip e rent pago na tx (delta real). */
  costSolIncludesFeesAndRent?: boolean;
  /** Fee de rede real/conhecida em lamports (live), quando mensurável. */
  networkFeeLamports?: number;
  /** Signature Solana se live enviado. */
  signature?: string;
  /** Modo efetivo do fill. */
  mode?: Mode;
  reason: string;
}

/**
 * Uma fatia do inventário (= um fill de compra na grade).
 * Nível 1 = INITIAL_BUY; nível 2 = REBUY_1; nível 3 = REBUY_2; …
 * Venda LIFO: só a fatia do topo quando mid sobe ≥ SELL_{nível}_RISE_PCT desde o fill dela.
 */
export interface InventorySlice {
  id: string;
  /** 1-based: 1=initial, 2=rebuy1, … */
  level: number;
  entry: PaperFill;
  entryTs: number;
  /** Preço de referência da fatia (fillUsd da compra). */
  buyPriceUsd: number;
  tokens: number;
  tokensRaw: string | null;
  costUsd: number;
  /**
   * Custo da fatia em SOL (buy). Preferido no gate de breakeven vs quote sell.
   * Live: SOL real do quote; paper: approx USD/SOL_PRICE_USD.
   */
  costSol: number;
  /** % de alta desde buyPrice que dispara venda desta fatia. */
  sellRisePct: number;
}

/** Inventário = lista de fatias (ordem cronológica; LIFO = último elemento). */
export interface Inventory {
  slices: InventorySlice[];
}

export interface TradeRecord {
  id: string;
  sessionId: string;
  openedAt: string;
  closedAt: string;
  mint: string;
  /** Nível da fatia vendida (1=initial, 2=rebuy1, …). */
  sliceLevel: number;
  entryMid: number;
  entryFill: number;
  exitMid: number;
  exitFill: number;
  notionalUsd: number;
  tokens: number;
  feeEntryUsd: number;
  feeExitUsd: number;
  pnlUsd: number;
  pnlPct: number;
  holdMs: number;
  exitReason: string;
}

export interface SessionMetrics {
  sessionId: string;
  startedAt: string;
  endedAt?: string;
  mint: string;
  trades: number;
  wins: number;
  losses: number;
  pnlUsd: number;
  feesUsd: number;
  kills: number;
  lastKillReason?: KillReason | string;
}

/** Nível de recompra na ladder (REBUY_N_*). */
export interface RebuyLevel {
  /** Índice 1-based no .env (REBUY_1 → n=1). */
  n: number;
  /** Queda % desde o preço da ÚLTIMA compra. */
  dropPct: number;
  /** Notional USD (já clampado). */
  usd: number;
}
