# micro-scalp-lab (paper default · live micro · grade DCA · Auto)

Bot TypeScript local para Solana: feed de preço, **grade DCA por fatias** ou **modo Automático (custo da operação)**, **paper** (default) ou **live** via Jupiter `/swap/v1` + Helius, ledger JSON/CSV, hard stop 60 min e kill-switch.

**Não é conselho financeiro.** Você pode **zerar** a carteira em live. Use só carteira dedicada com pouco SOL.

## Estratégia (confirmada)

1. **Start:** compra **imediata** o lote `INITIAL_BUY_USD` (não espera dump).
2. **Recompras:** queda `%` desde o preço da **última** compra (não do médio).  
   Ex.: buy `0.50` → `−4%` → `0.48` → `−6%` desde essa → `0.4512`.
3. **Venda LIFO:** se o mid sobe `X%` desde o fill **daquela** fatia (topo), dispara venda **só** dessa fatia; a anterior usa o gatilho dela.
4. **Após flat** (vendeu a última fatia): **não** compra de novo na hora. Aguarda queda `REENTRY_DROP_PCT` (default **4%**) desde o **fill da última venda**, então abre nova L1 e reinicia a ladder. Ver [`../regra-reentrada-apos-flat.md`](../regra-reentrada-apos-flat.md).
5. **Gate breakeven:** antes de vender, quote Jupiter sell → só executa se o **mínimo garantido** (`otherAmountThreshold`, não o `outAmount` esperado) ≥ custo da fatia + `SELL_FEE_BUFFER_SOL` + `MIN_PROFIT_SOL` (e `MIN_PROFIT_USD` se > 0). Idem gate Auto/pre-send. Se `%` bateu mas quote não passa → **HOLD** (não vende no prejuízo). Flatten de emergência (kill / `FLATTEN_*` / 2º Ctrl+C) ignora o gate.
6. **`%` e `$` por nível** (`REBUY_N_*` / `SELL_N_RISE_PCT`).
7. **Inventário = lista de fatias** (paper e live respeitam a mesma grade).
8. Notionals com **precisão** (`roundUsd`) e **clamps** `TRADE_USD_MIN` / `TRADE_USD_MAX` (teto hard = `TRADE_USD_MAX`, default **$2**).
9. **Ctrl+C / SIGINT:** por padrão **não** flatten lossy — para o bot, loga posição restante e como sair depois. Opcional: `FLATTEN_ON_EXIT=true`, `FLATTEN_FORCE=true` ou **2º Ctrl+C** (janela ~8s) para liquidar ciente do risco.

### Mapeamento fatia ↔ nível

| Fatia (nível) | Origem da compra | Gatilho de venda |
| --- | --- | --- |
| 1 | `INITIAL_BUY_USD` | `SELL_1_RISE_PCT` |
| 2 | `REBUY_1_DROP_PCT` + `REBUY_1_USD` | `SELL_2_RISE_PCT` |
| 3 | `REBUY_2_DROP_PCT` + `REBUY_2_USD` | `SELL_3_RISE_PCT` |
| N | `REBUY_(N-1)_*` | `SELL_N_RISE_PCT` |

Alias aceito: `EXIT_SLICE_N_RISE_PCT` = `SELL_N_RISE_PCT`.

## Modo Automático (`STRATEGY=auto`)

