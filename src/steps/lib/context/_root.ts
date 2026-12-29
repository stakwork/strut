import type { ConceptSources } from "../../../concept-sources.js";
import { MEMORY_ROOTS } from "../../../concept-seed.js";

/** Whether the Concept of this name is the root strut seeds under it, by its
 *  stamp, and not one somebody made here that merely has the name. Asked of
 *  main's page: a branch's copy carries no stamp. */
export async function isStrutsRoot(name: string, sources: Pick<ConceptSources, "fromGit"> | undefined): Promise<boolean> {
  const set = MEMORY_ROOTS[name];
  const source = set && (await sources?.fromGit([name]).catch(() => undefined))?.get(name);
  return !!source && source.set === set.prefix;
}
