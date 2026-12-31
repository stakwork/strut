import { z } from "zod";
import type { CardField } from "../../../core.js";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PACKAGE_NAME } from "../../../packages/format.js";
import type { AppPublishPlan } from "../../../packages/publish-app.js";
import type { RunThere } from "../../../packages/pushes.js";
import { adminStanding, proposalsOf } from "../../../proposals.js";
import { changesCount, commitBranch, describeSend, itemNames, messageField, messageTitle, notOpened, repoName } from "./_shared.js";
import { publishedFrom } from "../../../workspace.js";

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
 *
 * A package KEPT HERE (package-homes §2.2: made here, or released here
 * before; `packages.homePlan`) has no repository: its Commit… makes a
 * release on this box's own latest, built as a push is, its message on the
 * box's record. Nothing leaves the box, so its yes is the person's own, and
 * the box's "Members can push" is the check (Decided 16): an admin's goes
 * on, a member's is refused while it is off, waits for an admin's review on
 * Review first, and goes on when it is on. While it is off only an admin
 * commits one (`approver`, per call).
 *
 * THE TEAM'S package (followed here from a linked strut's latest, package-
 * homes §2.5) goes home as `package/push` sends it (Decided 22: Commit… is
 * the one verb): built here, sent to that server, where its "Members can
 * push" decides. Its yes is the person's own when their own link carries it
 * (`packages.ownLink`); one that would go out with the box's token is an
 * admin's, as a repository's commit is.
 *
 * AN APP made here (`app`, with `to`) is published to a linked server
 * (src/packages/publish-app.ts): its first commit makes it the team's there
 * and here, so the next is a team package's. It gives the app here another
 * name, so its yes is an admin's, as the page's own Publish is.
 */

type Packages = NonNullable<StrutCapabilities["packages"]>;
/** The linked strut a package is the team's from, when it is. */
const teamOf = async (packages: Packages | undefined, pkg: string) => (await packages?.installed?.(pkg).catch(() => undefined))?.team;

const fields = z.object({
  package: z.string().regex(PACKAGE_NAME, "a package is named publisher/name").optional().describe("publisher/name"),
  app: z.string().min(1).optional().describe("instead of package: an app made here, to publish to the linked server `to`"),
  to: z.string().min(1).optional().describe("with app: the server's id (strut/list-peers)"),
  message: z
    .string()
    .min(1)
    .describe("what changed, in the person's terms; start from package/commit-message's. Its first line is the title"),
  branch: z
    .string()
    .min(1)
    .optional()
    .describe("repo only: branch to push to; omit for the branch it follows. Name another only if the person asked"),
  pr: z
    .boolean()
    .optional()
    .describe("repo only: true for a new branch and pull request, only if the person asked; with another `branch` a pull request opens unless false. GitHub only"),
});
const input = fields
  .refine((q) => !!q.package !== !!q.app, { message: "package/commit takes `package`, or `app` with `to`" })
  .refine((q) => !!q.app === !!q.to, { message: "`app` and `to` go together: the app made here, and the linked server it goes to (strut/list-peers)" });
type Input = z.infer<typeof fields>;

