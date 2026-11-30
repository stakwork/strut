/**
 * The link rule (plans/agent-containers.md §2.3, docs/security.md "Links").
 *
 * Code in a run's sandbox writes into the run's folder and the job's folder,
 * and can leave a link there that points anywhere. strut reads and writes
 * those folders itself, with strut's own reach. So every read or write strut
 * makes under such a folder by a path it did not choose goes through
 * `pathInside`: the real path of the target, refused when it leaves the
 * folder. A link that stays inside the folder keeps working.
 *
 * The caller opens the path `pathInside` returns, never the one it was
 * given: a check and a use that each resolve the path could read two
 * different files.
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/** Links followed for one path before it is refused (Linux's own limit). */
const MAX_HOPS = 40;

const within = (root: string, abs: string): boolean => abs === root || abs.startsWith(root.endsWith(sep) ? root : root + sep);

/** The real path of `abs`, which need not exist: the real path of its
 *  nearest existing parent, with the rest after it. A link to nothing is
 *  followed to where it points, so a write through it is checked at the
 *  file it would create. */
function realOf(abs: string, hops = 0): string {
  try {
    return realpathSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
  }
  const parent = dirname(abs);
  if (parent === abs) return abs;
  let target: string | undefined;
  try {
    if (lstatSync(abs).isSymbolicLink()) target = readlinkSync(abs);
  } catch {
    // Not there: a parent is missing, or is a link to nothing.
  }
  if (target === undefined) return join(realOf(parent, hops), basename(abs));
  if (hops >= MAX_HOPS) throw Object.assign(new Error(`too many links: ${abs}`), { code: "ELOOP" });
  return realOf(resolve(realOf(parent, hops), target), hops + 1);
}

/**
 * The real path of `path` (relative to `root`, or absolute) when it stays
 * inside `root`, else a throw. `..` is taken as written, before any link:
 * `a/../b` is `b`. The target need not exist: for a new file it is its
 * nearest existing parent that is checked.
 */
export function pathInside(root: string, path: string): string {
  const base = resolve(root);
  const abs = resolve(base, path);
  if (!within(base, abs)) throw new Error(`"${path}" is outside the folder`);
  const real = realOf(abs);
  if (!within(realOf(base), real)) throw new Error(`"${path}" leads outside the folder through a link`);
  return real;
}
