/**
 * @deprecated Prefer `inventory.ts` — inventário = lista de fatias.
 * Mantido só para imports legados / typecheck de docs antigas.
 */

export {
  emptyInventory as emptyPosition,
  hasSlices,
  lastSlice,
  popSlice,
  pushSlice,
  totalCostUsd,
  totalTokens,
} from "./inventory.js";
