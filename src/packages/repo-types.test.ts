/**
 * A package's GRAPH TYPES through a REPO's round trip (src/packages/repos.ts):
 * a type widened on this strut (an attribute, an edge rule) goes back to its
 * `graph/<Type>.yaml` on Commit, in that file's form, and a Pull of a type
 * file that gained an attribute adds it to this graph's type. Against a local
 * bare repository, on each graph engine.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { GraphBackend } from "../graph/backend.js";
import { projectionsSettled } from "../graph/projector.js";
import { testBackends } from "../graph/test-util.js";
import { GraphWorkspaceStore } from "../graph/workspace-store.js";
import { createStrut, type Strut } from "../createStrut.js";
import { MemoryRunStore, type RunStore } from "../store.js";

const GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"];
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
async function write(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
}

/** As a person writes one: attributes unsorted, flow lists, `?string` bare. */
const STORY = `type_description: "A user story. Kept by the acme/canvas package."
attributes:
  name: string
  text: ?string
key_spec: ref_id
index: [name, text]
edges:
  - [ABOUT, Feature]
`;
const FEATURE = "attributes:\n  name: string\n  status: ?string\n";

for (const tb of testBackends()) describe(`a repo's graph types, on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let dir = "";
  let store: RunStore;
  let strut: Strut;
  let remote = "";
  const ENV = ["STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_DEV_CONCEPTS", "STRUT_PACKAGE_INDEXES", "STRUT_SECRET_KEY"];
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

  before(() => {
    delete process.env["STRUT_API_KEY"];
    delete process.env["STRUT_PEER_KEY"];
    delete process.env["STRUT_DEV_CONCEPTS"];
    process.env["STRUT_PACKAGE_INDEXES"] = "[]";
    process.env["STRUT_SECRET_KEY"] = "repo-types-test-secret";
  });
  after(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });
  // A graph of its own each: a type widened in one test stays in the ontology.
  beforeEach(async () => {
    backend = await tb.open();
    await tb.wipe(backend);
    const { seedStrutDomain } = await import("../graph/schema-seed.js");
    await seedStrutDomain(backend);
    backend.schemas.invalidate();
    dir = join(tmpdir(), `strut-repo-types-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    store = new MemoryRunStore();
    remote = join(dir, "remote.git");
    await mkdir(remote, { recursive: true });
    git(remote, "init", "--bare", "--quiet");
    const seed = join(dir, "seed");
    git(dir, "clone", "--quiet", pathToFileURL(remote).href, seed);
    await write(seed, { "strut.yaml": "package: acme/canvas\nversion: 0.1.0\n", "graph/Story.yaml": STORY, "graph/Feature.yaml": FEATURE });
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "first");
    git(seed, "push", "--quiet", "origin", "HEAD:refs/heads/main");
    strut = await createStrut({
      workspace: new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") }),
      store,
      dataDir: dir,
      serveUi: false, enableChat: false, scheduler: false, stt: false, autoResume: false, wakeDelayMs: 0,
      job: false, builder: false, orchestrator: {},
    });
    await post("/packages/repos", { url: pathToFileURL(remote).href });
  });
  afterEach(async () => {
    await projectionsSettled(backend);
    await strut.close();
    await tb.close(backend);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const send = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = async <T = Record<string, any>>(path: string, init?: RequestInit): Promise<T> => {
    const r = await strut.app.request(path, init);
    assert.ok(r.status < 300, `${path}: ${r.status} ${await r.clone().text()}`);
    return (await r.json()) as T;
  };
  const post = (path: string, body: unknown = {}) => json(path, send("POST", body));
  const until = async <T>(find: () => Promise<T | undefined>, what: string, ms = 30_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await find();
      if (v !== undefined) return v;
      if (Date.now() > end) throw new Error(`${what} never happened`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  /** One step as a run of its own: its output, the run a success. */
  const step = async (type: string, config: Record<string, unknown>) => {
    const name = `step-${randomUUID().slice(0, 8)}`;
    await strut.workspace.publishWorkflowByContent(name, [`name: ${name}`, "steps:", "  - id: s", `    type: ${type}`, `    config: ${JSON.stringify(config)}`, ""].join("\n"));
    const { runId } = await post(`/workflows/${name}/run`, { input: {} });
    const summary = await until(async () => {
      const s = await store.getRunSummary(name, runId);
      return s && s.status !== "running" ? s : undefined;
    }, `${name} ending`);
    await until(async () => ((await json("/drain"))["active"].runs === 0 ? true : undefined), `${name} untracked`);
    assert.equal(summary.status, "success", JSON.stringify(summary.error ?? summary.output));
    return summary.output as any;
  };
  const remoteFile = (path: string) => spawnSync("git", ["show", `main:${path}`], { cwd: remote, encoding: "utf8" }).stdout;

  it("a type widened here goes back to its file: the attribute and the edge rule as lines added in the file's form, an edge to a type the package lacks left out, an untouched type as it is", async () => {
    assert.deepEqual((await json("/packages/repos/acme/canvas/diff"))["files"], [], "an installed type reads as its file: nothing to commit");

    await step("graph/create-schema", { type: "Story", attributes: { call_job: "?string" } });
    await step("graph/create-schema", { type: "Elsewhere", attributes: { name: "string" } });
    await backend.schemas.createEdgeSchema("Story", "MENTIONS", "Feature");
    await backend.schemas.createEdgeSchema("Story", "CITES", "Elsewhere");

    const diff = await json("/packages/repos/acme/canvas/diff");
    assert.deepEqual(diff["files"], [{ path: "graph/Story.yaml", status: "modified" }]);
    assert.doesNotMatch(diff["patch"], /^-(?!--)/m, "nothing the file says is rewritten");

    await post("/packages/repos/acme/canvas/commit", { message: "Story: the job a call made it on", branch: "main" });
    assert.equal(
      remoteFile("graph/Story.yaml"),
      STORY.replace("  text: ?string\n", "  text: ?string\n  call_job: ?string\n").replace("  - [ABOUT, Feature]\n", "  - [ABOUT, Feature]\n  - [MENTIONS, Feature]\n"),
    );
    assert.equal(remoteFile("graph/Feature.yaml"), FEATURE);
    assert.deepEqual((await json("/packages/repos/acme/canvas/diff"))["files"], [], "committed: nothing left to write");
  });

  it("a proposal to add fields to a type the package keeps names the package on its card; a type of no package names none", async () => {
    const { default: createSchema } = await import("../steps/lib/graph/create-schema.js");
    const card = async (type: string) => (await createSchema.describe!(createSchema.input.parse({ type, attributes: { call_job: "?string" } }), { services: strut.services } as never))?.fields?.find((f) => f.label === "Package")?.value;
    assert.equal(await card("Story"), "acme/canvas");
    await step("graph/create-schema", { type: "Elsewhere", attributes: { name: "string" } });
    assert.equal(await card("Elsewhere"), undefined);
  });

  it("a Pull of a type file that gained an attribute adds it to this graph's type, and a node with it writes", async () => {
    const story = (calls: string) => backend.nodes.write({ type: "Story", data: { name: `s-${randomUUID().slice(0, 6)}`, call_lines: calls } }, "create");
    await assert.rejects(story("12-14"), /not declared on the schema/);

    const other = join(dir, "other");
    git(dir, "clone", "--quiet", "--branch", "main", pathToFileURL(remote).href, other);
    await write(other, { "graph/Story.yaml": STORY.replace("  text: ?string\n", "  text: ?string\n  call_lines: ?string\n") });
    git(other, "commit", "--quiet", "-am", "Story: the lines of the call");
    git(other, "push", "--quiet", "origin", "HEAD:refs/heads/main");

    const pulled = await post("/packages/repos/acme/canvas/pull");
    const items = pulled["install"]["packages"][0]["items"] as Array<{ kind: string; name: string; status: string }>;
    assert.deepEqual(items.filter((i) => i.kind === "type").map((i) => [i.name, i.status]), [["Feature", "present"], ["Story", "updated"]]);
    backend.schemas.invalidate();
    assert.equal((await backend.schemas.schema("Story"))?.attributes["call_lines"], "?string");
    await story("12-14");
  });
});
