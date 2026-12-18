/**
 * Consistência MINT ↔ POOL_ADDRESS na UI/SQLite (v0.9.17).
 * - Mudança de MINT → limpa POOL (stale de outro token).
 * - Pool preenchido → caller valida com assertPoolMatchesMint.
 */

export type MintPoolPrep = {
  knobs: Record<string, string>;
  /** POOL foi forçado a "" porque o MINT mudou. */
  clearedPoolForMintChange: boolean;
  previousMint: string;
  nextMint: string;
};

/**
 * Se o payload traz MINT diferente do gravado, zera POOL_ADDRESS
 * (mesmo que o form ainda mande o pool antigo).
 */
export function prepKnobsForMintPool(
  knobs: Record<string, string>,
  previous: Record<string, string>
): MintPoolPrep {
  const previousMint = (previous.MINT ?? "").trim();
  const nextMint = ("MINT" in knobs ? knobs.MINT : previous.MINT ?? "")
    .trim();
  const mintInPayload = "MINT" in knobs && knobs.MINT.trim() !== "";
  const mintChanged =
    mintInPayload &&
    previousMint !== "" &&
    knobs.MINT.trim().toLowerCase() !== previousMint.toLowerCase();

  if (!mintChanged) {
    return {
      knobs: { ...knobs },
      clearedPoolForMintChange: false,
      previousMint,
      nextMint,
    };
  }

  return {
    knobs: { ...knobs, POOL_ADDRESS: "" },
    clearedPoolForMintChange: true,
    previousMint,
    nextMint,
  };
}

/** Pool efetivo após merge (payload + BD). */
export function effectivePoolAddress(
  knobs: Record<string, string>,
  previous: Record<string, string>
): string {
  if ("POOL_ADDRESS" in knobs) return (knobs.POOL_ADDRESS ?? "").trim();
  return (previous.POOL_ADDRESS ?? "").trim();
}

export function effectiveMint(
  knobs: Record<string, string>,
  previous: Record<string, string>
): string {
  if ("MINT" in knobs && knobs.MINT.trim()) return knobs.MINT.trim();
  return (previous.MINT ?? "").trim();
}