export default defineStep({
  type: "package/commit",
  effect: "write",
  description:
    "Commit a package to where it lives: a repo's edits are pushed to its git branch, a package kept here is released here, a team's package goes back to the server it came from. With `app` and `to`: publish an app made here to a linked server, for everyone there. " +
    "The call becomes a card the person approves; the result comes on a later turn. Put what changed in `message` and why in `rationale`. " +
    "An installed package not opened as a repo needs package/move-to-repo first. If refused with admin_required, tell the person an admin commits it.",
  input,
  output: z.any(),
  // A repository's commit may push with the deployment's token: an admin's.
  // A release here leaves nothing out of the box: the person's own, with the
  // box's setting as the check — an admin's alone while members may not push.
  // The team's goes out over a link: the person's own yes when their own
  // link carries it, an admin's when it would carry the box's token.
  // An app's gives it another name here: an admin's.
  async approver(cfg, ctx: StepContext<StrutCapabilities>) {
    const packages = ctx.services?.packages;
    if (!cfg.package || !packages?.homePlan || (await packages.repo?.(cfg.package))) return "admin";
    const plan = await packages.homePlan(cfg.package);
    if (plan) return plan.membersPush !== "off" ? undefined : "admin";
    const team = await teamOf(packages, cfg.package);
    const actor = ctx.actor ?? ctx.principal;
    return team && actor && (await packages.ownLink?.(team, actor)) ? undefined : "admin";
  },
  // Nothing for a person to decide: the server would refuse it, or has it.
  async answerGated(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!cfg.app || !cfg.to) return undefined;
    const plan = await ctx.services?.packages?.appPlan?.(cfg.app, cfg.to, ctx.actor);
    if (plan?.refused) return { published: false, reason: plan.refused.message };
    if (plan?.state === "same") return { published: false, reason: `${plan.title} is on ${plan.to.label} as it is here` };
    if (plan?.state === "waiting") return { published: false, reason: `${plan.title} waits for an admin of ${plan.to.label} to accept it` };
    return undefined;
  },
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!cfg.package) return describeApp(cfg, await ctx.services?.packages?.appPlan?.(cfg.app!, cfg.to!, ctx.actor).catch(() => undefined));
    const title = `Commit ${cfg.package} to its repository`;
    const repo = await ctx.services?.packages?.repo?.(cfg.package).catch(() => undefined);
    const plan = repo ? undefined : await ctx.services?.packages?.homePlan?.(cfg.package).catch(() => undefined);
    if (plan) return describeHere({ ...cfg, package: cfg.package }, plan, (await adminStanding(ctx, proposalsOf(ctx.services))) === false);
    const team = repo ? undefined : await teamOf(ctx.services?.packages, cfg.package);
    if (team) {
      const sent = await ctx.services?.packages?.pushPlan?.(cfg.package, team, ctx.actor).catch(() => undefined);
      return describeSend(cfg.package, team, sent, { title: `Commit ${cfg.package} to ${team}`, verb: "commit", message: cfg.message, accept: "Commit", reject: "Don't commit" });
    }
    if (!repo) {
      const here = await ctx.services?.packages?.installed?.(cfg.package).catch(() => undefined);
      return { title, summary: notOpened(cfg.package, here) };
    }
    const target = commitBranch(cfg, repo);
    const straight = target === repo.branch;
    // A fork's pull request goes to the repository it was forked from.
    const into = repo.forkOf ? `${repo.forkOf}'s ${repo.branch}` : repo.branch;
    const pr = !straight && cfg.pr !== false;
    const changed = repo.forked.map((i) => i.name);
    // The headline: how much, where, onto what.
    const what = changed.length ? changesCount(changed.length) : cfg.package;
    const onto = straight || !pr ? `→ ${target ?? "a new branch"}` : `as a pull request into ${into}`;
    const fields: CardField[] = [
      { label: "Package", value: `${cfg.package}${repo.path ? ` (in ${repo.path}/)` : ""}`, kind: "ref" },
      { label: "Repository", value: repo.url, kind: "ref" },
      {
        label: "Branch",
        value: straight
          ? `${repo.branch}, pushed as whoever accepts (a new branch with a pull request instead, if ${repo.branch} is protected)`
          : `${target ? `the branch ${target}` : "a new branch"}${pr ? `, with a pull request into ${into}` : ""}, pushed as whoever accepts`,
      },
      { label: `Changed since ${repo.commit.slice(0, 7)}`, value: itemNames(cfg.package, changed) },
      ...messageField(cfg.message),
    ];
    const summary = messageTitle(cfg.message);
    return {
      title: `Commit ${what} to ${repoName(repo.url)} ${onto}`,
      ...(summary ? { summary } : {}),
      fields,
      actions: { accept: "Commit and push", reject: "Don't commit" },
      full: true,
    };
  },
  // What the person reads once it applied: above all, a pull request still
  // to merge, since until then the change is live here and nowhere else.
  outcome(out: { published?: { title: string; to: string; there?: RunThere }; committed?: boolean; commit?: string; branch?: string; pushed?: boolean; pr?: { url: string; number: number }; prSkipped?: string; protectedBranch?: string; package?: string; version?: string; state?: string; to?: string; caughtUp?: boolean }) {
    if (out?.published) {
      const { title, to, there } = out.published;
      if (out.state === "waiting") return `${title} waits for an admin of ${to} to accept it.`;
      if (there?.status === "waiting") return `${title} is on ${to}. An admin there adds its keys first: ${there.secrets.join(", ")}.`;
      if (there?.status === "ask") return `${title} is on ${to}. An admin there turns it on.`;
      if (there?.status === "error") return `${title} is on ${to}, but did not open there: ${there.error}`;
      return `${title} is on ${to}.`;
    }
    // The team's, sent to the server it is followed from.
    if (out?.state && out.to) {
      const again = out.caughtUp ? ` ${out.to} had a newer release: this server took it first, and the change went in on it.` : "";
      return (out.state === "waiting" ? `${out.package} ${out.version} waits for an admin's review on ${out.to}.` : `Committed ${out.package} ${out.version} to ${out.to}'s latest.`) + again;
    }
    // A release here.
    if (out?.state) return out.state === "waiting" ? `${out.package} ${out.version} waits for an admin's review here.` : `Released ${out.package} ${out.version} here.`;
    if (!out?.committed) return "Nothing to commit.";
    const sha = out.commit?.slice(0, 7) ?? "";
    if (!out.pushed) return `Committed ${sha}, nothing pushed.`;
    const held = out.protectedBranch ? `${out.protectedBranch} is protected. ` : "";
    if (out.pr) return `${held}Not merged yet: [pull request #${out.pr.number}](${out.pr.url}).`;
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
    if (!cfg.package) {
      if (!packages?.publishApp) throw new Error("package/commit needs strut's package door (ctx.services.packages.publishApp); the standard strut server provides it.");
      return packages.publishApp(cfg.app!, cfg.to!, { proposal: ctx.proposal.id, message: cfg.message, ...publishedFrom(ctx) });
    }
    const kept = !!(await packages?.homePlan?.(cfg.package).catch(() => undefined)) || !!(await teamOf(packages, cfg.package));
    if (packages?.repo && !kept && !(await packages.repo(cfg.package).catch(() => undefined))) {
      const here = await packages.installed?.(cfg.package).catch(() => undefined);
      throw new Error(`package_repo_not_open: ${notOpened(cfg.package, here)}`);
    }
    const door = packages?.commit;
    if (!door) throw new Error("package/commit needs strut's package door (ctx.services.packages.commit); the standard strut server provides it.");
    return door(cfg.package, {
      proposal: ctx.proposal.id,
      message: cfg.message,
      ...(cfg.branch ? { branch: cfg.branch } : {}),
      ...(cfg.pr !== undefined ? { pr: cfg.pr } : {}),
      ...publishedFrom(ctx),
    });
  },
});

