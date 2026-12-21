const $=id=>document.getElementById(id);
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// Rede interna: abra uma vez com ?token=<UI_TOKEN>; guarda no navegador,
// limpa a URL e manda X-UI-Token em toda chamada /api.
let uiToken=localStorage.getItem("uiToken")||"";
const qsToken=new URLSearchParams(location.search).get("token");
if(qsToken){uiToken=qsToken;localStorage.setItem("uiToken",qsToken);history.replaceState(null,"",location.pathname);}
let tokenPrompted=false;
function authHeaders(extra){const h={...(extra||{})};if(uiToken)h["x-ui-token"]=uiToken;return h;}
async function apiFetch(u,opts){let r=await fetch(u,{...(opts||{}),headers:authHeaders(opts&&opts.headers)});
if(r.status===401&&!tokenPrompted){tokenPrompted=true;const t=prompt("UI_TOKEN (acesso pela rede interna):");
if(t){uiToken=t.trim();localStorage.setItem("uiToken",uiToken);tokenPrompted=false;
r=await fetch(u,{...(opts||{}),headers:authHeaders(opts&&opts.headers)});}}
return r;}
async function post(u,b){const r=await apiFetch(u,{method:"POST",headers:{"content-type":"application/json","x-csrf-token":"1"},body:JSON.stringify(b||{})});const j=await r.json().catch(()=>({ok:false,error:"resposta inválida"}));$("ctl").textContent=j.ok?"OK: "+JSON.stringify(j):"Erro: "+j.error;tick();return j;}
const fmt=(n,d=2)=>n==null||!Number.isFinite(Number(n))?"—":Number(n).toLocaleString("pt-BR",{maximumFractionDigits:d});
const cls=n=>n>=0?"pos":"neg";
const cmdId=()=> (crypto.randomUUID?crypto.randomUUID():"cmd-"+Date.now()+"-"+Math.random().toString(16).slice(2));

// ------------------------------------------------------------- abas
let activeTab="auto";
function setTab(tab){activeTab=tab;
$("panelAuto").hidden=tab!=="auto";
$("panelManual").hidden=tab!=="manual";
$("discoverySection").style.display=tab==="manual"?"none":"";
$("tabAuto").classList.toggle("tabOn",tab==="auto");
$("tabManual").classList.toggle("tabOn",tab==="manual");
tick();}
$("tabAuto").addEventListener("click",()=>setTab("auto"));
$("tabManual").addEventListener("click",()=>setTab("manual"));

// ------------------------------------------------------------- automático
function cfg(){const minutes=Number($("minutes").value),endPolicy=$("endPolicy").value,baseLotSol=Number($("baseLot").value);
if(!baseLotSol||baseLotSol<0.01||baseLotSol>5){$("ctl").textContent="Erro: informe o lote base em SOL (0,01 a 5).";return null;}
if(!minutes||minutes<1||minutes>240){$("ctl").textContent="Erro: informe o tempo da rodada em minutos (1 a 240).";return null;}
if(!endPolicy){$("ctl").textContent="Erro: escolha o que fazer ao fim do tempo.";return null;}
const profitTargetSol=$('profitTarget').value===''?0:Number($('profitTarget').value);
return{minutes,endPolicy,baseLotSol,profitTargetSol};}
const start=m=>{const c=cfg();if(c)post("/api/scanner/start",{mode:m,...c});};
function stop(){const sell=confirm("Parar a rodada agora.\n\nOK = fechar todas as posições abertas (vender a mercado)\nCancelar = manter em Hold na carteira");post("/api/scanner/stop",{closePositions:sell});}
function startLive(){const c=cfg();if(!c)return;const x=prompt("LIVE REAL com dinheiro real. Digite LIVE para confirmar:");if(x==="LIVE")post("/api/scanner/start",{mode:"live",confirm:"LIVE",...c});}
document.querySelectorAll('[data-start]').forEach(b=>b.addEventListener('click',()=>start(b.dataset.start)));
$("btnLive").addEventListener('click',startLive);
$("btnStop").addEventListener('click',stop);
$("btnClearAuto").addEventListener('click',()=>{
if(!confirm("Limpar o histórico AUTOMÁTICO?\n\nArquiva (NÃO deleta) os journals e o diagnóstico da última rodada em data-scanner-shadow/arquivo/<data-hora>/ e zera a tela. Exige a rodada parada."))return;
post("/api/scanner/clear-history",{});});

