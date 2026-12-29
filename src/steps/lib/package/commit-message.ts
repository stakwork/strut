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
  package: z.string().regex(PACKAGE_NAME, "a package is named publisher/name").describe("publisher/name"),
  message: z
    .string()
    .optional()
    .describe("the whole message for every uncommitted edit: a title line, a blank line, then details; empty clears it, omit to read it"),
});

export default defineStep({
  type: "package/commit-message",
  effect: "write",
  description:
    "Save the commit message for edits to a package on this server, which the person's Commit starts from. After changing its workflows, steps, apps or Concepts, say what changed, in the person's terms. " +
    "A call replaces the saved message, so read it first (omit `message`) and keep what is still true. Nothing is pushed.",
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
    if (!repo && !kept && !here) throw new Error(`package_repo_not_open: ${notOpened(cfg.package, undefined)}`);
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
