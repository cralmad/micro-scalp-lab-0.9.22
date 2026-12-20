/**
 * Smoke offline do trade manual: validação, gatilhos (recuo/lucro/SL/
 * recompra dentro e fora do range), apenas-vender, comando idempotente,
 * trade externo, confirmação de risco, parar/retomar, dossiê e exportação.
 * Mercado/carteira/executor são fakes injetados — nenhuma rede, nenhuma chave.
 */
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  validateManualParams, checkExit, firstBuyDipReached, rebuySignal,
  applyBuy, applySell, emptyPosition, absoluteRiskFlags,
} from "../src/manual/manual-core.ts";
import { runManual } from "../src/manual/runtime.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------- núcleo puro
const M = (c) => c.repeat(40);
assert.equal(validateManualParams({ mint: M("A"), minProfitPct: 2, stopLossPct: 3 }).ok, false, "1ª compra obrigatória");
assert.equal(validateManualParams({ mint: M("A"), firstBuySol: 0.1, stopLossPct: 3 }).ok, false, "lucro obrigatório");
assert.equal(validateManualParams({ mint: M("A"), firstBuySol: 0.1, minProfitPct: 2 }).ok, false, "SL obrigatório");
assert.equal(validateManualParams({ mint: M("A"), firstBuySol: 0.1, minProfitPct: 2, stopLossPct: 3, rebuySol: 0.05 }).ok, false, "recompra exige qtd+range");
assert.equal(validateManualParams({ mint: M("A"), firstBuySol: 0.1, minProfitPct: 2, stopLossPct: 3, rebuySol: 0.05, rebuyCount: 2, rebuyDipMinPct: 5, rebuyDipMaxPct: 2 }).ok, false, "range min<max");
assert.equal(validateManualParams({ mint: "invalido!", firstBuySol: 0.1, minProfitPct: 2, stopLossPct: 3 }).ok, false, "mint base58");
const sellOnly = validateManualParams({ mint: M("A"), minProfitPct: 2, stopLossPct: 3, sellOnly: true });
assert.equal(sellOnly.ok, true, "apenas-vender dispensa compra/recuo/recompra");
assert.equal(checkExit({ netSellSol: 0.105, costBasisSol: 0.1, minProfitPct: 5, stopLossPct: 3 }).reason, "lucro_minimo");
assert.equal(checkExit({ netSellSol: 0.097, costBasisSol: 0.1, minProfitPct: 5, stopLossPct: 3 }).reason, "stop_loss");
assert.equal(checkExit({ netSellSol: 0.1, costBasisSol: 0.1, minProfitPct: 5, stopLossPct: 3 }).reason, null);
assert.equal(firstBuyDipReached({ priceUsd: 0.9, peakPriceUsd: 1, dipPct: 10 }).reached, true);
assert.equal(rebuySignal({ priceUsd: 0.97, lastBuyPriceUsd: 1, dipMinPct: 2, dipMaxPct: 5 }).kind, "dentro_do_range");
assert.equal(rebuySignal({ priceUsd: 0.9, lastBuyPriceUsd: 1, dipMinPct: 2, dipMaxPct: 5 }).kind, "fora_do_range_alem_do_max");
let pos = applyBuy(emptyPosition(), { tokensRaw: 100n, costSol: 0.1, priceUsd: 1 });
const partial = applySell(pos, { tokensRaw: 50n, netSol: 0.06 });
assert.ok(Math.abs(partial.realizedPnlSol - 0.01) < 1e-9, "venda parcial realiza proporcional");
assert.ok(Math.abs(partial.position.costBasisSol - 0.05) < 1e-9, "base reduz proporcional");
assert.deepEqual(absoluteRiskFlags({ freezeAuthorityActive: true, mintAuthorityActive: false, jupiterSus: false, topHoldersPct: 70 }).length, 2);

