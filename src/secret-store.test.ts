import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import {
  FileSecretStore,
  MemorySecretStore,
  isValidSecretName,
} from "./secret-store.js";
import { secretsCapability } from "./capabilities.js";
import { createStrut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";

// ── name validation ─────────────────────────────────────────────────────────

describe("isValidSecretName", () => {
  it("accepts env-var-style names", () => {
    assert.ok(isValidSecretName("GITHUB_TOKEN"));
    assert.ok(isValidSecretName("_x"));
    assert.ok(isValidSecretName("a1_b2"));
  });
  it("rejects invalid names", () => {
    assert.ok(!isValidSecretName("1leading"));
    assert.ok(!isValidSecretName("has-dash"));
    assert.ok(!isValidSecretName("has space"));
    assert.ok(!isValidSecretName("dot.name"));
    assert.ok(!isValidSecretName(""));
  });
});

// ── MemorySecretStore ───────────────────────────────────────────────────────

describe("MemorySecretStore", () => {
  it("set / get / delete / list round-trips", async () => {
    const s = new MemorySecretStore();
    assert.equal(await s.get("A"), undefined);

    await s.set("A", "secret-a");
    await s.set("B", "secret-b");
    assert.equal(await s.get("A"), "secret-a");

    const list = await s.list();
    assert.deepEqual(
      list.map((x) => x.name),
      ["A", "B"],
    );
    // list never leaks values
    assert.ok(!JSON.stringify(list).includes("secret-a"));

    assert.equal(await s.delete("A"), true);
    assert.equal(await s.delete("A"), false);
    assert.equal(await s.get("A"), undefined);
  });

  it("preserves createdAt across overwrite, bumps updatedAt", async () => {
    const s = new MemorySecretStore();
    await s.set("K", "v1");
    const [first] = await s.list();
    await new Promise((r) => setTimeout(r, 5));
    await s.set("K", "v2");
    const [second] = await s.list();
    assert.equal(await s.get("K"), "v2");
    assert.equal(first.createdAt, second.createdAt);
    assert.notEqual(first.updatedAt, second.updatedAt);
  });

  it("rejects invalid names on set", async () => {
    const s = new MemorySecretStore();
    await assert.rejects(() => s.set("bad-name", "x"), /invalid secret name/);
  });
});

// ── FileSecretStore ─────────────────────────────────────────────────────────

describe("FileSecretStore", () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = join(tmpdir(), `strut-secrets-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
  });
  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("keeps every write when several race the first read", async () => {
    const a = new FileSecretStore(tempDir);
    await a.set("FIRST", "1");
    // A fresh instance, as a restarted server: the first writes all arrive before the file is read.
    const b = new FileSecretStore(tempDir);
    await Promise.all([b.set("TOKEN", "t"), b.set("PORT", "p"), b.set("MODEL", "m")]);
    const c = new FileSecretStore(tempDir);
    assert.deepEqual((await c.list()).map((s) => s.name), ["FIRST", "MODEL", "PORT", "TOKEN"]);
  });

  it("moves an unreadable file aside, bytes intact, and starts afresh", async () => {
    await writeFile(join(tempDir, "secrets.json"), "{not json");
    const s = new FileSecretStore(tempDir);
    assert.deepEqual(await s.list(), []);
    const aside = (await readdir(tempDir)).filter((f) => f.startsWith("secrets.json.corrupt-"));
    assert.equal(aside.length, 1);
    assert.equal(await readFile(join(tempDir, aside[0]), "utf-8"), "{not json");
    await s.set("A", "1");
    assert.equal(await new FileSecretStore(tempDir).get("A"), "1");
  });

  it("leaves a file it can't read in place, and tries again next time", async () => {
    const file = join(tempDir, "secrets.json");
    await mkdir(file); // reading a directory fails with EISDIR, not a parse error
    const s = new FileSecretStore(tempDir);
    await assert.rejects(() => s.list(), { code: "EISDIR" });
    assert.ok((await stat(file)).isDirectory());
    await rm(file, { recursive: true });
    assert.deepEqual(await s.list(), []);
  });

  it("writes the file owner-only, tightening an existing 0644 file", async () => {
    const file = join(tempDir, "secrets.json");
    await new FileSecretStore(tempDir).set("A", "1");
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    await chmod(file, 0o644);
    await new FileSecretStore(tempDir).set("B", "2");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  });

  it("leaves no temp files behind", async () => {
    const s = new FileSecretStore(tempDir);
    await Promise.all([s.set("A", "1"), s.set("B", "2"), s.delete("A")]);
    await new FileSecretStore(tempDir, "other.json").set("C", "3");
    assert.deepEqual((await readdir(tempDir)).sort(), ["other.json", "secrets.json"]);
  });

  it("persists encrypted; plaintext never hits disk; round-trips across instances", async () => {
    const a = new FileSecretStore(tempDir);
    await a.set("API_KEY", "super-secret-value");

    // A fresh instance reads the same persisted value (decrypts correctly).
    const b = new FileSecretStore(tempDir);
    assert.equal(await b.get("API_KEY"), "super-secret-value");

    // The on-disk file must NOT contain the plaintext.
    const raw = await readFile(join(tempDir, "secrets.json"), "utf-8");
    assert.ok(!raw.includes("super-secret-value"), "value must be encrypted at rest");
    assert.ok(raw.includes("API_KEY"), "name is stored in clear (it's not the secret)");
  });

  it("list returns names + metadata only, no values", async () => {
    const s = new FileSecretStore(tempDir);
    await s.set("TOK", "abc123");
    const list = await s.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "TOK");
    assert.ok(!JSON.stringify(list).includes("abc123"));
  });
});

// ── several secrets in one write ────────────────────────────────────────────

describe("setMany", () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = join(tmpdir(), `strut-secrets-many-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
  });
  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("keeps every value, or none when one can't be kept", async () => {
    for (const s of [new MemorySecretStore(), new FileSecretStore(tempDir)]) {
      await s.set("A", "a1");
      const [before] = await s.list();
      await s.setMany({ A: "a2", B: "b2" });
      assert.deepEqual([await s.get("A"), await s.get("B")], ["a2", "b2"]);
      assert.equal((await s.list())[0].createdAt, before.createdAt);

      await assert.rejects(s.setMany({ A: "a3", "bad-name": "x" }), /invalid secret name/);
      assert.equal(await s.get("A"), "a2");
    }
    const reopened = new FileSecretStore(tempDir);
    assert.deepEqual([await reopened.get("A"), await reopened.get("B")], ["a2", "b2"]);
  });

  it("a failed write leaves the file as it was, and the next write saves the values", async () => {
    const dir = join(tempDir, "data");
    const s = new FileSecretStore(dir);
    await s.setMany({ A: "a1", B: "b1" });

    // A file where the data dir was: every write fails.
    await rename(dir, `${dir}.away`);
    await writeFile(dir, "");
    await assert.rejects(s.setMany({ A: "a2", B: "b2" }));
    await rm(dir);
    await rename(`${dir}.away`, dir);

    const reopened = new FileSecretStore(dir);
    assert.deepEqual([await reopened.get("A"), await reopened.get("B")], ["a1", "b1"]);
    await s.set("C", "c");
    const after = new FileSecretStore(dir);
    assert.deepEqual([await after.get("A"), await after.get("B")], ["a2", "b2"]);
  });
});

