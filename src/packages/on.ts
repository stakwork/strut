/**
 * WORKFLOWS ON GRAPH WRITES (plans/package-seams.md §2): the `on:` entries
 * installed packages ship (./format.ts), and what a write strut hears
 * starts.
 *
 * A write is heard where the live feeds hear it (src/graph-writes.ts): a
 * run's writes through `services.graph`, a step's through `ctx.registry`, a
 * proposal's apply. At each send of the reporter, its node writes are
 * folded to one op per node (`netOps`, there) and handed to the bag's
 * `onWrites`,
 * which createStrut builds over these entries: each match is launched
 * detached, as the person of the run that wrote, with input
 * `{ ref_id, type, op, by, job?, node? }` (`by` the writing run's id, `job`
 * its job when it has one, `node` a deleted node's values as they were —
 * `lastValues` there: its strings up to 1,000 characters, numbers and
 * booleans).
 *
 * The guards (`matches`):
 *   - nothing runs without a person — a run that acts for nobody starts
 *     nothing, as for a schedule;
 *   - a run that `on:` started never fires its own package's entries;
 *   - a chain across packages stops at `ON_CHAIN_MAX` runs;
 *   - a write on a Concept branch or in a trial fires nothing (the
 *     reporter is given no `onWrites` there, src/graph-writes.ts).
 *
 * An entry may name an EVENT instead (plans/synthesis.md §3): `job.ended`,
 * a job turn's end (a run of `job` or `builder` under a job, whatever its
 * status), where strut hears it for the wake (createStrut `wakeOnEnd`).
 * Each match is launched detached, as the job run's person, with input
 * `{ event, job, run, workflow, status, title?, text?, artifacts }`
 * (`jobEndedInput`). The guards are the same (`eventMatches`); a job run
 * on a Concept branch or in a trial fires nothing, and neither does a
 * job's end on another strut (it reaches this one only as a wake).
 *
 * Or `payout.paid`: a worker's payout paid and booked, where the
 * withdrawals' `paid` hook hears it (src/payments/withdrawals.ts). Each
 * match is launched detached with the payout as the hook has it, `{ event,
 * key, worker, msat }` (`payoutPaidInput`), as the workflow's owner — a
 * payout is the box's own act, nobody's turn, so it runs as a package's
 * schedule does — and, when the entry's package's app is the box's Workers
 * app, for that app, as a run it launched: its database, and Support's
 * `sphinx` for the package's steps that ask for it (src/packages/fence.ts).
 * Its mark names the payout (`by: "payout:<key>"`, depth 1): what the run
 * does fires no entry of its own package (`payoutMatches`).
 *
 * Read like the schedules (./schedules.ts): each installed package's
 * manifest from the cache by the digest installed, while something of the
 * package is still its own (`holdsItsOwn`); createStrut reads them again at
 * boot and after every package write, so an uninstall drops them.
 */
import type { OnEventMark, OnNodeMark, OnWriteMark } from "../core.js";
import type { NodeWrite, WriteBy } from "../graph-writes.js";
import { WAKE_REPLY_MAX, type WakeEnd } from "../wake.js";
import type { PackageTrigger } from "./format.js";
import { holdsItsOwn, listInstalledPackages, type InstalledDeps } from "./installed.js";

/** The most runs one chain of `on:` launches holds: the third run's
 *  writes start nothing. */
export const ON_CHAIN_MAX = 3;

/** One entry an installed package ships. */
export type InstalledTrigger = PackageTrigger & { package: string };

/** Every entry the installed packages ship. A package the cache cannot
 *  read is `unread`: the caller keeps what it had for it. */
export async function installedTriggers(deps: InstalledDeps): Promise<{ triggers: InstalledTrigger[]; unread: string[] }> {
  const triggers: InstalledTrigger[] = [];
  const unread: string[] = [];
  for (const p of await listInstalledPackages(deps)) {
    if (!holdsItsOwn(p)) continue;
    try {
      const info = await deps.cache.get(p.digest!);
      if (!info) throw new Error(`the package cache holds no ${p.digest}`);
      for (const t of info.on ?? []) triggers.push({ package: p.package, ...t });
    } catch (err) {
      unread.push(p.package);
      console.warn(`[on] ${p.package}: its on: entries are not read —`, err instanceof Error ? err.message : err);
    }
  }
  return { triggers, unread };
}

/** What a send starts: each entry matching a write, with the mark its run
 *  carries — or why nothing starts. */
