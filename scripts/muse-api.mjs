#!/usr/bin/env node
/**
 * Cliente da API Muse (ui/muse-api.ts) — usado pelo Muse p/ acompanhar
 * a rodada em tempo real e frear quando necessário.
 *
 * Env (token nunca em argv, p/ não vazar em ps/histórico):
 *   MUSE_API_URL    ex.: http://127.0.0.1:8787  (ou endereço Tailscale)
 *   MUSE_API_TOKEN  mesmo valor do .env da máquina do bot
 *
 * Uso:
 *   node scripts/muse-api.mjs health|state
 *   node scripts/muse-api.mjs events [sinceSeq]
 *   node scripts/muse-api.mjs watch [intervaloSeg]   # eventos novos + slots
 *   node scripts/muse-api.mjs pause [minutos]        # sem minutos = até resume
 *   node scripts/muse-api.mjs resume
 *   node scripts/muse-api.mjs veto <mint> [minutos]
 *   node scripts/muse-api.mjs unveto <mint>
 *   node scripts/muse-api.mjs stop --close|--hold    # escolha explícita
 */
const base = (process.env.MUSE_API_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const token = process.env.MUSE_API_TOKEN || "";
if (!token) {
  console.error("MUSE_API_TOKEN ausente no ambiente");
  process.exit(2);
}

async function call(path, opts = {}) {
  const res = await fetch(`${base}${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.error || JSON.stringify(body)}`);
  return body;
}

const command = (payload) =>
  call("/api/muse/command", { method: "POST", body: JSON.stringify(payload) });

const [cmd, ...args] = process.argv.slice(2);
try {
  switch (cmd) {
    case "health":
      console.log(JSON.stringify(await call("/api/muse/health"), null, 2));
      break;
    case "state":
      console.log(JSON.stringify(await call("/api/muse/state"), null, 2));
      break;
    case "events": {
      const since = Number(args[0] ?? 0) || 0;
      console.log(JSON.stringify(await call(`/api/muse/events?sinceSeq=${since}`), null, 2));
      break;
    }
    case "watch": {
      const intervalMs = Math.max(1, Number(args[0] ?? 3) || 3) * 1000;
      let sinceSeq = 0;
      // Primeiro ciclo só marca o seq atual: watch mostra o que acontecer
      // daqui p/ frente, não o histórico inteiro da rodada.
      const first = await call("/api/muse/events?sinceSeq=0&limit=1");
      sinceSeq = first.lastSeq ?? 0;
      console.log(`[muse-watch] acompanhando ${base} desde seq=${sinceSeq} (Ctrl+C sai)`);
      for (;;) {
        await new Promise((r) => setTimeout(r, intervalMs));
        try {
          const { events, lastSeq, scannerRunning } = await call(
            `/api/muse/events?sinceSeq=${sinceSeq}`
          );
          for (const e of events) console.log(JSON.stringify(e));
          sinceSeq = Math.max(sinceSeq, lastSeq ?? 0);
          if (!scannerRunning) console.log("[muse-watch] scanner não está rodando");
        } catch (err) {
          console.error(`[muse-watch] ${err.message}`);
        }
      }
    }
    case "pause":
      console.log(JSON.stringify(await command({
        command: "pause_entries",
        minutes: args[0] ? Number(args[0]) : undefined,
      }), null, 2));
      break;
    case "resume":
      console.log(JSON.stringify(await command({ command: "resume_entries" }), null, 2));
      break;
    case "veto":
      if (!args[0]) throw new Error("uso: veto <mint> [minutos]");
      console.log(JSON.stringify(await command({
        command: "veto_mint", mint: args[0],
        minutes: args[1] ? Number(args[1]) : undefined,
      }), null, 2));
      break;
    case "unveto":
      if (!args[0]) throw new Error("uso: unveto <mint>");
      console.log(JSON.stringify(await command({ command: "unveto_mint", mint: args[0] }), null, 2));
      break;
    case "stop": {
      if (args[0] !== "--close" && args[0] !== "--hold")
        throw new Error("uso: stop --close (vende tudo) | stop --hold (mantém posições)");
      console.log(JSON.stringify(await command({
        command: "stop_round", closePositions: args[0] === "--close",
      }), null, 2));
      break;
    }
    default:
      console.error("uso: muse-api.mjs health|state|events|watch|pause|resume|veto|unveto|stop");
      process.exit(2);
  }
} catch (err) {
  console.error(String(err.message || err));
  process.exit(1);
}
