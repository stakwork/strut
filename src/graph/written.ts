/**
 * WHO CREATED WHAT, as it is written: the node and edge writers tell each
 * listener of every node or edge a write CREATED for a caller (`created_by`)
 * — never one it found, updated or restored. A load test records its
 * people's this way (src/tests.ts), on Neo4j too, where most types keep no
 * `created_by` (strut-schemas.ts `OWN_CREATED_BY`), so DELETE /tests/:id
 * erases exactly what they made. No schema change: nothing is stored on the
 * node.
 */
export interface Written {
  kind: "node" | "edge";
  ref_id: string;
  namespace?: string;
  by: string;
}

export type WrittenListener = (w: Written) => void;

/** A writer's listeners: told after its write committed (or, on a caller's
 *  transaction, after the write's statements ran). A listener that throws
 *  never fails the write. */
export class WrittenListeners {
  private readonly listeners = new Set<WrittenListener>();
  /** Listen; the answer stops listening. */
  on(fn: WrittenListener): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  tell(w: Written): void {
    for (const fn of this.listeners) {
      try {
        fn(w);
      } catch (err) {
        console.error("[graph] a written-listener failed:", err);
      }
    }
  }
  get size(): number {
    return this.listeners.size;
  }
}

/** A node mutation committed through `NodeWriter` (or Ladybug merge / test
 *  clear): what in-process caches subscribe to for automatic invalidation. */
export interface NodeMutation {
  op: "write" | "update" | "delete" | "restore" | "clear";
  ref_id: string;
  node_type?: string;
  role?: string;
  namespace?: string;
}

export type NodeMutationListener = (m: NodeMutation) => void;

/** A writer's mutation listeners: told after a node write, update, delete,
 *  restore or merge commits. A listener that throws never fails the write. */
export class NodeMutationListeners {
  private readonly listeners = new Set<NodeMutationListener>();
  /** Listen; the answer stops listening. */
  on(fn: NodeMutationListener): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  tell(m: NodeMutation): void {
    for (const fn of this.listeners) {
      try {
        fn(m);
      } catch (err) {
        console.error("[graph] a mutation-listener failed:", err);
      }
    }
  }
  get size(): number {
    return this.listeners.size;
  }
}
