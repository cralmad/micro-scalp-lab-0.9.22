/**
 * Smoke: 0x1788 → InsufficientFunds (não slippage) + classifyLiveError.
 * npm run smoke:jupiter-errors
 */
import assert from "node:assert/strict";
import {
  extractCustomProgramErrorCode,
  describeJupiterError,
  annotateJupiterError,
  isJupiterInsufficientFunds,
  isJupiterSlippage,
  isJupiterNonRetryable,
  isDefinitiveQuoteOrAmountError,
  classifyLiveError,
  liveErrorCountsTowardCircuit,
  priorityFeeMultiplier,
  suggestedSwapBackoffMs,
} from "../src/execution/jupiter-errors.ts";

assert.equal(
  extractCustomProgramErrorCode("custom program error: 0x1788"),
  6024
);
assert.equal(
  extractCustomProgramErrorCode({ InstructionError: [3, { Custom: 6024 }] }),
  6024
);
assert.equal(describeJupiterError(6024).name, "InsufficientFunds");
assert.equal(describeJupiterError(6001).name, "SlippageToleranceExceeded");
assert.equal(describeJupiterError(6024).hex, "0x1788");
assert.ok(
  isJupiterInsufficientFunds(
    "Simulation failed Instruction 3: custom program error: 0x1788"
  )
);
assert.ok(!isJupiterSlippage("custom program error: 0x1788"));
assert.ok(isJupiterSlippage("custom program error: 0x1771"));
assert.match(
  annotateJupiterError("envio RPC: custom program error: 0x1788"),
  /InsufficientFunds/
);

// Anti-perda: não retry cego em erros definitivos; slippage ainda retryável
assert.ok(isJupiterNonRetryable("custom program error: 0x1788"));
assert.ok(isJupiterNonRetryable("Custom: 6025"));
assert.ok(isJupiterNonRetryable("custom program error: 0x177e")); // 6014
assert.ok(!isJupiterNonRetryable("custom program error: 0x1771")); // slippage
assert.ok(isDefinitiveQuoteOrAmountError("sell amount=0 (tokensRaw inválido)"));
assert.ok(isDefinitiveQuoteOrAmountError("tokenAmountRaw obrigatório no sell"));
assert.ok(isDefinitiveQuoteOrAmountError("saldo mint=0 on-chain — fatia fantasma"));

// classify + circuit (L1 ambíguo NÃO mata sessão)
assert.equal(
  classifyLiveError("confirm ambígua (expire/timeout): blockheight exceeded"),
  "ambiguous"
);
assert.equal(classifyLiveError("custom program error: 0x1771"), "slippage");
assert.equal(classifyLiveError("custom program error: 0x1788"), "insufficient_funds");
assert.equal(classifyLiveError("envio RPC: fetch failed"), "rpc");
assert.equal(
  classifyLiveError("impact 2.500% > max 1%"),
  "impact"
);
assert.equal(
  liveErrorCountsTowardCircuit("ambiguous", "buy"),
  false
);
assert.equal(
  liveErrorCountsTowardCircuit("slippage", "buy"),
  false
);
assert.equal(
  liveErrorCountsTowardCircuit("insufficient_funds", "buy"),
  true
);
assert.ok(priorityFeeMultiplier("ambiguous", 2) >= 2);
assert.ok(suggestedSwapBackoffMs("ambiguous", 1500, 1) < 1500);

console.log("jupiter-errors-smoke OK");