Recompra quando o **fill** cai **% sorteada** em `[AUTO_DROP_PCT_MIN, MAX]` vs fill da **última** compra (probe Jupiter/paper — **não** mid≠fill). Lucro = SOL da venda (líquido) **≥** custo da op (pagamentos+fees+rent ATA 1ª perna + compras manuais/seed) + feeBuf + `MIN_PROFIT_*` / piso Auto — **não** usa saldo da carteira. Teto: `AUTO_MAX_SOL` (default **0,05**). UI: **Automático** (lucro mín. + **Rodada única** + **Permitir recompras**). Start com ATA >0: seed inventário/custoOp, sem L1, sell-only até `AUTO_ALLOW_REBUYS`. Compra manual mid-session no mint → absorve no inventário. Sem `SELL_%`. Pós-flat: fecha ATA vazia; `AUTO_SINGLE_ROUND=true` → 1 LUCRO OP OK encerra. **L1 live (0.9.13):** confirm ambígua → checa sig/ATA; falha → retenta no `AUTO_L1_RETRY_COOLDOWN_MS` (nunca gruda FLAT só com heartbeat). **0.9.14:** quote sell retry (`fetch failed` ≠ soft-stop); `rpc_stale`+bag → soft-pause; fill sanity vs mid; auto-manual balance backoff. **0.9.15:** `POOL_ADDRESS` vazio → melhor par SOL do mint (Dex/Gecko). **0.9.16:** hard-fail se pool.base/quote ≠ `MINT` (manual + auto). **0.9.17–0.9.21:** pool/seed/UI collapse. **0.9.22:** `KILL_MIN_QUOTE_SOL` na UI (lado SOL do pool) + tooltips PT-BR em todos os campos. Doc: [`../kill-quote-ui-tooltips-0922.md`](../kill-quote-ui-tooltips-0922.md). Smoke: `npm run smoke:auto-gold`.

## Opportunity / padrão vencedor (`STRATEGY=opportunity`)

Desenhado da análise on-chain de 10 dias da carteira de referência (65 episódios): o token da oportunidade é lixo por definição — a proteção migra da "entrada segura" para **seleção do momento + saída cirúrgica**. Reusa a máquina Auto (custo da operação, sell-all 1tx, fecha ATA).

- **Entrada (nunca imediata):** candles 1m do pool (GeckoTerminal) + fluxo DexScreener (volume/txns m5/h1). Hard gates: volume 10min ≥ `OPP_MIN_VOL10_USD` (15k), tendência 10min > `OPP_MIN_TREND10_PCT` (−5%, anti-faca), dip entre `OPP_MIN_DIP_PCT` (5%) e `OPP_MAX_DIP_PCT` (45%) vs topo de 10min (anti-chasing/anti-colapso) e score ≥ `OPP_MIN_SCORE` (60) e burst mínimo (`OPP_MIN_BURST_VOL_ACCEL` 0,8x **ou** buy pressure m5 ≥ `OPP_MIN_BURST_BUY_PRESSURE` 55% — calibração do paper SAKURA, onde score 55 sem burst perdeu). Pós hard-stop: cooldown `OPP_STOP_COOLDOWN_MS` (5min) e 1ª reentrada só com score ≥ `OPP_POST_STOP_MIN_SCORE` (65), anti reentrada-vingança; pós take-profit, cooldown `OPP_TP_COOLDOWN_MS` (3min) anti chasing pós-win; burst só de buy pressure (sem aceleração de volume) exige score ≥ `OPP_WEAK_BURST_MIN_SCORE` (65) — calibração do paper LUIGI; burst exige aceleração de volume (`OPP_REQUIRE_VOL_ACCEL_BURST=true`, buy pressure não resgata — anti-preditiva nos snapshots de 2026-12-18). Score premia burst de fluxo — aceleração de volume/txns, buy pressure m5, higher-lows/green streak: fluxo chegando antes do preço refletir tudo (proxy, validar em paper; eventos `opp_snapshot` no ledger p/ calibrar).
- **Lote:** single-shot `OPP_BUY_SOL` (0,05); score ≥ `OPP_STRONG_SCORE` (75) → `OPP_BUY_SOL_STRONG` (0,10). Teto duro `AUTO_MAX_SOL` (suba p/ 0,12 p/ usar o lote forte; paper: `AUTO_PAPER_SOL_START` ≥0,2). Sem recompra (`OPP_ALLOW_REBUY=false`): DCA não salvou na amostra. Reentrada no mesmo mint só com padrão reconfirmado; fora da janela viva `OPP_REENTRY_WINDOW_MS` (30min), só score forte.
- **Saída (força venda, gate de lucro não bloqueia):** TP líquido `OPP_TAKE_PROFIT_PCT` (+5,5% vs custo), hard stop `OPP_STOP_LOSS_PCT` (−8%), time-stop `OPP_TIME_STOP_MS` (12min), trailing (arma +8%, devolve 4pp) e proteção breakeven (arma +4%, sai se voltar a +0,5%). Na amostra: >15min de exposição = 15% win; loss mediano −13,9% vs win mediano +6,3%.
- **Afrouxado no opp (só defaults, valor explícito manda):** `MIN_LIQ_USD` 8000→3000, `KILL_MIN_QUOTE_SOL` 30→5, `MAX_IMPACT_PCT` 1→3, `MAX_SLIPPAGE_BPS` 100→300, `ROUND_TRIP_MAX_LOSS_PCT` 10→15; lote governado por tetos SOL (sem clamp `TRADE_USD_MAX`); `SOL_PRICE_USD` refrescado via Jupiter Price. **Não afrouxa:** triagem anti-honeypot (freeze/delegate/hook = saída impossível), simulação pré-send, allowlist Jupiter, kill de queda de liquidez/drawdown.
- Smoke: `npm run smoke:opportunity`. **Valide em paper** (score é hipótese in-sample de ~2 dias efetivos) antes de live.

