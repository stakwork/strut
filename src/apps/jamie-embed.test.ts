/**
 * Jamie inside another app (`import { JamieEmbed } from "strut/jamie"`,
 * src/apps/jamie/src/index.ts): what the embed decides without drawing, that
 * a package builds with it, and strut's side of it — a package page's own
 * chats with its viewer (`app/<app>/<viewer>/…`): read live, listed, woken
 * when a job they started ends, and opened in Jamie by that viewer alone.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appIdentity } from "../auth.js";
import { createStrut, type StrutServer } from "../createStrut.js";
import { ORCHESTRATOR_WORKFLOW } from "../orchestrator-seed.js";
import { appSessionId, appSessionPrefix } from "../session-store.js";
import { FileRunStore } from "../store.js";
import { FileWorkspaceStore } from "../workspace.js";
import { createRegistry } from "../steps/registry.js";
import { kitForTests } from "../test-util/app-kit.js";
import { appPlace, isConversationNotFoundError, newAppSessionId, turnContext, whereInApp } from "./jamie/src/lib/chat.js";
import { appLinkUrl, newlySettled, peelLinkOr, placeOf, sameChat } from "./jamie/src/lib/embed.js";
import { JAMIE_APP } from "./jamie-seed.js";
import { STEP_RUN_TOOL, buildAppTools } from "./tools.js";

describe("Jamie in another app: what it decides without drawing", () => {
  it("a chat the app named that has no turn yet is told from any other refusal", () => {
    assert.equal(isConversationNotFoundError(new Error('No conversation "canvas-1" (or not yours to read)')), true);
    assert.equal(isConversationNotFoundError(new Error("conversation/* steps are not available to an app's page")), false);
    assert.equal(isConversationNotFoundError(null), false);
  });

  it("a new chat's id names no viewer; an app's chat is the same by its own id or strut's", () => {
    assert.equal(newAppSessionId(() => 0.5), "chat-888888888888");
    assert.ok(sameChat("app/acme/host/alice/card-12", "card-12"));
    assert.ok(sameChat("app/acme/host/alice/card-12", "app/acme/host/alice/card-12"));
    assert.ok(!sameChat("app/acme/host/alice/card-12", "12"));
    assert.equal(appPlace("acme/host"), "host");
  });

  it("the place and the app's words are in the line Jamie is told, and in `where`, which a wake is told again", () => {
    assert.equal(placeOf("   "), null);
    assert.equal(placeOf(undefined), null);
    assert.deepEqual(placeOf("Canvas"), { label: "Canvas", line: "Canvas" });
    const place = placeOf({ label: "Initiative", detail: "Single Jamie" })!;
    assert.deepEqual(place, { label: "Initiative", detail: "Single Jamie", line: "Initiative: Single Jamie" });
    const ctx = turnContext(new Date("2026-12-24T10:00:00Z"), "UTC", whereInApp("acme/host", place.line, "The selected card is n-1."));
    for (const said of [ctx.line, ctx.where]) {
      assert.match(said, /In the app "acme\/host"/);
      assert.match(said, /They are at: Initiative: Single Jamie\. The selected card is n-1\. $/);
    }
    assert.match(ctx.line, /^Thu, 24 Dec 2026, 10:00, UTC\. /);
    assert.match(ctx.line, /masked box in Jamie, which a button under the question opens/, "what the person cannot decide here");
    assert.doesNotMatch(whereInApp("acme/host"), /They are at/);
    assert.match(turnContext(new Date(), "UTC").where, /^In the assistant app: /, "Jamie's own page says what it always did");
  });

  it("an app reads its own kind of link, never one that runs", () => {
    for (const url of ["canvas://n-1", "https://example.com/a", "docs/plan.md"]) assert.equal(appLinkUrl(url), url);
    for (const url of ["javascript:alert(1)", " JavaScript:alert(1)", "java\nscript:alert(1)", "data:text/html,x", "vbscript:x"]) assert.equal(appLinkUrl(url), "", url);
  });

  it("a link that opens Peel stays a link; any other is read as before", () => {
    const refused = () => "";
    const link = "peel://strut-run/approve?store=private-server&server=lsp&proposal=2e62";
    assert.equal(peelLinkOr(link, refused), link);
    for (const url of ["javascript:alert(1)", "peel:alert(1)", " peel://x", "file:///etc/hosts", "peels://x"]) assert.equal(peelLinkOr(url, refused), "", url);
  });

  it("the turns that ended since the last look, each once", () => {
    const turns = [
      { runId: "r1", status: "success" },
      { runId: "r2", status: "running" },
      { runId: "r3", status: "error" },
    ] as any[];
    assert.deepEqual(newlySettled(turns, new Set(["r1"])).map((t) => t.runId), ["r3"]);
    assert.deepEqual(newlySettled(turns, new Set(["r1", "r3"])), []);
  });
});

function sse(events: Array<{ event: string; data: unknown }>): string {
  return events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
}

/** `reply` answers in words, or with the orchestrator's own answer (an object). */
function anthropicStub(reply: (body: any) => string | Record<string, unknown>) {
  let server: Server;
  const start = async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const text = reply(body);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          sse([
            { event: "message_start", data: { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } } },
            ...(typeof text === "string"
              ? [
                  { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
                  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
                ]
              : [
                  { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "final_answer", input: {} } } },
                  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(text) } } },
                ]),
            { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
            { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: typeof text === "string" ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } } },
            { event: "message_stop", data: { type: "message_stop" } },
          ]),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    return `http://127.0.0.1:${addr.port}`;
  };
  const stop = () => new Promise<void>((r) => server.close(() => r()));
  return { start, stop };
}

