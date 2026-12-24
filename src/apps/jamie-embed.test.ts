/**
 * Reusable `strut/jamie` kit entry (`src/apps/jamie/src/index.ts`) and
 * app-scoped live `conversation/get` transport:
 *
 * 1. Pure helpers (`defaultJamieTransport`, `isConversationNotFoundError`, `newAppSessionId`).
 * 2. App-as-Kit build: a host app importing `JamieEmbed`, `JamieDock`,
 *    `JamieProvider`, and `useJamieEmbed` from `"strut/jamie"` compiles with
 *    `strut/jamie` recorded in `build.json` and Jamie's shared CSS included.
 * 3. App-scoped live `conversation/get`: a non-first-party app can follow its
 *    own viewer-scoped orchestrator threads (`app/<app>/<viewer>/…`) live via
 *    `conversation/get { session, scope: "app", wait, since }`, while strictly
 *    preserving the `firstPartyApp` privacy boundary (never reading first-party
 *    conversations, another app's sessions, another viewer's sessions, or
 *    leaking app threads into `conversation/list` / `everyone`).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
import { defaultJamieTransport, isConversationNotFoundError, newAppSessionId } from "./jamie/src/lib/chat.js";
import {
  JAMIE_THEMES,
  JAMIE_V1_LAYOUTS,
  buildJamieTurnContext,
  isSettledTurnStatus,
  newlySettledTurns,
  normalizeJamiePlace,
  resolveJamieLayout,
  resolveJamieTrigger,
} from "./jamie/src/lib/embed.js";
import { JAMIE_APP } from "./jamie-seed.js";
import { STEP_RUN_TOOL, buildAppTools } from "./tools.js";

describe("strut/jamie kit — pure helpers", () => {
  it("defaultJamieTransport selects first-party only for strut/jamie and app for every other host", () => {
    assert.equal(defaultJamieTransport("strut/jamie"), "first-party");
    assert.equal(defaultJamieTransport("stadeum/canvas/canvas"), "app");
    assert.equal(defaultJamieTransport("acme/host"), "app");
    assert.equal(defaultJamieTransport(undefined), "app");
  });

  it("isConversationNotFoundError distinguishes missing sessions from other errors", () => {
    assert.equal(isConversationNotFoundError(new Error('No conversation "canvas-1" (or not yours to read)')), true);
    assert.equal(isConversationNotFoundError('No conversation "x"'), true);
    assert.equal(isConversationNotFoundError(new Error("conversation/* steps are not available to an app's page")), false);
    assert.equal(isConversationNotFoundError(new Error("network timeout")), false);
    assert.equal(isConversationNotFoundError(null), false);
  });

  it("newAppSessionId sanitizes prefix and returns a deterministic-format local id", () => {
    const id = newAppSessionId("Finding / #42", () => 0.5);
    assert.equal(id, "Finding-42-888888888888");
    assert.equal(newAppSessionId("///", () => 0), "chat-000000000000");
  });

  it("supports only the 3 v1 layout modes and 2 themes, with sensible trigger defaults", () => {
    assert.deepEqual(JAMIE_V1_LAYOUTS, ["full", "left-sidebar", "right-drawer"]);
    assert.deepEqual(JAMIE_THEMES, ["dark", "paper"]);
    assert.equal(resolveJamieLayout("left-sidebar"), "left-sidebar");
    assert.equal(resolveJamieLayout("right-drawer"), "right-drawer");
    assert.equal(resolveJamieLayout("full"), "full");
    assert.equal(resolveJamieLayout(undefined, "right-drawer"), "right-drawer");
    assert.equal(resolveJamieTrigger("left-sidebar"), "bottom-bar");
    assert.equal(resolveJamieTrigger("right-drawer"), "button");
    assert.equal(resolveJamieTrigger("full"), "none");
    assert.equal(resolveJamieTrigger("left-sidebar", "none"), "none");
  });

  it("normalizes place chips and merges dynamic context, place, and showCanvas into turn context", () => {
    assert.equal(normalizeJamiePlace(undefined), null);
    assert.equal(normalizeJamiePlace("   "), null);
    assert.deepEqual(normalizeJamiePlace("Canvas"), { label: "Canvas", line: "Canvas" });
    assert.deepEqual(normalizeJamiePlace({ label: "Initiative", detail: "Single Jamie" }), {
      label: "Initiative",
      detail: "Single Jamie",
      line: "Initiative: Single Jamie",
    });

    const ctx = buildJamieTurnContext(
      { now: "2026-12-24T10:00:00Z", timeZone: "UTC" },
      { extraContext: { nodeId: "n-1" }, place: { label: "Initiative", detail: "Single Jamie" }, showCanvas: true },
    );
    assert.deepEqual(ctx, {
      now: "2026-12-24T10:00:00Z",
      timeZone: "UTC",
      nodeId: "n-1",
      place: "Initiative: Single Jamie",
      showCanvas: true,
    });
  });

  it("detects newly settled turns without re-reporting already reported runs", () => {
    assert.equal(isSettledTurnStatus("running"), false);
    assert.equal(isSettledTurnStatus("paused"), false);
    assert.equal(isSettledTurnStatus("success"), true);
    assert.equal(isSettledTurnStatus("error"), true);
    assert.equal(isSettledTurnStatus("cancelled"), true);

    const turns = [
      { runId: "r1", status: "success" },
      { runId: "r2", status: "running" },
      { runId: "r3", status: "error" },
    ] as any[];
    const reported = new Set(["r1"]);
    assert.deepEqual(
      newlySettledTurns(turns, reported).map((t) => t.runId),
      ["r3"],
    );
  });
});

function sse(events: Array<{ event: string; data: unknown }>): string {
  return events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
}

function anthropicStub(reply: (body: any) => string) {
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
            { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
            { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
            { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
            { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } } },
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

describe("strut/jamie kit — App-as-Kit build & app-scoped live thread transport", () => {
  let root: string;
  let strut: StrutServer;
  let store: FileRunStore;
  let registry: Awaited<ReturnType<typeof buildRegistry>>;
  let stub: ReturnType<typeof anthropicStub>;
  let prevBase: string | undefined;
  let prevKey: string | undefined;

  const page = (name: string, actor?: string, admin = false) => {
    const tools = buildAppTools({
      apps: strut.apps,
      registry,
      services: strut.services,
      ...(actor ? { actor } : {}),
      admin,
      runStepDeps: { store, workspace: strut.workspace },
    });
    const app = appIdentity(name, "v1");
    const call = async (type: string, config: Record<string, unknown> = {}) =>
      (await (tools[STEP_RUN_TOOL] as any).execute({ type, config, app }, { toolCallId: "t", messages: [] })) as { error?: string; result?: any };
    const ok = async (type: string, config: Record<string, unknown> = {}) => {
      const r = await call(type, config);
      assert.equal(r.error, undefined, `${name} ${type}: ${r.error}`);
      return r.result;
    };
    const turn = async (session: string, prompt: string) => {
      const { runId } = await ok("run/launch", { workflow: ORCHESTRATOR_WORKFLOW, input: { prompt, session } });
      const settled = await ok("run/get", { workflow: ORCHESTRATOR_WORKFLOW, runId, wait: 20_000 });
      assert.equal(settled.status, "success", JSON.stringify(settled));
      return runId as string;
    };
    return { call, ok, turn };
  };

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-jamie-embed-"));
    stub = anthropicStub((body) => {
      const msgs = body.messages as Array<{ role: string; content: unknown }>;
      const last = msgs.filter((m) => m.role === "user").at(-1);
      const raw = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
      return `Reply to: ${raw.slice(0, 60)}`;
    });
    const base = await stub.start();
    prevBase = process.env["ANTHROPIC_BASE_URL"];
    prevKey = process.env["ANTHROPIC_API_KEY"];
    process.env["ANTHROPIC_BASE_URL"] = base;
    process.env["ANTHROPIC_API_KEY"] = "test-key";

    const dataDir = join(root, "data");
    store = new FileRunStore(join(dataDir, "runs"));
    registry = await createRegistry([]);
    strut = await createStrut({
      workspace: new FileWorkspaceStore(join(root, "ws")),
      dataDir,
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

    // Publish two non-first-party host apps: `acme/host` (imports strut/jamie kit)
    // and `other/app` (separate app to verify cross-app isolation).
    const hostManifest = [
      "title: Host App",
      "grants:",
      "  workflows: [orchestrator]",
      "  steps: [conversation/get, conversation/list, conversation/update, conversation/fork]",
      "",
    ].join("\n");

    const hostDir = await writeAppFiles(join(root, "apps", "host"), {
      "app.yaml": hostManifest,
      "src/App.tsx": [
        'import { JamieDock, JamieEmbed, JamieProvider, useJamieEmbed } from "strut/jamie";',
        "function Controls() {",
        "  const { toggle, startNewSession, ask, seed } = useJamieEmbed();",
        '  return <div><button onClick={toggle}>Toggle</button><button onClick={() => startNewSession()}>New</button><button onClick={() => ask("ping")}>Ask</button><button onClick={() => seed("investigate finding", { prefix: "finding" })}>Seed</button></div>;',
        "}",
        "export default function App() {",
        "  return (",
        '    <JamieProvider defaultOpen={false} defaultSession="canvas-1" layout="left-sidebar" trigger="bottom-bar" theme="paper" showCanvas place={{ label: "Initiative", detail: "Single Jamie" }} context={{ nodeId: "n-1" }}>',
        "      <Controls />",
        '      <JamieEmbed',
        '        layout="left-sidebar"',
        '        trigger="bottom-bar"',
        '        theme="paper"',
        "        showCanvas",
        '        place={{ label: "Initiative", detail: "Single Jamie" }}',
        '        renderLink={({ href, children }) => (href.startsWith("canvas://") ? <button type="button">{children}</button> : null)}',
        '        renderCodeBlock={({ language, code }) => (language === "ssm-command" ? <pre data-ssm="1">{code}</pre> : null)}',
        "        onProposalExpand={() => undefined}",
        "        onTurnSettled={() => undefined}",
        "      />",
        '      <JamieDock layout="right-drawer" theme="dark" threads={[{ id: "canvas-1", title: "Canvas chat" }]} />',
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

  it("compiles strut/jamie into a host app with build.json imports and shared Jamie CSS", async () => {
    const info = await strut.apps.get("acme/host");
    const jamie = await strut.apps.get(JAMIE_APP);
    assert.ok(info && jamie);
    assert.ok(
      info.build?.imports?.some((i) => i.name === JAMIE_APP && i.version === jamie.version && i.hash === jamie.hash),
      `expected strut/jamie in build imports, got ${JSON.stringify(info.build?.imports)}`,
    );
    const html = await readFile(join(info.dir, "dist", "index.html"), "utf8");
    assert.match(html, /\.jamie-shell/, "shared Jamie shell CSS compiled into host app");
    assert.match(html, /\.jamie-composer/, "shared Jamie composer CSS compiled into host app");
    assert.match(html, /data-jamie-theme=paper|data-jamie-theme="paper"/, "paper theme CSS compiled into host app");
    assert.match(html, /data-jamie-theme=dark|data-jamie-theme="dark"/, "dark theme CSS compiled into host app");
    assert.match(html, /\.jamie-bottom-bar/, "bottom-bar trigger CSS compiled into host app");
    assert.match(html, /\.jamie-left-sidebar/, "left-sidebar layout CSS compiled into host app");
    assert.match(html, /\.jamie-right-drawer/, "right-drawer layout CSS compiled into host app");
  });

  it("reads its own viewer-scoped orchestrator thread live via conversation/get { scope: 'app' } and enforces the firstPartyApp privacy boundary", async () => {
    // 1. Alice has a private first-party conversation in strut/jamie.
    const jamieAlice = page(JAMIE_APP, "alice");
    await jamieAlice.turn("alice/c1", "private first-party secret");

    // 2. Host app `acme/host` launches an orchestrator turn for Alice on "canvas-1".
    const hostAlice = page("acme/host", "alice");
    const hostBob = page("acme/host", "bob");
    const hostAdmin = page("acme/host", "root", true);
    const otherAlice = page("other/app", "alice");

    await hostAlice.turn("canvas-1", "hello from canvas");

    // 3. `acme/host` reads its own live thread via `scope: "app"` (short session id).
    const view = await hostAlice.ok("conversation/get", { session: "canvas-1", scope: "app" });
    assert.equal(view.conversation.id, appSessionId("canvas-1", "acme/host", "alice"));
    assert.equal(view.turns.length, 1);
    assert.equal(view.turns[0].prompt, "hello from canvas");
    assert.equal(view.turns[0].status, "success");
    assert.match(view.turns[0].text, /Reply to:/);

    // 4. Explicit prefixed session id also works for the owning app + viewer.
    const prefixedId = `${appSessionPrefix("acme/host", "alice")}canvas-1`;
    const prefixedView = await hostAlice.ok("conversation/get", { session: prefixedId });
    assert.equal(prefixedView.turns.length, 1);
    assert.equal(prefixedView.rev, view.rev);

    // 5. Live `wait` + `since` wakes when a second turn lands.
    const waitPromise = hostAlice.ok("conversation/get", { session: "canvas-1", scope: "app", wait: 10_000, since: view.rev });
    await hostAlice.turn("canvas-1", "second canvas turn");
    const updated = await waitPromise;
    assert.ok(updated.rev > view.rev, "rev advanced");
    assert.equal(updated.turns.length, 2);
    assert.equal(updated.turns[0].prompt, "second canvas turn");

    // 6. Privacy boundary: `acme/host` CANNOT read Alice's first-party conversation "alice/c1".
    const directFirstParty = await hostAlice.call("conversation/get", { session: "alice/c1" });
    assert.match(directFirstParty.error!, /not available to an app's page/);

    const scopedFirstParty = await hostAlice.call("conversation/get", { session: "alice/c1", scope: "app" });
    assert.match(scopedFirstParty.error!, /No conversation/);

    // 7. Privacy boundary: Bob in `acme/host` CANNOT read Alice's "canvas-1".
    assert.match((await hostBob.call("conversation/get", { session: "canvas-1", scope: "app" })).error!, /No conversation/);
    assert.match((await hostBob.call("conversation/get", { session: prefixedId })).error!, /not available to an app's page/);
    assert.match((await hostBob.call("conversation/get", { session: prefixedId, scope: "app" })).error!, /No conversation/);

    // 8. Privacy boundary: Another app (`other/app`) for Alice CANNOT read `acme/host`'s "canvas-1".
    assert.match((await otherAlice.call("conversation/get", { session: "canvas-1", scope: "app" })).error!, /No conversation/);
    assert.match((await otherAlice.call("conversation/get", { session: prefixedId })).error!, /not available to an app's page/);
    assert.match((await otherAlice.call("conversation/get", { session: prefixedId, scope: "app" })).error!, /No conversation/);

    // 9. Privacy boundary: `everyone: true`, `conversation/update`, and `conversation/fork` remain refused to package apps.
    assert.match((await hostAdmin.call("conversation/get", { session: "canvas-1", scope: "app", everyone: true })).error!, /not available to an app's page/);
    assert.match((await hostAlice.call("conversation/update", { session: "canvas-1", title: "x" })).error!, /not available to an app's page/);
    assert.match((await hostAlice.call("conversation/fork", { session: "canvas-1" })).error!, /not available to an app's page/);

    // 10. Isolation: app-scoped sessions NEVER leak into Alice's main Jamie inbox or admin's Everyone.
    const aliceIds = (await jamieAlice.ok("conversation/list")).conversations.map((c: any) => c.id);
    assert.ok(aliceIds.includes("alice/c1"));
    assert.ok(!aliceIds.some((id: string) => id.includes("canvas-1")), `leaked into viewer list: ${aliceIds.join(", ")}`);

    const jamieAdmin = page(JAMIE_APP, "root", true);
    const everyoneIds = (await jamieAdmin.ok("conversation/list", { everyone: true })).conversations.map((c: any) => c.id);
    assert.ok(!everyoneIds.some((id: string) => id.includes("canvas-1")), `leaked into everyone list: ${everyoneIds.join(", ")}`);
  });
});