## Segurança (leia)

- **`MODE=paper` é o default** — não assina, não gasta SOL.
- **`MODE=live` = dinheiro real.** Exige `HELIUS_RPC_URL` + `PRIVATE_KEY` (ou `SOLANA_PRIVATE_KEY`, base58). Sem key → dry-run parcial (monta `/swap`, não envia).
- **Nunca** cole a private key no chat, Discord, e-mail ou print. O bot **não loga** a chave.
- `.env` está no `.gitignore` — não versionar.
- Preferimos Jupiter **`/swap/v1/quote` + `/swap/v1/swap`**. **Não** usamos Ultra `/order` (Swap v2): tokens &lt;24h costumam ter **platform fee alta**.
- **Impacto:** `priceImpactPct` da Jupiter é **fração 0–1** (0,02 = 2%); o bot converte p/ percentual antes de comparar com `MAX_IMPACT_PCT`. Quote com `outAmount` zero/ausente ou impacto inválido é rejeitada (nunca tratada como impacto 0).
- **Triagem de mint (boot):** valida PublicKey, lê **decimals reais** via RPC e bloqueia freeze authority ativa, permanent delegate, transfer hook e default account state frozen (Token-2022). Mint authority ativa = aviso forte. Override consciente: `ALLOW_RISKY_MINT=true`. Em live, **round-trip** Jupiter (compra→venda hipotéticas pelo mínimo garantido) antes da 1ª compra; perda estimada &gt; `ROUND_TRIP_MAX_LOSS_PCT` (default 10%) bloqueia.
- **Assinatura menos cega:** hosts Jupiter em allowlist HTTPS (`ALLOW_UNTRUSTED_JUPITER_HOST=true` é o override), eco da quote conferido (mints/amount), fee payer da tx deve ser a wallet e `simulateTransaction` roda antes do send live (`SKIP_TX_SIMULATION=true` só emergência).
- **Contabilidade live:** fill usa deltas reais da tx confirmada (`meta` pre/post balances + fee) quando disponíveis; sem meta, fee conhecida (base+tip+priority reportado). Fee venue modelada **não** é somada no live (o `outAmount` já é líquido de fee de AMM — era dupla contagem).
- **Feed:** todo fetch externo tem timeout (`HTTP_TIMEOUT_MS`, default 8s). Tick stale ou sem liquidez confiável **não** é re-carimbado como fresco: compras bloqueadas (sell/hold seguem) e kill de liquidez não usa dado velho.

## Docs (Context)

