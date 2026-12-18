import { teardownDom, useActEnvironment } from "./test-dom.js";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient } from "@tanstack/react-query";
import { PUBLIC_VIEW_META, type StrutClient } from "./client.js";
import { WORKER_META } from "./folds/worker-steps.js";
import { StrutProvider } from "./provider.js";
import type { VisitorClient } from "./visitor/client.js";
import { WorkerGate, noWorkHere, useOwnAccessScreen } from "./worker-gate.js";
import type { WorkerInfo } from "./hooks.js";

useActEnvironment();

const PKG = "acme/work";
const PAGE = "scanner";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const balance = { heldMsat: 0, withdrawableMsat: 0, totalMsat: 0 };
const info = (o: Partial<WorkerInfo>): WorkerInfo => ({ actor: "w1", status: "active", types: [], balance, ...o }) as WorkerInfo;
const type = (app: string) => ({ name: "scan", app, payMsat: 0 }) as WorkerInfo["types"][number];

/** A client that answers `<package>/me` with `me()`, as this page. */
function client(me: () => WorkerInfo | Promise<WorkerInfo>) {
  const calls: Array<{ type: string; config?: Record<string, unknown> }> = [];
  const c: StrutClient = {
    app: { name: PAGE, version: "v1" },
    async run(t, config) {
      calls.push({ type: t, ...(config ? { config } : {}) });
      if (t === `${PKG}/me`) return (await me()) as never;
      throw new Error(`unexpected ${t}`);
    },
  } as StrutClient;
  return { client: c, calls };
}

/** A visitor signed in as `actor`, or no one. */
const visitorAs = (actor?: string): VisitorClient => ({
  available: () => true,
  methods: () => [],
  actor: () => actor,
  signIn: async () => actor,
  signOut: async () => {},
  subscribe: () => () => {},
});

function meta(name: string, content: string) {
  const m = document.createElement("meta");
  m.setAttribute("name", name);
  m.setAttribute("content", content);
  document.head.appendChild(m);
  return m;
}

let root: Root;
let container: HTMLElement;
let metas: HTMLMetaElement[] = [];

/** Render the page under the gate in a fresh tree, and wait until every call it made is answered. */
async function render(c: StrutClient, app: () => ReturnType<typeof createElement>, visitor?: VisitorClient) {
  await act(async () => root.unmount());
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(StrutProvider, { client: c, queryClient, ...(visitor ? { visitor } : {}) }, createElement(WorkerGate, null, createElement(app))));
  });
  for (let i = 0; i < 50 && queryClient.isFetching() > 0; i++) {
    await act(async () => {
      await sleep(10);
    });
  }
  await act(async () => {
    await sleep(10);
  });
}

const App = () => createElement("p", { id: "app" }, "the page");
const text = () => container.textContent ?? "";

describe("the worker gate", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    for (const m of metas) m.remove();
    metas = [];
  });
  after(teardownDom);

  it("a page with no worker package is never gated, and asks nothing", async () => {
    const { client: c, calls } = client(() => info({}));
    await render(c, App);
    assert.equal(text(), "the page");
    assert.deepEqual(calls, []);
  });

  it("a signed-in viewer who may take none of the page's work sees the standard screen in its place", async () => {
    metas.push(meta(WORKER_META, PKG));
    const { client: c, calls } = client(() => info({ status: "new" }));
    await render(c, App);
    assert.match(text(), /Not open to you yet/);
    assert.doesNotMatch(text(), /the page/);
    assert.deepEqual(calls.map((x) => x.type), [`${PKG}/me`]);
  });

  it("work this page draws opens it; work only another page draws does not", async () => {
    metas.push(meta(WORKER_META, PKG));
    const asked = client(() => info({ types: [type(PAGE)] }));
    await render(asked.client, App);
    assert.equal(text(), "the page");
    assert.equal(asked.calls.length, 1, "the gate asked before it let the page be");
    await render(client(() => info({ types: [type("other-page")] })).client, App);
    assert.match(text(), /Not open to you yet/);
  });

  it("work in hand keeps the page open, even with nothing left to take", async () => {
    metas.push(meta(WORKER_META, PKG));
    await render(client(() => ({ ...info({}), keeping: [{ lease: "l1" }] }) as WorkerInfo).client, App);
    assert.equal(text(), "the page");
    await render(client(() => info({ holding: { type: "scan", expires: Date.now() + 60_000 } })).client, App);
    assert.equal(text(), "the page");
  });

  it("a suspended worker is told so, with nothing to retry", async () => {
    metas.push(meta(WORKER_META, PKG));
    await render(client(() => info({ status: "suspended", types: [type(PAGE)] })).client, App);
    assert.match(text(), /No work for you here/);
    assert.equal(container.querySelector("button"), null);
  });

  it("a visitor not signed in yet sees the page's own front screen, and nothing is asked", async () => {
    metas.push(meta(WORKER_META, PKG), meta(PUBLIC_VIEW_META, "1"));
    const { client: c, calls } = client(() => info({}));
    await render(c, App, visitorAs(undefined));
    assert.equal(text(), "the page");
    assert.deepEqual(calls, []);
    // Signed in with no work here: the screen.
    await render(client(() => info({})).client, App, visitorAs("v1"));
    assert.match(text(), /Not open to you yet/);
  });

  it("when the package cannot say, the page shows: the gate never blocks on its own failure", async () => {
    metas.push(meta(WORKER_META, PKG));
    await render(client(() => Promise.reject(new Error("down"))).client, App);
    assert.equal(text(), "the page");
  });

  it("a page that shows its own screen stands the gate down", async () => {
    metas.push(meta(WORKER_META, PKG));
    const Own = () => {
      useOwnAccessScreen();
      return createElement("p", null, "its own screen");
    };
    await render(client(() => info({ status: "new" })).client, Own);
    assert.equal(text(), "its own screen");
  });

  it("Check again asks once more, and the page opens once work is theirs", async () => {
    metas.push(meta(WORKER_META, PKG));
    let given = false;
    const { client: c, calls } = client(() => info({ types: given ? [type(PAGE)] : [] }));
    await render(c, App);
    assert.match(text(), /Not open to you yet/);
    given = true;
    await act(async () => {
      container.querySelector("button")!.click();
      await sleep(30);
    });
    assert.equal(text(), "the page");
    assert.equal(calls.filter((x) => x.type === `${PKG}/me`).length, 2);
  });

  it("noWorkHere: a server that lists only this page's work leaves `app` empty", () => {
    assert.equal(noWorkHere(info({ types: [type("")] }), PAGE), undefined);
    assert.equal(noWorkHere(info({ types: [] }), PAGE), "none");
    assert.equal(noWorkHere(info({ status: "banned" }), PAGE), "blocked");
    assert.equal(noWorkHere(info({ types: [type("x")] }), undefined), undefined);
  });
});
