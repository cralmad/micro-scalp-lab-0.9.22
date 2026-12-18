/**
 * Resolve path de projeto sem duplicar absolutos (bug Windows:
 * join(cwd, "C:\\...\\data") → "cwd\\C:\\...\\data").
 */

import { isAbsolute, resolve } from "node:path";

/** Se `p` já é absoluto, devolve como está; senão resolve a partir de `base` (default cwd). */
export function resolveProjectPath(p: string, base = process.cwd()): string {
  const trimmed = p.trim();
  if (!trimmed) return resolve(base);
  if (isAbsolute(trimmed)) return trimmed;
  return resolve(base, trimmed);
}
