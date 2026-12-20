#!/usr/bin/env python3
"""Busca candles 1min GeckoTerminal p/ pools dos would_enter, cache em disco.
Devagar (anti-429): 2,5s entre requests, retry com backoff em 429.
Uso: python3 replay/fetch-candles.py
"""
import json, glob, os, time, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(ROOT, "replay", "candles")
os.makedirs(CACHE, exist_ok=True)

pools = {}
for f in glob.glob(os.path.join(ROOT, "data-scanner-shadow/**/*.jsonl"), recursive=True):
    for line in open(f, errors="ignore"):
        try:
            r = json.loads(line)
        except Exception:
            continue
        if r.get("event") == "would_enter" and r.get("pool"):
            pools[r["pool"]] = r.get("symbol")

print(f"pools candidatos: {len(pools)}", flush=True)
ok = fail = cached = 0
for pool, sym in sorted(pools.items()):
    path = os.path.join(CACHE, f"{pool}.json")
    if os.path.exists(path):
        cached += 1
        continue
    candles = {}
    before = None
    success = True
    for page in range(3):  # 3 x 1000min = 50h, cobre 19-20/12
        url = (f"https://api.geckoterminal.com/api/v2/networks/solana/pools/{pool}"
               f"/ohlcv/minute?aggregate=1&limit=1000")
        if before:
            url += f"&before_timestamp={before}"
        data = None
        for attempt in range(4):
            try:
                out = subprocess.check_output(
                    ["curl", "-s", "--compressed", "-w", "\n%{http_code}", url],
                    timeout=30).decode()
                body, code = out.rsplit("\n", 1)
                if code.strip() == "429":
                    print(f"  429 {sym} tentativa {attempt+1}, espera {20*(attempt+1)}s", flush=True)
                    time.sleep(20 * (attempt + 1))
                    continue
                data = json.loads(body)
                break
            except Exception as e:
                print(f"  erro {sym}: {e}", flush=True)
                time.sleep(10)
        time.sleep(2.5)
        lst = (data or {}).get("data", {}).get("attributes", {}).get("ohlcv_list") or []
        if not lst:
            if page == 0:
                success = False
            break
        for c in lst:
            candles[c[0]] = c
        before = min(c[0] for c in lst)
        # para se ja cobriu antes de 2026-12-19T00:00Z (1797638400)
        if before < 1797638400:
            break
    if success and candles:
        json.dump({"pool": pool, "symbol": sym,
                   "candles": [candles[k] for k in sorted(candles)]},
                  open(path, "w"))
        ok += 1
        print(f"ok {sym} {pool[:8]} candles={len(candles)}", flush=True)
    else:
        fail += 1
        print(f"FALHA {sym} {pool[:8]}", flush=True)
print(f"fim: ok={ok} cache={cached} falha={fail} total={len(pools)}")
