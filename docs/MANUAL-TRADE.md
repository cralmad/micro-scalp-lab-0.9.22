# Trade manual + dossiê para aprendizado de IA

Entrada manual de oportunidade: o Adriano insere o mint e os parâmetros,
a feature seleciona o pool monitorado pelo score de confiança
(atividade efetiva anti-wash, ver abaixo), executa/monitora e registra **tudo**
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
     neste ciclo) ≥ custo total real acumulado × (1 + %/100). O lucro é
     garantido **no fill**, não só na decisão: a venda carrega um piso de
     execução (minOut) ancorado no alvo, o executor requota imediatamente
     antes de enviar com slippage apertado para o threshold cair no piso,
     e quote fresco abaixo do piso **não envia** — posição mantida, evento
     `venda_lucro_abaixo_do_piso`, slot mostra "aguardando piso" e reavalia
     no próximo ciclo (caso InkLaunch live 2026-12-20: decisão +7,05%,
     fill abaixo do custo). Tx que degrada reverte e requota enquanto o
     quote fresco pagar o alvo. Stop-loss, drenagem e **Vender agora**
     não têm piso — sair é prioridade. O TP do automático usa o mesmo
     piso (slot restaurado se o quote degradar abaixo do alvo).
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
   SOL), sempre com confirmação. Recompra manual **consome uma recompra
   automática restante** (floor 0), mas não tem limite: esgotadas as
   automáticas, a manual segue permitida. A recompra automática mede o
   recuo do range desde a **última compra/recompra** — automática,
   manual, Comprar agora ou externa detectada (referência atualizada em
   todos os caminhos). Evento `recompra_manual_executada` registra
   quantas automáticas restaram depois.
   Slot aguardando recuo da 1ª compra tem **Comprar agora (ignora recuo)**:
   compra o valor da primeira compra imediatamente, independente do recuo,
   da divergência executável e do pause da API Muse — ordem manual do
   dono, registrada no dossiê como `primeira_compra_manual`.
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
  está aberto: preço do pool + fonte, idade do fetch e **idade do dado**
  (`priceDataAgeMs`/`priceUnchangedMs`), liquidez/reserves, volume/txns
  (m5/h1), features de candles 1/5/15min com idade do verdict, último
  swap com idade recalculada, quote de venda executável reaproveitado do
  ciclo de decisão (`reusedForSnapshot`, sem chamada extra à Jupiter),
  PnL não-realizado líquido, distâncias p/ lucro/SL/1ª compra/recompra,
  **divergência pool monitorado × preço executável**, alerta de rota e
  degradação de dados, tempo exposto. Pós-saída: forward em 1/5/15/60min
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

## API Muse no manual (leitura + freio)

Com `MUSE_API_TOKEN` forte (≥24 chars) no `.env`, a API Muse enxerga o
manual além do automático (mesmo token/auth; token não compra, não vende,
não adiciona oportunidade e não muda parâmetros):

- `GET /api/muse/health` — inclui `process.kind` (`auto`/`manual`),
  `manualRunning`, `manualStateAgeMs`, `manualMode`, `manualMuse`.
- `GET /api/muse/manual/state` — `state.json` manual completo (slots,
  parâmetros, posição/PnL, `commandAcks`) + frescor e processo.
- `GET /api/muse/manual/dossiers` — lista de dossiês (id, mint, símbolo,
  status, criado/atualizado/fechado, resultado), sem snapshots.
- `GET /api/muse/manual/dossier?id=<id>&tail=100&snapTail=20` —
  `dossier.json` + cauda de `events.jsonl` (teto 500) e de
  `snapshots.jsonl` (teto 50). Id fora do diretório/`../` é recusado.
- `POST /api/muse/command` com `pause_entries`/`resume_entries` vale
  para o processo que estiver rodando (campo opcional
  `target: "manual"|"auto"` força o destino). No manual, pausar bloqueia
  novas oportunidades (exceto apenas-vender), a primeira compra e a
  recompra automática — **não** bloqueia saídas por lucro/SL/drenagem,
  os botões Vender agora/Recompra do dono nem trades externos.
  `minutes` opcional agenda auto-resume. O ack aparece em
  `commandAcks` do `manual/state`, o estado pausado em `state.muse` e
  na UI (badge "Entradas manuais pausadas pela API Muse"), e o evento
  vai para o dossiê de cada slot aberto. `veto_mint`/`stop_round`
  seguem exclusivos do automático.

## Divergência pool monitorado × rota de execução

Correção pós-primeiro dossiê real (RUNES 2026-12-20: recuo 2,51% no pool
monitorado, fill só 0,56% abaixo do anterior; venda com preço implícito
~13% acima do pool):

- Toda decisão/fill/snapshot registra `divergence` (preço do pool, preço
  executável implícito do quote/fill, divergência %) e os pools da rota
  com liquidez conhecida.
- **Recompra automática** exige o recuo dentro do range também no preço
  executável (quote de compra do valor da recompra, desde o último fill).
  Recuo só no pool gera `recompra_recusada_divergencia`, não consome a
  recompra e reavalia em 15s. Recompra manual do dono é isenta.
- **Primeira compra com recuo**: preço executável acima do topo de
  referência (recuo executável negativo) não compra neste ciclo
  (`primeira_compra_recusada_divergencia`, tentativa não consumida).
  Recuo 0/imediata não é recusado por divergência.
- **Alerta de rota** (`alerta_rota_execucao`, campo no slot/UI): impacto
  >1% ou pool da rota com liquidez conhecida <10% da liquidez do pool
  monitorado. Alerta e registro apenas — nunca bloqueia a ordem manual.
