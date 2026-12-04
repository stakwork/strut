import { followedFrom, refRepository } from "../../../packages/origin.js";

/** What to do with a package that is not opened here as a repo: the next
 *  step, so an agent finds the way to git (Move to a repo) and takes no other.
 *  A FOLLOWED one (a subscription keeps it up to date) is never moved: its
 *  change is a code change in the repository it follows. */
export function notOpened(pkg: string, here: { door?: string; version?: string; source?: string; follows?: string; edited: Array<{ name: string }> } | undefined): string {
  if (!here) return `${pkg} is neither installed nor opened here as a repo, so there is nothing to commit: to put a package made here in git, an admin uses Create repo on its page (Packages).`;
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
