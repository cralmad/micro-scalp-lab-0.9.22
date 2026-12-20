# API Muse — comunicação em tempo real com a feature

Objetivo: o Muse acompanha a rodada ao vivo (slots, PnL, eventos, journal)
e pode **frear** a feature quando vê prejuízo se formando — sem o dono
precisar enviar journal depois. Quem transaciona continua sendo a feature,
na máquina do dono, com a chave privada só lá.

## Escopo (deliberadamente estreito)

O token da API Muse (`MUSE_API_TOKEN`, separado do `UI_TOKEN`):

- **Lê**: estado completo, eventos do journal, journal da rodada, stream SSE.
- **Freia**: `pause_entries` (pausa entradas novas; slots abertos seguem
  TP/SL/drenagem normalmente), `resume_entries`, `veto_mint`/`unveto_mint`
  (bloqueia um mint por até 240min), `stop_round` (para a rodada; exige
  `closePositions` explícito: `true` vende tudo, `false` = hold).
- **Não pode**: iniciar rodada/live, comprar/vender token avulso, mudar
  lote/configuração, ler `.env`/chave. Iniciar live continua exigindo a UI
  do dono + confirmação digitada `LIVE`.

Token vazado = no máximo parar de operar (ou cristalizar saída via stop).
Nunca drena a carteira. Mesmo assim trate como segredo: forte, único,
nunca no chat/git/print.

## Latência honesta

Não é resgate de alta frequência: `state.json` atualiza ~2s, comando é
aplicado pelo scanner em ≤3s (polling) e registrado no journal como
`muse_command`. Serve para pausar/vetar **antes** da próxima entrada e
parar uma rodada que está sangrando — não desfaz compra já executada nem
substitui TP/SL/veto anti-ratoeira da feature.

Comando só é aceito com rodada viva (409 caso contrário) e expira em 120s
se não aplicado: comando velho nunca freia uma rodada futura.

## Rotas

Todas exigem `Authorization: Bearer <MUSE_API_TOKEN>` (ou `X-Muse-Token`),
inclusive em loopback. Sem token forte (≥24 chars) a API responde 503.

| Rota | O que devolve/faz |
|---|---|
| `GET /api/muse/health` | processo, rodada viva?, idade do state, estado do freio |
| `GET /api/muse/state` | `state.json` completo (slots, watchlist, PnL, eventos) |
| `GET /api/muse/events?sinceSeq=N` | eventos do journal com `seq > N` |
| `GET /api/muse/journal?tail=N` | últimas N linhas do journal da rodada |
| `GET /api/muse/stream?sinceSeq=N` | SSE: eventos novos + snapshot de state |
| `POST /api/muse/command` | `{command, minutes?, mint?, closePositions?, reason?}` |

Cliente pronto (token só por env, nunca em argv):

```bash
MUSE_API_URL=http://127.0.0.1:8787 MUSE_API_TOKEN=... npm run muse:api -- health
MUSE_API_URL=... MUSE_API_TOKEN=... npm run muse:api -- watch 3
MUSE_API_URL=... MUSE_API_TOKEN=... npm run muse:api -- pause 10
MUSE_API_URL=... MUSE_API_TOKEN=... npm run muse:api -- veto <mint> 30
MUSE_API_URL=... MUSE_API_TOKEN=... npm run muse:api -- stop --close
```

## Setup na máquina do bot

1. Gere o token e ponha no `.env` (nunca no chat):
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   → `MUSE_API_TOKEN=<valor>`. Reinicie a UI; o log mostra `apiMuse=on`.
2. Teste local: `npm run muse:api -- health` com as envs acima.
3. Para o Muse alcançar a máquina, use rede privada (Tailscale):
   - Instale o Tailscale no PC do bot e aprove o dispositivo do Muse na
     mesma tailnet (link de aprovação gerado pelo Muse).
   - No `.env`: `UI_HOST=<IP Tailscale do PC>` (bind só na tailnet, não
     `0.0.0.0`), `UI_TOKEN=<outro token forte>` e `MUSE_API_TOKEN` como
     acima. Bind não-loopback sem `UI_TOKEN` é recusado na subida.
   - O token Muse é cadastrado no Muse pelo fluxo seguro de credenciais
     (conector), nunca colado no chat.
4. **Nunca** faça port-forward no roteador nem exponha a porta na internet
   pública (nada de Funnel/ngrok público): a API freia trading e a UI
   inicia live.

## Como o comando chega ao scanner

A UI valida e grava em `data-scanner-shadow/muse-control.json` (fila com
`seq`); o scanner faz polling (loop principal, timer de slots de 3s,
espera de orçamento e imediatamente antes de comprar) e aplica só
comandos novos e não expirados, com `muse_command` no journal e o estado
do freio visível em `state.json` (`muse.paused`, `muse.vetoes`).
Entrada bloqueada gera `entrada_bloqueada_muse` (throttle 60s/mint).

Smoke: `npm run smoke:muse-api` (auth, leitura, comandos, SSE, e a garantia
de que token Muse não inicia live).
