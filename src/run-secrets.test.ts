import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { defineStep, type RunEvent } from "./core.js";
import { createStrut, type Strut } from "./createStrut.js";
import { appIdentity } from "./auth.js";
import { createRegistry } from "./steps/registry.js";
import { FileWorkspaceStore } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { SECRET_BLANK, blankSecrets, launchedBy, runSecrets } from "./run-secrets.js";
import { kitForTests } from "./test-util/app-kit.js";
import deviceToken from "./steps/lib/channel/device-token.js";

/**
 * A run's secrets (`StepDef.secretOutput`, src/run-secrets.ts): a token a step
 * makes for whoever started the run stays in the log for them, and reads as
 * "[secret]" to anyone else — wherever a later step copied it.
 */

const TOKEN = `tok-${randomBytes(16).toString("hex")}`;
/** Makes a token for whoever started the run, and a room that is no secret. */
const mint = defineStep({
  type: "test/mint",
  input: z.object({}),
  output: z.object({ token: z.string(), room: z.string() }),
  secretOutput: ["token"],
  run: async () => ({ token: TOKEN, room: "room-0123456789abcdef" }),
});

const ev = (type: RunEvent["type"], path: string, extra: Partial<RunEvent> = {}): RunEvent => ({ ts: "2026-12-16T00:00:00.000Z", runId: "1", path, type, ...extra });

describe("a run's secrets — the pure parts (src/run-secrets.ts)", () => {
  const registry = { "test/mint": mint } as never;

  it("reads the fields a step's type declares off its step.end, and nothing else", () => {
    const log = [
      ev("run.start", "wf", { actor: "alice" }),
      ev("step.start", "wf/a", { stepType: "test/mint" }),
      ev("step.end", "wf/a", { output: { token: TOKEN, room: "room-0123456789abcdef" } }),
      ev("step.start", "wf/b", { stepType: "pack" }),
      ev("step.end", "wf/b", { output: { token: "not-declared-by-pack-0123" } }),
      ev("step.start", "wf/c", { stepType: "test/mint" }),
      ev("step.end", "wf/c", { output: { token: "short" } }),
    ];
    assert.deepEqual([...runSecrets(log, registry)], [TOKEN]);
  });

  it("blanks a secret wherever it sits, inside a longer string too, and leaves the rest", () => {
    const secrets = new Set([TOKEN]);
    const value = { a: TOKEN, b: [`https://x/?t=${TOKEN}&k=1`, 3], c: { d: "room-1", e: null } };
    assert.deepEqual(blankSecrets(value, secrets), { a: SECRET_BLANK, b: [`https://x/?t=${SECRET_BLANK}&k=1`, 3], c: { d: "room-1", e: null } });
    assert.equal(blankSecrets(value, new Set()), value, "no secret: the same value");
  });

  it("the launcher is the run.start's actor, from the same app", () => {
    const log = [ev("run.start", "wf", { actor: "alice", app: { name: "rover", version: "v1" } })];
    assert.ok(launchedBy(log, { actor: "alice", app: { name: "rover" } }));
    assert.ok(!launchedBy(log, { actor: "bob", app: { name: "rover" } }));
    assert.ok(!launchedBy(log, { actor: "alice", app: { name: "other" } }));
    assert.ok(!launchedBy(log, { actor: "alice" }), "nor from no app");
    assert.ok(!launchedBy([], { actor: "alice" }), "nor a run with no start yet");
  });

  it("a channel device token is the device's", () => {
    assert.deepEqual(deviceToken.secretOutput, ["token"]);
  });
});

