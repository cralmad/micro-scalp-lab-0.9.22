/**
 * Exporta os dossiês manuais (data-manual/<id>/) p/ aprendizado de IA:
 *   data-manual/export/dataset.jsonl  1 linha por oportunidade
 *   data-manual/export/dataset.csv    idem, colunas planas
 *   data-manual/export/resumos/<id>.md resumo legível por dossiê
 * Features = cenário na decisão (abertura/1ª compra); labels = resultado,
 * MFE/MAE, drawdown, forward pós-saída. Schema: docs/MANUAL-TRADE.md.
 * Uso: npm run manual:export [-- <data-manual-dir>]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.argv[2] || process.env.MANUAL_DATA_DIR || join(ROOT, "data-manual");
const exportDir = join(dataDir, "export");
const summariesDir = join(exportDir, "resumos");
mkdirSync(summariesDir, { recursive: true });

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

const dossiers = [];
if (existsSync(dataDir)) {
  for (const name of readdirSync(dataDir)) {
    const path = join(dataDir, name, "dossier.json");
    if (!existsSync(path)) continue;
    try { dossiers.push({ dir: join(dataDir, name), summary: JSON.parse(readFileSync(path, "utf8")) }); }
    catch { /* ignora corrompido */ }
  }
}
dossiers.sort((a, b) => String(a.summary.createdAt).localeCompare(String(b.summary.createdAt)));

