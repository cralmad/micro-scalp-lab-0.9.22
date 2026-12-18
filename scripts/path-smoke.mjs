/**
 * Smoke: path absoluto (Windows-like) não deve duplicar com cwd.
 * Uso: npm run smoke:path
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 1) Baseline do bug win32.join(cwd, abs)
const cwdWin = "C:\\Users\\Ravi\\Desktop\\micro-scalp-lab";
const absDataWin = "C:\\Users\\Ravi\\Desktop\\micro-scalp-lab\\data";
const buggy = win32.join(cwdWin, absDataWin);
assert.match(buggy, /micro-scalp-lab\\C:/);

// 2) Helper: abs preservado; relativo resolve sob base
const { resolveProjectPath } = await import(
  pathToFileURL(resolve(ROOT, "src/fs-path.ts")).href
);
const absUnix = "/tmp/micro-scalp-lab-path-smoke/data";
assert.equal(resolveProjectPath(absUnix, "/other/cwd"), absUnix);
assert.equal(
  resolveProjectPath("data", "/tmp/micro-scalp-lab-path-smoke"),
  resolve("/tmp/micro-scalp-lab-path-smoke", "data")
);

// Lógica win32 espelhada (o que Node faz no Windows Adriano)
function resolveProjectPathWin(p, base) {
  const t = p.trim();
  if (!t) return win32.resolve(base);
  if (win32.isAbsolute(t)) return t;
  return win32.resolve(base, t);
}
assert.equal(resolveProjectPathWin(absDataWin, cwdWin), absDataWin);
assert.notEqual(resolveProjectPathWin(absDataWin, cwdWin), buggy);

// 3) createSessionStore com DATA_DIR absoluto (subprocesso — config lê env no boot)
const tmp = mkdtempSync(join(tmpdir(), "msl-path-"));
const absData = resolve(tmp, "data");
mkdirSync(absData, { recursive: true });

const runner = join(tmp, "run.mjs");
writeFileSync(
  runner,
  `
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createSessionStore } from ${JSON.stringify(
    pathToFileURL(resolve(ROOT, "src/ledger/store.ts")).href
  )};

const store = createSessionStore("session-path-smoke");
assert.equal(store.dir, process.env.DATA_DIR);
assert.ok(!store.dir.includes(process.cwd() + process.env.DATA_DIR));
assert.ok(existsSync(store.jsonlPath));
assert.ok(existsSync(store.csvPath));
console.log("createSessionStore OK", store.dir);
`,
  "utf8"
);

const r = spawnSync(
  process.execPath,
  [resolve(ROOT, "node_modules/tsx/dist/cli.mjs"), runner],
  {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_DIR: absData,
      SESSION_ID: "session-path-smoke",
      MODE: "paper",
    },
    encoding: "utf8",
  }
);
if (r.status !== 0) {
  console.error(r.stdout, r.stderr);
  throw new Error(`createSessionStore subprocess failed: ${r.status}`);
}
assert.match(r.stdout, /createSessionStore OK/);
assert.ok(existsSync(join(absData, "session-path-smoke.jsonl")));

rmSync(tmp, { recursive: true, force: true });

console.log("smoke:path OK", {
  win32JoinBuggySample: buggy.slice(0, 72) + "…",
  win32Fixed: absDataWin,
  absUnixPreserved: absUnix,
});
