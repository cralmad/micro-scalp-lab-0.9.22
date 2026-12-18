/**
 * Inventário = lista de fatias (compras na grade).
 * Recompra: referência = preço da ÚLTIMA fatia.
 * Venda: LIFO — só a fatia do topo quando mid ≥ buy * (1 + sellRise%).
 */

import { appConfig, sellRisePctForLevel } from "../config.js";
import { sanitizeFillAgainstMid } from "../execution/fill-sanity.js";
import type { Inventory, InventorySlice, PaperFill } from "../types.js";

/** Custo SOL da fatia a partir do fill de compra. */
function costSolFromFill(fill: PaperFill): number {
  if (typeof fill.costSol === "number" && Number.isFinite(fill.costSol) && fill.costSol > 0) {
    return fill.costSol;
  }
  const usd = fill.notionalUsd + fill.feeUsd;
  const px = appConfig.solPriceUsd;
  return px > 0 ? usd / px : 0;
}

export function emptyInventory(): Inventory {
  return { slices: [] };
}

export function sliceCount(inv: Inventory): number {
  return inv.slices.length;
}

export function hasSlices(inv: Inventory): boolean {
  return inv.slices.length > 0;
}

export function lastSlice(inv: Inventory): InventorySlice | null {
  if (inv.slices.length === 0) return null;
  return inv.slices[inv.slices.length - 1]!;
}

export function totalTokens(inv: Inventory): number {
  return inv.slices.reduce((s, x) => s + x.tokens, 0);
}

export function totalCostUsd(inv: Inventory): number {
  return inv.slices.reduce((s, x) => s + x.costUsd, 0);
}

/** Custo acumulado em SOL (pagamentos + fees gravados nas fatias). */
export function totalCostSol(inv: Inventory): number {
  return inv.slices.reduce((s, x) => s + (x.costSol > 0 ? x.costSol : 0), 0);
}

/** Próximo nível de fatia a comprar (1 = initial, 2 = rebuy1, …). */
export function nextBuyLevel(inv: Inventory): number {
  return inv.slices.length + 1;
}

/**
 * Empilha fatia após fill de compra.
 * level: 1=initial, 2=rebuy1, …
 * buyPriceUsd = **fillUsd** (nunca mid) — âncora de rebuy/sell.
 * Sanity: fill absurdo vs mid (20–80×) → corrige p/ mid antes de gravar.
 */
export function pushSlice(
  inv: Inventory,
  fill: PaperFill,
  level: number
): InventorySlice {
  const mid = fill.midUsd > 0 ? fill.midUsd : 0;
  const sanity = sanitizeFillAgainstMid(fill, mid, {
    maxRatio: appConfig.fillSanityMaxRatio,
  });
  const entry = sanity.corrected ? sanity.fill : fill;
  const slice: InventorySlice = {
    id: entry.id,
    level,
    entry,
    entryTs: entry.ts,
    buyPriceUsd: entry.fillUsd,
    tokens: entry.tokens,
    tokensRaw: entry.tokensRaw ?? null,
    costUsd: entry.notionalUsd + entry.feeUsd,
    costSol: costSolFromFill(entry),
    sellRisePct: sellRisePctForLevel(level),
  };
  inv.slices.push(slice);
  return slice;
}

/** Remove e devolve a fatia LIFO (topo). */
export function popSlice(inv: Inventory): InventorySlice | null {
  return inv.slices.pop() ?? null;
}

/** Flatten: remove todas (ordem LIFO para quem for vender). */
export function drainSlicesLIFO(inv: Inventory): InventorySlice[] {
  const out: InventorySlice[] = [];
  while (inv.slices.length > 0) {
    out.push(inv.slices.pop()!);
  }
  return out;
}

export function inventorySummary(inv: Inventory): string {
  if (inv.slices.length === 0) return "FLAT (0 fatias)";
  const parts = inv.slices.map(
    (s) =>
      `L${s.level}@${s.buyPriceUsd.toExponential(4)}($${s.entry.notionalUsd})`
  );
  return `${inv.slices.length} fatia(s): ${parts.join(" → ")}`;
}

/** Soma tokensRaw das fatias (0 se alguma não tiver raw parseável). */
export function claimedTokensRaw(inv: Inventory): bigint {
  let sum = 0n;
  for (const s of inv.slices) {
    if (!s.tokensRaw) return 0n;
    try {
      const v = BigInt(s.tokensRaw);
      if (v < 0n) return 0n;
      sum += v;
    } catch {
      return 0n;
    }
  }
  return sum;
}

/**
 * Soma tokensRaw de todas as fatias EXCETO `exceptId` (reserva p/ não
 * vender tokens de outras fatias no clamp do sell LIFO).
 */
export function reservedTokensRawExcept(
  inv: Inventory,
  exceptId: string
): bigint {
  let sum = 0n;
  for (const s of inv.slices) {
    if (s.id === exceptId) continue;
    if (!s.tokensRaw) continue;
    try {
      const v = BigInt(s.tokensRaw);
      if (v > 0n) sum += v;
    } catch {
      /* ignore */
    }
  }
  return sum;
}

export interface ReconcileResult {
  /** Fatias removidas (saldo on-chain insuficiente / zero). */
  dropped: InventorySlice[];
  /** Fatias cujo tokensRaw foi reduzido ao saldo restante. */
  shrunk: Array<{ slice: InventorySlice; fromRaw: string; toRaw: string }>;
}

/**
 * Alinha inventário ao saldo on-chain do mint (LIFO).
 * Se claimed > bal: encolhe/descarta do topo até caber.
 * Evita fatias fantasma após clamp/sell parcial / dust.
 */
export function reconcileInventoryToOnChain(
  inv: Inventory,
  balRaw: bigint
): ReconcileResult {
  const dropped: InventorySlice[] = [];
  const shrunk: ReconcileResult["shrunk"] = [];

  if (balRaw < 0n) balRaw = 0n;

  // Drop / shrink LIFO enquanto claimed > bal
  while (inv.slices.length > 0) {
    let claimed = 0n;
    for (const s of inv.slices) {
      if (!s.tokensRaw) continue;
      try {
        claimed += BigInt(s.tokensRaw);
      } catch {
        /* ignore */
      }
    }
    if (claimed <= balRaw) break;

    const top = inv.slices[inv.slices.length - 1]!;
    let topRaw = 0n;
    try {
      topRaw = top.tokensRaw ? BigInt(top.tokensRaw) : 0n;
    } catch {
      topRaw = 0n;
    }

    const overflow = claimed - balRaw;
    if (topRaw <= 0n || topRaw <= overflow) {
      // Descarta topo inteiro
      inv.slices.pop();
      dropped.push(top);
      continue;
    }

    const newRaw = topRaw - overflow;
    const fromRaw = top.tokensRaw ?? "0";
    top.tokensRaw = newRaw.toString();
    // Ajusta tokens human proporcionalmente se possível
    if (top.tokens > 0 && topRaw > 0n) {
      top.tokens = top.tokens * (Number(newRaw) / Number(topRaw));
    }
    shrunk.push({ slice: top, fromRaw, toRaw: top.tokensRaw });
    break;
  }

  // Saldo zero → qualquer fatia restante é fantasma
  if (balRaw === 0n && inv.slices.length > 0) {
    while (inv.slices.length > 0) {
      dropped.push(inv.slices.pop()!);
    }
  }

  return { dropped, shrunk };
}
