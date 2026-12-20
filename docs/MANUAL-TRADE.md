# Trade manual + dossiê para aprendizado de IA

Entrada manual de oportunidade: o Adriano insere o mint e os parâmetros,
a feature seleciona o pool canônico (atividade/volume, quote SOL
preferencial mas não-SOL aceito), executa/monitora e registra **tudo**
do início ao fim para evoluir Discovery e Executor. Isto é instrumento
de coleta/aprendizado — não promete edge.

## Como usar (UI)

`npm run ui` → aba **Manual**:

1. Inicie o processo manual: **Paper**, **Live-dry** ou **LIVE REAL**
   (confirmação digitando `LIVE`). Manual e automático não rodam juntos.
2. Preencha o formulário e clique **Adicionar oportunidade** (pode
   adicionar até 3 slots com o processo rodando; mint duplicado é recusado).
   - Valor da primeira compra (SOL) — obrigatório.
   - % de lucro mínimo — obrigatório. Vende tudo quando o líquido estimado
     da venda (quote executável − taxas + rent do close de ATA quando pago
     neste ciclo) ≥ custo total real acumulado × (1 + %/100).
   - % de recuo p/ primeira compra — opcional; vazio/0 = imediata. Recuo é
     a queda desde o **maior preço observado após o start**.
   - Valor/quantidade/range de recompra automática — opcionais; sem valor,
     não há recompra automática. Dispara com a queda desde a última compra
     **dentro** do range [min,max]%; salto além do max não recompra fora do
     range (evento `recompra_fora_do_range`, só volta se retornar ao range).
   - Stop Loss % — obrigatório; mesma base do lucro (posição inteira).
   - **Apenas vender** — ignora compra/recuo/recompra; exige mint + lucro +
     SL. Adota o saldo da carteira (base: dossiê aberto anterior →
     reconstrução on-chain desde o último saldo zero → `basis_unknown`
     com o valor líquido atual). Sem saldo = erro, sem slot.
3. Bandeira absoluta (freeze/mint authority ativa, isSus, top holders
   ≥60%) não bloqueia — exige **confirmação extra** no slot. Honeypot sem
   rota de venda no quote pré-compra é recusado (impossibilidade de saída).
4. Cada slot ocupado tem **Vender agora** e **Recompra** (modal com valor
   SOL), sempre com confirmação. Recompra manual não consome a automática.
5. **Parar manual** para de monitorar e **não vende**; o dossiê fica aberto
   e retomável ao reiniciar o processo manual (ou via Apenas vender).
   Sem limite de tempo de exposição; drenagem detectada força saída.

Compras/vendas feitas direto na carteira são detectadas (saldo +
assinaturas da carteira monitorada) e atualizam quantidade, custo-base,
última compra e o slot (`external_buy/sell/transfer`). Carteira monitorada:
live real = chave local; paper/live-dry = `MANUAL_WATCH_WALLET` ou a
carteira derivada da `PRIVATE_KEY` se existir; sem carteira conhecida, a
UI/dossiê registram que trades externos não são detectáveis.

CLI equivalente: `npm run manual -- --mode paper|live-dry|live`.

## Dossiê (data-manual/<id>/, id = timestamp+mint curto)

- `dossier.json` — resumo vivo: parâmetros, pool escolhido + **todos os
  candidatos e motivo da escolha**, metadados token/pool, snapshot de
  risco/audit (authorities, organic, wash, concentração, isSus),
  **contrafactual do Discovery automático** (perfil/score/fails/veto e se
  o fluxo-only entraria), posição/custos, resultado final, forward.
- `events.jsonl` — append-only, `schemaVersion`, `seq`, `ts` parede +
  `tsMs` + `monoMs`: criação, decisões de compra/venda **com a conta
  completa** (quote, líquido estimado, custo-base, alvo/piso), fills
  (assinatura, quote vs fill/slippage, impacto, rota, fees, rent),
  recompras dentro/fora do range, trades externos, comandos manuais e
  acks, erros/retries, mudanças de pool/liquidez, drenagem, fechamento,
  forward pós-saída.
- `snapshots.jsonl` — série temporal a cada poll (~5s) enquanto o slot
  está aberto: preço do pool + fonte/frescura, liquidez/reserves,
  volume/txns (m5/h1), features de candles 1/5/15min (tendência,
  amplitude, lateralidade=efficiency3, posição no range, micro-dip,
  buy pressure, volAccel), divergência decisão×último swap, quote de
  venda executável, PnL não-realizado líquido, distâncias p/ lucro/SL/
  recompra, tempo exposto. Pós-saída: forward em 1/5/15/60min
  (`kind: forward_pos_saida`), mesmo com o slot liberado; processo parado
  antes marca `forward_incompleto` e a retomada coleta atrasado rotulado.

Fechamento: resultado líquido auditado (delta SOL real em live; quote
executável rotulado em paper/live-dry), MFE/MAE, drawdown máximo, tempo
exposto, motivo de saída.

Estado/retomada: `data-manual/manual-state.json` (slots abertos, forwards,
comandos processados) + `state.json` (UI) + `commands.json` (fila
idempotente UI→executor, TTL 120s). Reiniciar retoma sem duplicar compra.

## Exportação para IA

`npm run manual:export` compila `data-manual/export/`:

- `dataset.jsonl` / `dataset.csv` — uma linha por oportunidade: parâmetros,
  features na decisão, contrafactual automático, risco/audit e labels
  (resultado, MFE/MAE, drawdown, forward 1/5/15/60min).
- `resumos/<id>.md` — resumo legível por dossiê.