// ---------------------------------------------------------- fakes
const dataDir = mkdtempSync(join(tmpdir(), "manual-smoke-"));
const SOL_PX = 100, DEC = 6;
const prices = new Map();       // mint -> priceUsd
const walletRaw = new Map();    // mint -> bigint
const sigs = [];                // newest first {signature, blockTimeMs, err}
const sigDeltas = new Map();    // signature -> {tokenDeltaRaw, solDeltaSol}
let reconstruct = null;
const priceOf = (mint) => prices.get(mint) ?? 1;
const candidate = (mint) => ({
  pool: "pool-" + mint.slice(0, 4), dexId: "raydium", source: "dex",
  baseMint: mint, quoteMint: "So11111111111111111111111111111111111111112",
  symbol: "T" + mint[0], quoteSymbol: "SOL", mintSide: "base",
  priceUsd: priceOf(mint), liquidityUsd: 50_000, reserveBase: 1000, reserveQuote: 250,
  flow: { volumeM5Usd: 20_000, volumeH1Usd: 100_000, buysM5: 200, sellsM5: 150, buysH1: 1000, sellsH1: 800, priceChangeM5Pct: 2, priceChangeH1Pct: 5, liquidityUsd: 50_000 },
  poolCreatedAtMs: Date.now() - 3600_000, activityScore: 80,
});
const deps = {
  selectPool: async (mint) => ({ chosen: candidate(mint), candidates: [candidate(mint)], reason: "fake atividade", errors: [] }),
  pollPool: async (pool, mint) => ({
    priceUsd: priceOf(mint), liquidityUsd: 50_000, reserveBase: 1000, reserveQuote: 250,
    flow: candidate(mint).flow, symbol: "T" + mint[0], quoteSymbol: "SOL",
    source: "dex", fetchedAtMs: Date.now(),
  }),
  fetchCandles: async () => Array.from({ length: 15 }, (_, i) => {
    const c = 1 + i * 0.001;
    return { ts: Math.floor(Date.now() / 1000) - (15 - i) * 60, open: c, high: c * 1.01, low: c * 0.99, close: c, volumeUsd: 3000 };
  }),
  fetchLastSwap: async () => null,
  fetchJupiterAudit: async (mint) => ({
    available: true, isSus: mint === M("D"), organicScore: 50,
    topHoldersPct: 20, devBalancePct: 2, decimals: DEC, symbol: "T" + mint[0],
    name: "Fake", usdPrice: priceOf(mint), liquidityUsd: 50_000, holderCount: 100, raw: {},
  }),
  fetchMintInfo: async () => ({
    mintAuthorityActive: false, freezeAuthorityActive: false,
    decimals: DEC, program: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", supplyRaw: "1000000000",
  }),
  fetchSolPriceUsd: async () => SOL_PX,
  quoteBuy: async (mint, sol) => {
    const tokens = Math.floor((sol * SOL_PX / priceOf(mint)) * 10 ** DEC);
    return { ok: true, inAmount: String(sol * 1e9), outAmount: String(tokens), otherAmountThreshold: String(Math.floor(tokens * 0.99)), priceImpactPct: 0.1, routeLabel: "FakeAMM", fetchedAtMs: Date.now() };
  },
  quoteSell: async (mint, tokensRaw) => {
    const gross = Number(tokensRaw) / 10 ** DEC * priceOf(mint) / SOL_PX;
    return { ok: true, inAmount: tokensRaw.toString(), outAmount: String(Math.floor(gross * 1e9)), otherAmountThreshold: String(Math.floor(gross * 1e9)), priceImpactPct: 0.1, routeLabel: "FakeAMM", fetchedAtMs: Date.now() };
  },
  walletBalanceRaw: async (_owner, mint) => walletRaw.get(mint) ?? 0n,
  walletAtaExists: async (_owner, mint) => (walletRaw.get(mint) ?? 0n) > 0n,
  walletSignatures: async () => [...sigs],
  walletTxDelta: async (_o, _m, signature) => {
    const d = sigDeltas.get(signature);
    return d ? { signature, blockTimeMs: Date.now(), feeLamports: 5000, ...d } : null;
  },
  reconstructBasis: async () => reconstruct,
  executeSwap: async (o) => {
    if (o.side === "buy") {
      const q = await deps.quoteBuy(o.mint, o.sol);
      const rent = o.ataExistedBefore === true ? 0 : o.rentEstSol;
      return { ok: true, dryRun: true, tokensRaw: q.outAmount, costSol: o.sol + 0.00002 + rent, routeLabel: "FakeAMM", priceImpactPct: 0.1, ataExistedBefore: o.ataExistedBefore ?? undefined };
    }
    const q = await deps.quoteSell(o.mint, o.tokensRaw);
    return { ok: true, dryRun: true, tokensRaw: o.tokensRaw.toString(), costSol: Number(q.otherAmountThreshold) / 1e9 - 0.00002, routeLabel: "FakeAMM", priceImpactPct: 0.1 };
  },
  closeAta: async () => ({ ok: true, skipped: true, rentRecoveredSol: 0, detail: "simulado" }),
};

