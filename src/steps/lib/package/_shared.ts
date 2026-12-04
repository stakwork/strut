/** What to do with a package that is not opened here as a repo: the next
 *  step, so an agent finds the way to git (Move to a repo) and takes no other. */
export function notOpened(pkg: string, here: { version?: string; source?: string; edited: Array<{ name: string }> } | undefined): string {
  if (!here) return `${pkg} is neither installed nor opened here as a repo, so there is nothing to commit: to put a package made here in git, an admin uses Create repo on its page (Packages).`;
  const edits = here.edited.length ? ` Its edits here (${here.edited.map((i) => i.name).join(", ")}) are this server's own until then.` : "";
  return (
    `${pkg} is installed here${here.source ? ` from ${here.source}` : ""} but not opened as a repo, so nothing carries it to git yet. ` +
    `Next: move it to a repo — propose package/move-to-repo with the package's repository, the person's fork of it, or an empty one (an admin accepts), or an admin uses Move to a repo… on its row in Packages. ` +
    `The edits made here are kept as the repo's pending edits, and a Commit then pushes them.${edits}`
  );
}
