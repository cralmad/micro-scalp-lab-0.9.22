#!/usr/bin/env python3
"""Replay TP/SL intra-candle (1min Gecko) sobre would_enter dos journals.

Entrada: ts do would_enter, preco = swapPriceUsd (proxy de fill) com
sensibilidade de slippage adverso. Saida: TP/SL pelo high/low dos candles
seguintes (se ambos no mesmo candle, SL primeiro = pessimista) ou close
no horizonte. Liquido = lote * retorno% - rent - fees.
Rent base Token2022 0,000787; sensibilidade SPL 0,002039. Fees 0,00002.
Dedup: mesmo mint, sinais a <10min contam 1 (o primeiro).
"""
import json, glob, os, statistics, datetime, collections

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(ROOT, "replay", "candles")

candles_by_pool = {}
for f in glob.glob(os.path.join(CACHE, "*.json")):
    d = json.load(open(f))
    candles_by_pool[d["pool"]] = d["candles"]  # [ts,o,h,l,c,v] ordenado

signals = []
for f in glob.glob(os.path.join(ROOT, "data-scanner-shadow/**/*.jsonl"), recursive=True):
    for line in open(f, errors="ignore"):
        try:
            r = json.loads(line)
        except Exception:
            continue
        if r.get("event") == "would_enter" and r.get("pool") and r.get("swapPriceUsd"):
            r["_ts"] = datetime.datetime.fromisoformat(
                r["ts"].replace("Z", "+00:00")).timestamp()
            signals.append(r)
signals.sort(key=lambda r: r["_ts"])

# dedup mesmo mint <10min
dedup, last = [], {}
for s in signals:
    if s["_ts"] - last.get(s["mint"], -1e18) >= 600:
        dedup.append(s)
        last[s["mint"]] = s["_ts"]
print(f"would_enter={len(signals)} dedup10min={len(dedup)} "
      f"pools_com_candle={len(candles_by_pool)}")
print("por perfil dedup:", dict(collections.Counter(s['profile'] for s in dedup)))


def simulate(sig, tp_pct, sl_pct, horizon_sec, slippage_pct=0.0):
    """Retorna retorno % bruto ou None sem cobertura de candle."""
    cs = candles_by_pool.get(sig["pool"])
    if not cs:
        return None
    entry = sig["swapPriceUsd"] * (1 + slippage_pct / 100)
    t0 = sig["_ts"]
    tp = entry * (1 + tp_pct / 100)
    sl = entry * (1 - sl_pct / 100)
    future = [c for c in cs if c[0] + 60 > t0 and c[0] <= t0 + horizon_sec]
    if not future:
        return None
    # cobertura: precisa candle perto do horizonte (gap = pool morto/drenado)
    for ts, o, h, l, c, v in future:
        if l <= sl:
            return -sl_pct, "SL"
        if h >= tp:
            return tp_pct, "TP"
    last_c = future[-1]
    if last_c[0] + 60 < t0 + horizon_sec - 60:
        # sem candle ate o horizonte: sai no ultimo close disponivel
        return (last_c[4] / entry - 1) * 100, "TEMPO_SEM_CANDLE"
    return (last_c[4] / entry - 1) * 100, "TEMPO"


def stats(rets_sol):
    if not rets_sol:
        return "n=0"
    wins = sum(1 for x in rets_sol if x > 0)
    return (f"n={len(rets_sol)} win={wins/len(rets_sol)*100:.0f}% "
            f"media={statistics.mean(rets_sol):+.6f} "
            f"mediana={statistics.median(rets_sol):+.6f} "
            f"soma={sum(rets_sol):+.6f} pior={min(rets_sol):+.6f}")


def run(name, sigs, tp, sl, horizon, lot=0.10, rent=0.00005, slippage=0.0):
    out, motivos, sem_cobertura = [], collections.Counter(), 0
    for s in sigs:
        r = simulate(s, tp, sl, horizon, slippage)
        if r is None:
            sem_cobertura += 1
            continue
        ret_pct, motivo = r
        motivos[motivo] += 1
        out.append((s["_ts"], lot * ret_pct / 100 - rent))
    out.sort()
    vals = [v for _, v in out]
    half = len(vals) // 2
    print(f"\n{name} TP{tp}% SL{sl}% horiz{horizon}s lote{lot} rent{rent} slip{slippage}%"
          f" sem_cobertura={sem_cobertura} motivos={dict(motivos)}")
    print(f"  total : {stats(vals)}")
    if half >= 3:
        print(f"  1a metade (treino): {stats(vals[:half])}")
        print(f"  2a metade (teste) : {stats(vals[half:])}")
    # por dia
    by_day = collections.defaultdict(list)
    for ts, v in out:
        by_day[datetime.datetime.utcfromtimestamp(ts).strftime("%m-%d")].append(v)
    for d in sorted(by_day):
        print(f"  dia {d}: {stats(by_day[d])}")
    return vals


fluxo = [s for s in dedup if s["profile"] == "fluxo"]
nasc = [s for s in dedup if s["profile"] == "nascimento"]
osc_fren = [s for s in dedup if s["profile"] in ("oscilante", "frenetico")]

print("\n=== A) FLUXO-ONLY ===")
for tp, sl, hz in [(2, 3, 300), (1.5, 2, 300), (3, 3, 300), (2, 3, 600), (2, 2, 300)]:
    run("fluxo", fluxo, tp, sl, hz)
print("\n-- fluxo lote 0,05 / rent SPL / slippage --")
run("fluxo", fluxo, 2, 3, 300, lot=0.05)
run("fluxo SEM close ATA (rent afundado)", fluxo, 2, 3, 300, rent=0.000807)
run("fluxo", fluxo, 2, 3, 300, slippage=0.5)
run("fluxo", fluxo, 2, 3, 300, slippage=1.0)
run("fluxo", fluxo, 2, 3, 300, slippage=2.0)

print("\n=== B) NASCIMENTO JANELA CURTA ===")
for tp, sl, hz in [(2.5, 3, 120), (2, 2, 120), (4, 3, 120), (2.5, 3, 300), (2.5, 2, 120)]:
    run("nascimento", nasc, tp, sl, hz)
print("\n-- nascimento lote 0,05 / rent SPL / slippage --")
run("nascimento", nasc, 2.5, 3, 120, lot=0.05)
run("nascimento SEM close ATA", nasc, 2.5, 3, 120, rent=0.000807)
run("nascimento", nasc, 2.5, 3, 120, slippage=1.0)

print("\n=== C) OSCILANTE+FRENETICO (would_enter) ===")
for tp, sl, hz in [(2.5, 3, 300), (2, 3, 300), (3, 4, 300)]:
    run("osc+fren", osc_fren, tp, sl, hz)