let seq = 0;
const queue = { seq: 0, commands: [] };
function send(cmd) {
  const full = { ...cmd, seq: ++seq, issuedAtMs: Date.now() };
  queue.seq = seq;
  queue.commands.push(full);
  writeFileSync(join(dataDir, "commands.json"), JSON.stringify(queue));
  return full;
}
const readState = () => JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8"));
async function waitFor(label, fn, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const v = fn(); if (v) return v; } catch {}
    await sleep(60);
  }
  throw new Error("timeout esperando: " + label + " state=" + JSON.stringify(readState()).slice(0, 1200));
}
const ackOf = (id) => readState().commandAcks.find((a) => a.id === id);
const slotOf = (mint) => readState().slots.find((s) => s.mint === mint);
const dossierDirs = () => readdirSync(dataDir).filter((n) => existsSync(join(dataDir, n, "dossier.json")));
const readDossier = (id) => JSON.parse(readFileSync(join(dataDir, id, "dossier.json"), "utf8"));
const readEvents = (id) => readFileSync(join(dataDir, id, "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

const A = M("A"), B = M("B"), C = M("C"), D = M("D"), E = M("E");
prices.set(A, 1); prices.set(B, 1); prices.set(C, 1); prices.set(D, 1); prices.set(E, 1);

let runtime = runManual({ dataDir, mode: "paper", deps, pollMs: 50, candleMs: 600_000, retrySleepMs: 10, watchWallet: M("W") });
await waitFor("boot", () => readState().running);

// comando inválido -> ack erro, sem slot
send({ id: "bad1", command: "add_opportunity", params: { mint: A, minProfitPct: 5, stopLossPct: 5 } });
await waitFor("ack inválido", () => ackOf("bad1")?.status === "erro");
assert.equal(readState().slots.length, 0);

// A: recuo 10% p/ 1ª compra + recompra range 2-5%
send({ id: "addA", command: "add_opportunity", params: {
  mint: A, firstBuySol: 0.1, minProfitPct: 5, firstBuyDipPct: 10,
  rebuySol: 0.05, rebuyCount: 1, rebuyDipMinPct: 2, rebuyDipMaxPct: 5, stopLossPct: 50 } });
await waitFor("slot A aguardando recuo", () => slotOf(A)?.status === "aguardando_recuo_primeira_compra");
await sleep(300);
assert.equal(slotOf(A).position.buys, 0, "sem compra antes do recuo");
prices.set(A, 0.89); // -11% do topo
await waitFor("1ª compra A", () => slotOf(A)?.position.buys === 1);
const idA = slotOf(A).id;
// salto além do max da recompra: não recompra
prices.set(A, 0.89 * 0.9);
await waitFor("recompra_fora_do_range", () => readEvents(idA).some((e) => e.type === "recompra_fora_do_range"));
assert.equal(slotOf(A).position.buys, 1, "não recompra fora do range");
// volta ao range (-3% da última compra): recompra automática
prices.set(A, 0.89 * 0.97);
await waitFor("recompra automática", () => slotOf(A)?.position.buys === 2);
assert.equal(slotOf(A).rebuyAutoRemaining, 0);

// trade externo: compra direta na carteira (+5 tokens, -0,04 SOL)
walletRaw.set(A, 5_000_000n);
sigDeltas.set("sigExt1", { tokenDeltaRaw: 5_000_000n, solDeltaSol: -0.04 });
sigs.unshift({ signature: "sigExt1", blockTimeMs: Date.now(), err: null });
await waitFor("external_buy", () => slotOf(A)?.externalBuys === 1);
assert.ok(readEvents(idA).some((e) => e.type === "external_buy"), "evento external_buy no dossiê");

// recompra manual idempotente: mesmo id 2x executa 1x
const buysBefore = slotOf(A).position.buys;
send({ id: "rebuyManual1", command: "rebuy_manual", slotId: idA, rebuySol: 0.02 });
await waitFor("recompra manual", () => ackOf("rebuyManual1")?.status === "ok");
send({ id: "rebuyManual1", command: "rebuy_manual", slotId: idA, rebuySol: 0.02 });
await waitFor("duplicado ignorado", () => readState().commandAcks.filter((a) => a.id === "rebuyManual1").length >= 2);
assert.equal(slotOf(A).position.buys, buysBefore + 1, "comando duplicado não executa 2x");
assert.equal(slotOf(A).rebuyAutoRemaining, 0, "manual não consome automática");

// lucro mínimo fecha A
prices.set(A, 1.3);
await waitFor("A fechado por lucro", () => !slotOf(A));
const dosA = readDossier(idA);
assert.equal(dosA.status, "fechado");
assert.equal(dosA.result.exitReason, "lucro_minimo");
assert.ok(dosA.result.resultSol > 0, "resultado positivo");
assert.ok(dosA.discoveryCounterfactual, "contrafactual registrado");
assert.ok(existsSync(join(dataDir, idA, "snapshots.jsonl")), "snapshots gravados");

// apenas vender sem saldo -> erro sem slot fantasma
send({ id: "addB", command: "add_opportunity", params: { mint: B, minProfitPct: 5, stopLossPct: 5, sellOnly: true } });
await waitFor("apenas-vender sem saldo", () => ackOf("addB")?.status === "erro");
assert.ok(!slotOf(B));

// apenas vender com saldo + base reconstruída, venda manual
walletRaw.set(C, 10_000_000n);
reconstruct = { ok: true, costBasisSol: 0.08, tokensRaw: "10000000", txsScanned: 3, truncated: false, detail: "fake" };
send({ id: "addC", command: "add_opportunity", params: { mint: C, minProfitPct: 50, stopLossPct: 50, sellOnly: true } });
await waitFor("slot C adotado", () => slotOf(C)?.status === "em_posicao");
assert.ok(Math.abs(slotOf(C).position.costBasisSol - 0.08) < 1e-9, "base reconstruída adotada");
const idC = slotOf(C).id;
send({ id: "sellC", command: "sell_now", slotId: idC });
await waitFor("C vendido manual", () => ackOf("sellC")?.status === "ok" && !slotOf(C));
assert.equal(readDossier(idC).result.exitReason, "venda_manual");

// risco absoluto (isSus): confirmação extra antes de comprar
send({ id: "addD", command: "add_opportunity", params: {
  mint: D, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0, stopLossPct: 50 } });
await waitFor("D aguardando risco", () => slotOf(D)?.status === "aguardando_confirmacao_risco");
await sleep(300);
assert.equal(slotOf(D).position.buys, 0, "não compra antes da confirmação de risco");
const idD = slotOf(D).id;
send({ id: "confD", command: "confirm_risk", slotId: idD });
await waitFor("D comprou após confirmar", () => slotOf(D)?.position.buys === 1);

// parar sem vender + retomar sem duplicar compra
writeFileSync(join(dataDir, "stop-request.json"), "{}");
await runtime;
assert.equal(readDossier(idD).status, "pausado_processo_parado");
runtime = runManual({ dataDir, mode: "paper", deps, pollMs: 50, candleMs: 600_000, retrySleepMs: 10, watchWallet: M("W") });
await waitFor("D retomado", () => slotOf(D)?.status === "em_posicao");
await sleep(300);
assert.equal(slotOf(D).position.buys, 1, "retomada não duplica compra");
send({ id: "sellD", command: "sell_now", slotId: idD });
await waitFor("D vendido", () => ackOf("sellD")?.status === "ok" && !slotOf(D));

// stop loss
send({ id: "addE", command: "add_opportunity", params: {
  mint: E, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0, stopLossPct: 5 } });
await waitFor("E em posição", () => slotOf(E)?.position.buys === 1);
const idE = slotOf(E).id;
prices.set(E, 0.9);
await waitFor("E stop loss", () => !slotOf(E));
assert.equal(readDossier(idE).result.exitReason, "stop_loss");

writeFileSync(join(dataDir, "stop-request.json"), "{}");
await runtime;

// exportação compila dataset + resumos
execFileSync(process.execPath, [join(ROOT, "scripts/manual-export.mjs"), dataDir], { stdio: "pipe" });
const rows = readFileSync(join(dataDir, "export/dataset.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
assert.ok(rows.length >= 4, `dataset com ${rows.length} linhas`);
assert.ok(rows.every((r) => "wouldEnterAuto" in r && "resultSol" in r && "mfePct" in r), "features+labels");
assert.ok(readFileSync(join(dataDir, "export/dataset.csv"), "utf8").startsWith("schemaVersion,id,mint"), "csv header");
assert.ok(existsSync(join(dataDir, "export/resumos", idA + ".md")), "resumo md");
assert.ok(dossierDirs().length >= 4, "dossiês em disco");

console.log("smoke:manual OK", { dossiers: dossierDirs().length, datasetRows: rows.length, dataDir });