- Guia do zero: [`../guia-executar-bot-node-local.md`](../guia-executar-bot-node-local.md)
- Plano técnico: [`../plano-implementacao-bot-local.md`](../plano-implementacao-bot-local.md)
- Plano UI + SQLite: [`../plano-ui-sqlite.md`](../plano-ui-sqlite.md)
- Modo Auto: [`../modo-auto-custo-operacao.md`](../modo-auto-custo-operacao.md) · revisão [`../revisao-auto-090.md`](../revisao-auto-090.md)

## UI local (Express + SQLite via sql.js) — paper|live

```bash
npm install
npm run ui
# Browser: http://127.0.0.1:8787
# Salvar config → SQLite (data/lab.sqlite)
# MODE paper|live → Start (live pede confirmação: dinheiro real / carteira dedicada)
# Stop = SIGINT sem flatten lossy
```

- Persistência SQLite com **sql.js** (WASM) — **não** precisa de Python nem Visual Studio Build Tools no Windows. Escrita atômica (temp+fsync+rename), backup `.bak` da versão anterior, lock interprocesso `.lock` e dirty tracking (close/rollback sem escrita local não sobrescreve o outro processo). **Resíduo:** sql.js é snapshot em memória por processo; se UI e motor carregam a mesma base e ambos escrevem, o último persist ainda pode apagar a escrita do outro (lost update — o lock serializa a gravação, não faz merge). Correção completa = escritor único/SQLite nativo. O `.bak` permite recuperação manual.
- **Segurança da UI:** validação estrita de `Host`/`Origin`, header CSRF obrigatório em POST/PUT/DELETE, headers de segurança (CSP etc.) e `Cache-Control: no-store` nas APIs. Bind default `127.0.0.1`; bind externo (`UI_HOST=0.0.0.0`) é **recusado sem `UI_TOKEN`**. Com `UI_TOKEN`, abra `http://127.0.0.1:8787/?token=<token>` uma vez (frontend guarda e envia Bearer).
- **Sessão única:** máquina de estados `idle|starting|running|stopping` com lock síncrono — dois starts concorrentes spawnam **um** filho. Stop só libera após exit confirmado; processo órfão de UI anterior ainda vivo bloqueia novo start (inclusive live) até ser encerrado manualmente.
- Node **LTS 20 ou 22+** recomendado; Node 26 também ok com sql.js (sem prebuild nativo).
- `PRIVATE_KEY` / `HELIUS_RPC_URL` **nunca** no formulário — só `.env` server-side. Live sem key/Helius → erro claro na UI (`LIVE_DRY_RUN=true` no `.env` permite dry-run).
- Live na UI exige checkbox de confirmação. Paper continua o default.
- CLI `npm run paper` / `npm run live` intactos — a UI spawna o mesmo motor com knobs do SQLite + MODE do pedido.
- **Logs:** console ao vivo = só a sessão atual; botão **Copiar log da última sessão** lê `data\<sessionId>.log` (stdout capturado) — não mistura sessões anteriores.
- Smoke: `npm run smoke:db` · `npm run smoke:ui` · `npm run smoke:ui-live-dry` · `npm run smoke:feed`

## API Muse (tempo real + freio)

Leitura ao vivo da rodada (state/eventos/journal/SSE) e comandos de freio
(pausar entradas, vetar mint, parar rodada) com token próprio
`MUSE_API_TOKEN`, separado do `UI_TOKEN`: não inicia live nem compra/vende.
Setup, rotas e segurança (Tailscale, nunca expor na internet):
[`docs/MUSE-API.md`](docs/MUSE-API.md). Smoke: `npm run smoke:muse-api`.

## Paper (recomendado primeiro)

