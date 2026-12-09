/**
 * The ledger — the contract as a tool result (`plans/claims.md` §5).
 *
 * This is the forcing function: the model reads what its work is claimed to
 * do, and what the evidence says, in the RESULT of the call it just made —
 * not in an instruction it can rationalize past. Three places carry it:
 *
 *   - `run_workflow` / `run_step` results list the claims with every check
 *     `lastVerify: { pending: true }` — the contract at once, a verdict coming;
 *   - the `[verify-notification]` message (and a `[run-notification]` whose
 *     verify pass already settled) carries the computed statuses;
 *   - `verify_run` returns it directly.
 *
 * Workflow claims and each step's claims are listed separately: step
 * evidence does NOT roll up into the workflow (roll-up needs sub-claims).
 */
import { flowClosure } from "./closure.js";
import type { Flow } from "./core.js";
import { isExternalCheck, subjectName, type ClaimsReader, type EvidenceRow, type SubjectRef } from "./graph/claims.js";
import type { SubflowResolver } from "./runner.js";
import type { LastVerify, VerifyResult } from "./verify.js";

export interface LedgerCheck {
  id: string;
  name: string;
  /** An external check: answered by a person or an outside system. */
  external?: true;
  lastVerify?: LastVerify;
}

export interface LedgerClaim {
  id: string;
  text: string;
  status: "supported" | "refuted" | "unknown" | "stale";
  /** The verdict rests on a model's or a person's word — nothing observed. */
  assertedOnly: boolean;
  /** Active checks with no evidence about the active version. */
  unverified: number;
  latest?: {
    content?: string;
    observed_at?: number;
    mode?: string;
    check?: string;
    checkVersion?: string;
    /** The version it is about (`about.content_hash`): a workflow's or
     *  step's hash; for a job, the turn's run id (plans/job-claims.md §6). */
    about?: string;
    /** Where to look: what the check pointed at — a job file's url (a
     *  screenshot), the file itself. */
    locator?: EvidenceLocator;
  };
  checks: LedgerCheck[];
}

export interface EvidenceLocator {
  url?: string;
  file?: string;
}

/** What one evidence row points at, read off `HAS_SOURCE`: `post_url` and
 *  the context's `file`. Absent when it points at nothing. */
export function evidenceLocator(e: Pick<EvidenceRow, "source">): EvidenceLocator | undefined {
  const url = e.source?.post_url;
  const file = e.source?.context?.["file"];
  const locator: EvidenceLocator = { ...(typeof url === "string" && url ? { url } : {}), ...(typeof file === "string" && file ? { file } : {}) };
  return Object.keys(locator).length ? locator : undefined;
}

/** `about` + `locator` for a `latest`, the two fields every listing of a
 *  claim's newest evidence carries (the ledger here, the panel's
 *  `listClaims`). */
export function latestRefs(e: Pick<EvidenceRow, "about" | "source">): { about?: string; locator?: EvidenceLocator } {
  const locator = evidenceLocator(e);
  return { ...(e.about?.content_hash ? { about: e.about.content_hash } : {}), ...(locator ? { locator } : {}) };
}

/** One list per subject: a workflow by name, a step by type, a job by id,
 *  a Concept by name (`<kind>:<name>` only when an earlier subject already
 *  took the name). */
export type Ledger = Record<string, LedgerClaim[]>;

export const VERIFY_NOTIFICATION_PREFIX = "[verify-notification]";

const sameSubject = (a: SubjectRef, b: SubjectRef) => a.kind === b.kind && subjectName(a) === subjectName(b);

/** Several outcomes for one check in one run (a foreach yields one per
 *  iteration) read as the most informative one. */
function mergeLastVerify(all: LastVerify[]): LastVerify | undefined {
  return all.find((v) => "ran" in v) ?? all.find((v) => "planned" in v) ?? all.find((v) => "pending" in v) ?? all[0];
}

/**
 * The ledger for `subjects`. `lastVerify` comes from a verify result when
 * there is one; `pending` marks every runnable check instead (a run was just
 * launched and its pass has not settled). Subjects with no claims are left
 * out, so an empty ledger means "nothing here carries a contract". A
 * Concept's status is read on `branch` (a run on a Concept branch: its
 * pages, its works), else on main.
 */
