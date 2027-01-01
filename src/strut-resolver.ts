/**
 * Make `import "strut"` resolve to this running strut from anywhere — see
 * strut-resolve-hook.ts for why. Idempotent; called before the registry's
 * first dynamic import. Works under `node build/…` (entry = build/index.js)
 * and under tsx in dev (entry = src/index.ts, transpiled by tsx's own hook
 * further down the chain).
 */
import { registerHooks } from "node:module";
import { resolve, strutEntry } from "./strut-resolve-hook.js";

let registered = false;

export function registerStrutResolver(): void {
  if (registered) return;
  registered = true;
  const ts = import.meta.url.endsWith(".ts");
  strutEntry(new URL(ts ? "./index.ts" : "./index.js", import.meta.url).href);
  registerHooks({ resolve });
}
