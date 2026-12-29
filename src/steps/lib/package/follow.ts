import { z } from "zod";
import type { CardField } from "../../../core.js";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PACKAGE_NAME } from "../../../packages/format.js";
import { publishedFrom } from "../../../workspace.js";
import { followRef } from "./_shared.js";

/**
 * An AGENT asks to FOLLOW a package; an ADMIN says yes (package-homes §2.4,
 * Decided 26). Following runs the package's code on this server, and every
 * release it gets later installs by itself: the same act as an install,
 * repeated. So the step runs ONLY as a proposal an admin accepted, as
 * `package/install` does, and the door behind it (`ctx.services.packages
 * .follow`, createStrut) checks the accepted record on disk for this very
 * `from` and package.
 *
 * `from` is where the package is kept: a strut server this one is linked to
 * (a peer id: its latest, what `package/search`'s `peers` lists), or a
 * repository's link (its branch). It writes the subscription strut already
 * has (`{ peer, package, channel: "main" }`, or `{ ref }`) and reads it
 * once. A package followed from a linked server is the team's: a change
 * made here goes back with `package/commit`.
 */

const input = z.object({
  from: z
    .string()
    .min(1)
    .describe("Where the package is kept: the id of a strut server this one is linked to (a `peers` hit's `peer` from package/search), or a repository's link (`https://github.com/acme/tool`, a branch after `@`)."),
  package: z.string().regex(PACKAGE_NAME, "a package is named publisher/name").optional().describe("The package, `publisher/name`. Needed with a linked server; a repository's branch holds its own, so leave it out."),
});

export default defineStep({
  type: "package/follow",
  effect: "write",
  description:
    "Follow a package on this strut server: it is installed now, and every later release of it installs by itself. " +
    "`from` is where it is kept — a strut server this one is linked to (package/search's `peers` lists what each keeps) or a repository's link. " +
    "Followed from a linked server, it is the team's: a change made here goes back there with package/commit. " +
    "The call becomes a proposal the person approves on a card; strut follows it when they accept and tells you the result on a later turn. Never follows on its own: a direct call is refused. " +
    "Only an ADMIN of this strut server accepts it: when the person is not one, the call is refused (admin_required:) — tell them an admin follows packages, and to ask one.",
  input,
  output: z.any(),
  approver: "admin",
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    const actions = { accept: "Follow", reject: "Don't follow" };
    const ref = followRef(cfg.from);
    if (ref) {
      return {
        title: `Follow ${ref.slice("git+".length)}`,
        summary: "Every commit to its branch installs here by itself.",
        fields: [{ label: "A change to it", value: "is a code change in that repository" }],
        actions,
      };
    }
    const pkg = cfg.package ?? "a package";
    const actor = ctx.principal ?? ctx.actor;
    const found = cfg.package ? await ctx.services?.packages?.search(cfg.package, { limit: 50, ...(actor ? { actor } : {}) }).catch(() => null) : null;
    const hit = found?.peers.find((h) => h.peer === cfg.from && h.package === cfg.package);
    const fields: CardField[] = [
      { label: "Version", value: hit ? `${hit.version}, on ${cfg.from}'s latest` : `not found on ${cfg.from}'s latest just now; the follow reads it again` },
      ...(hit?.description ? [{ label: "What it is", value: hit.description }] : []),
      { label: "A change to it", value: `goes back to ${cfg.from} with Commit…` },
    ];
    return { title: `Follow ${pkg} from ${cfg.from}`, summary: `Every release ${cfg.from} gets of it installs here by itself.`, fields, actions };
  },
  // What the person reads once it applied.
  outcome(out: { package?: string; from?: string; status?: string; version?: string; error?: string; waiting?: { secrets: string[] }; held?: Array<{ package: string; by: string; for?: string }> }) {
    const what = `${out?.package ?? "It"}${out?.from ? ` from ${out.from}` : ""}`;
    if (out?.status === "error") return `Following ${what}, but its first read failed: ${out.error ?? "unknown"}.`;
    if (out?.status === "waiting") return `Following ${what}: it waits for ${out.waiting?.secrets.join(", ") ?? "a secret"} to be set.`;
    const other = out?.held?.find((h) => h.for);
    if (out?.status === "held" && other) return `Following ${what}, but ${other.for} needs a different ${other.package} than the one here, so this version isn't in yet.`;
    if (out?.status === "held") return `Following ${what}, but ${out.held?.map((h) => `${h.package} is already here from somewhere else`).join(", ") ?? "another subscription holds it"}.`;
    return `Following ${what}${out?.version ? `: ${out.version} runs here` : ""}.`;
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!ctx.proposal) {
      throw new Error(
        "package/follow runs only as a proposal an admin accepted: following puts someone's code on this server, and its later releases with it, so a person decides that, never a tool call. " +
          "Ask for it as a tool call the person approves (the agent's approve: list names it); a workflow step, meta/run-step or a subflow cannot reach it.",
      );
    }
    if (!followRef(cfg.from) && !cfg.package) throw new Error("package_follow_invalid: from a linked strut server, name the package (publisher/name) to follow");
    const door = ctx.services?.packages?.follow;
    if (!door) throw new Error("package/follow needs strut's package door (ctx.services.packages.follow); the standard strut server provides it.");
    return door({ from: cfg.from, ...(cfg.package ? { package: cfg.package } : {}) }, { proposal: ctx.proposal.id, ...publishedFrom(ctx) });
  },
});