```bash
cp .env.example .env   # só secrets/RPC; mint/grade → UI (npm run ui) ou defaults
npm install
npm run paper          # força MODE=paper (mesmo se .env tiver MODE=live)
# Parar: Ctrl+C  → sem flatten lossy por padrão (loga posição se houver)
# Opcional: FLATTEN_ON_EXIT=true / 2º Ctrl+C para liquidar ciente do risco

# Smoke offline da matemática da grade (sem rede):
npm run smoke:grid-math
```

Node **≥ 20** (LTS 20/22+; 26 ok). Logs em `data/session-*-trades.csv` e `*.jsonl` (coluna `sliceLevel`). `npm install` **não** compila addons nativos de SQLite.

`npm run paper` **sempre** sobe em paper — o script força `MODE=paper` e o `.env` com `MODE=live` **não** sobrescreve.

## Live (só depois do paper)

1. Crie uma **carteira dedicada** (Phantom / Solana CLI) — não use a principal.
2. Financie com **pouco SOL** (fees + ordens de $1–2).
3. No `.env` (só secrets/RPC; mint/grade já na UI/SQLite ou defaults do bot):

```bash
MODE=live
HELIUS_RPC_URL=https://mainnet.helius-rpc.com/?api-key=SUA_KEY
PRIVATE_KEY=   # base58 da carteira dedicada — NUNCA compartilhe
# LIVE_DRY_RUN=true   # opcional: monta tx sem enviar
```