const rows = [];
for (const { dir, summary: d } of dossiers) {
  const events = readJsonl(join(dir, "events.jsonl"));
  const snapshots = readJsonl(join(dir, "snapshots.jsonl"));
  const opening = snapshots.find((s) => s.kind === "abertura") ?? snapshots[0] ?? {};
  const firstFill = events.find((e) => e.type === "fill_compra");
  const snapAtFirstFill = firstFill
    ? [...snapshots].reverse().find((s) => s.tsMs <= firstFill.tsMs) ?? opening
    : opening;
  const cf = d.discoveryCounterfactual ?? {};
  const metrics = cf.metrics ?? snapAtFirstFill.features ?? {};
  const risk = d.risk ?? {};
  const result = d.result ?? {};
  const fwd = d.forward ?? {};
  const polls = snapshots.filter((s) => s.kind === "poll");
  const row = {
    schemaVersion: d.schemaVersion, id: d.id, mint: d.mint, symbol: d.symbol,
    mode: d.mode, status: d.status, createdAt: d.createdAt, closedAt: d.closedAt,
    // parâmetros escolhidos pelo Adriano
    firstBuySol: d.params?.firstBuySol ?? null,
    minProfitPct: d.params?.minProfitPct ?? null,
    firstBuyDipPct: d.params?.firstBuyDipPct ?? null,
    rebuySol: d.params?.rebuySol ?? null,
    rebuyCount: d.params?.rebuyCount ?? null,
    rebuyDipMinPct: d.params?.rebuyDipMinPct ?? null,
    rebuyDipMaxPct: d.params?.rebuyDipMaxPct ?? null,
    stopLossPct: d.params?.stopLossPct ?? null,
    sellOnly: d.params?.sellOnly ?? null,
    // pool / token
    pool: d.pool?.pool ?? null, dexId: d.pool?.dexId ?? null,
    quoteSymbol: d.pool?.quoteSymbol ?? null,
    poolCandidates: Array.isArray(d.poolCandidates) ? d.poolCandidates.length : null,
    liquidityUsdAtOpen: opening.liquidityUsd ?? d.pool?.liquidityUsd ?? null,
    priceUsdAtOpen: opening.priceUsd ?? null,
    volumeM5UsdAtOpen: opening.flow?.volumeM5Usd ?? null,
    buysM5AtOpen: opening.flow?.buysM5 ?? null,
    sellsM5AtOpen: opening.flow?.sellsM5 ?? null,
    priceChangeM5PctAtOpen: opening.flow?.priceChangeM5Pct ?? null,
    // features na decisão
    trend1Pct: metrics.trend1Pct ?? null, trend5Pct: metrics.trend5Pct ?? null,
    trend15Pct: metrics.trend15Pct ?? null, amplitudePct: metrics.amplitudePct ?? null,
    amplitude3Pct: metrics.amplitude3Pct ?? null, efficiency3: metrics.efficiency3 ?? null,
    posInRange: metrics.posInRange ?? null, microDip3Pct: metrics.microDip3Pct ?? null,
    vol10Usd: metrics.vol10Usd ?? null, buyPressureM5: metrics.buyPressureM5 ?? null,
    volAccel1m: metrics.volAccel1m ?? null, volAccel3m: metrics.volAccel3m ?? null,
    // contrafactual do Discovery automático
    autoProfile: cf.profile ?? null, autoVerdictPass: cf.verdictPass ?? null,
    autoScore: cf.score ?? null, autoFails: (cf.fails ?? []).join("|") || null,
    autoTrapVeto: cf.trapVeto ?? null, wouldEnterAuto: cf.wouldEnterAuto ?? null,
    cheapScore: cf.cheapScore ?? null,
    // risco/audit
    organicScore: risk.organicScore ?? null, isSus: risk.isSus ?? null,
    topHoldersPct: risk.topHoldersPct ?? null, devBalancePct: risk.devBalancePct ?? null,
    mintAuthorityActive: risk.mintAuthorityActive ?? null,
    freezeAuthorityActive: risk.freezeAuthorityActive ?? null,
    riskTier: risk.tier ?? null, riskFactors: (risk.factors ?? []).join("|") || null,
    // execução
    buys: result.buys ?? d.position?.buys ?? null,
    sells: result.sells ?? d.position?.sells ?? null,
    externalBuys: result.externalBuys ?? null, externalSells: result.externalSells ?? null,
    basisUnknown: result.basisUnknown ?? d.position?.basisUnknown ?? null,
    snapshots: polls.length, events: events.length,
    // labels
    exitReason: result.exitReason ?? null,
    resultSol: result.resultSol ?? null, finalPnlPct: result.finalPnlPct ?? null,
    totalBuyCostSol: result.totalBuyCostSol ?? null,
    totalSellNetSol: result.totalSellNetSol ?? null,
    mfePct: result.mfePct ?? null, maePct: result.maePct ?? null,
    maxDrawdownPct: result.maxDrawdownPct ?? null,
    exposedMs: result.exposedMs ?? null,
    audited: result.audited ?? null,
    forward1mReturnPct: fwd.forward1mReturnPct ?? null,
    forward5mReturnPct: fwd.forward5mReturnPct ?? null,
    forward15mReturnPct: fwd.forward15mReturnPct ?? null,
    forward60mReturnPct: fwd.forward60mReturnPct ?? null,
    forwardComplete: fwd.complete ?? null,
  };
  rows.push(row);

  const md = [
    `# Dossiê ${d.id}`,
    ``,
    `- Token: **${d.symbol ?? "?"}** \`${d.mint}\``,
    `- Modo: ${d.mode} · Status: ${d.status} · Criado: ${d.createdAt}${d.closedAt ? ` · Fechado: ${d.closedAt}` : ""}`,
    `- Pool: \`${row.pool ?? "?"}\` (${row.dexId ?? "?"}/${row.quoteSymbol ?? "?"}) entre ${row.poolCandidates ?? "?"} candidato(s)`,
    `- Parâmetros: 1ª compra ${row.firstBuySol ?? "—"} SOL · lucro mín ${row.minProfitPct}% · recuo 1ª ${row.firstBuyDipPct}% · recompra ${row.rebuySol ?? "—"} SOL ×${row.rebuyCount ?? "—"} range ${row.rebuyDipMinPct ?? "—"}–${row.rebuyDipMaxPct ?? "—"}% · SL ${row.stopLossPct}% · apenas vender: ${row.sellOnly ? "sim" : "não"}`,
    `- Contrafactual automático: perfil ${row.autoProfile ?? "nenhum"} · entraria: ${row.wouldEnterAuto ? "sim" : "não"} · veto: ${row.autoTrapVeto ?? "—"} · fails: ${row.autoFails ?? "—"}`,
    `- Risco: organic ${row.organicScore ?? "?"} · top holders ${row.topHoldersPct ?? "?"}% · dev ${row.devBalancePct ?? "?"}% · isSus ${row.isSus ? "sim" : "não"} · tier ${row.riskTier ?? "?"}`,
    result.exitReason
      ? `- Resultado: **${result.resultSol?.toFixed?.(6) ?? result.resultSol} SOL** (${result.finalPnlPct?.toFixed?.(2) ?? result.finalPnlPct}%) · saída: ${result.exitReason} · MFE ${result.mfePct?.toFixed?.(2) ?? "—"}% · MAE ${result.maePct?.toFixed?.(2) ?? "—"}% · exposição ${result.exposedMs != null ? Math.round(result.exposedMs / 1000) + "s" : "—"} · auditoria: ${result.audited}`
      : `- Resultado: em aberto`,
    `- Forward pós-saída: 1m ${row.forward1mReturnPct ?? "—"}% · 5m ${row.forward5mReturnPct ?? "—"}% · 15m ${row.forward15mReturnPct ?? "—"}% · 60m ${row.forward60mReturnPct ?? "—"}% (completo: ${row.forwardComplete ? "sim" : "não"})`,
    `- Arquivos: dossier.json · events.jsonl (${events.length}) · snapshots.jsonl (${snapshots.length})`,
    ``,
    `## Eventos`,
    ...events.map((e) => `- ${e.ts} \`${e.type}\`${e.reason ? ` (${e.reason})` : ""}${e.kind ? ` [${e.kind}]` : ""}`),
    ``,
  ].join("\n");
  writeFileSync(join(summariesDir, `${d.id}.md`), md);
}

writeFileSync(join(exportDir, "dataset.jsonl"),
  rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
const cols = rows.length ? Object.keys(rows[0]) : [];
const csvCell = (v) => {
  if (v == null) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
writeFileSync(join(exportDir, "dataset.csv"),
  [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n");

console.log(`[manual:export] ${rows.length} dossiê(s) → ${join(exportDir, "dataset.jsonl")}, dataset.csv, resumos/`);
