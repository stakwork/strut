import { z } from "zod";
import type { CardField } from "../../../core.js";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PACKAGE_NAME } from "../../../packages/format.js";
import { notOpened } from "./_shared.js";

/**
 * MOVE TO A REPO (src/packages/repos.ts `adopt`): an AGENT asks to open a
 * package installed here in a git repository, in place over its install,
 * with the edits made here kept as the repo's pending edits; a PERSON says
 * yes. It reaches a remote with a person's credential (an empty repository
 * gets the release as its first commit) and changes which door owns the
 * package, so it runs ONLY as a proposal an admin accepted (`ctx.proposal`),
 * as `package/commit` does, and the door behind it
 * (`ctx.services.packages.moveToRepo`, createStrut) checks the accepted
 * record on disk for this very package and repository.
 *
 * The CARD names the package, where it came from, the repository it moves
 * to, and the edits it keeps: what the first Commit then pushes.
 */

const input = z.object({
  package: z.string().regex(PACKAGE_NAME, "a package is named publisher/name").describe("The package installed here, `publisher/name`."),
  url: z
    .string()
    .min(1)
    .describe("The repository to move it to: the package's own repository or the person's fork of it (one that holds it as installed here), or an EMPTY repository, which gets the package as installed as its first commit."),
  ref: z.string().min(1).optional().describe("The branch to follow (default: the repository's default branch; `main` for an empty one)."),
  path: z.string().min(1).optional().describe("The folder holding strut.yaml in the repository, when it is not the root and not the only one."),
});

export default defineStep({
  type: "package/move-to-repo",
  effect: "write",
  description:
    "Move a package installed on this strut server to a git repository, so its edits here reach git: it is opened in place (Packages → Repos), with no uninstall, " +
    "and what was edited here becomes the repo's pending edits, which the first Commit (package/commit) pushes as a pull request. " +
    "The repository is the package's own or the person's fork of it — it must hold the package as installed here — or an empty one. " +
    "A FOLLOWED package (a subscription keeps it up to date) is never moved: a change to it is a code change in the repository it follows. " +
    "The call becomes a proposal the person approves on a card naming the package, the repository and the edits it keeps; strut moves it when they accept and tells you the result on a later turn. " +
    "Put why in `rationale`, in the person's terms. Never moves on its own: a direct call is refused. " +
    "Only an ADMIN of this strut server accepts it: when the person is not one, the call is refused (admin_required:) — tell them an admin moves it from Packages (Move to a repo…).",
  input,
  output: z.any(),
  approver: "admin",
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    const title = `Move ${cfg.package} to a repo`;
    const packages = ctx.services?.packages;
    const repo = await packages?.repo?.(cfg.package).catch(() => undefined);
    if (repo) return { title, summary: `${cfg.package} is opened here as a repo already (${repo.url}): its edits reach git with package/commit.` };
    const here = await packages?.installed?.(cfg.package).catch(() => undefined);
    if (!here) return { title, summary: `${cfg.package} is not installed here, so there is nothing to move.` };
    // A followed package is never moved (the server refuses it): say where its change goes.
    if (here.door === "distro") return { title, summary: notOpened(cfg.package, here) };
    const where = `${cfg.url}${cfg.ref ? ` (${cfg.ref})` : ""}${cfg.path ? `#${cfg.path}` : ""}`;
    const kept = here.edited.map((i) => i.name);
    const lines = [
      `Opens ${where} as the home of ${cfg.package}${here.version ? ` ${here.version}` : ""}${here.source ? `, installed from ${here.source}` : ""}, in place: nothing is uninstalled.`,
      "The repository must hold the package as installed here; an empty one gets it as its first commit, pushed as the person who accepts.",
      kept.length ? `The edits made here stay, as the repo's pending edits for the first Commit: ${kept.join(", ")}.` : "Nothing was edited here: the repo starts clean.",
    ];
    const fields: CardField[] = [
      { label: "Package", value: `${cfg.package}${here.version ? ` ${here.version}` : ""}` },
      { label: "Repository", value: where, kind: "ref" },
      { label: "Edits kept", value: kept.length ? kept.join(", ") : "none" },
    ];
    return { title, summary: lines.join(" "), fields, actions: { accept: "Move to the repo", reject: "Don't move" }, full: true };
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!ctx.proposal) {
      throw new Error(
        "package/move-to-repo runs only as a proposal a person accepted: it opens a package in a git repository with a person's credential, and a person decides that, never a tool call. " +
          "Ask for it as a tool call the person approves (the agent's approve: list names it); a workflow step, meta/run-step or a subflow cannot reach it.",
      );
    }
    const door = ctx.services?.packages?.moveToRepo;
    if (!door) throw new Error("package/move-to-repo needs strut's package door (ctx.services.packages.moveToRepo); the standard strut server provides it.");
    return door(cfg.package, {
      proposal: ctx.proposal.id,
      url: cfg.url,
      ...(cfg.ref ? { ref: cfg.ref } : {}),
      ...(cfg.path ? { path: cfg.path } : {}),
      ...(ctx.actor ? { actor: ctx.actor } : {}),
    });
  },
});
