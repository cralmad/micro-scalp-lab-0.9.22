import { appConfig } from "../config.js";
import type { MarketTick } from "../types.js";
import { fetchWithTimeout, withRetry } from "./http-retry.js";

/**
 * Jupiter Price API v3 (público / free) — mid USD + liq aproximada.
 * Preferir lite-api; api.jup.ag como espelho.
 * Não confundir com quote /swap (execução).
 */
const ENDPOINTS = [
  "https://lite-api.jup.ag/price/v3",
  "https://api.jup.ag/price/v3",
];

interface JupPriceRow {
  usdPrice?: number | string;
  price?: number | string;
  liquidity?: number | string;
  decimals?: number;
}

export async function fetchJupiterPriceTick(
  mint = appConfig.mint
): Promise<MarketTick> {
  return withRetry(
    async () => {
      let lastErr: unknown;
      for (const base of ENDPOINTS) {
        const url = `${base}?ids=${encodeURIComponent(mint)}`;
        try {
          const res = await fetchWithTimeout(url, {
            headers: { accept: "application/json" },
          });
          if (!res.ok) {
            lastErr = new Error(`Jupiter price HTTP ${res.status}`);
            continue;
          }
          const body = (await res.json()) as Record<string, JupPriceRow | null>;
          const row = body[mint] ?? body[Object.keys(body)[0] ?? ""];
          if (!row) {
            lastErr = new Error(`Jupiter price: sem row p/ ${mint}`);
            continue;
          }
          const priceUsd = Number(row.usdPrice ?? row.price);
          if (!Number.isFinite(priceUsd) || priceUsd <= 0) {
            lastErr = new Error(
              `Jupiter price: usdPrice inválido (${row.usdPrice ?? row.price})`
            );
            continue;
          }
          const liq = Number(row.liquidity ?? 0);
          return {
            ts: Date.now(),
            priceUsd,
            liquidityUsd: Number.isFinite(liq) ? liq : 0,
            liquidityKnown: Number.isFinite(liq) && liq > 0,
            quoteReserveSol: null,
            volumeH1Usd: null,
            pairAddress: appConfig.poolAddress || null,
            source: "jupiter-price",
          };
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr instanceof Error
        ? lastErr
        : new Error(`Jupiter price fail: ${String(lastErr)}`);
    },
    { label: "Jupiter/price-v3", attempts: 2, baseMs: 300 }
  );
}
