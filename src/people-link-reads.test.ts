/**
 * What a token on a Peel link reads (docs/security.md "Peel links to a
 * box"): every route Peel calls on a box, listed here, and its person's own
 * runs, jobs and conversations. Another person's are not there, and any
 * other read is refused, on an admin's link too.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1";
import { appIdentity, linkChallenge, personToken } from "./auth.js";
import { STEP_RUN_TOOL } from "./apps/tools.js";
import { createStrut, type Strut } from "./createStrut.js";
import { MemoryRunStore } from "./store.js";
import { kitForTests } from "./test-util/app-kit.js";
import { lnSign, setEnv } from "./test-util/public-door.js";
import { WorkspaceManager } from "./workspace.js";

const KEY = "link-reads-key";
const BOX = "box.test";
const json = { "content-type": "application/json" };

describe("what a token on a Peel link reads", () => {
  let dir: string;
  let restoreEnv: () => void;
  let strut: Strut;
  /** Ada's and Bob's links are a member's, Eve's an admin's. */
  const tokens: Record<string, string> = {};
  /** Each person's own run; and in a job they are in, a run another member
   *  launched. */
  const runs: Record<string, string> = {};
  const jobRuns: Record<string, string> = {};
  /** Their own run in that job. */
  const members: Array<{ who: string; runId: string }> = [];

  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://${BOX}${path}`, init);
  const get = (who: string, path: string) => req(path, { headers: { authorization: `Bearer ${tokens[who]}` } });
  const post = (who: string, path: string, body: unknown) =>
    req(path, { method: "POST", headers: { ...json, accept: "application/json, text/event-stream", authorization: `Bearer ${tokens[who]}` }, body: JSON.stringify(body) });

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-link-reads-"));
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_PUBLIC_URL: undefined, STRUT_HOST_KEYS: undefined });
    const store = new MemoryRunStore();
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store,
      kit: await kitForTests(),
      enableMcp: true,
      serveUi: false, scheduler: false, autoResume: false,
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    await strut.workspace.publishWorkflowByContent("hello", 'name: hello\npeer: true\nsteps:\n  - id: say\n    type: log\n    config:\n      message: "hi"\n');
    const src = join(dir, "src", "board");
    for (const [rel, text] of Object.entries({ "app.yaml": "title: Board\ngrants:\n  workflows: [hello]\n  steps: []\n", "src/App.tsx": "export default function App() { return <p>board</p>; }\n" })) {
      await mkdir(join(src, dirname(rel)), { recursive: true });
      await writeFile(join(src, rel), text, "utf8");
    }
    const published = await strut.apps.publish(src, "board", { surface: "person" });
    assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));

    for (const [actor, role] of [["ada", undefined], ["bob", undefined], ["eve", "admin"]] as const) {
      const priv = secp256k1.utils.randomPrivateKey();
      const challenge = linkChallenge({ host: BOX, actor, ...(role ? { role } : {}) })!.challenge;
      const linked = await req("/people/link", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ challenge, key: Buffer.from(secp256k1.getPublicKey(priv, true)).toString("hex"), sig: Buffer.from(lnSign(priv, challenge)).toString("hex") }),
      });
      assert.equal(linked.status, 200, await linked.clone().text());
      tokens[actor] = ((await linked.json()) as { token: string }).token;
    }
    const runIdOf = async (launched: Response): Promise<string> => {
      assert.equal(launched.status, 202, await launched.clone().text());
      return ((await launched.json()) as { runId: string }).runId;
    };
    const inJob = async (who: string, job: string) =>
      runIdOf(await req("/workflows/hello/run", { method: "POST", headers: { ...json, authorization: `Bearer ${KEY}`, "x-strut-actor": who }, body: JSON.stringify({ job }) }));
    for (const who of ["ada", "bob", "eve"]) {
      runs[who] = await runIdOf(await post(who, "/workflows/hello/run", {}));
      members.push({ who, runId: await inJob(who, `job-${who}`) });
      jobRuns[who] = await inJob("carol", `job-${who}`);
    }
    const done = async (runId: string) => !!(await store.getRunSummary("hello", runId));
    for (const runId of [...Object.values(runs), ...Object.values(jobRuns), ...members.map((m) => m.runId)]) {
      for (let i = 0; i < 500 && !(await done(runId)); i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(await done(runId));
    }
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    restoreEnv?.();
    await rm(dir, { recursive: true, force: true });
  });

  /** Every read Peel makes on a box, and what this one answers it: the
   *  phones, strut's page in Peel's web view, the Mac's bridge, and the
   *  Mac's own strut holding the token for this box. 404, 426, 501 and 503 are
   *  the route's own answers here (no such file, nothing published, a plain
   *  GET of a socket, no graph and no call server on this strut). */
  const peelReads = (who: string): Array<[path: string, status: number]> => [
    // The phones.
    ["/health", 200],
    ["/apps", 200],
    ["/people/places", 200],
    ["/voice/calls", 503],
    ["/proposals?status=pending", 200],
    ["/proposals/none", 404],
    // Strut's page.
    ["/auth/session", 200],
    ["/brand", 200],
    ["/rate", 200],
    ["/apps/board/versions", 200],
    ["/apps/board/v1/files", 200],
    ["/apps/board/v1/files/dist/index.html", 200],
    [`/jobs/job-${who}/urls`, 200],
    [`/jobs/job-${who}/files`, 200],
    ["/artifacts/none/report.md", 404],
    ["/peers/none/apps", 404],
    ["/peers/none/apps/board/v1/files", 404],
    ["/peers/none/jobs/j1/files/plan.md", 404],
    // The Mac's bridge.
    ["/rooms", 426],
    ["/jobs?mine=1&limit=50", 200],
    [`/jobs/job-${who}?threads=0`, 200],
    [`/workflows/hello/runs/${runs[who]}`, 200],
    [`/workflows/hello/runs/${runs[who]}/events`, 200],
    [`/workflows/hello/runs/${jobRuns[who]}`, 200],
    // The Mac's own strut.
    [`/workflows/hello/runs/${runs[who]}/stream?skip=0`, 200],
    ["/workflows", 200],
    ["/workflows?q=hello", 200],
    ["/workflows/hello", 200],
    ["/workflows/hello/v1", 200],
    ["/workflows/hello/flow", 200],
    ["/workflows/hello/runs?limit=5", 200],
    ["/steps", 200],
    ["/steps/log/schema", 200],
    ["/steps/http/source", 200],
    ["/graph/get?node_type=Concept&name=x", 501],
    ["/apps/board/usage", 200],
    ["/channels?app=board@v1", 426],
    ["/publisher", 404],
    ["/packages/catalog", 404],
    ["/packages/releases", 200],
    [`/packages/acme/none/archive?digest=sha256:${"0".repeat(64)}`, 404],
  ];

  it("every read Peel makes is answered, on a member's link and an admin's", async () => {
    for (const who of ["ada", "eve"]) {
      const answered: Array<[string, number]> = [];
      for (const [path] of peelReads(who)) {
        const res = await get(who, path);
        answered.push([path, res.status]);
        await res.body?.cancel();
      }
      assert.deepEqual(answered, peelReads(who), who);
    }
    // A run is followed from the moment it is launched.
    const { runId } = (await (await post("ada", "/workflows/hello/run", {})).json()) as { runId: string };
    const followed = await get("ada", `/workflows/hello/runs/${runId}/stream`);
    assert.equal(followed.status, 200);
    assert.match(await followed.text(), /run\.end/);
    // And what it posts beside a launch: an app's step, a channel ticket, a run's cancel.
    const step = await post("ada", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type: "run/list", config: { workflow: "hello" }, app: appIdentity("board", "v1") } } });
    assert.equal(step.status, 200);
    assert.ok(!(await step.text()).includes('"isError":true'));
    assert.equal((await post("ada", "/apps/board/channel-ticket", { version: "v1" })).status, 200);
    assert.equal((await post("ada", `/workflows/hello/runs/${runs["ada"]}/cancel`, {})).status, 409, "already over");
  });

  it("another person's runs and jobs are not there, on an admin's link either", async () => {
    for (const who of ["ada", "eve"]) {
      for (const runId of [runs["bob"], jobRuns["bob"]]) {
        const at = `/workflows/hello/runs/${runId}`;
        for (const path of [at, `${at}/events`, `${at}/stream`, `${at}/artifacts`, `${at}/proposals`, `${at}/transcripts/hello/say`]) {
          const res = await get(who, path);
          assert.equal(res.status, 404, `${who} ${path}`);
          assert.match(((await res.json()) as { error: string }).error, /^Run ".*" not found for workflow "hello"$/);
        }
      }
      for (const path of ["/jobs/job-bob", "/jobs/job-bob/updates"]) assert.equal((await get(who, path)).status, 404, `${who} ${path}`);
      const listed = (await (await get(who, "/workflows/hello/runs")).json()) as Array<{ runId: string }>;
      const ofOthers = members.filter((r) => r.who !== who).map((r) => r.runId);
      assert.ok(!listed.some((r) => ofOthers.includes(r.runId) || r.runId === runs["bob"] || r.runId === jobRuns["bob"]));
      assert.ok(members.filter((r) => r.who === who).every((m) => listed.some((r) => r.runId === m.runId)));
      assert.ok([runs[who], jobRuns[who]].every((id) => listed.some((r) => r.runId === id)));
      assert.equal(((await (await get(who, "/workflows/hello/runs?limit=1")).json()) as unknown[]).length, 1);
      const { jobs } = (await (await get(who, "/jobs?mine=1")).json()) as { jobs: Array<{ job: string }> };
      assert.deepEqual(jobs.map((j) => j.job), [`job-${who}`]);
    }
  });

  it("any other read is refused: another person's session, the lists of everyone's work, what an admin sets", async () => {
    const others = [
      "/sessions", "/sessions/messages?id=bob", "/chats", "/chat/c1", "/jobs", "/jobs?q=x", "/runs/active", "/people", "/people/accounts", "/secrets",
      "/peers", "/mcp-servers", "/graph/changes", "/graph/nodes/n1", "/graph/types", "/earnings", "/public-view", "/automations", "/packages",
      "/workflows/hello/keys", "/workflows/hello/versions", "/workflows/hello/export", "/apps/board", "/apps/board/grants", "/steps/log/stats", "/not-a-route",
    ];
    for (const who of ["ada", "eve"]) {
      for (const path of others) {
        const res = await get(who, path);
        assert.equal(res.status, 403, `${who} GET ${path}`);
        assert.match(((await res.json()) as { error: string }).error, /a Peel link reads/, path);
      }
    }
  });

  it("strut's page is a member's to it; an admin's link adds what the proposals say and nothing else", async () => {
    for (const who of ["ada", "eve"]) {
      const session = (await (await get(who, "/auth/session")).json()) as { actor: string; role: string; exp: number };
      assert.deepEqual([session.actor, session.role], [who, "member"]);
      assert.ok(session.exp > Date.now());
      const { viewer } = (await (await get(who, "/proposals")).json()) as { viewer: { admin: boolean } };
      assert.equal(viewer.admin, who === "eve");
      const { apps } = (await (await get(who, "/apps")).json()) as { apps: Array<{ name: string }> };
      assert.deepEqual(apps.map((a) => a.name), ["board"], "no admin's app");
    }
  });

  it("another strut's person token, which stands on no account, is not held to it", async () => {
    tokens["mac"] = personToken("mac-1")!.token;
    assert.equal((await get("mac", `/workflows/hello/runs/${runs["bob"]}`)).status, 200);
    assert.equal((await get("mac", "/auth/session")).status, 404);
  });
});
