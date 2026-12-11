import { z } from "zod";
import type { CardField } from "../../../core.js";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PACKAGE_DIGEST, PACKAGE_NAME } from "../../../packages/format.js";

/**
 * An AGENT asks to RELEASE a package of this box's catalog; an ADMIN says
 * yes (plans/private-registry.md §2.4). Releasing points the `stable`
 * channel at a release — the latest, what `main` holds, by default; an
 * earlier one is a roll back — so every strut that follows released
 * packages from this server takes it at its next sync, and a package on
 * the store moves there with it (package-homes Decided 28). An outward act on
 * the team's machines, so the step runs ONLY as a proposal an admin
 * accepted (`approver: "admin"`), and the door behind it
 * (`ctx.services.packages.release`, createStrut) checks the accepted record
 * on disk for this very package and digest.
 *
 * The CARD says which release goes out and which one it replaces.
 */

const input = z.object({
  package: z.string().regex(PACKAGE_NAME, "a package is named publisher/name").describe("The package, `publisher/name`, in this server's catalog."),
  digest: z
    .string()
    .regex(PACKAGE_DIGEST, "a release is named by its digest, sha256:<64 hex>")
    .optional()
    .describe("The release to put out. Leave it out for the latest (what the team pushed last); an earlier one rolls back."),
});

type Channels = NonNullable<Awaited<ReturnType<NonNullable<NonNullable<StrutCapabilities["packages"]>["channels"]>>>>;

/** The release the call puts out, and the one it replaces. */
function targetOf(cfg: z.infer<typeof input>, ch: Channels) {
  const digest = cfg.digest ?? ch.latest?.digest;
  const release = ch.releases.find((r) => r.digest === digest);
  const at = (d?: string) => ch.releases.findIndex((r) => r.digest === d);
  const back = !!release && !!ch.released && at(release.digest) > at(ch.released.digest);
  return { release, back };
}

export default defineStep({
  type: "package/release",
  effect: "write",
  description:
    "Release a package of this strut server's catalog: put a release out to everyone who follows released packages from this server (the team's desktops on `stable`). " +
    "Without `digest` it releases the latest, what the team pushed last; an earlier release rolls back. " +
    "A package on the store goes on the store at that release too. " +
    "The call becomes a proposal on a card that says which release goes out and which it replaces; strut releases it when an ADMIN accepts and tells you the result on a later turn. " +
    "Never releases on its own: a direct call is refused. When the person is not an admin, the call is refused (admin_required:) — tell them an admin releases it.",
  input,
  output: z.any(),
  approver: "admin",
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    const ch = await ctx.services?.packages?.channels?.(cfg.package).catch(() => undefined);
    if (!ch) return { title: `Release ${cfg.package}`, summary: `${cfg.package} is not in this strut server's catalog: nothing to release.` };
    const { release, back } = targetOf(cfg, ch);
    if (!release) {
      return { title: `Release ${cfg.package}`, summary: cfg.digest ? `${cfg.package} has no release at ${cfg.digest} here.` : `Nobody pushed ${cfg.package} yet: nothing to release.` };
    }
    const title = back ? `Roll back ${cfg.package} to ${release.version}` : `Release ${cfg.package} ${release.version}`;
    const replaces = ch.released ? (ch.released.digest === release.digest ? "nothing: it is released already" : ch.released.version) : "nothing: it is the first release";
    // The store shows what is Released: a package on it moves with the release.
    const store = ch.store && ch.store.digest !== release.digest ? ch.store : undefined;
    const fields: CardField[] = [
      { label: "Package", value: cfg.package, kind: "ref" },
      { label: back ? "Rolls back to" : "Releases", value: release.version },
      { label: "Replaces", value: replaces },
      ...(store ? [{ label: "Store", value: `${release.version}, in place of ${store.version}` }] : []),
    ];
    const summary =
      `Puts ${cfg.package} ${release.version} out to everyone who follows released packages from this server, at their next sync` +
      (ch.released && ch.released.digest !== release.digest ? `, in place of ${ch.released.version}.` : ".") +
      (store ? ` It goes on the store too, in place of ${store.version}.` : "") +
      (release.yanked ? ` That release is withdrawn here (${release.yanked}), so the release will be refused.` : "");
    return { title, summary, fields, actions: { accept: back ? "Roll back" : "Release", reject: "Don't release" } };
  },
  outcome(out: { package?: string; version?: string; store?: boolean }) {
    if (!out?.version) return "Released.";
    return `Released ${out.package} ${out.version}${out.store ? ", on the store too" : ""}.`;
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!ctx.proposal) {
      throw new Error(
        "package/release runs only as a proposal an admin accepted: a release reaches every machine that follows this server's released packages, and an admin decides that, never a tool call. " +
          "Ask for it as a tool call the person approves (the agent's approve: list names it); a workflow step, meta/run-step or a subflow cannot reach it.",
      );
    }
    const door = ctx.services?.packages?.release;
    if (!door) throw new Error("package/release needs strut's package door (ctx.services.packages.release); the standard strut server provides it.");
    return door(cfg.package, { proposal: ctx.proposal.id, ...(cfg.digest ? { digest: cfg.digest } : {}), ...(ctx.actor ? { actor: ctx.actor } : {}) });
  },
});
