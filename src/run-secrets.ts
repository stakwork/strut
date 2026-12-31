/**
 * A RUN'S SECRETS (`StepDef.secretOutput`): a step can make a secret for
 * whoever started its run — the token a robot joins a channel or a camera
 * room with. The log keeps it, since the launcher reads it there; anyone
 * else who reads the run gets it blanked wherever it appears, where a later
 * step copied it into its config or its output (a bundle of tokens, a
 * recorder's environment, a task's payload) too. Read by createStrut's run
 * reads (`asReadBy`), the public view's and the graph's projection of a run.
 */
import type { RunEvent, StepRegistry } from "./core.js";

/** What a secret reads as to anyone but the run's launcher. */
export const SECRET_BLANK = "[secret]";
/** Shorter than this, a value is never taken for a secret: blanking it would
 *  blank its every chance match in the log. */
const SECRET_MIN_CHARS = 16;

/** Reads a run's secrets as its events go by (a live tail): the output
 *  fields each `step.end` names (`RunEvent.secretOutput`, which the runner
 *  writes from `StepDef.secretOutput`), else — a log from before it did —
 *  the ones `registry` declares for the step's type. */
export function secretsReader(registry?: StepRegistry): { see(e: RunEvent): void; readonly secrets: Set<string> } {
  const typeAt = new Map<string, string>();
  const secrets = new Set<string>();
  return {
    secrets,
    see(e) {
      if (e.type === "step.start" && e.stepType) typeAt.set(e.path, e.stepType);
      if (e.type !== "step.end" || !e.output || typeof e.output !== "object") return;
      for (const f of e.secretOutput ?? registry?.[e.stepType ?? typeAt.get(e.path) ?? ""]?.secretOutput ?? []) {
        const v = (e.output as Record<string, unknown>)[f];
        if (typeof v === "string" && v.length >= SECRET_MIN_CHARS) secrets.add(v);
      }
    },
  };
}

/** The secrets a whole run's log holds (`secretsReader`). */
export function runSecrets(events: readonly RunEvent[], registry?: StepRegistry): Set<string> {
  const reader = secretsReader(registry);
  for (const e of events) reader.see(e);
  return reader.secrets;
}

/** `value` with every secret in it blanked, inside a longer string too (a
 *  URL, a copied config). The same value when there is none. */
export function blankSecrets<T>(value: T, secrets: ReadonlySet<string>): T {
  if (!secrets.size) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      let s = v;
      for (const secret of secrets) if (s.includes(secret)) s = s.split(secret).join(SECRET_BLANK);
      return s;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** Did `by` start this run? Its `run.start` names the same actor, and the
 *  same app when it was launched from one, by the name `nameOf` says it goes
 *  by now (src/apps/moves.ts). What reads a run's secrets. */
export function launchedBy(events: readonly RunEvent[], by: { actor?: string; app?: { name: string } } | undefined, nameOf: (app: string) => string = (app) => app): boolean {
  const start = events.find((e) => e.type === "run.start");
  if (!start) return false;
  return (start.actor ?? "") === (by?.actor ?? "") && (start.app ? nameOf(start.app.name) : "") === (by?.app?.name ?? "");
}