async function writeAppFiles(dir: string, files: Record<string, string>) {
  await mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  return dir;
}

describe("Jamie in another app: its build, and its own chats", () => {
  let root: string;
  let strut: StrutServer;
  let store: FileRunStore;
  let registry: Awaited<ReturnType<typeof buildRegistry>>;
  let stub: ReturnType<typeof anthropicStub>;
  let prevBase: string | undefined;
  let prevKey: string | undefined;

  /** What the model was sent, newest last. */
  const asked: string[] = [];

  const page = (name: string, actor?: string, admin = false, on = strut) => {
    const tools = buildAppTools({
      apps: on.apps,
      registry,
      services: on.services,
      ...(actor ? { actor } : {}),
      admin,
      runStepDeps: { store, workspace: on.workspace },
    });
    const app = appIdentity(name, "v1");
    const call = async (type: string, config: Record<string, unknown> = {}) =>
      (await (tools[STEP_RUN_TOOL] as any).execute({ type, config, app }, { toolCallId: "t", messages: [] })) as { error?: string; result?: any };
    const ok = async (type: string, config: Record<string, unknown> = {}) => {
      const r = await call(type, config);
      assert.equal(r.error, undefined, `${name} ${type}: ${r.error}`);
      return r.result;
    };
    const turn = async (session: string, prompt: string, extra: Record<string, unknown> = {}, context?: Record<string, unknown>) => {
      const { runId } = await ok("run/launch", { workflow: ORCHESTRATOR_WORKFLOW, input: { prompt, session, ...(context ? { context } : {}) }, ...extra });
      const settled = await ok("run/get", { workflow: ORCHESTRATOR_WORKFLOW, runId, wait: 20_000 });
      assert.equal(settled.status, "success", JSON.stringify(settled));
      return runId as string;
    };
    return { call, ok, turn };
  };

  const bootStrut = async () =>
    createStrut({
      workspace: new FileWorkspaceStore(join(root, "ws")),
      dataDir: join(root, "data"),
      store,
      registry,
      kit: await kitForTests(),
      apiKey: "secret",
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      builder: false,
      autoResume: false,
      knowledge: false,
      earnings: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
    });

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-jamie-embed-"));
    stub = anthropicStub((body) => {
      const msgs = body.messages as Array<{ role: string; content: unknown }>;
      const last = msgs.filter((m) => m.role === "user").at(-1);
      const raw = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
      asked.push(raw);
      if (raw.includes("<<<job reply")) return { text: "Here is what came of it.", artifacts: [] };
      if (raw.includes("start a job")) return { text: "On it.", start: { brief: "Look into it", title: "Looking" }, artifacts: [] };
      return `Reply to: ${raw.slice(0, 60)}`;
    });
    const base = await stub.start();
    prevBase = process.env["ANTHROPIC_BASE_URL"];
    prevKey = process.env["ANTHROPIC_API_KEY"];
    process.env["ANTHROPIC_BASE_URL"] = base;
    process.env["ANTHROPIC_API_KEY"] = "test-key";

    store = new FileRunStore(join(root, "data", "runs"));
    registry = await createRegistry([]);
    strut = await bootStrut();
    await strut.workspace.publishWorkflow("job", "v1", {
      steps: [{ id: "result", type: "pack", config: { text: "Found 3.", artifacts: [] } }],
    });

    // Two package apps: `acme/host` has Jamie in it, `other/app` does not.
    const hostManifest = [
      "title: Host App",
      "grants:",
      "  workflows: [orchestrator, job]",
      "  steps: [conversation/get, conversation/list, conversation/update, conversation/fork]",
      "",
    ].join("\n");

    const hostDir = await writeAppFiles(join(root, "apps", "host"), {
      "app.yaml": hostManifest,
      "src/App.tsx": [
        'import { JamieEmbed, JamieProvider, useJamie } from "strut/jamie";',
        "function Controls() {",
        "  const { open, setOpen, newChat, openChat, ask } = useJamie();",
        '  return <div><button onClick={() => setOpen(!open)}>Jamie</button><button onClick={newChat}>New</button><button onClick={() => openChat("card-1")}>Card 1</button><button onClick={() => ask("Look into this", { fresh: true, context: "The alert is a-1.", about: "node-1", open: false })}>Ask</button></div>;',
        "}",
        "export default function App() {",
        "  return (",
        "    <JamieProvider>",
        "      <Controls />",
        "      <JamieEmbed",
        '        layout="left-sidebar"',
        '        place={{ label: "Initiative", detail: "Single Jamie" }}',
        '        context="The selected card is n-1."',
        '        renderLink={({ href, children }) => (href.startsWith("canvas://") ? <button type="button">{children}</button> : null)}',
        '        renderCodeBlock={({ language, code }) => (language === "ssm-command" ? <pre data-ssm="1">{code}</pre> : null)}',
        "        onTurnSettled={() => undefined}",
        "      />",
        "    </JamieProvider>",
        "  );",
        "}",
        "",
      ].join("\n"),
    });
    const pubHost = await strut.apps.publish(hostDir, "acme/host", { surface: "person" });
    assert.equal(pubHost.ok, true, `acme/host build failed: ${JSON.stringify(pubHost)}`);
    await strut.apps.grant("acme/host", ORCHESTRATOR_WORKFLOW, "root");

    const otherDir = await writeAppFiles(join(root, "apps", "other"), {
      "app.yaml": hostManifest,
      "src/App.tsx": "export default function App() { return <div>Other</div>; }\n",
    });
    const pubOther = await strut.apps.publish(otherDir, "other/app", { surface: "person" });
    assert.equal(pubOther.ok, true);
    await strut.apps.grant("other/app", ORCHESTRATOR_WORKFLOW, "root");
  });

  after(async () => {
    await strut?.close();
    await stub?.stop();
    if (prevBase === undefined) delete process.env["ANTHROPIC_BASE_URL"];
    else process.env["ANTHROPIC_BASE_URL"] = prevBase;
    if (prevKey === undefined) delete process.env["ANTHROPIC_API_KEY"];
    else process.env["ANTHROPIC_API_KEY"] = prevKey;
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("builds into a package's app, with Jamie's styles and no theme of its own", async () => {
    const info = await strut.apps.get("acme/host");
    const jamie = await strut.apps.get(JAMIE_APP);
    assert.ok(info && jamie);
    assert.ok(
      info.build?.imports?.some((i) => i.name === JAMIE_APP && i.version === jamie.version && i.hash === jamie.hash),
      `expected strut/jamie in build imports, got ${JSON.stringify(info.build?.imports)}`,
    );
    const html = await readFile(join(info.dir, "dist", "index.html"), "utf8");
    for (const cls of ["jamie-shell", "jamie-composer", "jamie-bar", "jamie-left-sidebar", "jamie-right-drawer"]) {
      assert.match(html, new RegExp(`\\.${cls}`), `${cls} is in the app`);
    }
    assert.doesNotMatch(html, /data-jamie-theme/, "it wears the app's own colours");
  });

  it("a page reads its own chat with its viewer live, and no other", async () => {
    const jamieAlice = page(JAMIE_APP, "alice");
    await jamieAlice.turn("alice/c1", "private first-party secret");
    const hostAlice = page("acme/host", "alice");
    const hostBob = page("acme/host", "bob");
    const hostAdmin = page("acme/host", "root", true);
    const otherAlice = page("other/app", "alice");
    await hostAlice.turn("canvas-1", "hello from canvas");

    const id = appSessionId("canvas-1", "acme/host", "alice");
    assert.equal(id, `${appSessionPrefix("acme/host", "alice")}canvas-1`);
    const view = await hostAlice.ok("conversation/get", { session: "canvas-1", scope: "app" });
    assert.equal(view.conversation.id, id);
    assert.deepEqual([view.turns.length, view.turns[0].prompt, view.turns[0].status], [1, "hello from canvas", "success"]);
    assert.match(view.turns[0].text, /Reply to:/);
    // By strut's id for it too, as its list gives it.
    assert.equal((await hostAlice.ok("conversation/get", { session: id, scope: "app" })).rev, view.rev);

    const waiting = hostAlice.ok("conversation/get", { session: "canvas-1", scope: "app", wait: 10_000, since: view.rev });
    await hostAlice.turn("canvas-1", "second canvas turn");
    const updated = await waiting;
    assert.ok(updated.rev > view.rev, "rev advanced");
    assert.equal(updated.turns[0].prompt, "second canvas turn");

    // The person's own chats, another person's, another app's.
    assert.match((await hostAlice.call("conversation/get", { session: "alice/c1" })).error!, /not available to an app's page/);
    assert.match((await hostAlice.call("conversation/get", { session: "alice/c1", scope: "app" })).error!, /No conversation/);
    for (const other of [hostBob, otherAlice]) {
      for (const session of ["canvas-1", id]) {
        assert.match((await other.call("conversation/get", { session, scope: "app" })).error!, /No conversation/);
      }
      assert.match((await other.call("conversation/get", { session: id })).error!, /not available to an app's page/);
    }
    assert.match((await hostAdmin.call("conversation/get", { session: "canvas-1", scope: "app", everyone: true })).error!, /not available to an app's page|is an admin's/);
    assert.match((await hostAlice.call("conversation/update", { session: "canvas-1", title: "x" })).error!, /not available to an app's page/);
    assert.match((await hostAlice.call("conversation/fork", { session: "canvas-1" })).error!, /not available to an app's page/);
  });

  it("a page lists its own chats with its viewer, which no other list shows", async () => {
    const hostAlice = page("acme/host", "alice");
    await hostAlice.turn("card-2", "about card two");
    const listed = await hostAlice.ok("conversation/list", { scope: "app" });
    assert.equal(listed.viewer, "alice");
    assert.deepEqual(listed.conversations.map((c: any) => [c.id, c.title]), [
      ["app/acme/host/alice/card-2", "about card two"],
      ["app/acme/host/alice/canvas-1", "hello from canvas"],
    ]);
    assert.deepEqual((await hostAlice.ok("conversation/list", { scope: "app", limit: 1 })).conversations.length, 1);
    assert.deepEqual((await page("acme/host", "bob").ok("conversation/list", { scope: "app" })).conversations, []);
    assert.deepEqual((await page("other/app", "alice").ok("conversation/list", { scope: "app" })).conversations, []);

    const jamieAlice = page(JAMIE_APP, "alice");
    assert.match((await jamieAlice.call("conversation/list", { scope: "app" })).error!, /scope/);
    const lists = [
      await jamieAlice.ok("conversation/list"),
      await hostAlice.ok("conversation/list"),
      await page(JAMIE_APP, "root", true).ok("conversation/list", { everyone: true }),
    ];
    for (const l of lists) assert.ok(!l.conversations.some((c: any) => c.id.startsWith("app/")), JSON.stringify(l.conversations.map((c: any) => c.id)));
    assert.ok(lists[0].conversations.some((c: any) => c.id === "alice/c1"));
  });

  it("its viewer opens it in Jamie, reads it there and takes a copy on; nobody else does", async () => {
    const id = "app/acme/host/alice/canvas-1";
    const alice = page(JAMIE_APP, "alice");
    const view = await alice.ok("conversation/get", { session: id });
    assert.deepEqual([view.conversation.app, view.conversation.unread, view.turns.length], ["acme/host", false, 2]);
    assert.match((await page(JAMIE_APP, "bob").call("conversation/get", { session: id })).error!, /No conversation/);
    assert.match((await page(JAMIE_APP, "root", true).call("conversation/get", { session: id, everyone: true })).error!, /No conversation/);
    // It stays the app's: not renamed, shared or continued from Jamie.
    assert.ok((await alice.call("conversation/update", { session: id, shared: true })).error);
    const { runId } = await alice.ok("run/launch", { workflow: ORCHESTRATOR_WORKFLOW, input: { prompt: "from jamie", session: id } });
    await alice.ok("run/get", { workflow: ORCHESTRATOR_WORKFLOW, runId, wait: 20_000 });
    assert.equal((await alice.ok("conversation/get", { session: id })).turns.length, 2, "a turn of strut's own page never lands in it");
    const copy = await alice.ok("conversation/fork", { session: id });
    assert.match(copy.id, /^alice\//);
    assert.equal(copy.app, undefined);
  });

  it("a chat from before strut kept a record of them is listed and read once more", async () => {
    const sessions = join(root, "data", "conversations", "sessions");
    const before = await readdir(sessions);
    const ours = before.filter((f) => decodeURIComponent(f).startsWith("app/"));
    assert.ok(ours.length >= 2, before.join(", "));
    for (const f of ours) await rm(join(sessions, f));
    const built = join(root, "data", "conversations", "built.json");
    const { apps, ...old } = JSON.parse(await readFile(built, "utf8"));
    assert.equal(apps, true);
    await writeFile(built, JSON.stringify(old));
    const again = await bootStrut();
    try {
      const alice = page("acme/host", "alice", false, again);
      assert.deepEqual((await alice.ok("conversation/list", { scope: "app" })).conversations.map((c: any) => c.id).sort(), ["app/acme/host/alice/canvas-1", "app/acme/host/alice/card-2"]);
      assert.equal((await alice.ok("conversation/get", { session: "canvas-1", scope: "app" })).turns.length, 2);
    } finally {
      await again.close();
    }
  });

  it("what the app says reaches the model; a job's end brings Jamie back to the chat when the page asked, and only then", async () => {
    const alice = page("acme/host", "alice");
    const context = turnContext(new Date(), "UTC", whereInApp("acme/host", "Initiative: Single Jamie", "The selected card is n-1."));
    const turns = async (session: string) => (await alice.ok("conversation/get", { session, scope: "app" })).turns as any[];
    const until = async <T>(find: () => Promise<T | undefined>, what: string): Promise<T> => {
      for (let i = 0; i < 400; i++) {
        const v = await find();
        if (v !== undefined) return v;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`${what} never happened`);
    };
    const jobEnded = (session: string) =>
      until(async () => {
        const j = (await turns(session)).flatMap((t) => t.jobs)[0];
        const run = j && (await alice.ok("run/get", { workflow: "job", runId: j.runId }).catch(() => undefined));
        return run?.status === "success" ? j : undefined;
      }, `the job of ${session}`);

    // An app with a chat of its own that does not ask: as before.
    await alice.turn("quiet", "start a job", {}, context);
    const quietJob = await jobEnded("quiet");
    assert.match(quietJob.job, /^app\/acme\/host\//);
    assert.match(asked.filter((a) => a.includes("start a job")).at(-1)!, /They are at: Initiative: Single Jamie\. The selected card is n-1\./);

    asked.length = 0;
    await alice.turn("woken", "start a job", { wake: true }, context);
    const wake = await until(async () => (await turns("woken")).find((t) => t.wake && t.status === "success"), "the wake");
    assert.match(wake.text, /Here is what came of it/);
    assert.match(asked.find((a) => a.includes("<<<job reply"))!, /The selected card is n-1\./, "the wake is told where the person is too");
    const start = (await store.getRunEvents(ORCHESTRATOR_WORKFLOW, wake.runId)).find((e) => e.type === "run.start")!;
    assert.deepEqual([start.app?.name, start.app?.admin, start.actor], ["acme/host", undefined, "alice"], "as that app, for its person, with no admin's rights");

    assert.equal((await turns("quiet")).length, 1, "the one that did not ask had no turn it did not launch");
  });

  it("a card's job turn names the page's own chat, never the person's or one that is not there", async () => {
    const alice = page("acme/host", "alice");
    const launch = (conversation: string) => alice.call("run/launch", { workflow: "job", job: "fix-1", input: { prompt: "fix it" }, conversation });
    const { result, error } = await launch("canvas-1");
    assert.equal(error, undefined, error);
    await alice.ok("run/get", { workflow: "job", runId: result.runId, wait: 20_000 });
    const start = (await store.getRunEvents("job", result.runId)).find((e) => e.type === "run.start")!;
    assert.deepEqual([start.conversation, start.wakeAsked], ["app/acme/host/alice/canvas-1", true]);
    for (const not of ["alice/c1", "nothing-here", "app/acme/host/bob/canvas-1"]) assert.match((await launch(not)).error!, /conversation_not_yours/, not);
  });
});
