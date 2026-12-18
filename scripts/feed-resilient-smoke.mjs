/**
 * Smoke offline+online do feed resiliente (v0.9.11):
 * - parse Gecko base_token_price_usd (sem token_price_usd legacy)
 * - Dex pair + Jupiter price v3 free
 * Uso: npm run smoke:feed
 */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const MINT = "9CpKSjqL3dgfoZoiWKLo3cJZdAEHTHVL2m1XsSqxsbXd";
const POOL = "Ea7w8BiSTFPrdJyojGPwtz3qh8YouHEJboRNrDpePHkd";
const SOL = "So11111111111111111111111111111111111111112";

// appConfig lê env no import — setar antes dos módulos de market.
process.env.MINT = MINT;
process.env.POOL_ADDRESS = POOL;
process.env.PRICE_SOURCE = "dexscreener";

const { pickGeckoPoolPriceUsd } = await import(
  pathToFileURL(resolve(ROOT, "src/market/geckoterminal.ts")).href
);
const { fetchMarketTick } = await import(
  pathToFileURL(resolve(ROOT, "src/market/feed.ts")).href
);
const { fetchJupiterPriceTick } = await import(
  pathToFileURL(resolve(ROOT, "src/market/jupiter-price.ts")).href
);
const { fetchDexScreenerPairTick } = await import(
  pathToFileURL(resolve(ROOT, "src/market/dexscreener.ts")).href
);

// --- parse unitário (sem rede) ---
const pxBase = pickGeckoPoolPriceUsd(
  {
    token_price_usd: null,
    base_token_price_usd: "1.23e-6",
    quote_token_price_usd: "72.5",
  },
  { mint: MINT, baseMint: MINT, quoteMint: SOL }
);
assert.ok(Math.abs(pxBase - 1.23e-6) < 1e-12);

const pxQuoteToken = pickGeckoPoolPriceUsd(
  {
    base_token_price_usd: "72.5",
    quote_token_price_usd: "2.5e-6",
  },
  { mint: MINT, baseMint: SOL, quoteMint: MINT }
);
assert.ok(Math.abs(pxQuoteToken - 2.5e-6) < 1e-12);

const pxLegacy = pickGeckoPoolPriceUsd(
  { token_price_usd: "0.00001" },
  { mint: MINT }
);
assert.equal(pxLegacy, 0.00001);

let threw = false;
try {
  pickGeckoPoolPriceUsd(
    { token_price_usd: null, base_token_price_usd: null },
    { mint: MINT }
  );
} catch {
  threw = true;
}
assert.equal(threw, true);

// --- rede free (Dex pair / Jupiter price / cascade) ---
const pair = await fetchDexScreenerPairTick(POOL);
assert.ok(pair.priceUsd > 0, "dex pair px");
assert.equal(pair.source, "dexscreener");

const jup = await fetchJupiterPriceTick(MINT);
assert.ok(jup.priceUsd > 0, "jupiter price v3 px");
assert.equal(jup.source, "jupiter-price");

const tick = await fetchMarketTick(MINT);
assert.ok(tick.priceUsd > 0, "cascade mid");
assert.ok(
  ["dexscreener", "geckoterminal", "jupiter", "jupiter-price"].includes(
    tick.source
  )
);

console.log("smoke:feed OK", {
  geckoParse: true,
  dexPair: pair.priceUsd,
  jupiterPrice: jup.priceUsd,
  cascade: { source: tick.source, priceUsd: tick.priceUsd },
});
