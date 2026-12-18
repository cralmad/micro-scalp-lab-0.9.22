import {
  appendFileSync,
  mkdirSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { appConfig } from "../config.js";
import { resolveProjectPath } from "../fs-path.js";
import type { TradeRecord } from "../types.js";
import { initSqliteSink, sinkTrade } from "./sqlite-sink.js";

export interface SessionPaths {
  sessionId: string;
  dir: string;
  jsonlPath: string;
  csvPath: string;
  eventsPath: string;
}

function stamp(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export function createSessionStore(sessionId?: string): SessionPaths {
  const fromEnv = process.env.SESSION_ID?.trim();
  const id = sessionId ?? (fromEnv || `session-${stamp()}`);
  // DATA_DIR pode vir absoluto da UI — não usar join(cwd, abs) (duplica no Windows).
  const dir = resolveProjectPath(appConfig.dataDir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const jsonlPath = join(dir, `${id}.jsonl`);
  const csvPath = join(dir, `${id}-trades.csv`);
  const eventsPath = join(dir, `${id}-events.jsonl`);
  writeFileSync(jsonlPath, "", "utf8");
  writeFileSync(
    csvPath,
    [
      "id",
      "sessionId",
      "openedAt",
      "closedAt",
      "mint",
      "sliceLevel",
      "entryMid",
      "entryFill",
      "exitMid",
      "exitFill",
      "notionalUsd",
      "tokens",
      "feeEntryUsd",
      "feeExitUsd",
      "pnlUsd",
      "pnlPct",
      "holdMs",
      "exitReason",
    ].join(",") + "\n",
    "utf8"
  );
  writeFileSync(eventsPath, "", "utf8");
  // Sink SQLite só se SQLITE_PATH (UI). CLI sem env = no-op.
  initSqliteSink(id);
  return { sessionId: id, dir, jsonlPath, csvPath, eventsPath };
}

export function appendEvent(
  paths: SessionPaths,
  event: Record<string, unknown>
): void {
  appendFileSync(
    paths.eventsPath,
    JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n",
    "utf8"
  );
}

function csvEscape(v: string | number): string {
  const s = String(v);
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function appendTrade(paths: SessionPaths, trade: TradeRecord): void {
  appendFileSync(paths.jsonlPath, JSON.stringify(trade) + "\n", "utf8");
  const row = [
    trade.id,
    trade.sessionId,
    trade.openedAt,
    trade.closedAt,
    trade.mint,
    trade.sliceLevel,
    trade.entryMid,
    trade.entryFill,
    trade.exitMid,
    trade.exitFill,
    trade.notionalUsd,
    trade.tokens,
    trade.feeEntryUsd,
    trade.feeExitUsd,
    trade.pnlUsd,
    trade.pnlPct,
    trade.holdMs,
    trade.exitReason,
  ]
    .map(csvEscape)
    .join(",");
  appendFileSync(paths.csvPath, row + "\n", "utf8");
  sinkTrade(trade);
}
