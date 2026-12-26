/**
 * Prefix every server console log with an ISO 8601 UTC date-and-time
 * timestamp (`2026-12-22T10:15:00.123Z ...`).
 *
 * Structured single-argument JSON object lines (such as the startup
 * `{"event":"ready",...}` line hosts parse) stay valid JSON, gaining a
 * `timestamp` field when they do not already carry one.
 *
 * Installed once by `startServer()` in `src/server.ts` (never by
 * `createStrut()`, so an embedding host keeps control of its own console).
 */

export type ConsoleLike = Pick<Console, "log" | "info" | "warn" | "error" | "debug">;

const METHODS = ["log", "info", "warn", "error", "debug"] as const;
const INSTALLED = Symbol.for("strut.logTimestamps.installed");

/** Return `args` with an ISO 8601 UTC timestamp added. Single-argument JSON
 *  object strings stay valid JSON with a `timestamp` field; all other calls
 *  are prefixed with `<ISO> `. */
export function formatLogArgs(args: unknown[], now: () => Date = () => new Date()): unknown[] {
  const ts = now().toISOString();
  if (args.length === 0) return [ts];
  const first = args[0];
  if (args.length === 1 && typeof first === "string") {
    const trimmed = first.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          if ("timestamp" in parsed) return args;
          return [JSON.stringify({ timestamp: ts, ...(parsed as Record<string, unknown>) })];
        }
      } catch {
        // Not valid JSON — fall through to plain text prefixing.
      }
    }
  }
  if (typeof first === "string") {
    return [first.length ? `${ts} ${first}` : ts, ...args.slice(1)];
  }
  return [ts, ...args];
}

/** Wrap `log`, `info`, `warn`, `error` and `debug` on `target` (default:
 *  global `console`) so every call carries an ISO 8601 UTC timestamp.
 *  Idempotent: a second call on an already-wrapped target is a no-op and
 *  returns a no-op restore function. */
export function installLogTimestamps(
  target: ConsoleLike = console,
  now: () => Date = () => new Date(),
): () => void {
  const bag = target as ConsoleLike & { [INSTALLED]?: boolean };
  if (bag[INSTALLED]) return () => {};
  const originals = {} as Record<(typeof METHODS)[number], (...args: unknown[]) => void>;
  for (const method of METHODS) {
    const orig = target[method].bind(target);
    originals[method] = target[method];
    target[method] = (...args: unknown[]) => {
      orig(...formatLogArgs(args, now));
    };
  }
  bag[INSTALLED] = true;
  return () => {
    if (!bag[INSTALLED]) return;
    for (const method of METHODS) {
      target[method] = originals[method];
    }
    delete bag[INSTALLED];
  };
}
