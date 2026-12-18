/**
 * Smoke UI pool↔mint consistency (v0.9.17):
 * - MINT muda → POOL limpo no payload
 * - MINT igual → POOL preservado
 * - rede: assert SIE+BALUN falha (já em resolve-pool-smoke)
 * Uso: npm run smoke:pool-consistency
 */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const {
  prepKnobsForMintPool,
  effectiveMint,
  effectivePoolAddress,
} = await import(
  pathToFileURL(resolve(ROOT, "ui/pool-consistency.ts")).href
);

const SIE = "FiZoArfghnSgPHbzbTSFtBJnn9nWEYZc4uJAp8vmpump";
const BALUN_POOL = "H3eFqYZvtd4jcmcR5aBq5Xztc9nMHPa8111mGDMqw6ck";
const OTHER = "GgVeJehA6qdN6cVrZSS4NfvAAYTmTausrthiyA4Spump";

// MINT mudou + form ainda manda pool velho → limpa
const changed = prepKnobsForMintPool(
  { MINT: OTHER, POOL_ADDRESS: BALUN_POOL, STRATEGY: "auto" },
  { MINT: SIE, POOL_ADDRESS: BALUN_POOL }
);
assert.equal(changed.clearedPoolForMintChange, true);
assert.equal(changed.knobs.POOL_ADDRESS, "");
assert.equal(changed.knobs.MINT, OTHER);

// MINT igual → não limpa (Save deve rejeitar via assert no server)
const same = prepKnobsForMintPool(
  { MINT: SIE, POOL_ADDRESS: BALUN_POOL },
  { MINT: SIE, POOL_ADDRESS: BALUN_POOL }
);
assert.equal(same.clearedPoolForMintChange, false);
assert.equal(same.knobs.POOL_ADDRESS, BALUN_POOL);

// Sem MINT no payload → não limpa
const noMint = prepKnobsForMintPool(
  { POOL_ADDRESS: BALUN_POOL },
  { MINT: SIE, POOL_ADDRESS: "" }
);
assert.equal(noMint.clearedPoolForMintChange, false);

assert.equal(
  effectiveMint({ MINT: OTHER }, { MINT: SIE }),
  OTHER
);
assert.equal(
  effectivePoolAddress({ POOL_ADDRESS: "" }, { POOL_ADDRESS: BALUN_POOL }),
  ""
);
assert.equal(
  effectivePoolAddress({}, { POOL_ADDRESS: BALUN_POOL }),
  BALUN_POOL
);

console.log("smoke:pool-consistency OK");