4. `npm run live` · parar com **Ctrl+C** (**sem** flatten lossy por padrão — loga posição restante). Para liquidar no exit: `FLATTEN_ON_EXIT=true` / `FLATTEN_FORCE=true` (env opcional) ou **2º Ctrl+C**.
5. **Confirmação live:** após send, o bot confirma com `getSignatureStatuses` / `getTransaction`. Se a sig der *expired*, checa **sig + saldo do mint** antes de declarar falha (token sumiu = venda OK; token ↑ = compra OK / seed; ainda lá = retry com quote+swap fresco + priority fee↑, até `LIVE_SWAP_RETRIES`). **Não** marca inventário FLAT nem encerra a sessão só porque uma sig expirou com o token ainda presente. A sig final confirmada vai no log/`slice_close`.
6. **Sell preflight (v0.9.1+):** antes do Jupiter Route, lê saldo on-chain do mint. Se `0` → descarta fatia fantasma (sem retry). Se `tokensRaw` da fatia &gt; saldo → **clamp** (v0.9.2: respeita reserva das outras fatias — não zera o mint inteiro). Fatia só sai do inventário **após** sell OK — heartbeat não mostra FLAT no meio do swap.
7. **Anti-perda live (v0.9.2):** sem retry cego em `6024`/erros definitivos; cooldown entre sells após falha; circuit `LIVE_EXEC_FAIL_MAX` → kill **sem** flatten; `SESSION_MAX` respeita `KILL_FLATTEN` (default off); reconcile inventário↔saldo após sell. Ver [`../auditoria-live-anti-perda.md`](../auditoria-live-anti-perda.md) · [`../jupiter-0x1788-insufficient-funds.md`](../jupiter-0x1788-insufficient-funds.md).
8. **Auto sell-all (v0.9.5+):** live = **uma** venda do saldo on-chain (quote Jupiter fresco + revalidação do gate imediatamente antes do send). Não vende LIFO fatia a fatia reusando o mesmo `quoteSellAll`. Se residual/fallback, aborta após N fatias quando SOL acum + quote fresco do resto não cobre custo+margem.
9. **Retry sell Auto (v0.9.6):** em cada attempt do `LIVE_SWAP_RETRIES`, novo quote+/swap; se o quote fresco não cobre custo+margem → **abort hold** (sem re-send). Não reutiliza tx/quote antigo após expire/slippage.
10. **Rent ATA + lucro mín. (v0.9.7):** na 1ª buy que cria ATA do mint, rent entra no `custoOp` (sem double-count no rebuy). Após sell-all flat, **fecha ATA vazia** (Token/Token-2022; follow-up — Jupiter VersionedTx sem append seguro) e loga SOL recuperado; conta Pump AMM user **não** é fechada. Painel Auto: **lucro mínimo p/ venda do total** (`MIN_PROFIT_SOL` / `MIN_PROFIT_USD`).
11. **RPC stale (v0.9.8):** kill `rpc_stale` se RPC sem OK há mais que `RPC_STALE_MS` — default **60s** (antes ~30s). Knob env + UI (Sessão / risco).
12. **Rodada única (v0.9.9):** painel Auto — `AUTO_SINGLE_ROUND`. ON = após 1 sell-all lucrativo (LUCRO OP OK / gate ok) **encerra a sessão** (sem reentrada / novas compras). OFF = FLAT + wait reentry (comportamento atual).
13. **TRADE_USD_MAX configurável (v0.9.10):** teto hard por ordem em live deixou de ser $2 fixo — usa o knob `TRADE_USD_MAX` (env + UI; default **$2**). Ex.: `TRADE_USD_MAX=4` libera `AUTO_BUY` 0.04 SOL ≈ $2.8.
14. **L1 buy resilience (v0.9.13):** FLAT Auto retenta L1 no `AUTO_L1_RETRY_COOLDOWN_MS` após fail; confirm ambígua consulta sig+ATA (tokens → seed inventário); erros classificados (timeout/0x1788/slip/rpc) com recovery distinta; buy ambíguo/slip/rpc **não** dispara `LIVE_EXEC_FAIL_MAX`. Ver [`../live-buy-resilience-0913.md`](../live-buy-resilience-0913.md).
15. **Sell/RPC hold (v0.9.14):** quote Jupiter com retry (`fetch failed` não soft-stop c/ bag + `AUTO_MAX`); `rpc_stale` com inventário → soft-pause (timeout ×`RPC_STALE_HOLD_MULTIPLIER`, tenta sell, resume no RPC; `KILL_FLATTEN` false); fill sanity rejeita/corrige fills absurdo vs mid; auto-manual detect soft em falha de balance. Ver [`../sell-rpc-hold-0914.md`](../sell-rpc-hold-0914.md).
16. **Pool auto (v0.9.15):** `MINT` obrigatório; `POOL_ADDRESS` opcional. Vazio → resolve melhor par SOL (DexScreener `/tokens` / Gecko pairs; maior liq SOL, prefer pump/raydium). Falha clara se não achar — não inicia sessão cega. Override = colar pool. Ver [`../pool-auto-mint-0915.md`](../pool-auto-mint-0915.md).
17. **Pool↔mint guard (v0.9.16):** boot/UI hard-fail se `POOL_ADDRESS` (manual ou auto) tiver base/quote Dex ≠ `MINT`. Evita mid/liq de outro token com Jupiter no mint informado. Ver [`../mint-pool-guard-0916.md`](../mint-pool-guard-0916.md) · [`../analise-token-errado-20261202.md`](../analise-token-errado-20261202.md).
18. **Pool stale (v0.9.17):** ao mudar `MINT`, UI/BD zeram `POOL_ADDRESS`; Save/Start rejeitam mismatch; `GET /api/config` limpa pool Dex ≠ mint residual. Ver [`../pool-stale-mint-0917.md`](../pool-stale-mint-0917.md).
19. **Seed custo parcial (v0.9.18):** se txs recentes cobrem só parte do `tokensRaw` (`tok+` &lt; saldo), escala SOL gasto pro-rata (ou mid no buraco se cobertura &lt;10%). Ver [`../analise-seed-prejuizo-qi-20261203.md`](../analise-seed-prejuizo-qi-20261203.md).
20. **Seed trust hard (v0.9.19):** cobertura tok+ &lt; 99,5% / só mid / custo 0 → **bloqueia sell-all por lucro** até `SEED_COST_SOL` / `SEED_ACCEPT_ESTIMATE`. Ver [`../seed-audit-hard-0919.md`](../seed-audit-hard-0919.md).
21. **Seed cov completa (v0.9.20):** se tok+ ≥99,5% e txs &gt;0 → `custoOp` = max(txs, walletΔ); mid×pad **só** em gap/incerto (não acima das txs). Ver [`../seed-cost-full-coverage-0920.md`](../seed-cost-full-coverage-0920.md).
22. **UI colapsável (v0.9.21):** **Sessão** e **Trades (SQLite)** em `<details>` fechados por padrão. Ver [`../ui-session-trades-collapse-0921.md`](../ui-session-trades-collapse-0921.md).
23. **Kill quote + tooltips (v0.9.22):** `KILL_MIN_QUOTE_SOL` (default 30, lado SOL do pool ≠ USD) na UI Sessão/risco; `title`/`data-tip` em todos os campos. Ver [`../kill-quote-ui-tooltips-0922.md`](../kill-quote-ui-tooltips-0922.md).

