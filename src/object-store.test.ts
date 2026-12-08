import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryObjectStore, S3ObjectStore } from "./object-store.js";
import { objectStoreConformance } from "./test-util/object-store-conformance.js";

describe("MemoryObjectStore", () => {
  const store = new MemoryObjectStore();
  objectStoreConformance(() => store);
});

// The S3 implementation against a real store is the live suite
// (run-archive.live.test.ts, `npm run test:archive`).
describe("S3ObjectStore", () => {
  it("an endpoint nothing listens on fails each call in one line that names it", async () => {
    const store = new S3ObjectStore({ bucket: "b", region: "us-east-1", endpoint: "http://127.0.0.1:1", credentials: { accessKeyId: "k", secretAccessKey: "s" } });
    try {
      await assert.rejects(store.head("box/archive.json"), /^Error: S3 HEAD "box\/archive\.json" failed: .*ECONNREFUSED/);
    } finally {
      await store.close();
    }
  });

  it("a profile: its credentials sign, not the default profile's (a host's ~/.aws with a credential_process)", async () => {
    // What stadeum-fleet hands strut's container: a config whose named
    // profile runs a credential_process, beside a `default` that anything
    // else in the process would take.
    const dir = await mkdtemp(join(tmpdir(), "strut-aws-profile-"));
    const creds = { Version: 1, AccessKeyId: "ASIAARCHIVE", SecretAccessKey: "s", SessionToken: "t", Expiration: new Date(Date.now() + 3_600_000).toISOString() };
    await writeFile(join(dir, "archive.json"), JSON.stringify(creds));
    await writeFile(join(dir, "config"), `[default]\naws_access_key_id = AKIADEFAULT\naws_secret_access_key = s\n\n[profile strut-archive]\ncredential_process = cat ${join(dir, "archive.json")}\n`);
    const signedBy: string[] = [];
    const server = createServer((req, res) => {
      signedBy.push(/Credential=([^/]+)\//.exec(req.headers.authorization ?? "")?.[1] ?? "");
      res.writeHead(200, { "content-length": "3" }).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const names = ["AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) delete process.env[n];
    process.env.AWS_CONFIG_FILE = join(dir, "config");
    process.env.AWS_SHARED_CREDENTIALS_FILE = join(dir, "credentials"); // none
    const archive = new S3ObjectStore({ bucket: "b", region: "us-east-1", endpoint, profile: "strut-archive" });
    const plain = new S3ObjectStore({ bucket: "b", region: "us-east-1", endpoint });
    try {
      assert.deepEqual(await archive.head("box/archive.json"), { size: 3 });
      assert.deepEqual(await plain.head("box/archive.json"), { size: 3 });
      assert.deepEqual(signedBy, ["ASIAARCHIVE", "AKIADEFAULT"]);
    } finally {
      await archive.close();
      await plain.close();
      for (const n of names) saved[n] === undefined ? delete process.env[n] : (process.env[n] = saved[n]);
      await new Promise((r) => server.close(r));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
