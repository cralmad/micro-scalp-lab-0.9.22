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
  divergencePct, executableRebuyCheck, firstBuyExecutableCheck, routeAlert,
  summarizeByMode, profitFloor, slippageBpsForFloor, quoteMeetsFloor,
} from "../src/manual/manual-core.ts";
import {
  clearAutoHistoryOffline, clearManualHistoryOffline,
} from "../src/manual/history.ts";
import { runManual } from "../src/manual/runtime.ts";
import { rankPoolCandidates } from "../src/manual/market.ts";
import { writeFileAtomicSync } from "../src/fs-atomic.ts";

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
// piso de lucro mínimo (caso InkLaunch live 2026-12-20: custo 0,052072093,
// lucro 5%, decisão +7,05%, fill abaixo do custo)
{
  const floor = profitFloor({ costBasisSol: 0.052072093, minProfitPct: 5,
    feeEstSol: 0.00002, rentRecoverySol: 0.000757 });
  assert.ok(Math.abs(floor.targetNetSol - 0.05467569765) < 1e-9, "alvo líquido custo×1,05");
  // bruto mínimo: alvo + taxa − rent recuperado
  assert.equal(floor.floorGrossLamports, "53938698", "piso bruto em lamports");
  // quote da decisão InkLaunch (out 55.503.017) comportava slippage até o piso
  const bps = slippageBpsForFloor("55503017", floor.floorGrossLamports);
  assert.ok(bps > 0 && bps < 300, `slippage apertado ${bps}bps < genérico 300`);
  const threshold = Math.floor(55503017 * (1 - bps / 10000));
  assert.ok(threshold >= Number(floor.floorGrossLamports), "threshold cai no piso ou acima");
  // quote degradado abaixo do piso: nem slippage zero paga o alvo
  assert.equal(slippageBpsForFloor("51748703", floor.floorGrossLamports), null,
    "out abaixo do piso não envia");
  assert.equal(quoteMeetsFloor("53837927", floor.floorGrossLamports), false,
    "threshold genérico 3% ficava abaixo do piso");
  assert.equal(quoteMeetsFloor(floor.floorGrossLamports, floor.floorGrossLamports), true);
}
assert.equal(rebuySignal({ priceUsd: 0.97, lastBuyPriceUsd: 1, dipMinPct: 2, dipMaxPct: 5 }).kind, "dentro_do_range");
assert.equal(rebuySignal({ priceUsd: 0.9, lastBuyPriceUsd: 1, dipMinPct: 2, dipMaxPct: 5 }).kind, "fora_do_range_alem_do_max");
let pos = applyBuy(emptyPosition(), { tokensRaw: 100n, costSol: 0.1, priceUsd: 1 });
const partial = applySell(pos, { tokensRaw: 50n, netSol: 0.06 });
assert.ok(Math.abs(partial.realizedPnlSol - 0.01) < 1e-9, "venda parcial realiza proporcional");
assert.ok(Math.abs(partial.position.costBasisSol - 0.05) < 1e-9, "base reduz proporcional");
assert.deepEqual(absoluteRiskFlags({ freezeAuthorityActive: true, mintAuthorityActive: false, jupiterSus: false, topHoldersPct: 70 }).length, 2);
// divergência pool x executável + caso RUNES (pool -2,51% / fill -0,56%)
assert.ok(Math.abs(divergencePct(0.000182, 0.000206) - 13.19) < 0.1, "divergência venda RUNES ~13%");
const runes = executableRebuyCheck({ executablePriceUsd: 0.0001870 * (1 - 0.0056), lastBuyPriceUsd: 0.0001870, dipMinPct: 2, dipMaxPct: 5 });
assert.equal(runes.ok, false, "RUNES: recuo executável 0,56% não recompra");
assert.equal(runes.reason, "recuo_executavel_abaixo_do_range");
assert.equal(executableRebuyCheck({ executablePriceUsd: 0.97, lastBuyPriceUsd: 1, dipMinPct: 2, dipMaxPct: 5 }).ok, true);
assert.equal(firstBuyExecutableCheck({ executablePriceUsd: 1.01, peakPriceUsd: 1, dipPct: 2 }).ok, false, "1ª compra acima do topo executável recusada");
assert.equal(firstBuyExecutableCheck({ executablePriceUsd: 1.01, peakPriceUsd: 1, dipPct: 0 }).ok, true, "imediata não recusa");
const ra = routeAlert({ priceImpactPct: 1.51, monitoredLiquidityUsd: 37_336,
  routePools: [{ ammKey: "poolPequeno", label: "Meteora", inputMint: null, outputMint: null, percent: 100, liquidityUsd: 257 }] });
assert.equal(ra.alert, true, "alerta impacto+rota pequena");
assert.equal(ra.reasons.length, 2);

// diagnóstico por modo: simulação nunca soma com live
{
  const bm = summarizeByMode([
    { type: "VENDA", pnlSol: 0.02, mode: "paper" },
    { type: "VENDA", pnlSol: 0.03, mode: "live-dry" },
    { type: "VENDA", pnlSol: -0.01, mode: "live" },
    { type: "VENDA", pnlSol: 0.005, dryRun: false }, // legado live
    { type: "VENDA", pnlSol: 0.04, dryRun: true },   // legado simulação
    { type: "COMPRA", pnlSol: null, mode: "live" },
    { type: "VENDA EXTERNA", pnlSol: 0.5, mode: "live" },
  ]);
  assert.ok(Math.abs(bm.paper.realizedPnlSol - 0.02) < 1e-12 && bm.paper.closed === 1);
  assert.ok(Math.abs(bm["live-dry"].realizedPnlSol - 0.03) < 1e-12 && bm["live-dry"].closed === 1);
  assert.ok(Math.abs(bm.live.realizedPnlSol - -0.005) < 1e-12 && bm.live.closed === 2, "live só live");
  assert.ok(Math.abs(bm.legado_simulacao.realizedPnlSol - 0.04) < 1e-12);
}
// limpar histórico offline: arquiva fechado, preserva aberto/forward
{
  const { mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "history-smoke-"));
  const mkDos = (id, status) => {
    mkdirSync(join(dir, id), { recursive: true });
    writeFileSync(join(dir, id, "dossier.json"), JSON.stringify({ id, status }));
  };
  mkDos("dos-fechado", "fechado"); mkDos("dos-aberto", "em_posicao");
  mkDos("dos-forward", "fechado"); mkDos("dos-cancelado", "cancelado");
  writeFileSync(join(dir, "manual-state.json"), JSON.stringify({
    slots: [{ id: "dos-aberto" }], forwards: [{ dossierId: "dos-forward" }],
    transactions: [{ type: "VENDA", pnlSol: 0.01, mode: "live" }],
  }));
  writeFileSync(join(dir, "state.json"), JSON.stringify({
    transactions: [1], events: [1],
    summary: { realizedPnlSol: 0.01, byMode: { live: { realizedPnlSol: 0.01, closed: 1 } } },
  }));
  const r = clearManualHistoryOffline(dir);
  assert.deepEqual(r.archived.sort(), ["dos-cancelado", "dos-fechado"], "arquiva fechado/cancelado");
  assert.ok(existsSync(join(dir, "dos-aberto", "dossier.json")), "slot aberto preservado");
  assert.ok(existsSync(join(dir, "dos-forward", "dossier.json")), "forward pendente preservado");
  assert.ok(existsSync(join(r.archiveDir, "dos-fechado", "dossier.json")), "arquivado, não deletado");
  assert.ok(existsSync(join(r.archiveDir, "transactions.json")), "transações arquivadas");
  const st = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.equal(st.transactions.length, 0); assert.equal(st.summary.byMode.live.realizedPnlSol, 0);
  const ps = JSON.parse(readFileSync(join(dir, "manual-state.json"), "utf8"));
  assert.equal(ps.transactions.length, 0, "persistido zerado: boot não recria histórico");
  // automático offline: journals+state arquivados, lock preservado
  const adir = mkdtempSync(join(tmpdir(), "history-auto-smoke-"));
  writeFileSync(join(adir, "shadow-1.jsonl"), "{}\n");
  writeFileSync(join(adir, "state.json"), "{}");
  writeFileSync(join(adir, "scanner.lock"), "0");
  const ra = clearAutoHistoryOffline(adir);
  assert.deepEqual(ra.archived.sort(), ["shadow-1.jsonl", "state.json"]);
  assert.ok(existsSync(join(adir, "scanner.lock")), "lock preservado");
  assert.ok(existsSync(join(ra.archiveDir, "shadow-1.jsonl")), "journal arquivado");
}

