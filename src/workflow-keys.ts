/**
 * Workflow keys (docs/security.md "Workflow keys"): a key that starts ONE
 * workflow and reads back the runs it started, and does nothing else. It is
 * what a program outside strut holds when all it does is call one workflow
 * (the Sphinx mixer, sending a phone push through `push-send`), so that
 * program never holds the deployment key.
 *
 * An admin mints one (`POST /workflows/:name/keys`) and sees it once. The
 * box keeps the key's id, its workflow and a hash of its secret in an
 * encrypted file of its own beside `secrets.json`, never the key itself.
 * `DELETE /workflows/:name/keys/:id` revokes it at once. The gate in
 * createStrut holds a request that carries one to its two routes.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SecretStore } from "./secret-store.js";

/** The encrypted file the keys live in, beside `secrets.json`. */
export const WORKFLOW_KEYS_FILE = "workflow-keys.json";

/** A key reads `strut-workflow.<id>.<secret>`. */
const PREFIX = "strut-workflow.";
const ID = /^[0-9a-f]{16}$/;

/** What the box knows of a key: never its secret. */
export interface WorkflowKey {
  id: string;
  workflow: string;
  createdAt: string;
}

const entry = (id: string) => `K_${id}`;
const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");

export interface WorkflowKeys {
  /** A new key for `workflow`: the key itself, which is never shown again. */
  mint(workflow: string): Promise<WorkflowKey & { key: string }>;
  /** The keys of `workflow`, oldest first. */
  list(workflow: string): Promise<WorkflowKey[]>;
  /** Revoke one of `workflow`'s keys. False if it has none by that id. */
  revoke(workflow: string, id: string): Promise<boolean>;
  /** The key a bearer token is, or undefined: not a workflow key, or revoked. */
  check(token: string): Promise<WorkflowKey | undefined>;
}

export function workflowKeys(store: SecretStore): WorkflowKeys {
  const read = async (id: string): Promise<(WorkflowKey & { hash: string }) | undefined> => {
    const raw = ID.test(id) ? await store.get(entry(id)) : undefined;
    if (!raw) return undefined;
    try {
      const k = JSON.parse(raw) as WorkflowKey & { hash: string };
      return { id, workflow: k.workflow, createdAt: k.createdAt, hash: k.hash };
    } catch {
      return undefined;
    }
  };
  const shown = ({ id, workflow, createdAt }: WorkflowKey): WorkflowKey => ({ id, workflow, createdAt });
  return {
    async mint(workflow) {
      const key = { id: randomBytes(8).toString("hex"), workflow, createdAt: new Date().toISOString() };
      const secret = randomBytes(32).toString("base64url");
      await store.set(entry(key.id), JSON.stringify({ ...key, hash: hashOf(secret) }));
      return { ...key, key: `${PREFIX}${key.id}.${secret}` };
    },
    async list(workflow) {
      const out: WorkflowKey[] = [];
      for (const { name } of await store.list()) {
        const k = name.startsWith("K_") ? await read(name.slice(2)) : undefined;
        if (k?.workflow === workflow) out.push(shown(k));
      }
      return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async revoke(workflow, id) {
      if ((await read(id))?.workflow !== workflow) return false;
      return store.delete(entry(id));
    },
    async check(token) {
      if (!token.startsWith(PREFIX)) return undefined;
      const [id = "", secret = "", ...rest] = token.slice(PREFIX.length).split(".");
      const k = secret && !rest.length ? await read(id) : undefined;
      if (!k) return undefined;
      const got = Buffer.from(hashOf(secret));
      const want = Buffer.from(k.hash ?? "");
      return got.length === want.length && timingSafeEqual(got, want) ? shown(k) : undefined;
    },
  };
}
