import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { FileSecretStore, MemorySecretStore } from "./secret-store.js";
import { WORKFLOW_KEYS_FILE, workflowKeys } from "./workflow-keys.js";

describe("workflow keys (src/workflow-keys.ts)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = join(tmpdir(), `strut-workflow-keys-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("mints a key that checks as its workflow's, lists without its secret, and is gone once revoked", async () => {
    const keys = workflowKeys(new MemorySecretStore());
    const minted = await keys.mint("push-send");
    assert.match(minted.key, /^strut-workflow\.[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);
    assert.equal(minted.workflow, "push-send");
    const known = { id: minted.id, workflow: "push-send", createdAt: minted.createdAt };
    assert.deepEqual(await keys.check(minted.key), known);
    assert.deepEqual(await keys.list("push-send"), [known], "no key, no hash");
    assert.deepEqual(await keys.list("other"), []);

    // Forged: another secret on its id, a cut one, extra parts, no prefix.
    const [, id, secret] = minted.key.split(".") as [string, string, string];
    for (const bad of [`strut-workflow.${id}.${"A".repeat(43)}`, `strut-workflow.${id}.${secret.slice(1)}`, `strut-workflow.${id}`, `${minted.key}.x`, `${id}.${secret}`, `strut-workflow.${"0".repeat(16)}.${secret}`, "strut-workflow.", ""]) {
      assert.equal(await keys.check(bad), undefined, bad);
    }

    // Revoked under another workflow: refused. Under its own: gone.
    assert.equal(await keys.revoke("other", id), false);
    assert.equal(await keys.revoke("push-send", "nope"), false);
    assert.equal(await keys.revoke("push-send", id), true);
    assert.equal(await keys.check(minted.key), undefined);
    assert.deepEqual(await keys.list("push-send"), []);
    assert.equal(await keys.revoke("push-send", id), false);
  });

  it("keeps the keys in an encrypted file of their own, which holds a hash and never the key", async () => {
    const minted = await workflowKeys(new FileSecretStore(dir, WORKFLOW_KEYS_FILE)).mint("push-send");
    // A restart reads the same file.
    const again = workflowKeys(new FileSecretStore(dir, WORKFLOW_KEYS_FILE));
    assert.equal((await again.check(minted.key))?.id, minted.id);
    const file = await readFile(join(dir, WORKFLOW_KEYS_FILE), "utf8");
    assert.ok(!file.includes(minted.key.split(".")[2]!), "the secret is not in the file");
    assert.ok(!file.includes("push-send"), "nor, unencrypted, its workflow");
  });
});