- `risco_e_contrafactual` só é gravado quando campo material muda
  (`changedFields` no evento); reavaliação idêntica não duplica.
- Candles insuficientes/falha durante a exposição gera
  `degradacao_dados_candles` e campo `dataDegradation` no state/UI, sem
  derrubar posição nem os gatilhos de quote; recuperação gera
  `dados_candles_recuperados`.
- **Candles de pool quote não-SOL**: o OHLCV do Gecko devolve por padrão
  o preço USD do base do pool na visão dele; quando o mint é o quote lá
  (ex.: ETHCH/WETH com base=WETH), a série vem no preço do outro token.
  A coleta valida a magnitude contra o spot do mint e, fora da
  tolerância, busca `token=quote` e só aceita validando contra o spot
  (evento único `candles_normalizados_lado_quote`; lado cacheado por
  pool). Nenhum lado validando = `candle_pool_invertido` uma vez +
  degradação explícita, sem repetir a cada poll. Vale manual, scanner
  automático e opportunity-feed. Inverter a série USD do outro token
  (1/close) não é normalização: fabrica preço e inverte a tendência.

## Seleção de pool anti-wash (quote exótico)

Correção pós-EIM1 live (2026-12-20: pool quote OPENAI com liq/vol wash
~US$28k venceu o pool SOL real de US$2,25k no score de atividade e o
gatilho de recuo disparou sobre preço de fachada):

- Pool monitorado (manual + Discovery automático) é escolhido pelo
  **score de confiança**: atividade (vol/txns/liq em log) sobre valores
  **efetivos** — quote major (SOL/USDC/USDT/WETH/WBTC, por mint) vale
  integral; quote exótico tem liq/vol descontados 90% (txns 75%) e
  penalidade. Wash não vence pool real só por volume fabricado.
- Penalidades adicionais: volume m5 maior que a liquidez (wash) e
  preço desviando >25% da mediana dos candidatos/majors. Pisos mínimos
  do Discovery valem sobre valores efetivos.
- Candidatos no dossiê/journal trazem `scoreBreakdown` decomposto
  (efetivos, componentes, bônus, penalidades, alertas). Pool escolhido
  quote exótico ou com liquidez < US$1k gera `alerta_selecao_pool` +
  campo no slot/UI — **alerta/registro, nunca bloqueio** da ordem
  manual. Só pool exótico disponível continua elegível com alerta.
- `pool_change` registra motivo, scores, alertas e impacto nos
  gatilhos: antes da 1ª compra o topo/recuo é recalculado do pool
  novo; em posição, a referência da última compra é mantida e o topo
  antigo é marcado contaminado.

Correção pós-primeiro live real (FROGBOY 2026-12-20: recebido on-chain
5.759.299.099 raw vs quote 5.701.826.572, +1,008%; a feature vendeu o
valor do quote e sobraram 57,47 tokens + rent preso):

- **Posição pelo delta real da ATA**: fill de compra live registra
  `quoteOutAmount`, `actualReceivedRaw` e a diferença %; a quantidade da
  posição é o recebido real (deltas da tx ou saldo pós−pré com retry),
  nunca o outAmount do quote. Custo total inalterado, preço médio
  recalculado pela quantidade real.
- Leitura pós-fill falhando: posição fica pelo quote com
  `posicao_nao_confirmada_onchain` (evento + state/UI) e o próximo poll
  de saldo reconcilia a diferença como `ajuste_fill_reconciliado` — não
  vira `external_buy` fantasma. Diferença absurda (>50%) segue para
  classificação externa.
- **Varredura de resíduo**: após venda total live, saldo além do
  baseline pré-oportunidade acima de poeira (>0,1% da posição e
  >~0,00005 SOL) é vendido antes do close da ATA
  (`residuo_pos_venda_detectado`/`varredura_residuo`, líquido no
  resultado). Poeira é registrada; resíduo não varrido gera
  `residuo_nao_varrido_alerta` + campo no resultado — dossiê nunca fecha
  com sobra relevante em silêncio. Rent só conta com close confirmado.
- Mesmo princípio no automático live (executor compartilhado + varredura
  na venda de slot e de entrada descartada, baseline pré-compra protege
  tokens pré-existentes do dono), sem mudar estratégia/gates.

## Diagnóstico por modo e limpar histórico (2026-12-20)

- **Diagnóstico nunca mistura simulação com live**: o realizado manual é
  separado em `summary.byMode` (paper / live-dry / LIVE REAL, cada um com
  PnL e nº de fechadas); transações novas são marcadas com o modo.
  Transação antiga sem modo: `dryRun=false` conta como live, `dryRun=true`
  como "simulação antiga (sem modo)" — paper × live-dry não dá para
  distinguir no registro velho. No automático o diagnóstico é da rodada
  (modo único) e o rótulo mostra o modo; em live real o valor é só o PnL
  real confirmado.
- **Limpar histórico** (botão em cada aba, com confirmação): arquiva,
  **nunca deleta** — dossiês fechados/cancelados e transações vão para
  `data-manual/arquivo/<data-hora>/`, journals/state do automático para
  `data-scanner-shadow/arquivo/<data-hora>/`. Slot aberto, posição viva e
  forward pendente são preservados (o ack/resposta diz quantos). Manual
  rodando: limpeza vai por comando ao executor; parado: a UI arquiva
  direto e zera o persistido (boot não recria histórico). Automático: só
  com a rodada parada. Depois de limpar, diagnóstico zera e as listas de
  transações/eventos esvaziam.
