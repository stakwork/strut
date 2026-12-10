import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PACKAGE_NAME } from "../../../packages/format.js";
import { notOpened } from "./_shared.js";

/**
 * The COMMIT MESSAGE for a package this strut works on as a git repo
 * (src/packages/repos.ts), saved by the agent that edited it: the one who
 * made the change says what it was, and the person's Commit (Packages →
 * Repos) starts from it. One message covers every edit not yet committed,
 * so a call replaces it whole; with no `message` the call reads it. A note
 * on the repo's record, nothing pushed: no approval, unlike package/commit.
 */

const input = z.object({
  package: z.string().regex(PACKAGE_NAME, "a package is named publisher/name").describe("The package, `publisher/name`: opened here as a repo, kept here (made here under its name, or released here before), the team's (followed here from a linked server), or installed here — the message then waits for its move to a repo."),
  message: z
    .string()
    .optional()
    .describe("The whole message, for every edit not yet committed: a title line, then a blank line and what else the person should know. It replaces the saved one; empty clears it. Leave it out to read the saved one."),
});

export default defineStep({
  type: "package/commit-message",
  effect: "write",
  description:
    "The commit message for edits to a package this strut server works on — opened as a git repository, kept here, or the team's (followed from a linked server): what the person's Commit starts from. " +
    "After you change its workflows, steps, apps or Concepts, save what changed, in the person's terms. " +
    "It covers every edit not yet committed and a call replaces it, so read it first (leave `message` out; the answer also lists what changed here) and keep what is still true. " +
    "A package installed here and not opened as a repo keeps the message too, for its first Commit once moved (package/move-to-repo); the answer's `next` says so. " +
    "A FOLLOWED one (a subscription keeps it up to date) is refused: a change to it is a code change in the repository it follows. " +
    "Nothing is pushed.",
  input,
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const packages = ctx.services?.packages;
    if (!packages?.repo || !packages.saveMessage) throw new Error("package/commit-message needs strut's package door (ctx.services.packages); the standard strut server provides it.");
    const repo = await packages.repo(cfg.package);
    // Kept here (made here under its name, or released here before): the
    // message waits for the Commit… that releases it here.
    const kept = repo ? undefined : await packages.homePlan?.(cfg.package);
    // A package installed here and not opened: the message is kept for the
    // first Commit once it is moved to a repo, and the answer says so.
    const here = repo || kept ? undefined : await packages.installed?.(cfg.package);
    if (!repo && !kept && !here) throw new Error(`package_repo_not_open: ${notOpened(cfg.package, undefined, await packages.publisherName?.().catch(() => undefined))}`);
    // The team's (followed from a linked server): the message waits for the
    // Commit… that sends it back there.
    const team = !!here?.team;
    // Any other followed package is never moved to a repo: no message waits for one.
    if (here?.door === "distro" && !team) throw new Error(`package_distro_owned: ${notOpened(cfg.package, here)}`);
    const changed = repo ? repo.forked.map((i) => i.name) : kept ? kept.changes.filter((c) => c.change !== "set-aside").map((c) => c.name) : here!.edited.map((i) => i.name);
    const next = repo || kept || team ? {} : { next: notOpened(cfg.package, here) };
    if (cfg.message === undefined) return { package: cfg.package, message: (repo ? repo.message : kept ? kept.message : here!.message) ?? null, changed, ...next };
    await packages.saveMessage(cfg.package, cfg.message);
    return { package: cfg.package, message: cfg.message.trim() || null, changed, ...next };
  },
});