type HomePlan = NonNullable<Awaited<ReturnType<NonNullable<NonNullable<StrutCapabilities["packages"]>["homePlan"]>>>>;

/** The card of an app published to a linked server: the app, the server, and
 *  what the person could not guess. */
function describeApp(cfg: Input, plan: AppPublishPlan | undefined) {
  const title = plan?.title ?? cfg.app!;
  const to = plan?.to.label ?? cfg.to!;
  const changed = plan?.state === "changed";
  const summary = messageTitle(cfg.message);
  const fields: CardField[] = [
    { label: `On ${to}`, value: plan?.lands === "review" ? "Opens for everyone once an admin there accepts it." : "Opens for everyone right away." },
    ...(changed ? [] : [{ label: "Here", value: "Your copy and theirs become one app: changes published by anyone reach everyone." }]),
    ...(plan?.another ? [{ label: "Already there", value: `Another app called ${title}. This adds a second one.` }] : []),
    ...(plan?.startsEmpty ? [{ label: "Saved data", value: `Shared on ${to} from now on, and starts empty.` }] : []),
    ...messageField(cfg.message),
  ];
  return {
    title: changed ? `Publish changes to ${title} on ${to}` : `Publish ${title} to ${to}`,
    ...(summary ? { summary } : {}),
    fields,
    actions: { accept: "Publish", reject: "Don't publish" },
  };
}

/** The card of a release here: the version, what it builds on, what
 *  changed, and, for a member while the box reviews first, that it waits. */
function describeHere(cfg: { package: string; message: string }, plan: HomePlan, member: boolean) {
  const version = plan.version ?? "the next version";
  const sent = plan.changes.filter((c) => c.change === "edited" || c.change === "new").map((c) => c.name);
  const waits = member && plan.membersPush === "review";
  const fields: CardField[] = [
    { label: "Where", value: `This server's latest, where every strut that follows ${cfg.package} takes it${waits ? ", once an admin here has reviewed it" : ""}.` },
    { label: "Builds on", value: plan.base ? (plan.base.version ?? plan.base.digest.slice(7, 19)) : "nothing: its first release" },
    { label: "Changes", value: itemNames(cfg.package, sent) },
    ...messageField(cfg.message),
  ];
  const summary = messageTitle(cfg.message);
  return {
    title: `Release ${cfg.package} ${version} here${waits ? " (an admin reviews it first)" : ""}`,
    ...(summary ? { summary } : {}),
    fields,
    actions: { accept: "Commit", reject: "Don't commit" },
  };
}
