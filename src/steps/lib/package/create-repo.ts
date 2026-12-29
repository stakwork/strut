import { z } from "zod";
import type { CardField } from "../../../core.js";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PACKAGE_NAME } from "../../../packages/format.js";
import { itemNames, repoName } from "./_shared.js";
import { publishedFrom } from "../../../workspace.js";

/**
 * CREATE REPO (src/packages/repos.ts `create`; the Packages page's Create
 * repo): an AGENT asks to turn items MADE HERE — workflows, steps, apps named
 * under `publisher/name/` — into a package, pushed as the first commit of an
 * EMPTY git repository and opened here as a repo. A PERSON says yes: it
 * reaches a remote with a person's credential, so it runs ONLY as a proposal
 * an admin accepted (`ctx.proposal`), as `package/move-to-repo` does, and the
 * door behind it (`ctx.services.packages.createRepo`, createStrut) checks the
 * accepted record on disk for this very package and repository.
 *
 * This is the path for a package that is neither installed nor opened: a
 * package made here has no row to move (`package/move-to-repo` refuses it).
 */

const names = z.array(z.string().min(1));

const input = z.object({
  package: z.string().regex(PACKAGE_NAME, "a package is named publisher/name").describe("publisher/name: the prefix its items are named under"),
  url: z.string().min(1).describe("https URL of an empty repository"),
  version: z.string().min(1).default("0.1.0").describe("version the first commit records"),
  branch: z.string().min(1).optional().describe("branch to create (default main)"),
  path: z.string().min(1).optional().describe("folder for the package, if not the root"),
  description: z.string().optional(),
  license: z.string().optional(),
  workflows: names.optional().describe("workflow names, each with what it runs"),
  steps: names.optional().describe("custom steps beyond what the workflows reach"),
  apps: names.optional().describe("app names, each with what its grants run"),
  concepts: names.optional().describe("Concept pages, each with the pages under it"),
  conceptsAlone: names.optional().describe("Concept pages without the pages under them"),
  types: names.optional().describe("graph type names"),
});

export default defineStep({
  type: "package/create-repo",
  effect: "write",
  description:
    "Make a package of items made on this server, push it as the first commit of a new, empty git repository, and open it here as a repo. Items not yet named under publisher/name/ are copied under it. " +
    "Use it only when the package is neither installed nor opened here. The call becomes a card an admin approves; the result comes on a later turn. " +
    "Put why in `rationale`. If refused with admin_required, tell the person an admin uses Create repo in Packages.",
  input,
  output: z.any(),
  approver: "admin",
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    const title = `Create a repo for ${cfg.package}`;
    const packages = ctx.services?.packages;
    const repo = await packages?.repo?.(cfg.package).catch(() => undefined);
    if (repo) return { title, summary: `${cfg.package} is opened here as a repo already (${repo.url}): its edits reach git with package/commit.` };
    const here = await packages?.installed?.(cfg.package).catch(() => undefined);
    if (here) return { title, summary: `${cfg.package} is installed here already: Create repo makes a NEW package. To put it in git use package/move-to-repo.` };
    const where = `${cfg.url}${cfg.branch ? ` (${cfg.branch})` : ""}${cfg.path ? `#${cfg.path}` : ""}`;
    // Each kind once, its names without the package's prefix.
    const kinds: Array<[string, string[] | undefined]> = [
      ["Workflows", cfg.workflows],
      ["Steps", cfg.steps],
      ["Apps", cfg.apps],
      ["Concepts", [...(cfg.concepts ?? []), ...(cfg.conceptsAlone ?? [])]],
      ["Types", cfg.types],
    ];
    const fields: CardField[] = [
      { label: "Repository", value: where, kind: "ref" },
      { label: "Version", value: cfg.version },
      ...kinds.filter(([, names]) => names?.length).map(([label, names]) => ({ label, value: itemNames(cfg.package, names!) })),
    ];
    return {
      title: `Create ${repoName(cfg.url)} for ${cfg.package}`,
      summary: "Its first commit, pushed as whoever accepts, into an empty repository; then it is opened here as a repo.",
      fields,
      actions: { accept: "Create and push", reject: "Don't create" },
      full: true,
    };
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!ctx.proposal) {
      throw new Error(
        "package/create-repo runs only as a proposal a person accepted: it pushes to a git repository with a person's credential, and a person decides that, never a tool call. " +
          "Ask for it as a tool call the person approves (the agent's approve: list names it); a workflow step, meta/run-step or a subflow cannot reach it.",
      );
    }
    const door = ctx.services?.packages?.createRepo;
    if (!door) throw new Error("package/create-repo needs strut's package door (ctx.services.packages.createRepo); the standard strut server provides it.");
    return door(cfg.package, { proposal: ctx.proposal.id, request: cfg, ...publishedFrom(ctx) });
  },
});