describe("a run's secrets over a strut", () => {
  const KEY = "run-secrets-key";
  const saved = process.env["STRUT_API_KEY"];
  const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  let root: string;
  let strut: Strut;
  let version: string;
  let runId: string;

  /** The rover app's page calls `type`, for `actor`: the step's answer as JSON text. */
  const page = async (actor: string, type: string, config: Record<string, unknown>) => {
    const res = await strut.app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${KEY}`, "x-strut-actor": actor },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "step_run", arguments: { type, config, app: appIdentity("rover", version) } } }),
    });
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    const r = JSON.parse(line ? line.slice(6) : text).result as { isError?: boolean; structuredContent?: unknown; content: Array<{ text: string }> };
    assert.ok(!r.isError, r.content[0]?.text);
    return r.structuredContent !== undefined ? JSON.stringify(r.structuredContent) : r.content[0]!.text;
  };
  const rest = async (path: string, token: string) => {
    const res = await strut.app.request(path, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200, path);
    return res.text();
  };

  before(async () => {
    process.env["STRUT_API_KEY"] = KEY;
    root = await mkdtemp(join(tmpdir(), "strut-run-secrets-"));
    strut = await createStrut({
      workspace: new FileWorkspaceStore(join(root, "ws")),
      store: new MemoryRunStore(),
      registry: await createRegistry([mint]),
      kit: await kitForTests(),
      scheduler: false,
      serveUi: false,
      enableChat: false,
      enableMcp: true,
      job: false,
      orchestrator: false,
      builder: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
      views: false,
    });
    // A later step copies the token into its config and its output.
    await strut.workspace.publishWorkflow(
      "session",
      "v1",
      'name: session\nsteps:\n  - id: mint\n    type: test/mint\n  - id: connect\n    type: pack\n    config:\n      room: "{{ mint.room }}"\n      token: "{{ mint.token }}"\n      link: "https://x.example/?t={{ mint.token }}"\n',
    );
    const dir = join(root, "src", "rover");
    for (const [rel, text] of Object.entries({
      "app.yaml": "title: Rover\ngrants:\n  workflows: [session]\n  steps: [run/launch, run/get, run/events]\n",
      "src/App.tsx": 'export default function App() { return <p className="p-2">hi</p>; }\n',
    })) {
      await mkdir(join(dir, dirname(rel)), { recursive: true });
      await writeFile(join(dir, rel), text, "utf8");
    }
    version = (await strut.apps.publish(dir, "rover", { surface: "person" })).version;

    // Alice's page starts the run, and waits for its end.
    runId = (JSON.parse(await page("alice", "run/launch", { workflow: "session", input: {} })) as { runId: string }).runId;
    assert.match(await page("alice", "run/get", { workflow: "session", runId, wait: 10_000 }), /"status":"success"/);
  });

  after(async () => {
    await strut.close?.();
    await rm(root, { recursive: true, force: true });
    if (saved === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = saved;
  });

  it("the launcher reads the token in the log; another person's page of the same app reads it blanked, where it was copied too", async () => {
    const own = await page("alice", "run/events", { workflow: "session", runId });
    assert.ok(own.includes(TOKEN), "alice started it");
    assert.ok((await page("alice", "run/get", { workflow: "session", runId })).includes(TOKEN));

    const other = await page("bob", "run/events", { workflow: "session", runId });
    assert.ok(!other.includes(TOKEN), "bob did not");
    assert.ok(other.includes(`?t=${SECRET_BLANK}`), "the copy in a link is blanked");
    assert.ok(other.includes("room-0123456789abcdef"), "what is no secret stays");
    assert.ok(!(await page("bob", "run/get", { workflow: "session", runId })).includes(TOKEN), "nor in the run's output");
  });

  it("the runner names the secret fields on the step's end, so a reader of the log needs no registry", async () => {
    const events = JSON.parse(await rest(`/workflows/session/runs/${runId}/events`, KEY)) as RunEvent[];
    assert.deepEqual(events.find((e) => e.type === "step.end" && e.path.endsWith("/mint"))?.secretOutput, ["token"]);
    assert.deepEqual([...runSecrets(events)], [TOKEN]);
  });

  it("the public view: a visitor reads a public workflow's runs with the token blanked", async () => {
    const put = await strut.app.request("/public-view", { method: "PUT", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ workflows: [{ name: "session", runs: true }] }) });
    assert.equal(put.status, 200, await put.clone().text());
    for (const path of [`/public/workflows/session/runs/${runId}/events`, `/public/workflows/session/runs/${runId}`, "/public/workflows/session/runs"]) {
      const res = await strut.app.request(path);
      assert.equal(res.status, 200, path);
      const body = await res.text();
      assert.ok(!body.includes(TOKEN), path);
      assert.ok(body.includes(SECRET_BLANK), path);
    }
  });

  it("over HTTP: the deployment key reads it whole; a person token reads it blanked, the live stream and the list too", async () => {
    assert.ok((await rest(`/workflows/session/runs/${runId}/events`, KEY)).includes(TOKEN));
    assert.ok((await rest(`/workflows/session/runs/${runId}`, KEY)).includes(TOKEN));

    const minted = await strut.app.request("/peers/tokens", { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ actor: "bob" }) });
    assert.equal(minted.status, 200, await minted.clone().text());
    const bob = ((await minted.json()) as { token: string }).token;
    for (const path of [`/workflows/session/runs/${runId}/events`, `/workflows/session/runs/${runId}`, "/workflows/session/runs", `/workflows/session/runs/${runId}/stream`]) {
      const body = await rest(path, bob);
      assert.ok(!body.includes(TOKEN), path);
      assert.ok(body.includes(SECRET_BLANK), path);
    }
  });
});
