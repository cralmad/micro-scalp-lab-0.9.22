/**
 * Smoke P0 offline/determinístico: impacto Jupiter, mínimo garantido,
 * timeout, UI security, sessão única/órfão, triagem de mint, round-trip,
 * deltas de tx e fee payer. Sem rede, sem live, sem chave.
 * Uso: npm run smoke:p0
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SQLITE = resolve(ROOT, "data", "lab-p0-smoke.sqlite");
mkdirSync(dirname(SQLITE), { recursive: true });
for (const p of [SQLITE, `${SQLITE}.bak`, `${SQLITE}.lock`]) {
  if (existsSync(p)) unlinkSync(p);
}
process.env.MODE = "paper";
process.env.UI_SQLITE_PATH = SQLITE;
process.env.SQLITE_PATH = SQLITE;
process.env.HTTP_TIMEOUT_MS = "500";
process.env.HELIUS_RPC_URL = "";
process.env.PRIVATE_KEY = "";
process.env.SOLANA_PRIVATE_KEY = "";

const imp = (rel) => import(pathToFileURL(resolve(ROOT, rel)).href);
const SOL = "So11111111111111111111111111111111111111112";
const MINT = "9CpKSjqL3dgfoZoiWKLo3cJZdAEHTHVL2m1XsSqxsbXd";

// ---------- 1) Impacto: fração Jupiter → percentual ----------
const { parseJupiterQuoteBody, impactBlocks, validateJupiterUrl } =
  await imp("src/jupiter-quote-parse.ts");
const expected = { inputMint: SOL, outputMint: MINT, amountRaw: "10000000" };
const q2 = parseJupiterQuoteBody(
  {
    inputMint: SOL,
    outputMint: MINT,
    inAmount: "10000000",
    outAmount: "5000000",
    otherAmountThreshold: "4950000",
    priceImpactPct: "0.02",
    routePlan: [{ swapInfo: { label: "Raydium" } }],
  },
  expected
);
assert.equal(q2.ok, true);
assert.equal(q2.priceImpactPct, 2, "0.02 fração = 2%");
assert.equal(impactBlocks(q2.priceImpactPct, 1), true, "2% bloqueia MAX_IMPACT_PCT=1");
assert.equal(q2.otherAmountThreshold, "4950000");
const qHalf = parseJupiterQuoteBody(
  { ...expected, inAmount: "10000000", outAmount: "5", priceImpactPct: 0.005 },
  expected
);
assert.equal(qHalf.priceImpactPct, 0.5);
assert.equal(impactBlocks(qHalf.priceImpactPct, 1), false);
assert.equal(qHalf.otherAmountThreshold, "5", "fallback threshold = outAmount");
for (const bad of [
  { outAmount: "0", priceImpactPct: "0.001" },
  { outAmount: "5" },
  { outAmount: "5", priceImpactPct: "-0.1" },
  { outAmount: "5", priceImpactPct: "abc" },
  { outAmount: "5", priceImpactPct: "1.5" },
]) {
  const r = parseJupiterQuoteBody(
    { inputMint: SOL, outputMint: MINT, inAmount: "10000000", ...bad },
    expected
  );
  assert.equal(r.ok, false, `quote inválida deveria rejeitar: ${JSON.stringify(bad)}`);
}
const echoBad = parseJupiterQuoteBody(
  {
    inputMint: SOL,
    outputMint: SOL,
    inAmount: "10000000",
    outAmount: "5",
    priceImpactPct: "0.001",
  },
  expected
);
assert.equal(echoBad.ok, false, "eco de mint divergente rejeita");
assert.equal(validateJupiterUrl("https://lite-api.jup.ag/swap/v1/quote", "quote").ok, true);
assert.equal(validateJupiterUrl("https://evil.example/swap/v1/quote", "quote").ok, false);
assert.equal(validateJupiterUrl("http://lite-api.jup.ag/swap/v1/quote", "quote").ok, false);
assert.equal(
  validateJupiterUrl("https://evil.example/x", "quote", { allowUntrustedHost: true }).ok,
  true
);

// ---------- 2) Gate de lucro pelo mínimo garantido (fetch stub) ----------
const realFetch = globalThis.fetch;
globalThis.fetch = async () =>
  new Response(
    JSON.stringify({
      inputMint: MINT,
      outputMint: SOL,
      inAmount: "1000000",
      outAmount: "12000000",
      otherAmountThreshold: "9000000",
      priceImpactPct: "0.001",
      routePlan: [{ swapInfo: { label: "Raydium" } }],
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
try {
  const { checkSellBreakeven } = await imp("src/risk/breakeven.ts");
  const slice = {
    id: "s1",
    level: 1,
    entry: { notionalUsd: 1.5, feeUsd: 0 },
    entryTs: Date.now(),
    buyPriceUsd: 1,
    tokens: 1,
    tokensRaw: "1000000",
    costUsd: 1.5,
    costSol: 0.01,
    sellRisePct: 8,
  };
  const be = await checkSellBreakeven(slice);
  assert.equal(be.ok, false, "garantido 0.009 < custo 0.01 deve HOLD mesmo com esperado 0.012");
  assert.ok(Math.abs(be.solOut - 0.009) < 1e-12);
} finally {
  globalThis.fetch = realFetch;
}

// ---------- 3) Timeout de fetch ----------
const { fetchWithTimeout } = await imp("src/market/http-retry.ts");
globalThis.fetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    const keepAlive = setInterval(() => {}, 1000);
    init.signal.addEventListener("abort", () => {
      clearInterval(keepAlive);
      reject(init.signal.reason ?? new Error("aborted"));
    });
  });
try {
  await assert.rejects(() => fetchWithTimeout("https://example.invalid/", {}, 50));
} finally {
  globalThis.fetch = realFetch;
}

// Kill-switch: liquidez desconhecida não dispara min_liq; conhecida baixa dispara.
const { evaluateKillSwitch } = await imp("src/risk/kill-switch.ts");
const baseKill = {
  sessionStartedAt: Date.now(),
  pnlUsd: 0,
  lossesStreak: 0,
  liqHistory: [],
  lastRpcOkAt: null,
  jupiterFailStreak: 0,
  lastImpactPct: null,
};
const unknownLiq = evaluateKillSwitch({
  ...baseKill,
  tick: {
    ts: Date.now(),
    priceUsd: 1,
    liquidityUsd: 0,
    liquidityKnown: false,
    quoteReserveSol: null,
    volumeH1Usd: null,
    pairAddress: null,
    source: "jupiter",
  },
});
assert.equal(unknownLiq.kill, false, "liq desconhecida não é kill min_liq");
const knownLow = evaluateKillSwitch({
  ...baseKill,
  tick: {
    ts: Date.now(),
    priceUsd: 1,
    liquidityUsd: 100,
    liquidityKnown: true,
    quoteReserveSol: 100,
    volumeH1Usd: null,
    pairAddress: null,
    source: "dexscreener",
  },
});
assert.equal(knownLow.kill, true);
assert.equal(knownLow.reason, "min_liq");

// ---------- 4) UI security ----------
const { authorizeUiRequest, validateBind } = await imp("ui/security.ts");
const bind = { bindHost: "127.0.0.1", uiToken: "" };
assert.equal(
  authorizeUiRequest(
    { method: "GET", path: "/api/config", headers: { host: "evil.example" } },
    bind
  ).status,
  403,
  "Host inválido 403"
);
assert.equal(
  authorizeUiRequest(
    {
      method: "POST",
      path: "/api/session/start",
      headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
    },
    bind
  ).status,
  403,
  "POST sem header CSRF 403"
);
assert.equal(
  authorizeUiRequest(
    {
      method: "POST",
      path: "/api/session/start",
      headers: {
        host: "127.0.0.1:8787",
        origin: "http://evil.example",
        "x-csrf-token": "1",
      },
    },
    bind
  ).status,
  403,
  "Origin cross-site 403"
);
assert.equal(
  authorizeUiRequest(
    {
      method: "POST",
      path: "/api/session/start",
      headers: {
        host: "127.0.0.1:8787",
        origin: "http://127.0.0.1:8787",
        "x-csrf-token": "1",
      },
    },
    bind
  ).ok,
  true
);
const withToken = { bindHost: "127.0.0.1", uiToken: "segredo-teste" };
assert.equal(
  authorizeUiRequest(
    { method: "GET", path: "/api/config", headers: { host: "127.0.0.1" } },
    withToken
  ).status,
  401
);
assert.equal(
  authorizeUiRequest(
    {
      method: "GET",
      path: "/api/config",
      headers: { host: "127.0.0.1", authorization: "Bearer segredo-teste" },
    },
    withToken
  ).ok,
  true
);
assert.equal(validateBind("0.0.0.0", "").ok, false, "bind externo sem token recusado");
assert.equal(validateBind("0.0.0.0", "token-forte").ok, true);
assert.equal(validateBind("127.0.0.1", "").ok, true);

// ---------- 7) Triagem de mint + round-trip ----------
const {
  evaluateMintAccount,
  inspectMint,
  evaluateRoundTrip,
  checkRoundTrip,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} = await imp("src/risk/mint-screen.ts");
const clean = evaluateMintAccount({
  mint: MINT,
  ownerProgramId: TOKEN_PROGRAM_ID,
  parsedInfo: { decimals: 9, mintAuthority: null, freezeAuthority: null },
});
assert.equal(clean.decimals, 9);
assert.equal(clean.blockers.length, 0);
const risky = evaluateMintAccount({
  mint: MINT,
  ownerProgramId: TOKEN_2022_PROGRAM_ID,
  parsedInfo: {
    decimals: 6,
    mintAuthority: "Auth1111111111111111111111111111111111111",
    freezeAuthority: "Freeze11111111111111111111111111111111111",
    extensions: [
      { extension: "permanentDelegate", state: { delegate: "Del111" } },
      { extension: "transferHook", state: { programId: "Hook111" } },
      { extension: "defaultAccountState", state: { accountState: "frozen" } },
    ],
  },
});
assert.equal(risky.blockers.length, 4, `blockers: ${risky.blockers.join(" | ")}`);
assert.equal(risky.warnings.length, 1, "mint authority = aviso, não blocker");
const inspected = await inspectMint(MINT, {
  getParsedAccountInfo: async () => ({
    value: {
      owner: TOKEN_2022_PROGRAM_ID,
      data: {
        parsed: {
          type: "mint",
          info: { decimals: 6, mintAuthority: null, freezeAuthority: null, extensions: [] },
        },
      },
    },
  }),
});
assert.equal(inspected.isToken2022, true);
await assert.rejects(() => inspectMint("não-é-pubkey!!", { getParsedAccountInfo: async () => ({ value: null }) }));
assert.equal(
  evaluateRoundTrip({ inLamports: 10_000_000n, sellGuaranteedLamports: 9_500_000n, maxLossPct: 10 }).ok,
  true
);
assert.equal(
  evaluateRoundTrip({ inLamports: 10_000_000n, sellGuaranteedLamports: 8_000_000n, maxLossPct: 10 }).ok,
  false
);
const rtHoneypot = await checkRoundTrip({
  mint: MINT,
  notionalUsd: 1.5,
  quoteFn: async ({ side }) =>
    side === "buy"
      ? { ok: true, inAmount: "10000000", outAmount: "5000000", otherAmountThreshold: "4950000" }
      : { ok: false, error: "no route", inAmount: "0", outAmount: "0", otherAmountThreshold: "0" },
});
assert.equal(rtHoneypot.ok, false, "sem rota de venda = honeypot bloqueia");

// ---------- 8/9) Deltas reais + fee payer ----------
const { parseTxDeltas } = await imp("src/execution/tx-deltas.ts");
const OWNER = "Owner1111111111111111111111111111111111111";
const deltas = parseTxDeltas(
  {
    meta: {
      fee: 15000,
      preBalances: [1_000_000_000, 0],
      postBalances: [985_000_000, 0],
      preTokenBalances: [],
      postTokenBalances: [
        { mint: MINT, owner: OWNER, uiTokenAmount: { amount: "5000000" } },
      ],
      err: null,
    },
    transaction: { message: { accountKeys: [OWNER, MINT] } },
  },
  OWNER,
  MINT
);
assert.equal(deltas.feeLamports, 15000);
assert.equal(deltas.solDeltaLamports, -15_000_000);
assert.equal(deltas.tokenDeltaRaw, 5_000_000n);

const { assertFeePayer } = await imp("src/execution/sender.ts");
const web3 = await import("@solana/web3.js");
const payer = web3.Keypair.generate();
const other = web3.Keypair.generate();
const msg = new web3.TransactionMessage({
  payerKey: payer.publicKey,
  recentBlockhash: web3.Keypair.generate().publicKey.toBase58(),
  instructions: [
    web3.SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: other.publicKey,
      lamports: 1,
    }),
  ],
}).compileToV0Message();
const tx = new web3.VersionedTransaction(msg);
assert.equal(assertFeePayer(tx, payer.publicKey.toBase58()).ok, true);
assert.equal(assertFeePayer(tx, other.publicKey.toBase58()).ok, false);

// ---------- 5) Sessão única / stop não confirmado / órfão ----------
const db = await imp("ui/db.ts");
db.openDb();
db.upsertConfig({ MINT, POOL_ADDRESS: "Pool111111111111111111111111111111111111111" });
const sm = await imp("ui/session-manager.ts");

let spawnCount = 0;
let exitOnKill = false;
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 900_000 + spawnCount;
  child.exitCode = null;
  child.kill = () => {
    if (exitOnKill) {
      setImmediate(() => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      });
    }
    return true;
  };
  return child;
}
let currentChild = null;
sm.__sessionTestHooks.validatePool = async () => {
  await new Promise((r) => setTimeout(r, 50));
  return "pool mock ok";
};
sm.__sessionTestHooks.spawnChild = () => {
  spawnCount += 1;
  currentChild = fakeChild();
  return currentChild;
};

const [r1, r2] = await Promise.all([
  sm.startSession("paper"),
  sm.startSession("paper"),
]);
assert.equal([r1, r2].filter((r) => r.ok).length, 1, "só um start vence");
assert.equal(spawnCount, 1, "só um filho spawnado");
assert.match([r1, r2].find((r) => !r.ok).error, /Já existe/);
assert.equal(sm.getRuntimeSnapshot().state, "running");

// Stop sem exit confirmado: não libera, novo start bloqueado.
exitOnKill = false;
const stopFail = await sm.stopSession({ sigintTimeoutMs: 30, sigtermTimeoutMs: 30 });
assert.equal(stopFail.ok, false);
assert.equal(sm.getRuntimeSnapshot().state, "stopping");
const blockedStart = await sm.startSession("paper");
assert.equal(blockedStart.ok, false);
assert.equal(spawnCount, 1);

// Processo finalmente morre → idle.
currentChild.exitCode = 0;
currentChild.emit("exit", 0, null);
await new Promise((r) => setTimeout(r, 10));
assert.equal(sm.getRuntimeSnapshot().state, "idle");

// Órfão vivo no DB bloqueia novo start (não spawna por cima).
const orphanProc = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 10000)"], {
  stdio: "ignore",
});
try {
  db.insertSession({
    id: "session-orphan-test",
    mode: "live",
    status: "running",
    mint: MINT,
    started_at: new Date(Date.now() + 1000).toISOString(),
    pid: orphanProc.pid,
  });
  const orphanStart = await sm.startSession("paper");
  assert.equal(orphanStart.ok, false);
  assert.match(orphanStart.error, /órfão/i);
  assert.equal(spawnCount, 1, "órfão: nenhum spawn novo");
} finally {
  orphanProc.kill("SIGKILL");
  await new Promise((r) => orphanProc.on("exit", r));
}

// Órfão morto: start volta a funcionar e stop confirmado libera.
exitOnKill = true;
const r3 = await sm.startSession("paper");
assert.equal(r3.ok, true, `start pós-órfão morto: ${JSON.stringify(r3)}`);
assert.equal(spawnCount, 2);
const stopOk = await sm.stopSession({ sigintTimeoutMs: 1000, sigtermTimeoutMs: 1000 });
assert.equal(stopOk.ok, true);
assert.equal(sm.getRuntimeSnapshot().state, "idle");

sm.__sessionTestHooks.validatePool = null;
sm.__sessionTestHooks.spawnChild = null;
db.closeDb();

console.log("smoke:p0 OK", {
  impactGate: true,
  guaranteedGate: true,
  uiSecurity: true,
  singleSession: true,
  orphanBlocked: true,
  mintScreen: true,
});
