/**
 * Segurança da UI local: Host/Origin estritos, CSRF por header customizado,
 * token opcional UI_TOKEN e recusa de bind externo sem token.
 *
 * Ameaças: site malicioso (CSRF/DNS rebinding) falando com 127.0.0.1 e
 * iniciando live com a chave do .env; exposição acidental em 0.0.0.0.
 */

import { timingSafeEqual } from "node:crypto";

export const CSRF_HEADER = "x-csrf-token";
export const CSRF_VALUE = "1";

const LOOPBACK_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
  "0:0:0:0:0:0:0:1",
]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** Extrai hostname de um header Host (com ou sem porta; IPv6 entre []). */
export function hostnameFromHostHeader(
  hostHeader: string | undefined | null
): string | null {
  if (!hostHeader) return null;
  const h = hostHeader.trim().toLowerCase();
  if (!h) return null;
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end > 0 ? h.slice(0, end + 1) : null;
  }
  const colon = h.lastIndexOf(":");
  return colon > 0 ? h.slice(0, colon) : h;
}

/**
 * Bind não-loopback sem UI_TOKEN = recusar subir.
 * (0.0.0.0/:: contam como externo.)
 */
export function validateBind(
  host: string,
  uiToken: string | undefined | null
): { ok: true } | { ok: false; error: string } {
  const h = host.trim().toLowerCase();
  if (isLoopbackHost(h)) return { ok: true };
  if (uiToken && uiToken.trim()) return { ok: true };
  return {
    ok: false,
    error:
      `UI_HOST=${host} não é loopback e UI_TOKEN não está definido — ` +
      `recusando expor controle de trading sem autenticação. ` +
      `Defina UI_TOKEN forte no .env (e sirva atrás de TLS/rede confiável) ou volte p/ 127.0.0.1.`,
  };
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) {
    // Compara consigo mesmo p/ não vazar tamanho por timing grosseiro.
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

export interface UiRequestInfo {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
}

function header(
  headers: UiRequestInfo["headers"],
  name: string
): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

export type UiAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 403; error: string };

/**
 * Autoriza uma requisição da UI.
 * - Host: loopback (bind loopback) ou o próprio bind host (+ loopback).
 * - Origin (se presente, em mutáveis): hostname deve casar com Host/loopback.
 * - Mutáveis (POST/PUT/PATCH/DELETE): header CSRF customizado obrigatório —
 *   formulário cross-site não consegue setar header customizado.
 * - UI_TOKEN definido: obrigatório em /api (Bearer ou X-UI-Token).
 */
export function authorizeUiRequest(
  req: UiRequestInfo,
  opts: { bindHost: string; uiToken?: string | null }
): UiAuthResult {
  const hostName = hostnameFromHostHeader(header(req.headers, "host"));
  if (!hostName) {
    return { ok: false, status: 403, error: "Host ausente/inválido" };
  }
  const bind = opts.bindHost.trim().toLowerCase();
  // Bind wildcard (0.0.0.0/::, rede interna): o Host chega como o IP LAN da
  // máquina (ex.: 192.168.0.10), nunca como "0.0.0.0". Aceita Host que seja
  // IP literal; domínio continua recusado (anti DNS-rebinding) e /api segue
  // exigindo UI_TOKEN, obrigatório nesse bind (validateBind).
  const wildcardBind = bind === "0.0.0.0" || bind === "::" || bind === "[::]";
  const hostIsIpLiteral =
    /^\d{1,3}(\.\d{1,3}){3}$/.test(hostName) || hostName.startsWith("[");
  const hostAllowed =
    isLoopbackHost(hostName) ||
    hostName === bind ||
    (wildcardBind && hostIsIpLiteral);
  if (!hostAllowed) {
    return {
      ok: false,
      status: 403,
      error: `Host não permitido: ${hostName} (DNS rebinding?)`,
    };
  }

  const method = req.method.toUpperCase();
  const mutating = ["POST", "PUT", "PATCH", "DELETE"].includes(method);

  if (mutating) {
    const origin = header(req.headers, "origin");
    if (origin) {
      let originHost: string | null = null;
      try {
        originHost = new URL(origin).hostname.toLowerCase();
      } catch {
        return { ok: false, status: 403, error: "Origin inválida" };
      }
      const originOk =
        originHost === hostName ||
        (isLoopbackHost(originHost) && isLoopbackHost(hostName));
      if (!originOk) {
        return {
          ok: false,
          status: 403,
          error: `Origin não permitida: ${origin}`,
        };
      }
    }
    if (header(req.headers, CSRF_HEADER) !== CSRF_VALUE) {
      return {
        ok: false,
        status: 403,
        error: `CSRF: header ${CSRF_HEADER} obrigatório em requisições mutáveis`,
      };
    }
  }

  const token = opts.uiToken?.trim();
  if (token && req.path.startsWith("/api/")) {
    const auth = header(req.headers, "authorization") ?? "";
    const bearer = auth.toLowerCase().startsWith("bearer ")
      ? auth.slice(7).trim()
      : "";
    const provided = bearer || (header(req.headers, "x-ui-token") ?? "");
    if (!provided || !timingSafeStringEqual(provided, token)) {
      return {
        ok: false,
        status: 401,
        error: "UI_TOKEN inválido/ausente (Authorization: Bearer ou X-UI-Token)",
      };
    }
  }

  return { ok: true };
}

/** Headers de segurança compatíveis com a UI atual (sem inline script/style). */
export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; " +
    "img-src 'self' data:; connect-src 'self'; object-src 'none'; " +
    "base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};
