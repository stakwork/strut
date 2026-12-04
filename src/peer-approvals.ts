/**
 * Standing peer approvals: what a person allowed ONCE so a workflow's
 * `strut/run-workflow` reaches one workflow on one peer with no card each
 * time — the way a scheduled run, with no one watching, calls another strut.
 *
 * When the host gates `strut/run-workflow` (proposals.ts `requireApproval`),
 * the step refuses unless it runs as an accepted proposal. A standing
 * approval is a narrower yes given in advance: it names the CALLING workflow
 * (the run's own workflow, `workflowOf(ctx)`), the PEER and the workflow ON
 * that peer, all three exactly — no globs, no other peer, no other workflow.
 * It never touches the request itself: the principal is forwarded as for any
 * call, and the peer's own rules (`peer: true`, its sessions) still apply.
 *
 * A person makes one with `POST /peer-approvals` (a person's credential, as
 * a settings screen does), lists them with `GET` and takes one back with
 * `DELETE`. There is no workflow step or agent tool for it: a model can
 * never grant itself one. Kept in `<dataDir>/peer-approvals.json`.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withLock } from "./jobs.js";

export interface PeerApproval {
  /** The workflow whose run may make the call. */
  workflow: string;
  /** The peer's id, as `GET /peers` lists it. */
  peer: string;
  /** The workflow on that peer. */
  peerWorkflow: string;
  at: string;
  /** The person who allowed it. */
  by?: string;
}

export type PeerApprovalKey = Pick<PeerApproval, "workflow" | "peer" | "peerWorkflow">;

export interface PeerApprovalStore {
  list(): Promise<PeerApproval[]>;
  /** Exact match on all three names. */
  allows(key: PeerApprovalKey): Promise<boolean>;
  /** Record one; the same triple is replaced (who, when). */
  add(approval: PeerApproval): Promise<PeerApproval>;
  /** False when there was none. */
  remove(key: PeerApprovalKey): Promise<boolean>;
}

export const PEER_APPROVALS_FILE = "peer-approvals.json";

const same = (a: PeerApprovalKey, b: PeerApprovalKey) => a.workflow === b.workflow && a.peer === b.peer && a.peerWorkflow === b.peerWorkflow;

function tableStore(read: () => Promise<PeerApproval[]>, edit: <T>(fn: (t: PeerApproval[]) => T) => Promise<T>): PeerApprovalStore {
  return {
    list: async () => [...(await read())],
    async allows(key) {
      return (await read()).some((a) => same(a, key));
    },
    add(approval) {
      return edit((t) => {
        const i = t.findIndex((a) => same(a, approval));
        if (i >= 0) t.splice(i, 1);
        t.push(approval);
        return approval;
      });
    },
    remove(key) {
      return edit((t) => {
        const i = t.findIndex((a) => same(a, key));
        if (i >= 0) t.splice(i, 1);
        return i >= 0;
      });
    },
  };
}

export function filePeerApprovals(dataDir: string): PeerApprovalStore {
  const file = join(dataDir, PEER_APPROVALS_FILE);
  const read = async (): Promise<PeerApproval[]> => {
    try {
      return JSON.parse(await readFile(file, "utf-8")) as PeerApproval[];
    } catch (err: any) {
      if (err?.code === "ENOENT") return [];
      throw err;
    }
  };
  return tableStore(read, (fn) =>
    withLock(`peer-approvals:${file}`, async () => {
      const t = await read();
      const out = fn(t);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(t, null, 2));
      await rename(`${file}.tmp`, file);
      return out;
    }),
  );
}

export function memoryPeerApprovals(): PeerApprovalStore {
  const t: PeerApproval[] = [];
  return tableStore(async () => t, async (fn) => fn(t));
}
