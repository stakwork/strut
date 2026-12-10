/**
 * A FOLLOWER ON RELEASED MOVES TO LATEST BEFORE ITS FIRST EDIT
 * (package-homes Decided 24). A package followed from a linked strut on its
 * released version (`stable`) can't send a change back: a push lands on the
 * latest (`main`), and a change made on an older release would be built on
 * the wrong one. So before a person's first write to an item of such a
 * package, its subscription moves to the latest and is read, and the edit
 * is made on what it will land on. Nobody is asked: the edit is the switch
 * (Decided 23, a choice shows only to someone who switches).
 *
 * The wrapper sees the writes a person makes to an item (`EDITS`) and
 * leaves a door's alone (an install's, a seed's: their `source`). The hook
 * (createStrut) does the move, and refuses the write when the item itself
 * changed in it: the person's change was made on the released version, and
 * written now it would undo the team's. They read it again and make it on
 * the latest.
 */
import type { VersionSource, WorkspaceStore } from "../workspace.js";

export type ItemKind = "workflow" | "step" | "app";

/** A person's writes to an item: the method, and where it takes its options. */
const EDITS: Record<string, { kind: ItemKind; opts: number }> = {
  createWorkflow: { kind: "workflow", opts: 5 },
  publishWorkflow: { kind: "workflow", opts: 6 },
  publishWorkflowByContent: { kind: "workflow", opts: 5 },
  publishStep: { kind: "step", opts: 4 },
  publishApp: { kind: "app", opts: 3 },
};

/** A door's writes, never a person's edit. */
const DOORS = new Set<VersionSource>(["seed", "install", "distro", "repo"]);

/** What runs before a person's write to `name`; it throws to refuse it. */
export type BeforeEdit = (kind: ItemKind, name: string) => Promise<void>;

/** The store, with `before()` (read at each call: set after the store is
 *  made) run ahead of a person's write to an item named `publisher/name/…`. */
export function latestFirst(ws: WorkspaceStore, before: () => BeforeEdit | undefined): WorkspaceStore {
  return new Proxy(ws, {
    get(target, prop) {
      // The store's own `this`: a getter or a method may read its private fields.
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      const fn = v as (...args: unknown[]) => unknown;
      const edit = typeof prop === "string" ? EDITS[prop] : undefined;
      if (!edit) return fn.bind(target);
      return async (...args: unknown[]) => {
        const name = args[0];
        const source = (args[edit.opts] as { source?: VersionSource } | undefined)?.source;
        const hook = before();
        if (hook && typeof name === "string" && name.split("/").length >= 3 && !(source && DOORS.has(source))) await hook(edit.kind, name);
        return fn.apply(target, args);
      };
    },
  });
}