## Knobs principais

| Knob | O que faz | Default |
| --- | --- | --- |
| `MODE` | `paper` \| `shadow` \| `live` | `paper` |
| `MINT` | Mint Solana (**obrigatório**) | pup (estudo) |
| `POOL_ADDRESS` | Pool do feed; **vazio = auto** melhor par SOL | *(auto)* |
| `INITIAL_BUY_USD` | Lote inicial (compra no start) | `1.5` |
| `REBUY_N_DROP_PCT` / `REBUY_N_USD` | Ladder de recompra | `4/$1.5`, `6/$2` |
| `SELL_N_RISE_PCT` | Alta % p/ disparar venda fatia N (LIFO; desde **fill**) | `8` |
| `REENTRY_DROP_PCT` | Após flat: queda % desde fill da última venda p/ nova L1 | `4` |
| `REBUY_COOLDOWN_MS` | Cooldown entre rebuys (anti-cascata) | `15000` |
| `MAX_REBUYS_PER_DUMP` | Máx. rebuys até sell/recovery (`0`=off) | `1` |
| `DUMP_RECOVERY_PCT` | Mid +X% desde fill zera contador de dump | `2` |
| `MIN_LIQ_USD` | Kill se liquidez &lt; este | `8000` |
| `KILL_FLATTEN` | Kill **e** SESSION_MAX fazem flatten lossy (`false`=só para) | `false` |
| `USE_SELL_BREAKEVEN_GATE` | Quote Jupiter sell ≥ custo+margem antes de vender | `true` |
| `MIN_PROFIT_SOL` | Lucro líquido mín. em SOL p/ venda / sell-all Auto (0 = grade BE; Auto piso 1% custo) | `0` |
| `MIN_PROFIT_USD` | Lucro líquido mín. em USD p/ venda / sell-all Auto (0 = off) | `0` |
| `AUTO_SINGLE_ROUND` | Auto: 1 lucro (sell-all OK) encerra sessão; `false`=FLAT+reentrada | `false` |
| `SELL_FEE_BUFFER_SOL` | Buffer fee rede/tip na venda | `0.0001` |
| `FLATTEN_ON_EXIT` | Ctrl+C faz flatten (pode ser lossy) | `false` |
| `FLATTEN_FORCE` | Igual — força liquidação no exit | `false` |
| `SOL_PRICE_USD` | SOL↔USD p/ paper / sizing | `150` |
| `TRADE_USD_MIN` / `TRADE_USD_MAX` | Clamp por ordem (teto hard = MAX; default seguro $2) | `1` / `2` |
| `MAX_DRAWDOWN_USD` | Kill se PnL ≤ −este | `5` |
| `RPC_STALE_MS` | Kill `rpc_stale` se RPC sem OK há mais que este (ms); c/ bag → soft-pause após × multiplier | `60000` |
| `RPC_STALE_HOLD_MULTIPLIER` | Estende stale antes do soft-pause com inventário aberto | `3` |
| `JUPITER_QUOTE_RETRIES` | Tentativas quote Jupiter em rede/429/5xx | `3` |
| `FILL_SANITY_MAX_RATIO` | Razão máx. fill/mid ao gravar fatia (acima → corrige) | `10` |
| `SESSION_MAX_MS` | Hard stop (teto 60 min) | `3600000` |
| `MIN_LIQ_USD` / `LIQ_DROP_PCT` | Kill liquidez | `5000` / `25` |
| `USE_JITO_TIP` | Tip Jito capped | `false` |
| `LIVE_SWAP_RETRIES` | Tentativas quote+swap fresco se expire/ambíguo/slippage | `3` |
| `LIVE_RETRY_BACKOFF_MS` | Backoff base entre retries (classificado por erro) | `1500` |
| `LIVE_CONFIRM_TIMEOUT_MS` | Timeout poll de confirmação de sig | `45000` |
| `LIVE_EXEC_FAIL_MAX` | Circuit: N falhas terminais live → kill sem flatten (buy ambíguo/slip/rpc não conta) | `3` |
| `LIVE_SELL_COOLDOWN_MS` | Pausa sells após falha terminal (anti fee-drain) | `12000` |
| `AUTO_L1_RETRY_COOLDOWN_MS` | Auto FLAT: cadência entre retries de L1 após fail | `10000` |
| `LIVE_PRIORITY_FEE_CAP_LAMPORTS` | Teto de priority fee nos retries (escalate) | `200000` |
| `HTTP_TIMEOUT_MS` | Deadline de fetch externo | `8000` |
| `TICK_MAX_AGE_MS` | Idade máx. de tick p/ comprar (stale = só sell/hold) | `15000` |
| `ALLOW_RISKY_MINT` | Override da triagem anti-honeypot do mint | `false` |
| `ROUND_TRIP_MAX_LOSS_PCT` | Perda máx. estimada no round-trip pré-compra live | `10` |
| `UI_TOKEN` | Token da UI (obrigatório p/ bind não-loopback) | *(vazio)* |

