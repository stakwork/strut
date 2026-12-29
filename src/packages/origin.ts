/**
 * Where an item comes from, in the few words its line in a list carries —
 * an app's (app/list, app/recent, app/get), a workflow's (meta/list-workflows,
 * meta/recent-workflows) and a step's (meta/list-steps, meta/search-steps), and
 * a package's own line (package/recent): what tells an agent WHERE a change
 * to it goes, so an item that is also in a repository is not taken for a
 * code change, nor strut's own for one that can be edited here
 * (plans/one-job-agent.md §7). The `Recent Apps` and `Packages` pages say
 * what each means.
 *
 *   - strut seeded it: the next boot publishes the committed version
 *     again. The line names strut's repository (`own`), so a server that
 *     holds it changes the code there, and any other changes a copy;
 *   - its package is opened here as a repository (app-repos.md §3): edited
 *     in place, and committed to the repository on a person's yes;
 *   - an installed package's: edited here, this server's own until the
 *     package is moved to a repo;
 *   - a FOLLOWED package's (a subscription installed it and keeps it up to
 *     date): a change is a code change in the repository it follows, which
 *     the line names when the subscription follows a `git+` branch;
 *   - none of these, undefined: made here, changed here.
 */
import { readFileSync } from "node:fs";
import { packagePrefixOf } from "../workspace.js";

/** A repository as the lists of Recent Work write one, `host/owner/name`,
 *  so an item's line and a repository's line read alike. */
export const repoAddress = (url: string): string =>
  url
    .replace(/^git\+/, "")
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");

/** The repository a `git+` ref names, as `repoAddress` writes one: its
 *  branch (`@…`) and folder (`#…`) dropped. */
export const refRepository = (ref: string): string => repoAddress(ref.replace(/#.*$/, "").replace(/@[^/@]*$/, ""));

/** What a followed package's line names (`itemOrigin`): the repository of
 *  the `git+` ref it follows, and the branch when the ref names one. */
export function followedFrom(ref: string): string {
  const branch = /@([^/@]+)$/.exec(ref.replace(/#.*$/, ""))?.[1];
  return branch ? `${refRepository(ref)} (${branch})` : refRepository(ref);
}

/** Where strut's own code lives, as its package.json says (`repository`):
 *  what the line of an item strut seeded names. Undefined when the package
 *  names none, or cannot be read. */
export function strutRepository(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as { repository?: string | { url?: string } };
    const url = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    return url ? repoAddress(url) : undefined;
  } catch {
    return undefined;
  }
}

/** How the line of an item strut seeded starts. */
export const STRUTS_OWN = "strut's own";

/** The line's words for one item (the module comment). `followed`: its
 *  package came by a subscription, with the `git+` ref it follows if any. */
export function itemOrigin(item: { seeded?: boolean; package?: string }, repo?: { url: string }, own?: string, followed?: { ref?: string }): string | undefined {
  if (item.seeded) return own ? `${STRUTS_OWN}, from ${own}` : STRUTS_OWN;
  if (!item.package) return undefined;
  if (repo) return `repo ${repoAddress(repo.url)}, opened here`;
  if (followed) return `package ${item.package}, followed${followed.ref ? ` from ${followedFrom(followed.ref)}` : ""}`;
  return `package ${item.package}`;
}

/** A resolver for many names at once, from one read of what is installed,
 *  what is opened as a repo and what is followed: an item is a package's
 *  when its name is under an installed package's prefix. `seeded` says
 *  strut put it there. */
export function originResolver(
  installed: Iterable<string>,
  repos: Iterable<{ package: string; url: string }>,
  own?: string,
  followed: ReadonlyMap<string, { ref?: string }> = new Map(),
): (name: string, seeded?: boolean) => string | undefined {
  const packages = new Set(installed);
  const opened = new Map([...repos].map((r) => [r.package, r]));
  return (name, seeded) => {
    if (seeded) return itemOrigin({ seeded: true }, undefined, own);
    const pkg = packagePrefixOf(name);
    if (!pkg || !(packages.has(pkg) || opened.has(pkg))) return undefined;
    return itemOrigin({ package: pkg }, opened.get(pkg), own, followed.get(pkg));
  };
}