// ------------------------------------------------------------- manual
const mNum=id=>{const v=$(id).value;return v===""?null:Number(v);};
function manualParams(){
const sellOnly=$("mSellOnly").checked;
const p={mint:$("mMint").value.trim(),sellOnly,
minProfitPct:mNum("mMinProfit"),stopLossPct:mNum("mStopLoss"),
firstBuySol:mNum("mFirstBuy"),firstBuyDipPct:mNum("mDip"),
rebuySol:mNum("mRebuySol"),rebuyCount:mNum("mRebuyCount"),
rebuyDipMinPct:mNum("mRebuyMin"),rebuyDipMaxPct:mNum("mRebuyMax")};
if(!p.mint){$("ctl").textContent="Erro: informe o mint da oportunidade.";return null;}
if(!(p.minProfitPct>0)){$("ctl").textContent="Erro: % de lucro mínimo obrigatório (>0).";return null;}
if(!(p.stopLossPct>0&&p.stopLossPct<=100)){$("ctl").textContent="Erro: Stop Loss % obrigatório (>0 até 100).";return null;}
if(!sellOnly){
if(!(p.firstBuySol>0)){$("ctl").textContent="Erro: valor da primeira compra obrigatório (SOL).";return null;}
if(p.rebuySol!=null&&p.rebuySol!==0){
if(!(p.rebuyCount>=1)){$("ctl").textContent="Erro: quantidade de recompras obrigatória com valor de recompra.";return null;}
if(!(p.rebuyDipMinPct>0&&p.rebuyDipMaxPct>p.rebuyDipMinPct)){$("ctl").textContent="Erro: range de recuo da recompra obrigatório (min<max, ex.: 2 a 5%).";return null;}
}}
return p;}
const mStart=m=>post("/api/manual/start",{mode:m});
function mStartLive(){const x=prompt("LIVE REAL manual com dinheiro real. Digite LIVE para confirmar:");if(x==="LIVE")post("/api/manual/start",{mode:"live",confirm:"LIVE"});}
async function mAdd(){const p=manualParams();if(!p)return;
const resumo=p.sellOnly?`Apenas vender ${p.mint}\nLucro mín ${p.minProfitPct}% · SL ${p.stopLossPct}%`
:`Adicionar oportunidade ${p.mint}\n1ª compra ${p.firstBuySol} SOL · lucro mín ${p.minProfitPct}% · recuo ${p.firstBuyDipPct??0}% · SL ${p.stopLossPct}%`+(p.rebuySol?`\nRecompra ${p.rebuySol} SOL ×${p.rebuyCount} range ${p.rebuyDipMinPct}–${p.rebuyDipMaxPct}%`:"");
if(!confirm(resumo+"\n\nConfirmar?"))return;
await post("/api/manual/command",{command:"add_opportunity",id:cmdId(),params:p});}
function mStop(){if(confirm("Parar o processo manual agora?\n\nPara de monitorar e NÃO vende. Posições/dossiês ficam abertos e retomáveis ao reiniciar o manual (ou via Apenas vender)."))
post("/api/manual/stop",{});}
document.querySelectorAll('[data-mstart]').forEach(b=>b.addEventListener('click',()=>mStart(b.dataset.mstart)));
$("btnManualLive").addEventListener('click',mStartLive);
$("btnManualAdd").addEventListener('click',mAdd);
$("btnManualStop").addEventListener('click',mStop);
$("btnClearManual").addEventListener('click',()=>{
if(!confirm("Limpar o histórico MANUAL?\n\nArquiva (NÃO deleta) os dossiês fechados/cancelados em data-manual/arquivo/<data-hora>/, zera diagnóstico (paper/live-dry/live) e a lista de transações/eventos.\nSlot aberto, posição viva e forward pendente são PRESERVADOS."))return;
post("/api/manual/clear-history",{id:cmdId()});});

