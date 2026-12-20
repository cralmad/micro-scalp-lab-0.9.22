# Replay de regras simples — 2026-12-20 (offline, sem tiro)

## Método
- Candles 1min GeckoTerminal dos pools de `would_enter`: **48/49 pools**
  (falha: TAYA; 2 episódios de 429 recuperados com backoff). Cache em
  `replay/candles/` (não commitado), coleta `replay/fetch-candles.py`.
- Sinais: 100 would_enter → 81 após dedup mesmo mint <10min
  (fluxo 29, nascimento 30, oscilante 13, frenético 8, capitulação 1).
- Entrada no preço do último swap (`swapPriceUsd`, proxy de fill);
  saída TP/SL pelo high/low intra-candle (ambos no mesmo candle = SL
  primeiro, pessimista) ou close no horizonte.
- Custo líquido com close de ATA (implementado 3253c7e/main 8526d32):
  fees do ciclo 0,00005 SOL; rent pago na compra e recuperado no
  close. Comparação sem close: 0,000807/trade.
- Fora-da-amostra: metade cronológica treino/teste + por dia. Limite:
  fluxo só tem sinais de 2026-12-19 — **não há OOS de outro dia**.

## A) Fluxo-only — único sobrevivente, sem OOS real
TP2% SL3% horizonte 300s, lote 0,10, com close ATA:
- total n=29, win 83%, média **+0,001350**, mediana +0,001950,
  soma **+0,039161 SOL**, pior −0,001199 (19 TP, 10 tempo, 0 SL)
- 1ª metade n=14 soma +0,014359; 2ª metade n=15 soma +0,024802
- lote 0,05: soma +0,018856. Sem close ATA: soma +0,017208
- slippage adverso: 0,5% → soma +0,029901; 1% → +0,017369
  (1ª metade ≈ 0); 2% → −0,012145 (morre)
- TP3%/300s soma +0,046357; TP2%/600s soma +0,045097
- Concentração: 15 mints, GEN 5 sinais, AGE/梁杰财 4 cada — sinais
  correlacionados da tarde de 19/12, regime único. Preços swap ×
  candle conferidos (ratio mediano 1,0023), sem artefato de preço.

## B) Nascimento janela curta — morto
TP2,5% SL3% 120s, lote 0,10, com close: n=29, win 45%,
média −0,000756, soma **−0,021922**, pior −0,003050 (15 SL).
Dia 19: +0,004928 (n=10); dia 20: −0,026851 (n=19) — OOS por dia
negativo. Todas as variantes TP/SL/horizonte/lote negativas;
slippage 1% soma −0,047530.

## C) Oscilante+frenético — morto
TP2,5% SL3% 300s: n=20, win 30%, soma **−0,028000**. Variantes
piores. Consistente com trades auditados executados.

## Veredito
- Nascimento, oscilante e frenético: **sem edge líquido** em replay
  e em execução auditada. Desenho atual morto nesses perfis.
- Fluxo-only: edge aparente com margem dentro da amostra e na
  metade cronológica, sobrevive a slippage de 0,5–1%, mas **sem
  validação fora-da-amostra de outro dia/regime** e com concentração
  em poucos mints. Não é prova suficiente para live-dry ainda.
- Próximo passo proposto (aguarda ordem do Adriano): coletar sinais
  fluxo em shadow puro (sem negociar) num dia novo e replayar; se
  repetir positivo com margem, propor confirmação live-dry 3/3
  fluxo-only com close de ATA. Sem isso, declarar morte completa.
