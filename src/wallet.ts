/**
 * Carrega keypair Solana a partir de PRIVATE_KEY / SOLANA_PRIVATE_KEY (base58).
 * Nunca loga a chave — só o publicKey.
 */

import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

export function resolvePrivateKeyEnv(): string {
  const a = process.env.PRIVATE_KEY?.trim() ?? "";
  const b = process.env.SOLANA_PRIVATE_KEY?.trim() ?? "";
  return a || b;
}

export function hasPrivateKeyConfigured(): boolean {
  return resolvePrivateKeyEnv().length > 0;
}

/** Decodifica base58 → Keypair. Lança erro genérico (sem ecoar a key). */
export function loadKeypairFromEnv(): Keypair {
  const secret = resolvePrivateKeyEnv();
  if (!secret) {
    throw new Error(
      "PRIVATE_KEY / SOLANA_PRIVATE_KEY ausente. Em MODE=live preencha no .env local (base58). Nunca cole a chave no chat."
    );
  }
  try {
    const bytes = bs58.decode(secret);
    return Keypair.fromSecretKey(bytes);
  } catch {
    throw new Error(
      "PRIVATE_KEY / SOLANA_PRIVATE_KEY inválida (esperado secret key Solana em base58). A chave NÃO foi logada."
    );
  }
}

export function publicKeyBase58(kp: Keypair): string {
  return kp.publicKey.toBase58();
}