// Botões por slot manual (delegação: slots são re-renderizados a cada tick)
let rebuySlot=null;
$("slots").addEventListener("click",async ev=>{
const btn=ev.target.closest("[data-slot-btn]");if(!btn)return;
const slotId=btn.dataset.slotId,action=btn.dataset.slotBtn;
const slot=(window.__manualSlots||[]).find(x=>x.id===slotId);if(!slot)return;
if(action==="buy-now"){
const p=slot.params||{};
if(!confirm(`Comprar agora ${slot.symbol||""} (${slot.mint})?\nValor da primeira compra: ${fmt(p.firstBuySol,4)} SOL\nPreço atual: $${fmt(slot.priceUsd,8)} (recuo atual ${fmt(slot.dipFromPeakPct)}% desde o topo; solicitado ${fmt(p.firstBuyDipPct)}%)\n\nCompra imediata IGNORANDO o recuo solicitado.`))return;
await post("/api/manual/command",{command:"buy_now",id:cmdId(),slotId});}
else if(action==="sell"){
const pos=slot.position||{};
if(!confirm(`Vender agora ${slot.symbol||""} (${slot.mint})?\nQuantidade: ${fmt(pos.tokensUi,6)} tokens\nLíquido estimado: ${fmt(pos.netSellEstSol,6)} SOL\nPnL estimado: ${fmt(pos.pnlSol,6)} SOL (${fmt(pos.pnlPct)}%)\nCusto total acumulado: ${fmt(pos.costBasisSol,6)} SOL`))return;
await post("/api/manual/command",{command:"sell_now",id:cmdId(),slotId});}
else if(action==="rebuy"){
rebuySlot=slot;
$("rebuyTitle").textContent=`Recompra manual — ${slot.symbol||slot.mint}`;
$("rebuyInfo").textContent=`Mint ${slot.mint} · posição atual ${fmt(slot.position?.tokensUi,6)} tokens · custo acumulado ${fmt(slot.position?.costBasisSol,6)} SOL. Recompra manual não consome a quantidade automática.`;
$("rebuySolInput").value="";
const dlg=$("rebuyDialog");
if(dlg.showModal)dlg.showModal();else{const v=prompt("Valor da recompra (SOL), ex.: 0.05");if(v)await doRebuy(Number(v));}}
else if(action==="confirm-risk"){
if(!confirm(`Bandeira(s) absoluta(s): ${(slot.riskFlags||[]).join(", ")}\nToken ${slot.symbol||""} ${slot.mint}\n\nEntrada manual é sua escolha e NÃO é bloqueada pelo veto do automático. Confirmar e liberar o executor?`))return;
await post("/api/manual/command",{command:"confirm_risk",id:cmdId(),slotId});}
else if(action==="cancel"){
if(!confirm(`Cancelar o slot ${slot.symbol||slot.mint} (sem posição)?`))return;
await post("/api/manual/command",{command:"cancel_slot",id:cmdId(),slotId});}
});
async function doRebuy(sol){
if(!(sol>0)){$("ctl").textContent="Erro: informe o valor da recompra em SOL.";return;}
if(!confirm(`Recomprar ${sol} SOL de ${rebuySlot.symbol||rebuySlot.mint} agora?`))return;
await post("/api/manual/command",{command:"rebuy_manual",id:cmdId(),slotId:rebuySlot.id,rebuySol:sol});}
$("rebuyConfirm").addEventListener("click",ev=>{ev.preventDefault();$("rebuyDialog").close();doRebuy(Number($("rebuySolInput").value));});
$("rebuyCancel").addEventListener("click",ev=>{ev.preventDefault();$("rebuyDialog").close();});

