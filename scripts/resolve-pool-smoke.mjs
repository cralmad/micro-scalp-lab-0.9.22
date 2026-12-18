/**
 * Smoke pool auto-resolve + mint↔pool hard-fail (v0.9.16):
 * - ranking unitário (SOL liq + venue pump/raydium)
 * - rede: mint SIE → pool PumpSwap esperado
 * - rede: pool BALUN + mint SIE → hard-fail
 * Uso: npm run smoke:resolve-pool
 */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const {
  rankSolPoolCandidates,
  resolveBestSolPool,
  assertPoolMatchesMint,
  formatResolvedPool,
  formatPoolMintCheck,
  WSOL_MINT,
} = await import(
  pathToFileURL(resolve(ROOT, "src/market/resolve-pool.ts")).href
);

assert.equal(WSOL_MINT.startsWith("So111"), true);

// --- ranking offline ---
const ranked = rankSolPoolCandidates([
  {
    poolAddress: "meteoraLow",
    dexId: "meteora",
    liquidityUsd: 50_000,
    quoteReserveSol: 10,
    venueBonus: 0,
  },
  {
    poolAddress: "pumpBest",
    dexId: "pumpswap",
    liquidityUsd: 18_000,
    quoteReserveSol: 117,
    venueBonus: 2,
  },
  {
    poolAddress: "rayMid",
    dexId: "raydium",
    liquidityUsd: 40_000,
    quoteReserveSol: 80,
    venueBonus: 1,
  },
]);
assert.equal(ranked[0].poolAddress, "pumpBest", "maior quote SOL vence");
assert.equal(ranked[1].poolAddress, "rayMid");
assert.equal(ranked[2].poolAddress, "meteoraLow");

// Empate SOL → liq USD; empate → venue
const tied = rankSolPoolCandidates([
  {
    poolAddress: "ray",
    dexId: "raydium",
    liquidityUsd: 10_000,
    quoteReserveSol: 50,
    venueBonus: 1,
  },
  {
    poolAddress: "pump",
    dexId: "pumpswap",
    liquidityUsd: 10_000,
    quoteReserveSol: 50,
    venueBonus: 2,
  },
]);
assert.equal(tied[0].poolAddress, "pump", "venue pump no empate");

// --- rede: SIE (oportunidade I) ---
const SIE = "FiZoArfghnSgPHbzbTSFtBJnn9nWEYZc4uJAp8vmpump";
const EXPECTED = "DyNgWi2op3gLxzLaKS6s8VXzWAp1vxYkHy3Pfcr2WZya";
const BALUN_POOL = "H3eFqYZvtd4jcmcR5aBq5Xztc9nMHPa8111mGDMqw6ck";
const BALUN_MINT = "Gq5eW7Mog4tAizybKLjdkZqtpp4XpWbVzCNEeBuvVnxz";

const resolved = await resolveBestSolPool(SIE);
assert.ok(resolved.poolAddress, "pool address");
assert.equal(
  resolved.poolAddress.toLowerCase(),
  EXPECTED.toLowerCase(),
  `esperava pool PumpSwap ${EXPECTED}, veio ${resolved.poolAddress}`
);
assert.ok(
  resolved.dexId.toLowerCase().includes("pump"),
  `dexId pump*, veio ${resolved.dexId}`
);
assert.ok(resolved.liquidityUsd > 0 || resolved.quoteReserveSol != null);

const detail = formatResolvedPool(resolved);
assert.ok(detail.includes(resolved.poolAddress));
console.log("OK resolve-pool:", detail);

const okCheck = await assertPoolMatchesMint(EXPECTED, SIE);
assert.equal(okCheck.matchedSide, "base");
assert.equal(okCheck.baseMint.toLowerCase(), SIE.toLowerCase());
console.log("OK assert match:", formatPoolMintCheck(okCheck));

// Pool BALUN + mint SIE → deve falhar (sessão 163538)
let mismatchFailed = false;
try {
  await assertPoolMatchesMint(BALUN_POOL, SIE);
} catch (err) {
  mismatchFailed = true;
  const msg = String(err);
  assert.ok(/NÃO contém MINT|não contém/i.test(msg), `msg clara: ${msg}`);
  assert.ok(
    msg.includes(BALUN_MINT) || /BALUN/i.test(msg),
    `deve citar BALUN/mint: ${msg}`
  );
  console.log("OK hard-fail mismatch:", msg.slice(0, 180));
}
assert.equal(mismatchFailed, true, "pool BALUN + mint SIE deve hard-fail");

const balunOk = await assertPoolMatchesMint(BALUN_POOL, BALUN_MINT);
assert.equal(balunOk.baseMint.toLowerCase(), BALUN_MINT.toLowerCase());
console.log("OK BALUN self-match:", formatPoolMintCheck(balunOk));

// mint lixo → erro claro
let failed = false;
try {
  await resolveBestSolPool("11111111111111111111111111111111");
} catch (err) {
  failed = true;
  assert.ok(/mint|pool SOL|não/i.test(String(err)));
}
assert.equal(failed, true, "mint inválido deve falhar");

console.log("smoke:resolve-pool OK");
