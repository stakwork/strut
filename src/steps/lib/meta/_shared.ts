import { z } from "zod";
import type { AuthoringCapability } from "../../../authoring.js";
import { isAncestorRun, type RunControl } from "../../../run-control.js";
import type { PeersCapability } from "../../../peers.js";

/** `edits` on meta/edit-workflow and meta/edit-step — the chat's own
 *  (src/ai/tools.ts): exact-string replacements over the active version. */
export const editsSchema = z
  .array(
    z.object({
      old: z.string().min(1).describe("Text to replace; must match the current source exactly once, whitespace included."),
      new: z.string().describe("Replacement (empty deletes)."),
    }),
  )
  .min(1)
  .describe("Exact-string replacements, applied in order to the active version.");

/** Cancelling or pausing the run this step is in (or one that launched it)
 *  would stop the caller itself: a paused turn waits for a resume no one
 *  will send. */
export function ownRunRefusal(control: RunControl | undefined, runId: string, action: "cancel" | "pause"): string | null {
  return isAncestorRun(control, runId)
    ? `run ${runId} is this run, or one that launched it — it cannot ${action} itself. End your turn instead.`
    : null;
}

/**
 * The `meta/*` steps are thin plumbing over the authoring capability
 * (`services.authoring`, auto-provided by `createStrut`) — the workspace's
 * author/test/inspect operations as REGISTRY STEPS, so an in-workflow agent
 * (`agentTools: ["meta/*"]`) can author, test, and inspect candidate
 * workflows from inside a run. See EVOLVE_SPEC §5.2, and authoring.ts for
 * the sealed rule the capability enforces (§6, src/sealed.ts).
 *
 * GRANT DISCIPLINE (§5.3.2): an authoring agent gets `meta/*` and nothing
 * else — never `bash` alongside it, and never grader steps. The producing
 * agent (the one whose output is graded) gets no `meta/*` at all.
 */
export interface AuthoringServices {
  authoring?: AuthoringCapability;
}

export function requireAuthoring(services: unknown): AuthoringCapability {
  const authoring = (services as AuthoringServices | undefined)?.authoring;
  if (!authoring) {
    throw new Error(
      "meta/* steps require the authoring capability (ctx.services.authoring). " +
        "The standard strut server provides it automatically; embedders can inject one " +
        "via buildAuthoringCapability (import from 'strut').",
    );
  }
  return authoring;
}

/**
 * `peer` on a meta READ (list/get a workflow, a step, a run; search runs):
 * the same read made on another strut, off its GET routes, with nothing run
 * there (src/peer-reads.ts; a workflow's by peers.ts). Writes and launches
 * take no `peer`: a build on a peer is that peer's `builder`, a run there is
 * strut/run-workflow.
 */
export const peerField = z
  .string()
  .optional()
  .describe("Read on this peer instead: its id from strut/list-peers (@acme-web → acme-web).");

export function requirePeers(services: unknown): PeersCapability {
  const peers = (services as { peers?: PeersCapability } | undefined)?.peers;
  if (!peers) {
    throw new Error("`peer` needs the peers capability (ctx.services.peers) — the standard strut server provides it; a bare runWorkflow bag does not");
  }
  return peers;
}