// ------------------------------------------------------------- render
function renderAuto(s,proc){
const stale=(Date.now()-new Date(s.updatedAt).getTime())>15000;
const ended=!s.running||stale||proc.kind!=="auto";
$("badges").innerHTML=ended
?`<span class="badge2 off">○ PARADO</span><span class="badge2">Última rodada: ${esc(s.mode)}${s.dryRun?" dry-run":""}</span>`
:`<span class="badge2 paper">● RODANDO</span>`+
`<span class="badge2 ${s.mode==="live"?"live":"paper"}">${esc(String(s.mode).toUpperCase())}</span>`+
(s.mode==="live"?`<span class="badge2 ${s.dryRun?"dry":"live"}">${s.dryRun?"DRY-RUN (não envia)":"LIVE REAL"}</span>`:"")+
`<span class="badge2">Discovery ${s.discoveryPaused?"PAUSADO (slots cheios)":"buscando"}</span>`+
`<span class="badge2">Slots ${s.slots.length}/3</span>`+
(s.profitTargetSol>0?`<span class="badge2 ${s.targetReached?"dry":""}">Meta ${fmt(s.summary?.slotPnlMetaSol??s.summary?.slotPnlSimSol,4)} / ${fmt(s.profitTargetSol,4)} SOL${s.targetReached?" — atingida, aguardando slots":""}</span>`:"");
const rest=Math.max(0,Math.round((s.deadlineMs-Date.now())/1000));
$("meta").textContent=(ended?"Rodada anterior encerrada · ":"")+`Atualizado ${new Date(s.updatedAt).toLocaleTimeString("pt-BR")} · restam ${Math.floor(rest/60)}min${rest%60}s · journal ${s.journalPath}`;
$("slots").innerHTML=ended?"<p>Sem rodada automática em execução. Os dados abaixo são da última rodada encerrada.</p>":s.slots.length?s.slots.map(x=>`<div class="card">
<strong>${esc(x.symbol)}</strong> · ${esc(x.profile)} · risco ${esc(x.risk?.tier??"—")}<br>
PnL <strong class="${cls(x.pnlPct)}">${fmt(x.pnlPct)}%</strong> · idade ${fmt(x.ageMin,1)}min${x.extendedMin?` (+${esc(x.extendedMin)}min estendido)`:""}<br>
Lote ${fmt(x.risk?.lotSol,3)} SOL · TP +${fmt(x.tpPct)}% · SL ${fmt(x.slPct)}%<br>
Entrada $${fmt(x.entryPriceUsd,8)} → $${fmt(x.priceUsd,8)}<br>
<span class="mono">${esc(x.mint)}</span></div>`).join("")
:"<p>Nenhum slot ocupado — Discovery buscando oportunidade.</p>";
const m=s.summary||{};
const autoMode=s.mode==="live"?(s.dryRun?"live-dry (simulação)":"LIVE REAL"):s.mode==="paper"?"paper (simulação)":esc(s.mode||"shadow");
$("diag").innerHTML=`Sinais ${m.signals?.length??0} · slots abertos ${m.slotsOpened??0} · fechados ${m.slotsClosed??0} ·
PnL realizado desta rodada [${autoMode}] <strong class="${cls(m.slotPnlMetaSol??0)}">${fmt(m.slotPnlMetaSol,6)} SOL</strong> ·
discovery ${m.discoveryCycles??0} ciclos · rotações ${m.rotations??0} ·
Gecko ${m.api?.geckoRequests??0} req (${m.api?.gecko429??0}×429) · Dex ${m.api?.dexRequests??0} req (${m.api?.dex429??0}×429)`;
$("watch").innerHTML=(s.watchlist||[]).map(t=>`<tr><td><strong>${esc(t.symbol)}</strong></td><td>${esc(t.state)}</td>
<td>$${fmt(t.liquidityUsd,0)}</td><td>$${fmt(t.flow?.volumeM5Usd,0)}</td><td>${fmt(t.cheapScore,0)}</td>
<td>${t.verdict?(t.verdict.pass?"PASS "+esc(t.verdict.profile||""):"— "+esc((t.verdict.fails||[]).slice(0,2).join(", "))):"sem candle"}</td>
<td class="mono">${esc(t.mint)}</td></tr>`).join("");
const tradeEvents=(s.events||[]).filter(e=>["live_buy","live_sell","live_buy_failed","live_sell_failed","slot_occupied","slot_released","live_sell_abandonada_pnl"].includes(e.event));
$("trades").innerHTML=tradeEvents.length?tradeEvents.slice().reverse().map(e=>{
const tipo=e.event==="live_buy"?"COMPRA":e.event==="live_sell"?"VENDA":e.event==="live_buy_failed"?"COMPRA FALHOU":e.event==="live_sell_failed"?"VENDA FALHOU":e.event==="slot_occupied"?"ENTRADA":e.event==="slot_released"?"SAÍDA":"ABANDONADA";
const pnlSol=(e.event==="live_sell"||e.event==="live_sell_abandonada_pnl")?(e.pnlRealSol??e.lossSol):null;
const preco=e.entryPriceUsd??e.gatePriceUsd;
return `<tr><td>${new Date(e.ts).toLocaleTimeString("pt-BR")}</td>
<td><strong>${esc(e.symbol||"")}</strong><br><span class="mono">${esc(e.mint||"")}</span></td>
<td>${tipo}${e.dryRun?" (dry)":""}${e.profile?"<br>"+esc(e.profile):""}</td>
<td>${e.lotSol!=null?fmt(e.lotSol,3)+" SOL":"—"}</td>
<td>${preco!=null?"$"+fmt(preco,8):"—"}</td>
<td>${e.pnlPct!=null?`<strong class="${cls(e.pnlPct)}">${fmt(e.pnlPct)}%</strong><br>`:""}${pnlSol!=null?`<span class="${cls(pnlSol)}">${fmt(pnlSol,6)} SOL</span>`:"—"}</td>
<td>${esc(e.reason||"")}${e.riskTier?"<br>risco "+esc(e.riskTier):""}</td>
<td class="mono">${e.signature?`<a href="https://solscan.io/tx/${esc(e.signature)}" target="_blank" rel="noopener">${esc(e.signature.slice(0,12))}…</a>`:"—"}</td></tr>`;}).join("")
:`<tr><td colspan="8">Nenhuma transação nesta rodada ainda.</td></tr>`;
$("events").innerHTML=(s.events||[]).slice().reverse().map(e=>`<tr>
<td>${new Date(e.ts).toLocaleTimeString("pt-BR")}</td><td><strong>${esc(e.event)}</strong></td>
<td>${esc(e.symbol||"")}</td><td class="mono">${esc([e.profile,e.reason,e.pnlPct!=null?fmt(e.pnlPct)+"%":"",e.pnlSimSol!=null?fmt(e.pnlSimSol,6)+" SOL":"",e.signature||"",e.mint||""].filter(Boolean).join(" · "))}</td></tr>`).join("");
}