export function matches(
  triggers: readonly InstalledTrigger[],
  writes: readonly NodeWrite[],
  by: WriteBy,
): { launches: Array<{ trigger: InstalledTrigger; write: NodeWrite; mark: OnNodeMark }>; stopped: Array<{ trigger: InstalledTrigger; write: NodeWrite }> } {
  const launches: Array<{ trigger: InstalledTrigger; write: NodeWrite; mark: OnNodeMark }> = [];
  const stopped: Array<{ trigger: InstalledTrigger; write: NodeWrite }> = [];
  if (!by.actor) return { launches, stopped };
  const depth = (by.mark?.depth ?? 0) + 1;
  for (const write of writes) {
    for (const trigger of triggers) {
      if (!("op" in trigger) || trigger.op !== write.op || trigger.type !== write.type) continue;
      if (by.mark && trigger.package === by.mark.package) continue;
      if (depth > ON_CHAIN_MAX) {
        stopped.push({ trigger, write });
        continue;
      }
      launches.push({ trigger, write, mark: { package: trigger.package, op: write.op, type: write.type, ref_id: write.ref_id, by: by.runId, depth } });
    }
  }
  return { launches, stopped };
}

/** Who an event comes from: the run it ended, its person, and its own `on:`
 *  mark when `on:` started it (or the run that started it). */
export interface EventBy {
  runId: string;
  actor?: string;
  /** Nobody here knows them (`StepContext.unknownActor`). */
  unknownActor?: true;
  mark?: OnWriteMark;
}

/** What an event starts: each entry naming it, with the mark its run
 *  carries — or why nothing starts. The guards are `matches`': nothing
 *  without a person, nothing of the package whose `on:` run it is, and
 *  nothing past the chain's end. */
export function eventMatches(
  triggers: readonly InstalledTrigger[],
  event: "job.ended",
  job: string,
  by: EventBy,
): { launches: Array<{ trigger: InstalledTrigger; mark: OnEventMark }>; stopped: InstalledTrigger[] } {
  const launches: Array<{ trigger: InstalledTrigger; mark: OnEventMark }> = [];
  const stopped: InstalledTrigger[] = [];
  if (!by.actor) return { launches, stopped };
  const depth = (by.mark?.depth ?? 0) + 1;
  for (const trigger of triggers) {
    if (!("event" in trigger) || trigger.event !== event) continue;
    if (by.mark && trigger.package === by.mark.package) continue;
    if (depth > ON_CHAIN_MAX) {
      stopped.push(trigger);
      continue;
    }
    launches.push({ trigger, mark: { package: trigger.package, event, job, by: by.runId, depth } });
  }
  return { launches, stopped };
}

/** A payout as the withdrawals' `paid` hook has it. */
export interface PaidPayout {
  key: string;
  worker: string;
  msat: number;
}

/** What a payout paid starts: each `payout.paid` entry, with its mark. No
 *  run fired it, so there is no person to guard on and no chain before it. */
export function payoutMatches(triggers: readonly InstalledTrigger[], payout: PaidPayout): Array<{ trigger: InstalledTrigger; mark: OnEventMark }> {
  return triggers
    .filter((t) => "event" in t && t.event === "payout.paid")
    .map((trigger) => ({ trigger, mark: { package: trigger.package, event: "payout.paid" as const, payout: payout.key, by: `payout:${payout.key}`, depth: 1 } }));
}

/** A `payout.paid` run's input: the payout as the hook has it. */
export function payoutPaidInput(p: PaidPayout): Record<string, unknown> {
  return { event: "payout.paid", key: p.key, worker: p.worker, msat: p.msat };
}

/** The most of a deliverable's summary a `job.ended` input carries. */
const SUMMARY_MAX = 1_000;
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** A `job.ended` run's input: the job turn's end as the wake read it
 *  (createStrut `wakeEndOf`, read once for both), its reply cut as the wake
 *  cuts it. */
export function jobEndedInput(end: WakeEnd & { job: string }): Record<string, unknown> {
  return {
    event: "job.ended",
    job: end.job,
    run: end.runId,
    workflow: end.workflow,
    status: end.status,
    ...(end.title ? { title: end.title } : {}),
    ...(end.text ? { text: cut(end.text, WAKE_REPLY_MAX) } : {}),
    artifacts: end.artifacts.map((a) => ({ title: a.title, ...(a.kind ? { kind: a.kind } : {}), ...(a.url ? { url: a.url } : {}), ...(a.summary ? { summary: cut(a.summary, SUMMARY_MAX) } : {}) })),
  };
}