export async function buildLedger(
  reader: Pick<ClaimsReader, "statusFor">,
  subjects: readonly SubjectRef[],
  opts: { result?: Pick<VerifyResult, "checks">; pending?: boolean; branch?: string; includeSealed?: boolean } = {},
): Promise<Ledger> {
  const ledger: Ledger = {};
  const names = new Set<string>();
  for (const subject of subjects) {
    const rows = await reader.statusFor(subject, {
      ...(opts.branch ? { branch: opts.branch } : {}),
      ...(opts.includeSealed ? { includeSealed: true } : {}),
    });
    if (rows.length === 0) continue;
    let key = subjectName(subject);
    if (names.has(key)) key = `${subject.kind}:${key}`;
    names.add(key);
    ledger[key] = rows.map((r) => ({
      id: r.claim.id,
      text: r.claim.claim_text,
      status: r.status.status,
      assertedOnly: r.status.assertedOnly,
      unverified: r.status.unverified,
      ...(r.status.latest
        ? {
            latest: {
              ...(r.status.latest.content !== undefined ? { content: r.status.latest.content } : {}),
              ...(r.status.latest.observed_at !== undefined ? { observed_at: r.status.latest.observed_at } : {}),
              ...(r.status.latest.evidence_mode ? { mode: r.status.latest.evidence_mode } : {}),
              ...(r.status.latest.check_id ? { check: r.status.latest.check_id } : {}),
              ...(r.status.latest.source?.context?.checkVersion ? { checkVersion: r.status.latest.source.context.checkVersion } : {}),
              ...latestRefs(r.status.latest),
            },
          }
        : {}),
      checks: r.checks.map((k) => {
        const outcomes = (opts.result?.checks ?? []).filter((c) => c.checkId === k.id && c.claimId === r.claim.id && sameSubject(c.subject, subject)).map((c) => c.lastVerify);
        const slot = r.status.slots.find((s) => s.check_id === k.id);
        const lastVerify: LastVerify | undefined =
          mergeLastVerify(outcomes) ??
          (slot ? { planned: slot.evidence_id } : undefined) ??
          // Only a check that fires on a RUN has a verdict coming from this one.
          (opts.pending && (k.run_when ?? "run") === "run" ? { pending: true } : undefined);
        return { id: k.id, name: k.name, ...(isExternalCheck(k) ? { external: true as const } : {}), ...(lastVerify ? { lastVerify } : {}) };
      }),
    }));
  }
  return ledger;
}

/**
 * The subjects a flow can execute, BEFORE it has run: the workflow, its
 * nested children, and every step type in reach — what a launch result
 * lists as pending. (After a run, the verify result names what it observed.)
 */
export async function subjectsOfFlow(flow: Pick<Flow, "name" | "steps">, workspace: SubflowResolver | undefined, workflowName?: string): Promise<SubjectRef[]> {
  // A flow in a package runs its package's own steps and workflows first
  // (src/package-lookup.ts): those are its subjects.
  const active = await (workspace as { getActiveStepHashes?: () => Promise<Record<string, string>> } | undefined)?.getActiveStepHashes?.().catch(() => undefined);
  const closure = await flowClosure(flow, workspace, undefined, active ? { name: workflowName ?? flow.name, stepExists: (t) => t in active } : undefined);
  return [
    ...(workflowName ? [{ kind: "workflow" as const, name: workflowName }] : []),
    ...closure.workflows.map((w) => ({ kind: "workflow" as const, name: w.workflow })),
    ...[...closure.types].map((type) => ({ kind: "step" as const, type })),
  ].filter((s, i, all) => all.findIndex((o) => sameSubject(o, s)) === i);
}

export function ledgerIsEmpty(ledger: Ledger): boolean {
  return Object.keys(ledger).length === 0;
}

/** One line per subject — what a person reads before the JSON. */
function summarize(ledger: Ledger): string {
  return Object.entries(ledger)
    .map(([subject, claims]) => {
      const n = (s: string) => claims.filter((c) => c.status === s).length;
      const parts = [
        n("refuted") ? `${n("refuted")} REFUTED` : "",
        n("supported") ? `${n("supported")} supported` : "",
        n("unknown") ? `${n("unknown")} unknown` : "",
        n("stale") ? `${n("stale")} stale` : "",
      ].filter(Boolean);
      const waiting = claims.filter((c) => c.checks.some((k) => k.lastVerify && "planned" in k.lastVerify)).length;
      const asserted = claims.filter((c) => c.assertedOnly).length;
      return `${subject}: ${parts.join(", ")}${asserted ? ` (${asserted} asserted-only)` : ""}${waiting ? ` (${waiting} waiting on an external check)` : ""}`;
    })
    .join("; ");
}

/** The `[verify-notification]` message text. */
export function formatVerifyNotification(info: { workflow: string; runId: string; ledger: Ledger; costUsd?: number }): string {
  const cost = info.costUsd && info.costUsd > 0 ? ` Checks cost $${info.costUsd.toFixed(4)}.` : "";
  return [
    `${VERIFY_NOTIFICATION_PREFIX} Run ${info.runId} of "${info.workflow}" was verified against its claims — ${summarize(info.ledger)}.${cost}`,
    `claims: ${JSON.stringify(info.ledger)}`,
    `A refuted or unknown claim means the work is not done: fix it (or the check) and run again. A claim whose check is \`planned\` is waiting on someone — answer it with add_evidence only if you OBSERVED the answer with a tool, otherwise tell the user what to look at and where.`,
  ].join("\n");
}

/** The ledger lines appended to a `[run-notification]` whose pass already settled. */
export function formatLedgerLines(ledger: Ledger): string {
  return [`Verified against its claims — ${summarize(ledger)}.`, `claims: ${JSON.stringify(ledger)}`].join("\n");
}

/** A pass's result as a caller who may not read sealed claims sees it: the
 *  sealed claims' checks left out and the counts lowered to match. */
export function withoutSealed<T extends Pick<VerifyResult, "checks" | "evidence" | "slots">>(r: T): T {
  if (!r.checks.some((c) => c.sealed)) return r;
  const hidden = r.checks.filter((c) => c.sealed);
  return {
    ...r,
    checks: r.checks.filter((c) => !c.sealed),
    evidence: Math.max(0, r.evidence - hidden.filter((c) => "ran" in c.lastVerify).length),
    slots: Math.max(0, r.slots - hidden.filter((c) => "planned" in c.lastVerify).length),
  };
}
