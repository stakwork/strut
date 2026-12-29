// "Keep as a test" (KeepAsTest): the pages a job used, the page a rule goes
// on by default, and the line once kept. Pure; tested by src/apps/jamie.test.ts.
import type { JobView } from "./types";

/** What knowledge/keep-job answered, as kept per viewer: on how many rules
 *  of each page the job now is, and the new rule's id when one was added. */
export interface Kept {
  pages: Array<{ concept: string; checks: number }>;
  rule?: string;
}

/** The pages a job's runs used, by name, in the order first read (oldest
 *  run first); never another server's. */
export function keepPages(view: Pick<JobView, "runs"> | undefined): string[] {
  const runs = [...(view?.runs ?? [])].sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  const out: string[] = [];
  for (const r of runs) for (const c of r.concepts ?? []) if (!c.peer && !out.includes(c.name)) out.push(c.name);
  return out;
}

/** The page a rule goes on unless the person picks another: the last one
 *  read, since a job reads the root of its tree before the pages under it
 *  (`Job`, then its kind's page) and those before what it opens as it works. */
export const rulePage = (pages: readonly string[]): string | undefined => pages.at(-1);

/** The line a kept job shows: where it is a test now, or that nothing can judge it yet. */
export function keptLine(k: Kept): string {
  const on = k.pages.filter((p) => p.checks > 0);
  const head = on.length
    ? `Kept as a test · ${on.map((p) => `${p.concept} (${p.checks} ${p.checks === 1 ? "rule" : "rules"})`).join(", ")}`
    : "Kept as a test, but the pages it used have no rules to judge it by yet";
  return k.rule ? `${head} · with your rule` : head;
}
