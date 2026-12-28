/**
 * Module-level maps keyed by paths under a strut's data folder (its rooms,
 * its proposals' index, its jobs' feeds…), and how many open struts there
 * are over each folder. When the last one over a folder closes, every such
 * map forgets the keys under it: a process that opens and closes thousands
 * of struts (an eval's samples, each on a folder of its own) keeps none of
 * them. Two struts over one folder share its entries, so the first to close
 * leaves them to the other.
 */
import { resolve, sep } from "node:path";

type Keyed = Map<string, unknown> | Set<string>;

const maps = new Map<string, Keyed>();
const open = new Map<string, number>();

const inside = (dir: string, path: string): boolean => path === dir || path.startsWith(dir + sep);

/** `m`, declared as keyed by paths under data folders. `name` is how
 *  `keysUnder` names it. */
export function perFolder<M extends Keyed>(name: string, m: M): M {
  maps.set(name, m);
  return m;
}

/** A strut opened over `dataDir`. The function it returns is the strut's
 *  close (only the first call counts): with no other strut open over the
 *  folder, every `perFolder` map forgets its keys under it, but those under
 *  a folder another open strut has. */
export function holdFolder(dataDir: string): () => void {
  const dir = resolve(dataDir);
  open.set(dir, (open.get(dir) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (open.get(dir) ?? 1) - 1;
    if (left > 0) return void open.set(dir, left);
    open.delete(dir);
    const others = [...open.keys()].filter((o) => inside(dir, o));
    for (const m of maps.values())
      for (const k of [...m.keys()]) {
        const p = resolve(k);
        if (inside(dir, p) && !others.some((o) => inside(o, p))) m.delete(k);
      }
  };
}

/** The keys under `dataDir`, by map (the maps that have none left out). */
export function keysUnder(dataDir: string): Record<string, string[]> {
  const dir = resolve(dataDir);
  const out: Record<string, string[]> = {};
  for (const [name, m] of maps) {
    const ks = [...m.keys()].filter((k) => inside(dir, resolve(k)));
    if (ks.length) out[name] = ks;
  }
  return out;
}