## Estrutura

```text
src/
  index.ts                 # loop sessão + grade
  config.ts                # .env + ladder + clamps + assertModeSafe
  wallet.ts                # keypair base58 (sem logar key)
  market/                  # Dex (retry+pair) / Gecko (base_token_price) / Jupiter price v3 + quote
  signals/rules.ts         # evaluateGrid (initial / rebuy / LIFO sell)
  risk/inventory.ts        # inventário = lista de fatias
  risk/breakeven.ts        # gate: quote sell vs custo SOL + MIN_PROFIT_*
  risk/kill-switch.ts
  execution/paper.ts       # fills simulados
  execution/jupiter-build.ts  # /swap/v1 quote+swap (não /order)
  execution/sender.ts      # assina + Helius + confirm status/tx (+ tip cap)
  execution/live.ts        # orquestra live / dry-run + retry + saldo mint
  execution/tx-deltas.ts   # deltas reais da tx confirmada (fee/ΔSOL/Δmint)
  jupiter-quote-parse.ts   # parse/validação quote (impacto fração→%, threshold, eco, allowlist)
  risk/mint-screen.ts      # triagem anti-honeypot + decimals reais + round-trip
  execution/ata-close.ts   # fecha ATA vazia pós sell-all (Token/Token-2022)
  ledger/                  # JSONL + CSV + sink SQLite opcional (sql.js, SQLITE_PATH)
ui/
  server.ts                # Express localhost (paper|live)
  security.ts              # Host/Origin/CSRF/UI_TOKEN/bind
  db.ts / knobs.ts / session-manager.ts  # sessão única idle|starting|running|stopping
  public/                  # form HTML Start/Stop paper|live
scripts/grid-math-smoke.mjs
scripts/db-smoke.mjs
scripts/ui-smoke.mjs
scripts/p0-security-smoke.mjs  # smoke:p0 offline (impacto/UI/sessão/mint/deltas)
```