// ── secretsCapability over a store ──────────────────────────────────────────

describe("secretsCapability (store-backed)", () => {
  it("reads store first, falls back to env", async () => {
    const store = new MemorySecretStore();
    await store.set("FROM_STORE", "store-val");
    const cap = secretsCapability(store, {
      envFallback: { FROM_ENV: "env-val", FROM_STORE: "should-not-win" },
    });
    assert.equal(await cap.get("FROM_STORE"), "store-val");
    assert.equal(await cap.get("FROM_ENV"), "env-val");
    assert.equal(await cap.get("MISSING"), undefined);
  });

  it("still supports a flat source (back-compat)", async () => {
    const cap = secretsCapability({ X: "1" });
    assert.equal(await cap.get("X"), "1");
    assert.equal(await cap.get("Y"), undefined);
  });
});

// ── /secrets endpoints ──────────────────────────────────────────────────────

describe("/secrets endpoints", () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = join(tmpdir(), `strut-secrets-api-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
  });
  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function makeStrut() {
    return createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      secretStore: new MemorySecretStore(),
      serveUi: false,
      enableChat: false,
    });
  }

  it("PUT then GET returns names only (never the value)", async () => {
    const strut = await makeStrut();

    const put = await strut.app.request("/secrets/GITHUB_TOKEN", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "ghp_topsecret" }),
    });
    assert.equal(put.status, 200);

    const get = await strut.app.request("/secrets");
    assert.equal(get.status, 200);
    const body = (await get.json()) as { secrets: { name: string }[] };
    assert.deepEqual(
      body.secrets.map((s) => s.name),
      ["GITHUB_TOKEN"],
    );
    assert.ok(!JSON.stringify(body).includes("ghp_topsecret"));
  });

  it("the stored value is readable by the secrets capability", async () => {
    const strut = await makeStrut();
    await strut.app.request("/secrets/MY_KEY", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "v-123" }),
    });
    const svc = strut.services as { secrets: { get(n: string): Promise<string | undefined> } };
    assert.equal(await svc.secrets.get("MY_KEY"), "v-123");
  });

  it("rejects an invalid name (400) and a missing value (400)", async () => {
    const strut = await makeStrut();

    const badName = await strut.app.request("/secrets/bad-name", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "x" }),
    });
    assert.equal(badName.status, 400);

    const noValue = await strut.app.request("/secrets/GOOD", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(noValue.status, 400);
  });

  it("DELETE removes a secret; deleting a missing one is 404", async () => {
    const strut = await makeStrut();
    await strut.app.request("/secrets/TMP", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "x" }),
    });

    const del = await strut.app.request("/secrets/TMP", { method: "DELETE" });
    assert.equal(del.status, 200);

    const again = await strut.app.request("/secrets/TMP", { method: "DELETE" });
    assert.equal(again.status, 404);
  });

  it("returns 501 when the consumer injected their own secrets capability", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      services: { secrets: { async get() { return "injected"; } } },
      serveUi: false,
      enableChat: false,
    });
    const get = await strut.app.request("/secrets");
    assert.equal(get.status, 501);
  });
});