// escrita atômica resiliente: EPERM transitório (Windows) e falha total
{
  const dir = mkdtempSync(join(tmpdir(), "atomic-smoke-"));
  const target = join(dir, "state.json");
  let calls = 0; const tmps = [];
  const flaky = (from, to) => {
    calls++; tmps.push(from);
    if (calls <= 3) { const e = new Error("EPERM"); e.code = "EPERM"; throw e; }
    writeFileSync(to, readFileSync(from));
  };
  const r1 = writeFileAtomicSync(target, "{\"ok\":1}", { retries: 6, baseDelayMs: 1, renameImpl: flaky, sleepImpl: () => {} });
  assert.equal(r1.ok, true, "rename EPERM x3 depois sucesso");
  assert.equal(r1.attempts, 4);
  assert.ok(tmps.every((t) => t.includes(".tmp-")), "tmp único por escrita");
  const always = () => { const e = new Error("EPERM"); e.code = "EPERM"; throw e; };
  const r2 = writeFileAtomicSync(target, "x", { retries: 3, baseDelayMs: 1, renameImpl: always, sleepImpl: () => {} });
  assert.equal(r2.ok, false, "falha persistente devolve erro sem lançar");
  assert.equal(r2.code, "EPERM");
}

// ---------------------------------------------------------- fakes
const dataDir = mkdtempSync(join(tmpdir(), "manual-smoke-"));
const SOL_PX = 100, DEC = 6;
const prices = new Map();       // mint -> priceUsd (pool monitorado)
const execPrices = new Map();   // mint -> priceUsd executável (quote); default = pool
const walletRaw = new Map();    // mint -> bigint
const sigs = [];                // newest first {signature, blockTimeMs, err}
const sigDeltas = new Map();    // signature -> {tokenDeltaRaw, solDeltaSol}
let reconstruct = null;
const priceOf = (mint) => prices.get(mint) ?? 1;
const execPriceOf = (mint) => execPrices.get(mint) ?? priceOf(mint);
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
  fetchCandles: async (pool) => {
    if (pool.includes("JJJJ")) return [];
    // R = pool quote não-SOL estilo ETHCH/WETH: normalizado lado quote,
    // token caindo 2%/min (tendência negativa nas features).
    if (pool.includes("RRRR")) return {
      candles: Array.from({ length: 20 }, (_, i) => {
        const c = 0.0002 * (1 - i * 0.02);
        return { ts: Math.floor(Date.now() / 1000) - (15 - i) * 60, open: c * 1.01, high: c * 1.015, low: c * 0.995, close: c, volumeUsd: 3000 };
      }),
      side: "quote", normalized: true, valid: true, ratioBase: 7_500_000, ratio: 0.9,
    };
    // S = nenhum lado valida: degradação explícita, gatilhos seguem.
    if (pool.includes("XXXX")) return {
      candles: Array.from({ length: 15 }, (_, i) => {
        const c = 1536 + i;
        return { ts: Math.floor(Date.now() / 1000) - (15 - i) * 60, open: c, high: c, low: c, close: c, volumeUsd: 3000 };
      }),
      side: "base", normalized: false, valid: false, ratioBase: 7_500_000, ratio: 7_400_000,
    };
    return Array.from({ length: 15 }, (_, i) => {
      const c = 1 + i * 0.001;
      return { ts: Math.floor(Date.now() / 1000) - (15 - i) * 60, open: c, high: c * 1.01, low: c * 0.99, close: c, volumeUsd: 3000 };
    });
  },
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
    const tokens = Math.floor((sol * SOL_PX / execPriceOf(mint)) * 10 ** DEC);
    const isF = mint === "F".repeat(40);
    return { ok: true, inAmount: String(sol * 1e9), outAmount: String(tokens), otherAmountThreshold: String(Math.floor(tokens * 0.99)),
      priceImpactPct: isF ? 1.51 : 0.1, routeLabel: "FakeAMM",
      routePools: [{ ammKey: isF ? "poolPequeno" : "pool-" + mint.slice(0, 4), label: "FakeAMM", inputMint: null, outputMint: mint, percent: 100, liquidityUsd: isF ? 257 : 50_000 }],
      fetchedAtMs: Date.now() };
  },
  quoteSell: async (mint, tokensRaw) => {
    const gross = Number(tokensRaw) / 10 ** DEC * execPriceOf(mint) / SOL_PX;
    return { ok: true, inAmount: tokensRaw.toString(), outAmount: String(Math.floor(gross * 1e9)), otherAmountThreshold: String(Math.floor(gross * 1e9)), priceImpactPct: 0.1, routeLabel: "FakeAMM",
      routePools: [{ ammKey: "pool-" + mint.slice(0, 4), label: "FakeAMM", inputMint: mint, outputMint: null, percent: 100, liquidityUsd: 50_000 }],
      fetchedAtMs: Date.now() };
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

const A = M("A"), B = M("B"), C = M("C"), D = M("D"), E = M("E"), G = M("G"), H = M("H");
prices.set(A, 1); prices.set(B, 1); prices.set(C, 1); prices.set(D, 1); prices.set(E, 1); prices.set(G, 1); prices.set(H, 1);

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
assert.equal(slotOf(A).rebuyAutoRemaining, 0, "manual consome automática (floor 0, já estava 0)");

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

// freio API Muse: pausa add/1ª compra/recompra automática; saídas e
// botões do dono seguem livres; resume libera.
send({ id: "addH", command: "add_opportunity", params: {
  mint: H, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 10,
  rebuySol: 0.05, rebuyCount: 1, rebuyDipMinPct: 2, rebuyDipMaxPct: 5, stopLossPct: 50 } });
await waitFor("slot H aguardando recuo", () => slotOf(H)?.status === "aguardando_recuo_primeira_compra");
const idH = slotOf(H).id;
send({ id: "musePause1", command: "muse_pause_entries", reason: "smoke" });
await waitFor("pause ack", () => ackOf("musePause1")?.status === "ok");
assert.equal(readState().muse.entriesPaused, true, "state mostra entradas pausadas");
send({ id: "addGpaused", command: "add_opportunity", params: {
  mint: G, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0, stopLossPct: 50 } });
await waitFor("add recusado pausado", () => ackOf("addGpaused")?.status === "erro");
assert.ok(!slotOf(G), "add_opportunity bloqueado pelo freio");
prices.set(H, 0.89);
await sleep(1300);
assert.equal(slotOf(H).position.buys, 0, "1ª compra bloqueada pelo freio mesmo no recuo");
assert.ok(readEvents(idH).some((e) => e.type === "entrada_pausada_api_muse"), "bloqueio registrado no dossiê");
send({ id: "museResume1", command: "muse_resume_entries" });
await waitFor("resume ack + 1ª compra H", () => ackOf("museResume1")?.status === "ok" && slotOf(H)?.position.buys === 1);
assert.equal(readState().muse.entriesPaused, false);
send({ id: "musePause2", command: "muse_pause_entries", minutes: 30, reason: "smoke2" });
await waitFor("pause2 ack", () => ackOf("musePause2")?.status === "ok");
prices.set(H, 0.89 * 0.97); // dentro do range da recompra automática
await sleep(1300);
assert.equal(slotOf(H).position.buys, 1, "recompra automática bloqueada pelo freio");
assert.equal(slotOf(H).rebuyAutoRemaining, 1, "recompra automática não consumida");
send({ id: "rebuyHmanual", command: "rebuy_manual", slotId: idH, rebuySol: 0.02 });
await waitFor("recompra manual livre pausado", () => ackOf("rebuyHmanual")?.status === "ok" && slotOf(H)?.position.buys === 2);
assert.equal(slotOf(H).rebuyAutoRemaining, 0, "recompra manual consumiu a automática restante");
send({ id: "sellH", command: "sell_now", slotId: idH });
await waitFor("venda livre pausado", () => ackOf("sellH")?.status === "ok" && !slotOf(H));
send({ id: "museResume2", command: "muse_resume_entries" });
await waitFor("resume2 ack", () => ackOf("museResume2")?.status === "ok");
send({ id: "addG", command: "add_opportunity", params: {
  mint: G, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0, stopLossPct: 50 } });
await waitFor("G compra após resume", () => slotOf(G)?.position.buys === 1);
send({ id: "sellG", command: "sell_now", slotId: slotOf(G).id });
await waitFor("G vendido", () => ackOf("sellG")?.status === "ok" && !slotOf(G));


// ---- divergência pool x executável (caso RUNES) + alerta de rota
const F = M("F"), I = M("J");
prices.set(F, 1); execPrices.set(F, 1); prices.set(I, 1);
send({ id: "addF", command: "add_opportunity", params: {
  mint: F, firstBuySol: 0.1, minProfitPct: 50, firstBuyDipPct: 0,
  rebuySol: 0.05, rebuyCount: 1, rebuyDipMinPct: 2, rebuyDipMaxPct: 5, stopLossPct: 50 } });
await waitFor("F 1ª compra", () => slotOf(F)?.position.buys === 1);
const idF = slotOf(F).id;
assert.ok(readEvents(idF).some((e) => e.type === "alerta_rota_execucao"), "alerta de rota/impacto no dossiê");
assert.equal(slotOf(F).routeAlert?.alert, true, "alerta de rota no state/UI");
assert.equal(readEvents(idF).filter((e) => e.type === "risco_e_contrafactual").length, 1,
  "risco_e_contrafactual sem duplicação");
// pool recua 2,51% (dentro do range), executável só 0,56%: NÃO recompra
prices.set(F, 0.9749); execPrices.set(F, 0.9944);
await waitFor("recompra recusada por divergência",
  () => readEvents(idF).some((e) => e.type === "recompra_recusada_divergencia"));
await sleep(600);
assert.equal(slotOf(F).position.buys, 1, "RUNES: sem recompra sem recuo executável");
assert.equal(slotOf(F).rebuyAutoRemaining, 1, "recompra não consumida na recusa");
const snapF = readFileSync(join(dataDir, idF, "snapshots.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const lastSnapF = snapF[snapF.length - 1];
assert.ok(lastSnapF.divergence && "divergencePct" in lastSnapF.divergence, "snapshot com divergência");
assert.ok("priceDataAgeMs" in lastSnapF && "priceUnchangedMs" in lastSnapF, "snapshot com idade do dado");
assert.ok(lastSnapF.pnlUnrealized && lastSnapF.distances?.toRebuy, "snapshot com PnL e distância recompra");
assert.equal(lastSnapF.quoteSell?.reusedForSnapshot, true, "quote do snapshot reaproveitado do ciclo");
// executável recua de verdade (-3% do fill): recompra dispara
prices.set(F, 0.97); execPrices.set(F, 0.97);
await waitFor("recompra com recuo executável", () => slotOf(F)?.position.buys === 2, 20000);
send({ id: "sellF", command: "sell_now", slotId: idF });
await waitFor("F vendido", () => ackOf("sellF")?.status === "ok" && !slotOf(F));
assert.ok(readEvents(idF).some((e) => e.type === "fill_venda" && e.divergence), "fill venda com divergência");

// ---- degradação de candles destacada, sem derrubar posição/saída
send({ id: "addI", command: "add_opportunity", params: {
  mint: I, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0, stopLossPct: 50 } });
await waitFor("I em posição", () => slotOf(I)?.position.buys === 1);
const idI = slotOf(I).id;
await waitFor("degradação de candles", () =>
  readEvents(idI).some((e) => e.type === "degradacao_dados_candles") &&
  slotOf(I)?.dataDegradation?.candlesDegraded === true);
send({ id: "sellI", command: "sell_now", slotId: idI });
await waitFor("I vendido mesmo degradado", () => ackOf("sellI")?.status === "ok" && !slotOf(I));

// ---- candles normalizados lado quote (ETHCH/WETH): features + evento 1x
const R = M("R");
prices.set(R, 0.00016); execPrices.set(R, 0.00016);
send({ id: "addR", command: "add_opportunity", params: {
  mint: R, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0, stopLossPct: 50 } });
await waitFor("R em posição", () => slotOf(R)?.position.buys === 1);
const idR = slotOf(R).id;
await waitFor("R candles normalizados", () =>
  readEvents(idR).some((e) => e.type === "candles_normalizados_lado_quote") &&
  readEvents(idR).some((e) => e.type === "candles_verdict"));
assert.equal(
  readEvents(idR).filter((e) => e.type === "candles_normalizados_lado_quote").length, 1,
  "evento de normalização uma vez só");
assert.equal(readEvents(idR).some((e) => e.type === "candle_pool_invertido"), false,
  "normalizado não registra invertido");
const verdictR = readEvents(idR).find((e) => e.type === "candles_verdict").verdict;
assert.ok(verdictR.metrics.trend5Pct < 0, "queda do token = tendência negativa");
await waitFor("R contrafactual calculado", () => {
  const cf = readDossier(idR).discoveryCounterfactual;
  return cf && cf.metrics && !cf.fails.includes("sem_candles");
});
send({ id: "sellR", command: "sell_now", slotId: idR });
await waitFor("R vendido", () => ackOf("sellR")?.status === "ok" && !slotOf(R));

// ---- nenhum lado valida: degrada sem derrubar gatilho de saída
const SX = M("X");
prices.set(SX, 0.0002); execPrices.set(SX, 0.0002);
send({ id: "addSX", command: "add_opportunity", params: {
  mint: SX, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0, stopLossPct: 50 } });
await waitFor("S em posição", () => slotOf(SX)?.position.buys === 1);
const idSX = slotOf(SX).id;
await waitFor("S degradação invertido", () =>
  readEvents(idSX).some((e) => e.type === "candle_pool_invertido") &&
  slotOf(SX)?.dataDegradation?.candlesDegraded === true);
assert.equal(
  readEvents(idSX).filter((e) => e.type === "candle_pool_invertido").length, 1,
  "invertido uma vez só, não a cada poll");
send({ id: "sellSX", command: "sell_now", slotId: idSX });
await waitFor("S vendido mesmo sem candles válidos",
  () => ackOf("sellSX")?.status === "ok" && !slotOf(SX));

// ---- Comprar agora: ignora recuo e pause Muse; recusado fora do estado
const L = M("L");
prices.set(L, 1); execPrices.set(L, 1.05); // executável acima do topo: divergência recusaria a automática
send({ id: "addL", command: "add_opportunity", params: {
  mint: L, firstBuySol: 0.07, minProfitPct: 50, firstBuyDipPct: 50,
  rebuySol: 0.05, rebuyCount: 1, rebuyDipMinPct: 2, rebuyDipMaxPct: 5, stopLossPct: 50 } });
await waitFor("slot L aguardando recuo", () => slotOf(L)?.status === "aguardando_recuo_primeira_compra");
const idL = slotOf(L).id;
send({ id: "musePause3", command: "muse_pause_entries", reason: "smoke buy_now" });
await waitFor("pause3 ack", () => ackOf("musePause3")?.status === "ok");
await sleep(400);
assert.equal(slotOf(L).position.buys, 0, "sem recuo, sem compra automática");
send({ id: "buyNowL", command: "buy_now", slotId: idL });
await waitFor("buy_now comprou sem recuo e pausado",
  () => ackOf("buyNowL")?.status === "ok" && slotOf(L)?.position.buys === 1);
assert.equal(slotOf(L).rebuyAutoRemaining, 1, "buy_now não consome recompra automática");
assert.ok(readEvents(idL).some((e) => e.type === "decisao_compra" && e.kind === "primeira_compra_manual"),
  "decisao_compra primeira_compra_manual no dossiê");
assert.ok(readEvents(idL).some((e) => e.type === "comando_manual" && e.command === "buy_now"),
  "comando buy_now no dossiê");
send({ id: "buyNowL2", command: "buy_now", slotId: idL });
await waitFor("buy_now recusado já comprado", () => ackOf("buyNowL2")?.status === "erro");
send({ id: "museResume3", command: "muse_resume_entries" });
await waitFor("resume3 ack", () => ackOf("museResume3")?.status === "ok");
send({ id: "sellL", command: "sell_now", slotId: idL });
await waitFor("L vendido", () => ackOf("sellL")?.status === "ok" && !slotOf(L));

// ---- recompra manual consome automática, sem limite p/ manual
const K = M("K"), S = M("S");
prices.set(K, 1); execPrices.set(K, 1);
send({ id: "addK", command: "add_opportunity", params: {
  mint: K, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0,
  rebuySol: 0.05, rebuyCount: 2, rebuyDipMinPct: 2, rebuyDipMaxPct: 5, stopLossPct: 50 } });
await waitFor("K 1ª compra", () => slotOf(K)?.position.buys === 1);
const idK = slotOf(K).id;
assert.equal(slotOf(K).rebuyAutoRemaining, 2);
send({ id: "rebuyK1", command: "rebuy_manual", slotId: idK, rebuySol: 0.02 });
await waitFor("manual K1", () => ackOf("rebuyK1")?.status === "ok" && slotOf(K)?.position.buys === 2);
assert.equal(slotOf(K).rebuyAutoRemaining, 1, "2 automáticas -> manual -> resta 1");
send({ id: "rebuyK2", command: "rebuy_manual", slotId: idK, rebuySol: 0.02 });
await waitFor("manual K2", () => ackOf("rebuyK2")?.status === "ok" && slotOf(K)?.position.buys === 3);
assert.equal(slotOf(K).rebuyAutoRemaining, 0, "manual de novo -> 0");
send({ id: "rebuyK3", command: "rebuy_manual", slotId: idK, rebuySol: 0.02 });
await waitFor("manual K3 sem automática", () => ackOf("rebuyK3")?.status === "ok" && slotOf(K)?.position.buys === 4);
assert.equal(slotOf(K).rebuyAutoRemaining, 0, "manual sem limite mesmo com automáticas esgotadas");
const evK = readEvents(idK).filter((e) => e.type === "recompra_manual_executada");
assert.deepEqual(evK.map((e) => e.rebuyAutoRemainingAfter), [1, 0, 0],
  "evento registra restantes após cada manual");
send({ id: "sellK", command: "sell_now", slotId: idK });
await waitFor("K vendido", () => ackOf("sellK")?.status === "ok" && !slotOf(K));

// automática após manual mede recuo desde o fill MANUAL
prices.set(S, 1); execPrices.set(S, 1);
send({ id: "addS", command: "add_opportunity", params: {
  mint: S, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0,
  rebuySol: 0.05, rebuyCount: 2, rebuyDipMinPct: 2, rebuyDipMaxPct: 5, stopLossPct: 50 } });
await waitFor("S 1ª compra", () => slotOf(S)?.position.buys === 1);
const idS = slotOf(S).id;
prices.set(S, 0.9); execPrices.set(S, 0.9); // -10%: fora do range, automática não dispara
await sleep(600);
assert.equal(slotOf(S).position.buys, 1, "fora do range não recompra");
send({ id: "rebuySmanual", command: "rebuy_manual", slotId: idS, rebuySol: 0.02 });
await waitFor("manual S a 0,90", () => ackOf("rebuySmanual")?.status === "ok" && slotOf(S)?.position.buys === 2);
assert.equal(slotOf(S).rebuyAutoRemaining, 1);
assert.ok(Math.abs(slotOf(S).lastBuyPriceUsd - 0.9) < 0.01, "referência = fill manual");
prices.set(S, 0.9 * 0.97); execPrices.set(S, 0.9 * 0.97); // -3% do fill manual (não da 1ª compra)
await waitFor("automática desde fill manual", () => slotOf(S)?.position.buys === 3, 20000);
assert.equal(slotOf(S).rebuyAutoRemaining, 0);
send({ id: "sellS", command: "sell_now", slotId: idS });
await waitFor("S vendido", () => ackOf("sellS")?.status === "ok" && !slotOf(S));

// diagnóstico do state separado por modo (tudo paper aqui)
{
  const bm = readState().summary.byMode;
  assert.ok(bm.paper.closed >= 5, `paper fechadas ${bm.paper.closed}`);
  assert.equal(bm.live.closed, 0, "live zerado: simulação não vaza p/ live");
  assert.equal(bm["live-dry"].closed, 0);
  assert.ok(readState().transactions.every((t) => t.mode === "paper"),
    "transações marcadas com o modo");
}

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

// ---- limpar histórico rodando: arquiva fechados, preserva slot aberto
{
  const T = M("T");
  prices.set(T, 1); execPrices.set(T, 1);
  // stop-request anterior já consumido? runtime novo limpa no boot se existir
  runtime = runManual({ dataDir, mode: "paper", deps, pollMs: 50, candleMs: 600_000, retrySleepMs: 10, watchWallet: M("W") });
  await waitFor("boot p/ limpar", () => readState().running);
  send({ id: "addT", command: "add_opportunity", params: {
    mint: T, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0, stopLossPct: 50 } });
  await waitFor("T em posição", () => slotOf(T)?.position.buys === 1);
  const idT = slotOf(T).id;
  assert.ok(readState().summary.byMode.paper.closed > 0, "histórico presente antes de limpar");
  // fechado sem forward pendente (os reais do smoke têm forward 60m aberto)
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(dataDir, "dos-fake-fechado"), { recursive: true });
  writeFileSync(join(dataDir, "dos-fake-fechado", "dossier.json"),
    JSON.stringify({ id: "dos-fake-fechado", status: "fechado" }));
  send({ id: "clear1", command: "clear_history" });
  await waitFor("clear ack", () => ackOf("clear1")?.status === "ok");
  assert.ok(slotOf(T), "slot aberto preservado após limpar");
  assert.equal(slotOf(T).position.buys, 1, "posição viva intacta");
  assert.ok(existsSync(join(dataDir, idT, "dossier.json")), "dossiê aberto preservado");
  assert.ok(!existsSync(join(dataDir, "dos-fake-fechado")), "dossiê fechado saiu da raiz");
  assert.ok(existsSync(join(dataDir, idA, "dossier.json")),
    "fechado com forward pendente preservado");
  const arquivo = join(dataDir, "arquivo");
  const stamps = readdirSync(arquivo);
  assert.ok(stamps.some((st) => existsSync(join(arquivo, st, "dos-fake-fechado", "dossier.json"))),
    "dossiê fechado arquivado, não deletado");
  assert.ok(stamps.some((st) => existsSync(join(arquivo, st, "transactions.json"))),
    "transações arquivadas");
  assert.equal(readState().transactions.length, 0, "transações zeradas");
  assert.equal(readState().summary.byMode.paper.closed, 0, "diagnóstico zerado");
  assert.equal(readState().summary.byMode.live.realizedPnlSol, 0);
  send({ id: "sellT", command: "sell_now", slotId: idT });
  await waitFor("T vendido após limpar", () => ackOf("sellT")?.status === "ok" && !slotOf(T));
  writeFileSync(join(dataDir, "stop-request.json"), "{}");
  await runtime;
}

// ---- LIVE simulado: posição pelo delta real da ATA (caso FROGBOY
// 2026-12-20: quote 5.701.826.572, recebido +1,008%, sobra na carteira)
{
  const liveDir = mkdtempSync(join(tmpdir(), "manual-smoke-live-"));
  const N = M("N"), O = M("R"), P = M("P"), Q = M("Q"); // R: "O" não é base58
  for (const m of [N, O, P, Q]) { prices.set(m, 1); execPrices.set(m, 1); walletRaw.set(m, 0n); }
  const actualFactor = new Map([[N, 1.01008], [O, 0.99], [P, 1.02], [Q, 1]]);
  const balanceFailures = new Map(); // mint -> leituras que falham
  const sellLeaveResidual = new Map([[Q, 100_000n]]); // 1ª venda deixa resíduo
  let liveSeq = 0;
  const liveQueue = { seq: 0, commands: [] };
  const sendLive = (cmd) => {
    const full = { ...cmd, seq: ++liveSeq, issuedAtMs: Date.now() };
    liveQueue.seq = liveSeq; liveQueue.commands.push(full);
    writeFileSync(join(liveDir, "commands.json"), JSON.stringify(liveQueue));
  };
  const readLiveState = () => JSON.parse(readFileSync(join(liveDir, "state.json"), "utf8"));
  const liveSlot = (mint) => readLiveState().slots.find((s) => s.mint === mint);
  const liveEvents = (id) => readFileSync(join(liveDir, id, "events.jsonl"), "utf8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const liveDossier = (id) => JSON.parse(readFileSync(join(liveDir, id, "dossier.json"), "utf8"));
  async function waitLive(label, fn, ms = 10000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { const v = fn(); if (v) return v; } catch {}
      await sleep(60);
    }
    throw new Error("timeout live: " + label + " state=" + JSON.stringify(readLiveState()).slice(0, 1200));
  }
  const depsLive = {
    ...deps,
    walletBalanceRaw: async (_owner, mint) => {
      const fails = balanceFailures.get(mint) ?? 0;
      if (fails > 0) { balanceFailures.set(mint, fails - 1); throw new Error("RPC down (fake)"); }
      return walletRaw.get(mint) ?? 0n;
    },
    executeSwap: async (o) => {
      if (o.side === "buy") {
        const q = await deps.quoteBuy(o.mint, o.sol);
        const before = walletRaw.get(o.mint) ?? 0n;
        const actual = BigInt(Math.floor(Number(q.outAmount) * (actualFactor.get(o.mint) ?? 1)));
        walletRaw.set(o.mint, before + actual);
        if (o.mint === P) balanceFailures.set(P, 3); // leitura pós-fill falha 3x
        // Executor devolve o QUOTE sem confirmação: runtime resolve pelo saldo.
        return { ok: true, dryRun: false, tokensRaw: q.outAmount,
          quoteOutAmount: q.outAmount, fillConfirmedOnchain: false,
          balBeforeRaw: before.toString(), signature: "sigBuy" + o.mint[0],
          costSol: o.sol + 0.00002 + o.rentEstSol, routeLabel: "FakeAMM",
          priceImpactPct: 0.1, ataExistedBefore: false };
      }
      const q = await deps.quoteSell(o.mint, o.tokensRaw);
      const leave = sellLeaveResidual.get(o.mint) ?? 0n;
      sellLeaveResidual.delete(o.mint);
      walletRaw.set(o.mint, (walletRaw.get(o.mint) ?? 0n) - o.tokensRaw + leave);
      return { ok: true, dryRun: false, tokensRaw: o.tokensRaw.toString(),
        signature: "sigSell" + o.mint[0] + Math.random(),
        costSol: Number(q.otherAmountThreshold) / 1e9 - 0.00002,
        routeLabel: "FakeAMM", priceImpactPct: 0.1 };
    },
    closeAta: async (mint) => (walletRaw.get(mint) ?? 0n) === 0n
      ? { ok: true, skipped: false, rentRecoveredSol: 0.000767, signature: "sigClose", detail: "fechada" }
      : { ok: true, skipped: true, rentRecoveredSol: 0, detail: "saldo residual" },
  };
  const liveRuntime = runManual({ dataDir: liveDir, mode: "live", deps: depsLive,
    pollMs: 50, candleMs: 600_000, retrySleepMs: 10, watchWallet: M("W") });
  await waitLive("boot live", () => readLiveState().running);
  const addLive = (id, mint) => sendLive({ id, command: "add_opportunity", params: {
    mint, firstBuySol: 0.05, minProfitPct: 50, firstBuyDipPct: 0, stopLossPct: 50 } });

  // N: recebido > quote -> posição = actual, venda vende tudo, ATA fecha
  addLive("addN", N);
  await waitLive("N em posição", () => liveSlot(N)?.position.buys === 1);
  const idN = liveSlot(N).id;
  const quoteN = BigInt(Math.floor(0.05 * SOL_PX * 10 ** DEC));
  const actualN = BigInt(Math.floor(Number(quoteN) * 1.01008));
  assert.equal(liveSlot(N).position.tokensRaw, actualN.toString(),
    "posição = recebido real, não quote");
  const fillN = liveEvents(idN).find((e) => e.type === "fill_compra");
  assert.equal(fillN.actualReceivedRaw, actualN.toString(), "actualReceivedRaw no dossiê");
  assert.equal(fillN.quoteOutAmount, quoteN.toString(), "quoteOutAmount no dossiê");
  assert.ok(fillN.slippageVsQuotePct > 1 && fillN.slippageVsQuotePct < 1.02,
    "diferença vs quote ~+1,008% registrada");
  assert.equal(fillN.fillConfirmedOnchain, true);
  sendLive({ id: "sellN", command: "sell_now", slotId: idN });
  await waitLive("N vendido", () => !liveSlot(N));
  assert.equal(walletRaw.get(N), 0n, "sem sobra na carteira");
  assert.equal(liveDossier(idN).result.residualRaw, "0");
  assert.ok(liveEvents(idN).find((e) => e.type === "fill_venda").ata.ok &&
    !liveEvents(idN).find((e) => e.type === "fill_venda").ata.skipped,
    "close ATA confirmado, rent recuperado");

  // O: recebido < quote -> posição menor, sem vender o que não tem
  addLive("addO", O);
  await waitLive("O em posição", () => liveSlot(O)?.position.buys === 1);
  const idO = liveSlot(O).id;
  const actualO = BigInt(Math.floor(Number(quoteN) * 0.99));
  assert.equal(liveSlot(O).position.tokensRaw, actualO.toString(),
    "actual < quote: posição = actual");
  sendLive({ id: "sellO", command: "sell_now", slotId: idO });
  await waitLive("O vendido", () => !liveSlot(O));
  assert.equal(walletRaw.get(O), 0n, "O sem sobra nem venda fantasma");

  // P: leitura pós-fill falha -> não confirmado -> reconcilia pelo saldo
  addLive("addP", P);
  await waitLive("P em posição", () => liveSlot(P)?.position.buys === 1);
  const idP = liveSlot(P).id;
  const actualP = BigInt(Math.floor(Number(quoteN) * 1.02));
  await waitLive("P reconciliado", () =>
    liveSlot(P)?.position.tokensRaw === actualP.toString() &&
    liveSlot(P)?.positionUnconfirmedOnchain === false);
  assert.ok(liveEvents(idP).some((e) => e.type === "posicao_nao_confirmada_onchain"),
    "não confirmado registrado");
  assert.ok(liveEvents(idP).some((e) => e.type === "ajuste_fill_reconciliado"),
    "ajuste de fill reconciliado");
  assert.ok(!liveEvents(idP).some((e) => e.type === "external_buy"),
    "diferença do fill não vira external_buy fantasma");
  sendLive({ id: "sellP", command: "sell_now", slotId: idP });
  await waitLive("P vendido", () => !liveSlot(P));
  assert.equal(walletRaw.get(P), 0n, "P sem sobra após reconciliar");

  // Q: venda deixa resíduo -> varredura vende e só então fecha ATA
  addLive("addQ", Q);
  await waitLive("Q em posição", () => liveSlot(Q)?.position.buys === 1);
  const idQ = liveSlot(Q).id;
  sendLive({ id: "sellQ", command: "sell_now", slotId: idQ });
  await waitLive("Q vendido", () => !liveSlot(Q));
  assert.equal(walletRaw.get(Q), 0n, "resíduo varrido, carteira zerada");
  assert.ok(liveEvents(idQ).some((e) => e.type === "residuo_pos_venda_detectado"),
    "resíduo detectado registrado");
  assert.ok(liveEvents(idQ).some((e) => e.type === "varredura_residuo"),
    "varredura registrada");
  assert.equal(liveDossier(idQ).result.sweptRaw, "100000");
  assert.ok(liveDossier(idQ).result.sweepNetSol > 0, "líquido da varredura no resultado");
  assert.ok(!liveEvents(idQ).find((e) => e.type === "fill_venda").ata.skipped,
    "ATA fechou após varredura");

  writeFileSync(join(liveDir, "stop-request.json"), "{}");
  await liveRuntime;
}

// ---- LIVE simulado: lucro mínimo garantido no fill (caso InkLaunch
// 2026-12-20: decisão +7,05%, quote degradou e fill veio abaixo do custo)
{
  const floorDir = mkdtempSync(join(tmpdir(), "manual-smoke-floor-"));
  const L = M("L"), V = M("V"), S = M("S");
  for (const m of [L, V, S]) { prices.set(m, 1); execPrices.set(m, 1); walletRaw.set(m, 0n); }
  let floorSeq = 0;
  const floorQueue = { seq: 0, commands: [] };
  const sendFloor = (cmd) => {
    const full = { ...cmd, seq: ++floorSeq, issuedAtMs: Date.now() };
    floorQueue.seq = floorSeq; floorQueue.commands.push(full);
    writeFileSync(join(floorDir, "commands.json"), JSON.stringify(floorQueue));
  };
  const readFloorState = () => JSON.parse(readFileSync(join(floorDir, "state.json"), "utf8"));
  const floorSlot = (mint) => readFloorState().slots.find((s) => s.mint === mint);
  const floorEvents = (id) => readFileSync(join(floorDir, id, "events.jsonl"), "utf8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const floorDossier = (id) => JSON.parse(readFileSync(join(floorDir, id, "dossier.json"), "utf8"));
  async function waitFloor(label, fn, ms = 15000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { const v = fn(); if (v) return v; } catch {}
      await sleep(60);
    }
    throw new Error("timeout floor: " + label + " state=" + JSON.stringify(readFloorState()).slice(0, 1200));
  }
  const sellCalls = []; // {mint, minOutLamports}
  let degradeL = true;  // 1ª venda de L: quote fresco abaixo do piso
  let revertV = true;   // 1ª venda de V: tx reverte por slippage
  const depsFloor = {
    ...deps,
    executeSwap: async (o) => {
      if (o.side === "buy") {
        const q = await deps.quoteBuy(o.mint, o.sol);
        walletRaw.set(o.mint, (walletRaw.get(o.mint) ?? 0n) + BigInt(q.outAmount));
        return { ok: true, dryRun: false, tokensRaw: q.outAmount,
          quoteOutAmount: q.outAmount, actualReceivedRaw: q.outAmount,
          fillConfirmedOnchain: true, signature: "sigBuy" + o.mint[0],
          costSol: o.sol + 0.00002 + o.rentEstSol, routeLabel: "FakeAMM",
          priceImpactPct: 0.1, ataExistedBefore: false };
      }
      sellCalls.push({ mint: o.mint, minOutLamports: o.minOutLamports ?? null });
      const q = await deps.quoteSell(o.mint, o.tokensRaw);
      if (o.mint === L && degradeL) {
        degradeL = false;
        // Quote fresco pré-envio degradou p/ abaixo do custo (InkLaunch).
        return { ok: false, dryRun: false, belowFloor: true, abortedGate: true,
          error: "gate piso lucro: quote fresco abaixo do piso — não envia, mantém posição",
          quoteOutAmount: "51748703", quoteThreshold: "51748703", quoteSlippageBps: 281,
          attemptLog: [{ attempt: 1, outcome: "abaixo_do_piso_sem_envio",
            quoteOutAmount: "51748703", quoteThreshold: "51748703",
            slippageBps: 281, minOutLamports: o.minOutLamports }] };
      }
      if (o.mint === V && revertV) {
        revertV = false;
        return { ok: false, dryRun: false, signature: "sigRevertV",
          error: "custom program error: 0x1771 slippage",
          quoteOutAmount: q.outAmount, quoteThreshold: o.minOutLamports,
          quoteSlippageBps: 120,
          attemptLog: [{ attempt: 1, outcome: "revertida", signature: "sigRevertV",
            quoteOutAmount: q.outAmount, quoteThreshold: o.minOutLamports,
            slippageBps: 120, minOutLamports: o.minOutLamports, feeLamports: 17566,
            error: "custom program error: 0x1771 slippage" }] };
      }
      walletRaw.set(o.mint, (walletRaw.get(o.mint) ?? 0n) - o.tokensRaw);
      return { ok: true, dryRun: false, tokensRaw: o.tokensRaw.toString(),
        signature: "sigSell" + o.mint[0] + Math.random(),
        costSol: Number(q.otherAmountThreshold) / 1e9 - 0.00002,
        routeLabel: "FakeAMM", priceImpactPct: 0.1,
        quoteOutAmount: q.outAmount, quoteThreshold: q.otherAmountThreshold,
        quoteSlippageBps: 120,
        attemptLog: [{ attempt: 1, outcome: "enviada", quoteOutAmount: q.outAmount,
          quoteThreshold: q.otherAmountThreshold, slippageBps: 120,
          minOutLamports: o.minOutLamports }] };
    },
    closeAta: async (mint) => (walletRaw.get(mint) ?? 0n) === 0n
      ? { ok: true, skipped: false, rentRecoveredSol: 0.000767, signature: "sigClose", detail: "fechada" }
      : { ok: true, skipped: true, rentRecoveredSol: 0, detail: "saldo residual" },
  };
  const floorRuntime = runManual({ dataDir: floorDir, mode: "live", deps: depsFloor,
    pollMs: 50, candleMs: 600_000, retrySleepMs: 10, watchWallet: M("W") });
  await waitFloor("boot floor", () => readFloorState().running);

  // L: decisão de lucro, quote fresco degrada abaixo do piso -> não vende
  sendFloor({ id: "addL", command: "add_opportunity", params: {
    mint: L, firstBuySol: 0.05, minProfitPct: 5, firstBuyDipPct: 0, stopLossPct: 20 } });
  await waitFloor("L em posição", () => floorSlot(L)?.position.buys === 1);
  const idL = floorSlot(L).id;
  prices.set(L, 1.1); execPrices.set(L, 1.1); // +10%: decisão lucro mínimo
  await waitFloor("L aguardando piso", () => floorSlot(L)?.sellWaitingFloor);
  assert.ok(floorSlot(L), "posição mantida abaixo do piso");
  assert.equal(floorSlot(L).position.sells, 0, "nada vendido abaixo do piso");
  assert.ok(sellCalls.find((c) => c.mint === L)?.minOutLamports,
    "executor recebeu o piso minOut");
  const abaixo = floorEvents(idL).find((e) => e.type === "venda_lucro_abaixo_do_piso");
  assert.ok(abaixo, "evento venda_lucro_abaixo_do_piso no dossiê");
  assert.ok(abaixo.profitFloor.targetNetSol > 0.05, "piso registrado na decisão/evento");
  assert.equal(abaixo.quoteFrescoPreEnvio.threshold, "51748703",
    "quote fresco pré-envio registrado");
  assert.ok(floorEvents(idL).find((e) => e.type === "decisao_venda")?.profitFloor,
    "decisão registra o piso calculado");
  // quote volta a pagar o alvo: vende com fill >= piso
  await waitFloor("L vendido >= piso", () => !floorSlot(L));
  const dosL = floorDossier(idL);
  assert.equal(dosL.result.exitReason, "lucro_minimo");
  assert.ok(dosL.result.finalPnlPct >= 5,
    `fill respeitou lucro mínimo 5% (${dosL.result.finalPnlPct}%)`);
  const fillL = floorEvents(idL).find((e) => e.type === "fill_venda");
  assert.ok(fillL.netVsFloorSol >= 0, "líquido do fill >= piso");
  assert.equal(fillL.quoteThreshold, fillL.attemptLog[0].quoteThreshold,
    "fill registra o quote realmente enviado");
  assert.ok(fillL.quoteDecisao, "quote da decisão registrado à parte");

  // V: tx reverte por slippage -> requota e vende na tentativa seguinte
  sendFloor({ id: "addV", command: "add_opportunity", params: {
    mint: V, firstBuySol: 0.05, minProfitPct: 5, firstBuyDipPct: 0, stopLossPct: 20 } });
  await waitFloor("V em posição", () => floorSlot(V)?.position.buys === 1);
  const idV = floorSlot(V).id;
  prices.set(V, 1.1); execPrices.set(V, 1.1);
  await waitFloor("V vendido após reversão", () => !floorSlot(V));
  assert.ok(floorDossier(idV).result.finalPnlPct >= 5, "V fill >= lucro mínimo");
  const falhaV = floorEvents(idV).find((e) => e.type === "venda_falhou");
  assert.ok(falhaV?.attemptLog?.some((a) => a.outcome === "revertida" && a.feeLamports === 17566),
    "reversão com custo de fee registrada");

  // S: stop-loss NÃO tem piso — vende abaixo sem minOut
  sendFloor({ id: "addS", command: "add_opportunity", params: {
    mint: S, firstBuySol: 0.05, minProfitPct: 5, firstBuyDipPct: 0, stopLossPct: 20 } });
  await waitFloor("S em posição", () => floorSlot(S)?.position.buys === 1);
  const idS = floorSlot(S).id;
  prices.set(S, 0.7); execPrices.set(S, 0.7);
  await waitFloor("S vendido no SL", () => !floorSlot(S));
  assert.equal(floorDossier(idS).result.exitReason, "stop_loss");
  assert.equal(sellCalls.find((c) => c.mint === S)?.minOutLamports, null,
    "SL sem piso: sair é prioridade");

  // Y: Vender agora (botão dele) NÃO tem piso, mesmo abaixo do alvo
  const Y = M("Y");
  prices.set(Y, 1); execPrices.set(Y, 1); walletRaw.set(Y, 0n);
  sendFloor({ id: "addY", command: "add_opportunity", params: {
    mint: Y, firstBuySol: 0.05, minProfitPct: 5, firstBuyDipPct: 0, stopLossPct: 20 } });
  await waitFloor("Y em posição", () => floorSlot(Y)?.position.buys === 1);
  const idY = floorSlot(Y).id;
  sendFloor({ id: "sellY", command: "sell_now", slotId: idY });
  await waitFloor("Y vendido manual", () => !floorSlot(Y));
  assert.equal(floorDossier(idY).result.exitReason, "venda_manual");
  assert.equal(sellCalls.find((c) => c.mint === Y)?.minOutLamports, null,
    "Vender agora sem piso: ordem dele executa");

  writeFileSync(join(floorDir, "stop-request.json"), "{}");
  await floorRuntime;
}

console.log("smoke:manual OK", { dossiers: dossierDirs().length, datasetRows: rows.length, dataDir });

// Seleção de pool anti-wash quote exótico (EIM1/OPENAI live 2026-12-20).
{
  const mk = (over) => ({
    pool: "p", dexId: "raydium", source: "gecko", baseMint: "mintEim",
    quoteMint: null, symbol: "EIM1", quoteSymbol: "SOL", mintSide: "base",
    priceUsd: 0.000103, liquidityUsd: 2_250, reserveBase: null, reserveQuote: null,
    flow: { volumeM5Usd: 3_028, volumeH1Usd: 3_062, buysM5: 13, sellsM5: 53,
      buysH1: 20, sellsH1: 53, priceChangeM5Pct: -23, priceChangeH1Pct: -7,
      liquidityUsd: 2_250 },
    poolCreatedAtMs: null, ...over,
  });
  const ranked = rankPoolCandidates([
    mk({ pool: "poolOpenaiWash", quoteMint: "mintOpenaiFake", quoteSymbol: "OPENAI",
      priceUsd: 0.00011, liquidityUsd: 28_446,
      flow: { volumeM5Usd: 27_045, volumeH1Usd: 60_000, buysM5: 300, sellsM5: 280,
        buysH1: 900, sellsH1: 850, priceChangeM5Pct: -5, priceChangeH1Pct: 10,
        liquidityUsd: 28_446 } }),
    mk({ pool: "poolSolReal",
      quoteMint: "So11111111111111111111111111111111111111112" }),
  ]);
  assert.equal(ranked[0].pool, "poolSolReal", "wash OPENAI não vence SOL real");
  const wash = ranked.find((c) => c.pool === "poolOpenaiWash");
  assert.equal(wash.scoreBreakdown.quoteTrust, "exotic");
  assert.ok(wash.scoreBreakdown.effectiveLiquidityUsd <= 2_845, "liq efetiva descontada 90%");
  assert.ok(wash.scoreBreakdown.penalties.some((p) => p.reason.includes("quote_exotico")));
  assert.ok(wash.scoreBreakdown.alerts.some((a) => a.includes("quote_exotico")));
  // Só pool exótico disponível: escolhido (1º) com alerta, sem bloqueio.
  const onlyExotic = rankPoolCandidates([
    mk({ pool: "poolOpenaiWash", quoteMint: "mintOpenaiFake", quoteSymbol: "OPENAI",
      priceUsd: 0.00011, liquidityUsd: 479,
      flow: { volumeM5Usd: 449, volumeH1Usd: 449, buysM5: 97, sellsM5: 95,
        buysH1: 97, sellsH1: 95, priceChangeM5Pct: 49, priceChangeH1Pct: 49,
        liquidityUsd: 479 } }),
  ]);
  assert.equal(onlyExotic[0].pool, "poolOpenaiWash", "só exótico: elegível");
  assert.ok(onlyExotic[0].scoreBreakdown.alerts.some((a) => a.includes("quote_exotico")));
  assert.ok(onlyExotic[0].scoreBreakdown.alerts.some((a) => a.includes("liquidez_abaixo_piso")),
    "liq US$479 abaixo do piso de sanidade alerta");
  // Preço de fachada desviando da mediana major: penalizado e alertado.
  const deviant = rankPoolCandidates([
    mk({ pool: "poolSolReal", quoteMint: "So11111111111111111111111111111111111111112" }),
    mk({ pool: "poolPrecoFalso", quoteMint: "mintExotic", quoteSymbol: "EXOTIC",
      priceUsd: 0.0005, liquidityUsd: 50_000,
      flow: { volumeM5Usd: 40_000, volumeH1Usd: 90_000, buysM5: 400, sellsM5: 380,
        buysH1: 1200, sellsH1: 1100, priceChangeM5Pct: 5, priceChangeH1Pct: 20,
        liquidityUsd: 50_000 } }),
  ]);
  const fake = deviant.find((c) => c.pool === "poolPrecoFalso");
  assert.ok(fake.scoreBreakdown.priceDeviationPct > 25, "desvio vs mediana registrado");
  assert.ok(fake.scoreBreakdown.penalties.some((p) => p.reason.includes("preco_desvia")));
  assert.equal(deviant[0].pool, "poolSolReal", "preço falso não vence pool real");
  console.log("selecao pool anti-wash manual regressao ok");
}
