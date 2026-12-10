import type { CardField } from "../../../core.js";
import { followedFrom, refRepository } from "../../../packages/origin.js";

/** The label of `package/push`'s card field that names the locked edits a
 *  push sends over the team's change, joined by ", ". The door (createStrut)
 *  reads the accepted card's: what the person saw is what goes. */
export const PUSH_REPLACES = "Replaces the team's change to";

/** What to do with a package that is not opened here as a repo: the next
 *  step, so an agent finds the way to git (Move to a repo) and takes no other.
 *  A FOLLOWED one (a subscription keeps it up to date) is never moved: its
 *  change is a code change in the repository it follows. */
export function notOpened(pkg: string, here: { door?: string; version?: string; source?: string; follows?: string; team?: string; edited: Array<{ name: string }> } | undefined, publisher?: string): string {
  if (!here && publisher && pkg.split("/")[0] !== publisher) {
    return `${pkg} is not under this server's publisher name, ${publisher}, so it is not kept here and nothing commits it here: a package kept here is named ${publisher}/<name>. To put ${pkg} in git instead, propose package/create-repo (an EMPTY repository, the items to carry; an admin accepts), or an admin uses Create repo on its page (Packages).`;
  }
  if (!here) return `${pkg} is neither installed nor opened here as a repo, and nothing here is under its name, so there is nothing to commit. A package starts here as itself: make its first item under ${pkg}/, then package/commit releases it here. To put it in git instead, propose package/create-repo (an EMPTY repository, the items to carry; an admin accepts), or an admin uses Create repo on its page (Packages).`;
  if (here.team) {
    return `${pkg} is the team's, followed here from the peer ${here.team}: it is not opened as a repo. A change made here goes back to ${here.team} with package/commit { package: "${pkg}" }, which the person accepts on a card.`;
  }
  if (here.door === "distro") {
    const edited = here.edited.length ? ` Edited here already: ${here.edited.map((i) => i.name).join(", ")}.` : "";
    return (
      `${pkg} is followed here${here.follows ? ` from ${followedFrom(here.follows)}` : ""}: a subscription keeps it up to date, so it is not moved to a repo and nothing here commits it. ` +
      `A change to it is a code change in ${here.follows ? refRepository(here.follows) : "the repository it is published from"} (\`Code Change\`), which reaches this server when the branch it follows moves. ` +
      `An edit made here stays this server's own, and that item stops taking the package's updates.${edited}`
    );
  }
  const edits = here.edited.length ? ` Its edits here (${here.edited.map((i) => i.name).join(", ")}) are this server's own until then.` : "";
  return (
    `${pkg} is installed here${here.source ? ` from ${here.source}` : ""} but not opened as a repo, so nothing carries it to git yet. ` +
    `Next: move it to a repo — propose package/move-to-repo with the package's repository, the person's fork of it, or an empty one (an admin accepts), or an admin uses Move to a repo… on its row in Packages. ` +
    `The edits made here are kept as the repo's pending edits, and a Commit then pushes them.${edits}`
  );
}

/** What a push to a peer would do (`packages.pushPlan`), for a card. */
export interface PushPlan {
  base?: { version?: string; digest: string };
  changes: Array<{ name: string; change: string; replaces?: boolean }>;
  reachable: boolean;
  membersPush?: string;
}

/** The card of a change sent to the server a package is followed from —
 *  `package/push`'s, and `package/commit`'s for the team's package: where it
 *  goes, the release it builds on, what is changed here, and what that
 *  server does with it. A locked edit the team has since changed is named
 *  in its own field (`PUSH_REPLACES`): the door sends over theirs only what
 *  the accepted card named. */
export function describeSend(pkg: string, peer: string, plan: PushPlan | undefined, o: { title: string; verb: string; version?: string; message?: string; accept: string; reject: string }) {
  if (!plan) return { title: o.title, summary: `Builds ${pkg} as it is here and sends it to ${peer}.` };
  const onto = !plan.reachable
    ? `${peer} did not answer just now, so what it does with it is not known`
    : plan.membersPush === "on"
      ? `it goes straight onto the team's latest on ${peer}, where every teammate's machine takes it at its next sync`
      : plan.membersPush === "review"
        ? `it waits on ${peer} for an admin there to review and merge it`
        : `${peer} takes no changes from its members now, so it will be refused until an admin there turns that on`;
  const from = plan.base ? `${plan.base.version ?? plan.base.digest.slice(7, 19)}` : `nothing: a first ${o.verb}`;
  const named = (change: string) => plan.changes.filter((c) => c.change === change).map((c) => c.name);
  const sent = [...named("edited"), ...named("new")];
  const changed = sent.length ? sent.join(", ") : "nothing yet";
  const replaces = plan.changes.filter((c) => c.replaces).map((c) => c.name);
  const aside = named("set-aside");
  const fields: CardField[] = [
    { label: "Package", value: `${pkg}${o.version ? ` ${o.version}` : ""}`, kind: "ref" },
    { label: "Goes to", value: peer },
    { label: "Builds on", value: from },
    { label: "Changed here", value: changed },
    ...(replaces.length ? [{ label: PUSH_REPLACES, value: replaces.join(", "), danger: true }] : []),
    ...(aside.length ? [{ label: "Set aside, not sent", value: aside.join(", ") }] : []),
  ];
  const summary =
    `Builds ${pkg} as it is here and sends it to ${peer}: ${onto}. Changed here since ${plan.base ? `${from}` : "it was made"}: ${changed}.` +
    (replaces.length ? ` Locked here, and the team changed ${replaces.length === 1 ? "it" : "them"} since: ${replaces.join(", ")}. This ${o.verb} replaces the team's change.` : "") +
    (aside.length ? ` Not sent: the team changed ${aside.join(", ")}, and the edit here was set aside in its history.` : "") +
    (o.message ? ` Message: ${o.message.split("\n")[0]}` : "");
  return { title: o.title, summary, fields, actions: { accept: o.accept, reject: o.reject } };
}

/** `package/follow`'s `from` as a subscription's ref when it is a
 *  repository's link, or undefined for a linked strut server (a peer id).
 *  The card (`describe`) and the door (createStrut) both read it here. */
export function followRef(from: string): string | undefined {
  if (from.startsWith("git+")) return from;
  if (/^https?:\/\//i.test(from)) return `git+${from}`;
  return undefined;
}

/** Where `package/commit` pushes: the branch it names, else straight to the
 *  branch the repo follows — this server already runs the edits, so that
 *  branch should hold them too. `pr: true`, or a fork (its pull request goes
 *  to the parent), goes to a new branch with a pull request: undefined.
 *  The card (`describe`) and the door (createStrut) both read it here. */
export function commitBranch(cfg: { branch?: string; pr?: boolean }, repo: { branch: string; forkOf?: string }): string | undefined {
  if (cfg.branch) return cfg.branch;
  return cfg.pr === true || repo.forkOf ? undefined : repo.branch;
}
