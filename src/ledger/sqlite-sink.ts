/**
 * Sink opcional SQLite (sql.js) — ativo só se SQLITE_PATH estiver no env (UI spawn).
 * CLI `npm run paper` sem SQLITE_PATH: no-op (comportamento idêntico).
 * Nunca grava PRIVATE_KEY.
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { InventorySlice, TradeRecord } from "../types.js";
import { SqlJsFileDb } from "./sqljs-db.js";

let db: SqlJsFileDb | null = null;
let enabled = false;

export function initSqliteSink(sessionId: string): void {
  const path = process.env.SQLITE_PATH;
  if (!path) {
    enabled = false;
    return;
  }
  try {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    db = SqlJsFileDb.open(path);
    db.pragma("journal_mode = WAL");
    // Schema pode já existir (UI criou). Garante tabelas mínimas.
    db.exec(`
      CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL,
        opened_at TEXT NOT NULL,
        closed_at TEXT NOT NULL,
        mint TEXT NOT NULL,
        slice_level INTEGER NOT NULL,
        entry_mid REAL NOT NULL,
        entry_fill REAL NOT NULL,
        exit_mid REAL NOT NULL,
        exit_fill REAL NOT NULL,
        notional_usd REAL NOT NULL,
        tokens REAL NOT NULL,
        fee_entry_usd REAL NOT NULL,
        fee_exit_usd REAL NOT NULL,
        pnl_usd REAL NOT NULL,
        pnl_pct REAL NOT NULL,
        hold_ms INTEGER NOT NULL,
        exit_reason TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS slices (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL,
        level INTEGER NOT NULL,
        buy_price_usd REAL NOT NULL,
        tokens REAL NOT NULL,
        tokens_raw TEXT,
        cost_usd REAL NOT NULL,
        cost_sol REAL NOT NULL,
        sell_rise_pct REAL NOT NULL,
        entry_ts INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        closed_at TEXT,
        trade_id TEXT
      );
    `);
    enabled = true;
    // Touch session row if UI already inserted; ignore otherwise
    void sessionId;
  } catch (err) {
    console.warn(`[sqlite-sink] init falhou (ledger arquivo segue): ${String(err)}`);
    enabled = false;
    db = null;
  }
}

export function sinkTrade(trade: TradeRecord): void {
  if (!enabled || !db) return;
  try {
    db.prepare(
      `INSERT OR REPLACE INTO trades (
        id, session_id, opened_at, closed_at, mint, slice_level,
        entry_mid, entry_fill, exit_mid, exit_fill, notional_usd, tokens,
        fee_entry_usd, fee_exit_usd, pnl_usd, pnl_pct, hold_ms, exit_reason
      ) VALUES (
        @id, @session_id, @opened_at, @closed_at, @mint, @slice_level,
        @entry_mid, @entry_fill, @exit_mid, @exit_fill, @notional_usd, @tokens,
        @fee_entry_usd, @fee_exit_usd, @pnl_usd, @pnl_pct, @hold_ms, @exit_reason
      )`
    ).run({
      id: trade.id,
      session_id: trade.sessionId,
      opened_at: trade.openedAt,
      closed_at: trade.closedAt,
      mint: trade.mint,
      slice_level: trade.sliceLevel,
      entry_mid: trade.entryMid,
      entry_fill: trade.entryFill,
      exit_mid: trade.exitMid,
      exit_fill: trade.exitFill,
      notional_usd: trade.notionalUsd,
      tokens: trade.tokens,
      fee_entry_usd: trade.feeEntryUsd,
      fee_exit_usd: trade.feeExitUsd,
      pnl_usd: trade.pnlUsd,
      pnl_pct: trade.pnlPct,
      hold_ms: trade.holdMs,
      exit_reason: trade.exitReason,
    });
    db.prepare(
      `UPDATE sessions SET trades_count = (
         SELECT COUNT(*) FROM trades WHERE session_id = ?
       ), pnl_usd = (
         SELECT COALESCE(SUM(pnl_usd), 0) FROM trades WHERE session_id = ?
       ) WHERE id = ?`
    ).run(trade.sessionId, trade.sessionId, trade.sessionId);
  } catch (err) {
    console.warn(`[sqlite-sink] trade: ${String(err)}`);
  }
}

export function sinkSliceOpen(
  sessionId: string,
  slice: InventorySlice
): void {
  if (!enabled || !db) return;
  try {
    db.prepare(
      `INSERT OR REPLACE INTO slices (
        id, session_id, level, buy_price_usd, tokens, tokens_raw,
        cost_usd, cost_sol, sell_rise_pct, entry_ts, status
      ) VALUES (
        @id, @session_id, @level, @buy_price_usd, @tokens, @tokens_raw,
        @cost_usd, @cost_sol, @sell_rise_pct, @entry_ts, 'open'
      )`
    ).run({
      id: slice.id,
      session_id: sessionId,
      level: slice.level,
      buy_price_usd: slice.buyPriceUsd,
      tokens: slice.tokens,
      tokens_raw: slice.tokensRaw,
      cost_usd: slice.costUsd,
      cost_sol: slice.costSol,
      sell_rise_pct: slice.sellRisePct,
      entry_ts: slice.entryTs,
    });
  } catch (err) {
    console.warn(`[sqlite-sink] slice_open: ${String(err)}`);
  }
}

export function sinkSliceClose(
  sessionId: string,
  sliceId: string,
  tradeId?: string
): void {
  if (!enabled || !db) return;
  try {
    db.prepare(
      `UPDATE slices SET status = 'closed', closed_at = ?, trade_id = ?
       WHERE id = ? AND session_id = ?`
    ).run(
      new Date().toISOString(),
      tradeId ?? null,
      sliceId,
      sessionId
    );
  } catch (err) {
    console.warn(`[sqlite-sink] slice_close: ${String(err)}`);
  }
}
