/**
 * Sanity de fill vs mid (e opcionalmente ref Jupiter) ao gravar fatias.
 * Sessão 20261202-134021: L2/L4 com fill 20–80× mid corrompiam âncora rebuy/sell.
 */

import type { PaperFill } from "../types.js";

export type FillSanityOpts = {
  /** Razão máx. fill/mid (e mid/fill). Default 10. */
  maxRatio?: number;
  /** Preço de referência alternativo (ex. Jupiter implied). */
  refUsd?: number | null;
};

export type FillSanityResult = {
  ok: boolean;
  /** Fill corrigido (fillUsd alinhado) quando !ok e mid/ref válidos. */
  fill: PaperFill;
  reason: string;
  ratio?: number;
  /** true se fillUsd foi substituído. */
  corrected: boolean;
};

/**
 * Rejeita fills impossíveis vs mid (e ref).
 * Se rejeitar e houver mid/ref válido: corrige fillUsd (mantém tokens/costSol)
 * para não orphanar inventário on-chain.
 */
export function sanitizeFillAgainstMid(
  fill: PaperFill,
  midUsd: number,
  opts: FillSanityOpts = {}
): FillSanityResult {
  const maxRatio = Math.max(2, opts.maxRatio ?? 10);
  const fillUsd = fill.fillUsd;
  const mid = midUsd > 0 ? midUsd : fill.midUsd;
  const ref =
    opts.refUsd != null && opts.refUsd > 0 ? opts.refUsd : null;

  if (!(fillUsd > 0)) {
    const fallback = mid > 0 ? mid : ref;
    if (fallback != null && fallback > 0) {
      return {
        ok: false,
        corrected: true,
        reason: `fillUsd inválido (${fillUsd}) → usa ref=${fallback.toExponential(4)}`,
        fill: { ...fill, fillUsd: fallback, midUsd: mid > 0 ? mid : fill.midUsd },
      };
    }
    return {
      ok: false,
      corrected: false,
      reason: `fillUsd inválido (${fillUsd}) sem mid/ref`,
      fill,
    };
  }

  if (!(mid > 0) && !ref) {
    return { ok: true, corrected: false, reason: "sem mid/ref p/ sanity", fill };
  }

  const anchors: Array<{ label: string; px: number }> = [];
  if (mid > 0) anchors.push({ label: "mid", px: mid });
  if (ref != null) anchors.push({ label: "ref", px: ref });

  for (const a of anchors) {
    const ratio = fillUsd / a.px;
    if (!(ratio > 0) || !Number.isFinite(ratio)) continue;
    if (ratio > maxRatio || ratio < 1 / maxRatio) {
      // Prefer mid; senão ref
      const correctedPx = mid > 0 ? mid : a.px;
      return {
        ok: false,
        corrected: true,
        ratio,
        reason:
          `fill ${fillUsd.toExponential(4)} vs ${a.label} ${a.px.toExponential(4)}` +
          ` = ${ratio.toFixed(2)}× (limite ${maxRatio}×) → corrige p/ ${correctedPx.toExponential(4)}`,
        fill: {
          ...fill,
          fillUsd: correctedPx,
          midUsd: mid > 0 ? mid : fill.midUsd,
        },
      };
    }
  }

  return { ok: true, corrected: false, reason: "fill ok vs mid/ref", fill };
}

/** Atalho: true se fill seria rejeitado (sem mutar). */
export function isImpossibleFill(
  fillUsd: number,
  midUsd: number,
  maxRatio = 10
): boolean {
  if (!(fillUsd > 0) || !(midUsd > 0)) return false;
  const ratio = fillUsd / midUsd;
  return ratio > maxRatio || ratio < 1 / maxRatio;
}