function renderManual(man,proc){
const running=proc.kind==="manual"&&proc.running;
const slots=man?.slots||[];
window.__manualSlots=slots;
$("badges").innerHTML=(running
?`<span class="badge2 paper">● MANUAL RODANDO</span><span class="badge2 ${man.mode==="live"?"live":"paper"}">${esc(String(man.mode).toUpperCase())}${man.mode==="live-dry"?" (não envia)":man.mode==="live"?" REAL":""}</span><span class="badge2">Slots ${slots.length}/3</span>`
:`<span class="badge2 off">○ MANUAL PARADO</span>`+(man?`<span class="badge2">Último modo: ${esc(man.mode)}</span>`:""))+
(man?.muse?.entriesPaused?`<span class="badge2 live">⏸ Entradas manuais pausadas pela API Muse${man.muse.pauseReason?" — "+esc(man.muse.pauseReason):""} (saídas livres)</span>`:"")+
(man?`<span class="badge2">${esc(man.externalNote||"")}</span>`:"");
$("meta").textContent=man?`Atualizado ${new Date(man.updatedAt).toLocaleTimeString("pt-BR")} · dossiês em data-manual/ · forwards pendentes ${man.forwardsPending??0}`:"Nenhum processo manual registrado ainda. Inicie Paper/Live-dry/LIVE manual e adicione a oportunidade.";
$("manualNote").textContent=running?"Processo manual rodando: o formulário continua utilizável p/ adicionar até 3 slots."
:"Inicie o processo manual antes de adicionar oportunidade. Parar não vende; dossiê fica retomável.";
const acks=(man?.commandAcks||[]).slice(-3).reverse();
if(acks.length)$("manualNote").textContent+=" Últimos comandos: "+acks.map(a=>`#${a.seq} ${a.command}=${a.status}${a.detail?" ("+a.detail+")":""}`).join(" · ");
$("slots").innerHTML=slots.length?slots.map(x=>{
const pos=x.position||{},p=x.params||{},risk=x.risk||{};
const hasPos=Number(pos.tokensUi)>0;
const waitingRisk=x.status==="aguardando_confirmacao_risco";
return `<div class="card">
<strong>${esc(x.symbol||"?")}</strong> · ${esc(x.status)}${p.sellOnly?" · apenas vender":""}<br>
Preço $${fmt(x.priceUsd,8)} · liquidez $${fmt(x.liquidityUsd,0)} · pool <span class="mono">${esc(x.pool)}</span> (${esc(x.quoteSymbol||"?")})<br>
Posição ${fmt(pos.tokensUi,6)} tokens · custo total acumulado <strong>${fmt(pos.costBasisSol,6)} SOL</strong>${pos.basisUnknown?" (base desconhecida)":""}<br>
Líquido estimado venda ${fmt(pos.netSellEstSol,6)} SOL · PnL <strong class="${cls(pos.pnlSol??0)}">${fmt(pos.pnlSol,6)} SOL (${fmt(pos.pnlPct)}%)</strong><br>
Alvo lucro ≥ ${fmt(pos.profitTargetSol,6)} SOL (+${fmt(p.minProfitPct)}%) · piso SL ≤ ${fmt(pos.stopLossFloorSol,6)} SOL (−${fmt(p.stopLossPct)}%)<br>
${x.status==="aguardando_recuo_primeira_compra"?`Aguardando recuo ${fmt(p.firstBuyDipPct)}% desde o topo $${fmt(x.peakPriceUsd,8)} (atual ${fmt(x.dipFromPeakPct)}%)<br>`:""}
${p.rebuySol?`Recompra automática ${fmt(p.rebuySol,3)} SOL ×${esc(x.rebuyAutoRemaining)} restantes · range ${fmt(p.rebuyDipMinPct)}–${fmt(p.rebuyDipMaxPct)}% · queda atual ${fmt(x.rebuyDipPct)}%<br>`:""}
Risco: organic ${fmt(risk.organicScore,0)} · top holders ${fmt(risk.topHoldersPct,0)}% · dev ${fmt(risk.devBalancePct,0)}%${risk.isSus?" · isSus":""} · tier ${esc(risk.tier||"—")}<br>
Automático faria: ${x.counterfactual?(x.counterfactual.wouldEnterAuto?"ENTRARIA":"não entraria")+" ("+esc(x.counterfactual.profile||"sem perfil")+(x.counterfactual.trapVeto?", veto "+esc(x.counterfactual.trapVeto):"")+")":"—"}<br>
Externos: ${esc(x.externalBuys??0)} compra(s) · ${esc(x.externalSells??0)} venda(s) · dossiê <span class="mono">${esc(x.dossierId)}</span><br>
${x.divergence?.divergencePct!=null?`Divergência pool×executável ${fmt(x.divergence.divergencePct)}% (pool $${fmt(x.divergence.poolPriceUsd,8)} · executável $${fmt(x.divergence.executablePriceUsd,8)}) · idade do preço ${fmt((x.priceDataAgeMs??0)/1000,0)}s<br>`:""}
${x.routeAlert?.alert?`<span class="neg">⚠ Alerta de rota: ${esc((x.routeAlert.reasons||[]).join(", "))} — não bloqueia sua ordem, confira antes de recomprar.</span><br>`:""}
${(x.poolAlerts||[]).length?`<span class="neg">⚠ Alerta de seleção de pool: ${esc((x.poolAlerts||[]).join(", "))} — pool monitorado pode não refletir o mercado real; não bloqueia sua ordem.</span><br>`:""}
${x.sellWaitingFloor?`<span class="neg">⏳ Venda por lucro aguardando piso: alvo líquido ≥ ${fmt(x.sellWaitingFloor.targetNetSol,6)} SOL · quote fresco ${fmt(x.sellWaitingFloor.lastQuoteNetSol,6)} SOL — posição mantida, nada enviado abaixo do lucro mínimo.</span><br>`:""}
${x.dataDegradation?.candlesDegraded?`<span class="neg">⚠ Dados degradados: ${esc(x.dataDegradation.cause||"candles insuficientes")} — features cegas, gatilhos de quote ativos.</span><br>`:""}
<span class="mono">${esc(x.mint)}</span>
${x.lastError?`<br><span class="neg">${esc(x.lastError)}</span>`:""}
<div class="badges">
${waitingRisk?`<button data-slot-btn="confirm-risk" data-slot-id="${esc(x.id)}">⚠ Confirmar risco: ${esc((x.riskFlags||[]).join(", "))}</button>`:""}
${x.status==="aguardando_recuo_primeira_compra"&&!p.sellOnly?`<button data-slot-btn="buy-now" data-slot-id="${esc(x.id)}" ${running?"":"disabled"} title="Compra o valor da primeira compra imediatamente, ignorando o recuo solicitado">Comprar agora (ignora recuo)</button>`:""}
<button data-slot-btn="sell" data-slot-id="${esc(x.id)}" ${hasPos&&running?"":"disabled"}>Vender agora</button>
<button data-slot-btn="rebuy" data-slot-id="${esc(x.id)}" ${!p.sellOnly&&running&&!waitingRisk?"":"disabled"}>Recompra</button>
${!hasPos?`<button data-slot-btn="cancel" data-slot-id="${esc(x.id)}" ${running?"":"disabled"}>Cancelar slot</button>`:""}
</div></div>`;}).join("")
:`<p>Nenhum slot manual ocupado.${running?" Adicione uma oportunidade pelo formulário.":""}</p>`+
((man?.pausedOtherMode||[]).length?`<p>Slots pausados de outro modo (retomam ao iniciar naquele modo): ${man.pausedOtherMode.map(x=>esc(x.symbol||x.mint)+" ("+esc(x.mode)+")").join(", ")}</p>`:"");
const bm=man?.summary?.byMode||{};
const modePnl=(label,v)=>`${label} <strong class="${cls(v?.realizedPnlSol??0)}">${fmt(v?.realizedPnlSol??0,6)} SOL</strong> (${v?.closed??0} fechada${(v?.closed??0)===1?"":"s"})`;
$("diag").innerHTML=man?`Slots manuais abertos ${slots.length}/3 · PnL realizado por modo — ${modePnl("paper",bm.paper)} · ${modePnl("live-dry",bm["live-dry"])} · ${modePnl("LIVE REAL",bm.live)}${bm.legado_simulacao?.closed?` · ${modePnl("simulação antiga (sem modo)",bm.legado_simulacao)}`:""} · SOL $${fmt(man.solPriceUsd)} · ${esc(man.externalNote||"")}`:"—";
const txs=man?.transactions||[];
$("trades").innerHTML=txs.length?txs.slice().reverse().map(e=>`<tr>
<td>${new Date(e.ts).toLocaleTimeString("pt-BR")}</td>
<td><strong>${esc(e.symbol||"")}</strong><br><span class="mono">${esc(e.mint||"")}</span></td>
<td>${esc(e.type)}${e.mode?` (${esc(e.mode)})`:e.dryRun?" (dry)":""}</td>
<td>${e.lotSol!=null?fmt(e.lotSol,4)+" SOL":"—"}</td>
<td>${e.priceUsd!=null?"$"+fmt(e.priceUsd,8):"—"}</td>
<td>${e.pnlPct!=null?`<strong class="${cls(e.pnlPct)}">${fmt(e.pnlPct)}%</strong><br>`:""}${e.pnlSol!=null?`<span class="${cls(e.pnlSol)}">${fmt(e.pnlSol,6)} SOL</span>`:"—"}</td>
<td>${esc(e.reason||"")}<br><span class="mono">${esc(e.dossierId||"")}</span></td>
<td class="mono">${e.signature?`<a href="https://solscan.io/tx/${esc(e.signature)}" target="_blank" rel="noopener">${esc(e.signature.slice(0,12))}…</a>`:"—"}</td></tr>`).join("")
:`<tr><td colspan="8">Nenhuma transação manual ainda.</td></tr>`;
const evs=man?.events||[];
const ackRows=(man?.commandAcks||[]).map(a=>({ts:a.at,event:"comando:"+a.command,symbol:"",detail:a.status+(a.detail?" · "+a.detail:"")}));
$("events").innerHTML=[...evs,...ackRows].sort((a,b)=>String(b.ts).localeCompare(String(a.ts))).map(e=>`<tr>
<td>${new Date(e.ts).toLocaleTimeString("pt-BR")}</td><td><strong>${esc(e.event)}</strong></td>
<td>${esc(e.symbol||"")}</td><td class="mono">${esc(e.detail||e.mint||"")}</td></tr>`).join("");
}

async function tick(){
try{
const r=await apiFetch("/api/scanner/state");const j=await r.json();
const proc=j.process||{running:false,kind:null,mode:null};
$("conflict").textContent=proc.running
?(proc.kind==="manual"?"Processo MANUAL rodando — o automático fica bloqueado até parar o manual."
:"Processo AUTOMÁTICO rodando — o manual fica bloqueado até parar o automático.")
:"Manual e automático não rodam ao mesmo tempo (mesma carteira).";
if(activeTab==="manual"){renderManual(j.manual,proc);return;}
if(!j.state){$("meta").textContent="Nenhuma rodada registrada. Rode: npm run scanner:shadow -- --duration-ms 1800000 --watchlist 12 --paper";return;}
renderAuto(j.state,proc);
}catch(err){$("meta").textContent="Erro ao ler estado: "+err;}
}
setTab("auto");
setInterval(tick,2000);
