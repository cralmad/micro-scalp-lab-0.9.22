#!/usr/bin/env node
/**
 * Varredura de Discovery: cruza fontes ao vivo (Jupiter top 5m/1h/recent,
 * Dex boosts/profiles) contra os mints vistos no journal da rodada e
 * lista os NÃO VISTOS com causa provável. Rotina automática a cada
 * rodada (cobrança Adriano 2026-12-20: oportunidade perdida não pode
 * depender de intervenção dele).
 * Uso: node scripts/discovery-sweep.mjs <journal.jsonl>
 */
import { readFileSync } from "node:fs";

const journalPath = process.argv[2];
if (!journalPath) { console.error("uso: discovery-sweep.mjs <journal.jsonl>"); process.exit(2); }
const seen = new Set();
for (const line of readFileSync(journalPath, "utf8").split("\n")) {
  try { const r = JSON.parse(line); if (r.mint) seen.add(r.mint); } catch {}
}
const get = async (url) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
    return r.ok ? await r.json() : null;
  } catch { return null; }
};
const sources = new Map(); // mint -> {symbol, sources:[], liquidity, vol5m}
const add = (mint, symbol, source, extra = {}) => {
  if (!mint) return;
  const cur = sources.get(mint) ?? { symbol, sources: [], ...extra };
  cur.sources.push(source);
  sources.set(mint, cur);
};
for (const ep of ["toporganicscore/5m", "toptraded/5m", "toporganicscore/1h", "toptraded/1h", "recent"]) {
  const data = await get(`https://lite-api.jup.ag/tokens/v2/${ep}`);
  if (Array.isArray(data))
    for (const t of data) add(t.id, t.symbol, `jupiter/${ep}`, {
      liquidity: t.liquidity ?? null,
      vol5m: (t.stats5m?.buyVolume ?? 0) + (t.stats5m?.sellVolume ?? 0),
    });
}
for (const path of ["/token-boosts/latest/v1", "/token-profiles/latest/v1"]) {
  const data = await get(`https://api.dexscreener.com${path}`);
  if (Array.isArray(data))
    for (const t of data) if (t.chainId === "solana") add(t.tokenAddress, "?", `dex${path}`);
}
const missed = [...sources.entries()].filter(([mint]) => !seen.has(mint));
console.log(`fontes=${sources.size} mints, vistos no journal=${seen.size}, nao_vistos=${missed.length}`);
for (const [mint, info] of missed) {
  const cause = info.liquidity != null && info.liquidity > 750_000 ? "major/liq gigante (exclusao correta)"
    : info.liquidity != null && info.liquidity < 5_000 ? "liq < US$5k (abaixo do minimo)"
    : info.vol5m != null && info.vol5m < 1_500 ? "volM5 < US$1,5k (abaixo do minimo)"
    : "CEGUEIRA: passaria nos filtros, fonte nao trouxe p/ watchlist";
  console.log(`NAO_VISTO ${info.symbol} ${mint} liq=${info.liquidity} vol5m=${Math.round(info.vol5m ?? 0)} fontes=${info.sources.join(",")} causa=${cause}`);
}
