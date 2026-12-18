/**
 * Smoke: SQLite antigo com SELL=4 / MIN_LIQ=5000 migra para mínimos v0.7+.
 * Uso: npm run smoke:migrate-knobs
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DB_PATH = resolve(ROOT, "data", "lab-migrate-smoke.sqlite");

for (const p of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
  if (existsSync(p)) unlinkSync(p);
}
mkdirSync(dirname(DB_PATH), { recursive: true });

const { SqlJsFileDb } = await import(
  pathToFileURL(resolve(ROOT, "src/ledger/sqljs-db.ts")).href
);

// 1) Simula DB antigo (LB01): SELL=4, MIN_LIQ=5000, sem anti-cascata / schema
const raw = SqlJsFileDb.open(DB_PATH);
raw.exec(`
  CREATE TABLE IF NOT EXISTS config (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);
const now = new Date().toISOString();
const ins = raw.prepare(
  `INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?)`
);
ins.run("MINT", "CustomMint1111111111111111111111111111111", now);
ins.run("POOL_ADDRESS", "CustomPool111111111111111111111111111111", now);
ins.run("INITIAL_BUY_USD", "1.5", now);
ins.run("SELL_1_RISE_PCT", "4", now);
ins.run("SELL_2_RISE_PCT", "4", now);
ins.run("SELL_3_RISE_PCT", "4", now);
ins.run("MIN_LIQ_USD", "5000", now);
raw.close();

// 2) openDb → migrateSafetyKnobs
process.env.UI_SQLITE_PATH = DB_PATH;
const {
  openDb,
  closeDb,
  getAllConfig,
  upsertConfig,
  resetSafetyDefaults,
  getDbPath,
} = await import(pathToFileURL(resolve(ROOT, "ui/db.ts")).href);

assert.equal(getDbPath(), DB_PATH);
openDb();
const cfg = getAllConfig();

assert.equal(cfg.SELL_1_RISE_PCT, "8", `SELL_1 got ${cfg.SELL_1_RISE_PCT}`);
assert.equal(cfg.SELL_2_RISE_PCT, "8");
assert.equal(cfg.SELL_3_RISE_PCT, "8");
assert.equal(cfg.MIN_LIQ_USD, "8000");
assert.equal(cfg.REBUY_COOLDOWN_MS, "15000");
assert.equal(cfg.MAX_REBUYS_PER_DUMP, "1");
assert.equal(cfg.KILL_FLATTEN, "false");
assert.equal(cfg.REENTRY_DROP_PCT, "4");
assert.equal(cfg.MINT, "CustomMint1111111111111111111111111111111");
assert.equal(cfg.POOL_ADDRESS, "CustomPool111111111111111111111111111111");

// 3) SELL≥8 do user não é rebaixado em re-open
upsertConfig({ SELL_1_RISE_PCT: "10" });
closeDb();
openDb();
assert.equal(getAllConfig().SELL_1_RISE_PCT, "10");

// 4) Reset safety força defaults; preserva mint
const reset = resetSafetyDefaults();
assert.ok(reset.changes.some((c) => /SELL_1/.test(c)));
assert.equal(reset.config.SELL_1_RISE_PCT, "8");
assert.equal(reset.config.MINT, "CustomMint1111111111111111111111111111111");
closeDb();

console.log("smoke:migrate-knobs OK", {
  migratedSell: "4→8",
  migratedMinLiq: "5000→8000",
  preservedMint: true,
  resetSafety: true,
});
