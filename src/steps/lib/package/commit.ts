import { z } from "zod";
import type { CardField } from "../../../core.js";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PACKAGE_NAME } from "../../../packages/format.js";
import { commitBranch, notOpened } from "./_shared.js";

/**
 * An AGENT asks to commit a package this strut works on as a git repo; a
 * PERSON says yes (plans/app-repos.md §3.3). A commit pushes this
 * workspace's edits of the package — workflows, steps, apps, Concept pages
 * — to a remote with a person's credential: an outward act like
 * `package/install`. So the step runs ONLY as a proposal a person accepted
 * (`ctx.proposal`): a direct tool call, a DAG step, `meta/run-step` or a
 * subflow is refused, and the door behind it (`ctx.services.packages.commit`,
 * createStrut) checks the accepted record on disk for this very package and
 * message, so a forged context opens nothing. The seeds that grant
 * `package/install` grant this beside it and list it in `approve:`.
 *
 * The yes is an ADMIN's (`approver: "admin"`, plans/member-rights.md), as
 * the HTTP door (`POST /packages/repos/:publisher/:name/commit`) is full
 * scope: the push may go out with the deployment's token when the person
 * has none of their own, which a member must not reach.
 *
 * It pushes straight to the branch the repo follows unless it says otherwise
 * (`commitBranch`): this server runs the edits already, and a pull request
 * left open is a change live here and missing from the branch everyone else
 * follows (stakwork/strut-teleop#1, 2026-12-07). A fork, or `pr: true`, goes
 * to a new branch with a pull request; so does a push the remote refuses
 * because the branch is protected (src/packages/repos.ts `commit`).
 *
 * The CARD (`describe`) says where it goes — the repository, the branch or
 * a new branch with a pull request — and which items the workspace changed
 * since the commit last installed. Once applied it says where it went
 * (`outcome`): the commit on the branch, or the pull request to merge.
 */

const input = z.object({
  package: z.string().regex(PACKAGE_NAME, "a package is named publisher/name").describe("The package, `publisher/name`, opened here as a repo (Packages → Repos)."),
  message: z
    .string()
    .min(1)
    .describe("The commit message: what changed, in the person's terms — start from the one package/commit-message saved. Its first line is the title (and the pull request's)."),
  branch: z
    .string()
    .min(1)
    .optional()
    .describe("The branch to push to. Leave it out to push straight to the branch the repo follows (a fork: a new branch with a pull request into its parent); name another only when the person asked for that branch."),
  pr: z
    .boolean()
    .optional()
    .describe("true: a new branch with a pull request instead of a push straight to the followed branch — only when the person asked for a pull request. With another `branch`, a pull request is opened unless false. GitHub only."),
});

export default defineStep({
  type: "package/commit",
  effect: "write",
  description:
    "Commit a package this strut server works on as a git repository: write this server's edits of its workflows, steps, apps and Concepts into the repository's " +
    "working copy and push them straight to the branch it follows (a new branch with a pull request when the person asks for one, for a fork, or when that branch is protected). " +
    "The call becomes a proposal the person approves on a card that says where it goes and what changed; strut commits it when they accept and tells you the result on a later turn. " +
    "Put what changed in `message` and why in `rationale`, in the person's terms. Never pushes on its own: a direct call is refused. " +
    "Only an ADMIN of this strut server accepts it: when the person is not one, the call is refused (admin_required:) — tell them an admin commits from Packages. " +
    "A package installed here and not opened as a repo is moved to one first (package/move-to-repo), which keeps its edits here.",
  input,
  output: z.any(),
  approver: "admin",
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    const title = `Commit ${cfg.package} to its repository`;
    const repo = await ctx.services?.packages?.repo?.(cfg.package).catch(() => undefined);
    if (!repo) return { title, summary: notOpened(cfg.package, await ctx.services?.packages?.installed?.(cfg.package).catch(() => undefined)) };
    const target = commitBranch(cfg, repo);
    const straight = target === repo.branch;
    // A fork's pull request goes to the repository it was forked from.
    const into = repo.forkOf ? `${repo.forkOf}'s ${repo.branch}` : repo.branch;
    const where = straight ? `straight to ${repo.branch}` : `to ${target ? `the branch ${target}` : "a new branch"}${cfg.pr === false ? "" : ` with a pull request into ${into}`}`;
    const changed = repo.forked;
    const lines = [
      `Pushes ${where} on ${repo.url}${repo.path ? ` (the package in ${repo.path}/)` : ""}, as the person who accepts${straight ? ` (if ${repo.branch} is protected, to a new branch with a pull request instead)` : ""}.`,
      changed.length ? `Changed here since the commit installed (${repo.commit.slice(0, 7)}): ${changed.map((i) => i.name).join(", ")}.` : `Nothing changed here since the commit installed (${repo.commit.slice(0, 7)}).`,
      `Message: ${cfg.message.split("\n")[0]}`,
    ];
    const fields: CardField[] = [
      { label: "Repository", value: `${repo.url}${repo.path ? `#${repo.path}` : ""}`, kind: "ref" },
      { label: "Pushes", value: where, ...(straight ? { danger: true } : {}) },
      { label: "Changed", value: changed.length ? changed.map((i) => i.name).join(", ") : "nothing" },
    ];
    return { title, summary: lines.join(" "), fields, actions: { accept: "Commit and push", reject: "Don't commit" }, full: true };
  },
  // What the person reads once it applied: above all, a pull request still
  // to merge, since until then the change is live here and nowhere else.
  outcome(out: { committed?: boolean; commit?: string; branch?: string; pushed?: boolean; pr?: { url: string; number?: number }; prSkipped?: string; protectedBranch?: string }) {
    if (!out?.committed) return "Nothing to commit.";
    const sha = out.commit?.slice(0, 7) ?? "";
    if (!out.pushed) return `Committed ${sha}, nothing pushed.`;
    const held = out.protectedBranch ? `${out.protectedBranch} is protected. ` : "";
    if (out.pr) return `${held}Not merged yet: [pull request${out.pr.number ? ` #${out.pr.number}` : ""}](${out.pr.url}).`;
    if (out.prSkipped) return `${held}Pushed to the branch ${out.branch}, not merged yet. No pull request: ${out.prSkipped}.`;
    return held ? `${held}Pushed to the branch ${out.branch}, not merged yet.` : `Pushed to ${out.branch} (${sha}).`;
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!ctx.proposal) {
      throw new Error(
        "package/commit runs only as a proposal a person accepted: a commit pushes this server's edits to a remote with a person's credential, and a person decides that, never a tool call. " +
          "Ask for it as a tool call the person approves (the agent's approve: list names it); a workflow step, meta/run-step or a subflow cannot reach it.",
      );
    }
    const packages = ctx.services?.packages;
    if (packages?.repo && !(await packages.repo(cfg.package).catch(() => undefined))) {
      throw new Error(`package_repo_not_open: ${notOpened(cfg.package, await packages.installed?.(cfg.package).catch(() => undefined))}`);
    }
    const door = packages?.commit;
    if (!door) throw new Error("package/commit needs strut's package door (ctx.services.packages.commit); the standard strut server provides it.");
    return door(cfg.package, {
      proposal: ctx.proposal.id,
      message: cfg.message,
      ...(cfg.branch ? { branch: cfg.branch } : {}),
      ...(cfg.pr !== undefined ? { pr: cfg.pr } : {}),
      ...(ctx.actor ? { actor: ctx.actor } : {}),
    });
  },
});
