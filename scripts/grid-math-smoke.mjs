/**
 * Smoke offline da matemática da grade (sem rede / sem npm deps).
 * Exemplo Adriano: buy 0.50 → −4% → 0.48 → −6% desde essa → 0.4512
 * Venda LIFO: fatia sobe X% desde o próprio buy.
 */
import assert from "node:assert/strict";

function rebuyTrigger(lastBuy, dropPct) {
  return lastBuy * (1 - dropPct / 100);
}
function sellTrigger(buy, risePct) {
  return buy * (1 + risePct / 100);
}

const b0 = 0.5;
const b1 = rebuyTrigger(b0, 4);
assert.ok(Math.abs(b1 - 0.48) < 1e-12, `rebuy1 esperado 0.48 got ${b1}`);
const b2 = rebuyTrigger(b1, 6);
assert.ok(Math.abs(b2 - 0.4512) < 1e-12, `rebuy2 esperado 0.4512 got ${b2}`);

// LIFO: vende topo (b2) com +5% antes da fatia anterior
const sell2 = sellTrigger(b2, 5);
assert.ok(sell2 > b2);
const sell1 = sellTrigger(b1, 5);
assert.ok(sell1 > b1);
const sell0 = sellTrigger(b0, 5);
assert.ok(sell0 > b0);

// Mapeamento fatia↔nível
const map = [
  { level: 1, src: "INITIAL_BUY", sell: "SELL_1_RISE_PCT" },
  { level: 2, src: "REBUY_1", sell: "SELL_2_RISE_PCT" },
  { level: 3, src: "REBUY_2", sell: "SELL_3_RISE_PCT" },
];
assert.equal(map[0].level, 1);

// Reentrada após flat: desde fill da última venda (−4%), não compra imediata
const exitFill = 0.52;
const reentry = rebuyTrigger(exitFill, 4);
assert.ok(Math.abs(reentry - 0.4992) < 1e-12, `reentry esperado 0.4992 got ${reentry}`);
assert.ok(0.51 > reentry, "acima do alvo = hold");
assert.ok(0.4992 <= reentry + 1e-12, "no alvo = buy L1 de novo");

console.log("grid-math-smoke OK");
console.log(`  0.50 → −4% = ${b1} → −6% = ${b2}`);
console.log(`  SELL L3@${sell2} | L2@${sell1} | L1@${sell0}`);
console.log(`  reentrada pós-flat: exit=${exitFill} → −4% = ${reentry}`);
console.log("  mapeamento:", map.map((m) => `L${m.level}=${m.src}↔${m.sell}`).join(", "));
