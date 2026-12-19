// Validação on-chain do journal do scanner shadow (Discovery 50/50):
// - todo mint/pool que entrou na watchlist existe on-chain;
// - mint é conta de token (supply/decimals via getTokenSupply);
// - swap do gate (would_enter/gate_reject) é tx real: assinatura
//   confirmada sem erro, blockTime bate com o journal e a tx toca
//   mint ou pool.
// Uso: node scripts/scanner-validate-onchain.mjs <journal.jsonl>
// RPC: SOLANA_RPC_URL ou HELIUS_RPC_URL, default mainnet público.
import fs from "node:fs";

const journalPath = process.argv[2];
if (!journalPath) {
  console.error("uso: node scripts/scanner-validate-onchain.mjs <journal.jsonl>");
  process.exit(2);
}
const RPC =
  process.env.SOLANA_RPC_URL ||
  process.env.HELIUS_RPC_URL ||
  "https://api.mainnet-beta.solana.com";

let rpcId = 0;
async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status} em ${method}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC ${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const events = fs
  .readFileSync(journalPath, "utf8")
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));

const watchIns = events.filter((e) => e.event === "watch_in");
const signals = events.filter((e) => e.event === "would_enter");
const gateRejects = events.filter((e) => e.event === "gate_reject");
const mints = [...new Map(watchIns.map((e) => [e.mint, e])).values()];
const pools = [...new Set(watchIns.map((e) => e.pool))];

const report = { journal: journalPath, mints: [], pools: [], swaps: [] };

// Contas em lote (mint + pool existem? quem é o owner?)
const accounts = [...mints.map((e) => e.mint), ...pools];
const infos = [];
for (let i = 0; i < accounts.length; i += 100) {
  const r = await rpc("getMultipleAccounts", [
    accounts.slice(i, i + 100),
    { encoding: "base64" },
  ]);
  infos.push(...r.value);
  await sleep(300);
}
const infoByAddr = new Map(accounts.map((a, i) => [a, infos[i]]));

for (const e of mints) {
  const info = infoByAddr.get(e.mint);
  let supply = null;
  if (info) {
    try {
      const s = await rpc("getTokenSupply", [e.mint]);
      supply = { uiAmount: s.value.uiAmount, decimals: s.value.decimals };
    } catch {
      supply = null;
    }
    await sleep(200);
  }
  report.mints.push({
    symbol: e.symbol,
    mint: e.mint,
    exists: Boolean(info),
    owner: info?.owner ?? null,
    isTokenMint: supply !== null,
    supply,
  });
}
for (const pool of pools) {
  const info = infoByAddr.get(pool);
  report.pools.push({ pool, exists: Boolean(info), owner: info?.owner ?? null });
}

// Swaps do gate: tx real, sem erro, horário e contas batem?
for (const e of [...signals, ...gateRejects]) {
  const entry = {
    event: e.event,
    symbol: e.symbol,
    mint: e.mint,
    txHash: e.swapTxHash ?? null,
    ok: false,
    checks: {},
  };
  if (!e.swapTxHash) {
    entry.checks.semTxHash = true;
    report.swaps.push(entry);
    continue;
  }
  try {
    const tx = await rpc("getTransaction", [
      e.swapTxHash,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 },
    ]);
    entry.checks.txExiste = Boolean(tx);
    entry.checks.semErro = tx ? tx.meta?.err === null : false;
    if (tx?.blockTime && e.swapTsMs) {
      const diffSec = Math.abs(tx.blockTime - e.swapTsMs / 1000);
      entry.checks.blockTimeDiffSec = Math.round(diffSec);
      entry.checks.horarioBate = diffSec <= 120;
    }
    const keys = (tx?.transaction?.message?.accountKeys ?? []).map((k) =>
      typeof k === "string" ? k : k.pubkey
    );
    entry.checks.tocaMint = keys.includes(e.mint);
    entry.checks.tocaPool = e.pool ? keys.includes(e.pool) : null;
    entry.ok =
      entry.checks.txExiste &&
      entry.checks.semErro &&
      entry.checks.horarioBate !== false &&
      (entry.checks.tocaMint || entry.checks.tocaPool);
  } catch (err) {
    entry.checks.erroRpc = String(err);
  }
  report.swaps.push(entry);
  await sleep(300);
}

const mintOk = report.mints.filter((m) => m.exists && m.isTokenMint).length;
const poolOk = report.pools.filter((p) => p.exists).length;
const swapOk = report.swaps.filter((s) => s.ok).length;
console.log(
  `on-chain: mints ${mintOk}/${report.mints.length} válidos | ` +
    `pools ${poolOk}/${report.pools.length} existem | ` +
    `swaps do gate ${swapOk}/${report.swaps.length} confirmados`
);
for (const m of report.mints)
  console.log(`  ${m.exists && m.isTokenMint ? "OK " : "FALHA"} ${m.symbol} mint=${m.mint} decimals=${m.supply?.decimals ?? "?"}`);
for (const s of report.swaps)
  console.log(`  ${s.ok ? "OK " : "FALHA"} ${s.event} ${s.symbol} mint=${s.mint} tx=${s.txHash} ${JSON.stringify(s.checks)}`);
console.log(JSON.stringify(report, null, 2));
if (mintOk < report.mints.length || poolOk < report.pools.length || swapOk < report.swaps.length)
  process.exit(1);
