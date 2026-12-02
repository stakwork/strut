import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createStrut } from "../createStrut.js";
import { MemoryRunStore } from "../store.js";
import { standInMcp, type StandInMcp, type StandInTool } from "../test-util/mcp-server.js";
import { WorkspaceManager } from "../workspace.js";
import { BrowserService, type StrutBrowser } from "./service.js";
import type { McpRegistration, McpRegistry } from "../mcp-registry.js";
import { McpBrowser, RunBrowser, adoptBrowserBeside, answersAsBrowser, browserBeside, browserFromEnv, pageOf, playwrightOf, registeredBrowserIn, releaseBrowserBeside, treeOf } from "./mcp.js";

/** A stand-in Browser MCP server: one page, answering the tools McpBrowser
 *  calls in Browser MCP's own text forms (modelled on unblockable-browser's
 *  test/fixtures/fake-browser.mjs). */
function fakeBrowserTools(): StandInTool[] {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const page = { tab: 0, url: "", title: "", doc: 1 };
  let tabs = 0;
  const lines = () => `Tab ID: ${page.tab}\nTitle: ${page.title}\nURL: ${page.url}`;
  const go = (url: string) => {
    // "redirect-private" lands on a private address, as a redirect would.
    page.url = url.includes("redirect-private") ? "http://10.0.0.5/inside" : url;
    page.title = `Title of ${new URL(page.url).pathname}`;
    page.doc += 1;
  };
  const text = (t: string) => ({ content: [{ type: "text", text: t }] });
  const answers: Record<string, (a: Record<string, any>) => unknown> = {
    new_page: (a) => {
      tabs += 1;
      page.tab = 100 + tabs;
      go(String(a.url));
      return text(`Opened new page in its own window 9, not brought to the front\n${lines()}`);
    },
    navigate_page: (a) => {
      if (a.type === "url") go(String(a.url));
      else if (a.type === "back") go("https://example.com/before");
      return text(`Navigated page ${a.pageId} (${a.type})\n${lines()}`);
    },
    take_snapshot: () =>
      text(
        `${lines()}\nFormat: aria\nPage changed: true\n` +
          'RootWebArea "Home" [uid=@e1]\n  navigation "" [uid=@e2]\n    link "Pricing" [uid=@e3]\n      /url: https://example.com/pricing\n  main "" [uid=@e4]\n' +
          '    heading "Plans" [uid=@e5]\n      StaticText "Plans" [uid=@e6]\n    combobox "Billing" [uid=@e7]\n    button "Go" [uid=@e8]',
      ),
    evaluate: (a) => {
      const e = String(a.expression);
      if (e.includes("location.href, performance.timeOrigin")) return text(JSON.stringify([page.url, page.doc, page.title]));
      if (e.includes("responseStatus")) return text("200");
      if (e.includes("performance.timeOrigin")) return text(String(page.doc));
      if (e.includes("navigator.userAgent")) return text(JSON.stringify("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36"));
      return text("true");
    },
    get_text: () => text("Hello from the page"),
    take_screenshot: () => ({ content: [{ type: "image", mimeType: "image/png", data: PNG }] }),
    close_page: (a) => text(`Closed page ${a.pageId}`),
  };
  for (const name of ["click", "fill", "press_key", "hover", "drag", "type_text", "wait_for_network_idle", "wait_for_condition", "wait_for_url"]) answers[name] = () => text("ok");
  return Object.entries(answers).map(([name, call]) => ({ name, call }));
}

describe("browserFromEnv: which browser createStrut builds", () => {
  it("is the Playwright service without BROWSER_MCP_URL", () => {
    assert.ok(browserFromEnv({}) instanceof BrowserService);
  });
  it("is a Browser MCP server with BROWSER_MCP_URL and BROWSER_MCP_TOKEN", () => {
    assert.ok(browserFromEnv({ BROWSER_MCP_URL: "http://browser-mcp:3000/mcp", BROWSER_MCP_TOKEN: "t" }) instanceof McpBrowser);
  });
  it("refuses the URL without a token", () => {
    assert.throws(() => browserFromEnv({ BROWSER_MCP_URL: "http://browser-mcp:3000/mcp" }), /BROWSER_MCP_TOKEN/);
  });
  it("refuses BROWSER_MCP_URL beside a Playwright server or a CDP Chrome", () => {
    const mcp = { BROWSER_MCP_URL: "http://browser-mcp:3000/mcp", BROWSER_MCP_TOKEN: "t" };
    assert.throws(() => browserFromEnv({ ...mcp, BROWSER_WS_URL: "ws://browser:3000" }), /not both/);
    assert.throws(() => browserFromEnv({ ...mcp, BROWSER_CDP_URL: "http://chrome:9222" }), /not both/);
  });
  it("refuses a URL that is not http or https", () => {
    assert.throws(() => browserFromEnv({ BROWSER_MCP_URL: "ws://browser-mcp:3000", BROWSER_MCP_TOKEN: "t" }), /http or https/);
  });
});

describe("McpBrowser: strut's verbs on a Browser MCP server over HTTP", () => {
  let server: StandInMcp;
  let browser: McpBrowser;
  let dir: string;
  const named = (name: string) => server.calls.filter((c) => c.name === name);

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "mcp-browser-"));
    server = await standInMcp(fakeBrowserTools(), { token: "s3cret" });
    browser = new McpBrowser({ url: server.url, token: "s3cret", deny: "file:,169.254.0.0/16,10.0.0.0/8", settle: { fixedMs: 0, quiet: false } });
  });
  after(async () => {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("opens each run's page as a window, sending the token on every call", async () => {
    const out = await browser.open("run-1", { url: "https://example.com/pricing" });
    assert.deepEqual(out, { url: "https://example.com/pricing", title: "Title of /pricing", status: 200, resumed: false });
    assert.equal(named("new_page")[0]!.args.url, "https://example.com/pricing");
    assert.ok(server.calls.every((c) => c.authorization === "Bearer s3cret"));
    const again = await browser.open("run-1", { url: "https://example.com/next" });
    assert.equal(again.resumed, true);
    assert.equal(named("new_page").length, 1, "the run keeps its one page");
    assert.equal(named("navigate_page").at(-1)!.args.url, "https://example.com/next");
  });

  it("refuses denied addresses before and after a navigation, closing a page that landed inside", async () => {
    await assert.rejects(browser.open("run-2", { url: "http://169.254.169.254/latest" }), /refused/);
    await assert.rejects(browser.goto("run-1", { url: "file:///etc/passwd" }), /refused/);
    const closed = named("close_page").length;
    await assert.rejects(browser.goto("run-1", { url: "https://example.com/redirect-private" }), /landed on http:\/\/10\.0\.0\.5/);
    assert.equal(named("close_page").length, closed + 1);
    await assert.rejects(browser.snapshot("run-1"), /call browser\/open/);
  });

  it("answers strut's snapshot tree and clicks by its refs", async () => {
    await browser.open("run-3", { url: "https://example.com/" });
    const snap = await browser.snapshot("run-3");
    assert.equal(
      snap.tree,
      [
        '- RootWebArea "Home" [ref=e1]',
        "  - navigation [ref=e2]",
        '    - link "Pricing" [ref=e3]',
        "      - /url: https://example.com/pricing",
        "  - main [ref=e4]",
        '    - heading "Plans" [ref=e5]',
        '    - combobox "Billing" [ref=e7]',
        '    - button "Go" [ref=e8]',
      ].join("\n"),
    );
    await browser.click("run-3", { ref: "e8" });
    const click = named("click").at(-1)!;
    assert.equal(click.args.uid, "@e8");
    assert.equal(typeof click.args.tabId, "number");
    await assert.rejects(browser.click("run-3", { ref: "e99" }), /unknown ref "e99"/);
    await assert.rejects(browser.click("run-3", { ref: "e8", button: "right" }), /not available/);
  });

  it("saves a screenshot to the run's artifacts", async () => {
    const files = new Map<string, Buffer>();
    const sink = {
      runId: "run-3",
      artifacts: { write: async (_r: string, p: string, d: Buffer) => void files.set(p, d), list: async () => [...files.keys()], dir: async () => dir },
    } as any;
    const shot = await browser.screenshot("run-3", {}, sink);
    assert.equal(shot.path, "shots/001.png");
    assert.ok(files.has("shots/001.png"));
    assert.equal(shot.width, 1);
    assert.equal(shot.browser, "127.0.0.1 · Chromium 142", "the server's host and the Chromium its page reports");
    const asked = named("evaluate").filter((c) => String(c.args.expression).includes("navigator.userAgent")).length;
    await browser.screenshot("run-3", {}, sink);
    assert.equal(named("evaluate").filter((c) => String(c.args.expression).includes("navigator.userAgent")).length, asked, "read once per run");
  });

  it("refuses the verbs it cannot do, saying why", async () => {
    await assert.rejects(browser.open("run-4", { url: "https://example.com/", session: "s" }), /kept page/);
    await assert.rejects(browser.captcha("run-3" as never, {} as never, {} as never), /browser\/captcha: not available/);
  });

  it("closes the run's window when the run ends", async () => {
    const before = named("close_page").length;
    const tab = (await browser.open("run-5", { url: "https://example.com/" })) && named("new_page").length;
    await browser.dispose("run-5");
    assert.equal(named("close_page").length, before + 1);
    assert.equal(named("close_page").at(-1)!.args.pageId, 100 + tab);
    await assert.rejects(browser.snapshot("run-5"), /call browser\/open/);
  });

  it("fails a call with a wrong token without echoing it", async () => {
    const wrong = new McpBrowser({ url: server.url, token: "nope-token", settle: { fixedMs: 0, quiet: false } });
    try {
      const err = await wrong.open("run-6", { url: "https://example.com/" }).catch((e: Error) => e);
      assert.ok(err instanceof Error);
      assert.match(err.message, /browser\/goto: the browser's MCP server/);
      assert.doesNotMatch(err.message, /nope-token/);
    } finally {
      await wrong.close();
    }
  });

  it("runs a call once more on a new session when the server dropped its own", async () => {
    const stateful = await standInMcp(fakeBrowserTools(), { token: "s3cret", sessions: true });
    const b = new McpBrowser({ url: stateful.url, token: "s3cret", settle: { fixedMs: 0, quiet: false } });
    try {
      await b.open("run-7", { url: "https://example.com/" });
      stateful.dropSessions(); // a restart, or the server's idle limit
      const snap = await b.snapshot("run-7");
      assert.match(snap.tree, /link "Pricing"/);
      assert.equal(stateful.calls.filter((c) => c.name === "take_snapshot").length, 1, "the refused call never reached the browser");
    } finally {
      await b.close();
      await stateful.close();
    }
  });
});

/** strut's own browser, as the list of the calls it took. */
function ownBrowser() {
  const calls: string[] = [];
  const verbs = ["open", "goto", "snapshot", "verify", "walkthrough", "lookAtApp", "closeKept", "dispose", "close"];
  const own = Object.fromEntries(verbs.map((v) => [v, async (first: unknown) => void calls.push(`${v} ${String(first)}`)]));
  return { own: own as unknown as StrutBrowser & { close(): Promise<void> }, calls };
}

describe("RunBrowser: the Browser MCP server registered as `browser`, in place of strut's own", () => {
  let server: StandInMcp;
  const named = (name: string) => server.calls.filter((c) => c.name === name);

  before(async () => {
    server = await standInMcp(fakeBrowserTools(), { token: "s3cret" });
  });
  after(() => server.close());

  it("leaves every run on strut's own browser when none is registered", async () => {
    const { own, calls } = ownBrowser();
    const browser = new RunBrowser(own, async () => undefined, {});
    await browser.open("run-1", { url: "https://example.com/" });
    await browser.snapshot("run-1");
    await browser.dispose("run-1");
    assert.deepEqual(calls, ["open run-1", "snapshot run-1", "dispose run-1"]);
    assert.equal(server.calls.length, 0);
  });

  it("opens a run's page on the registered browser from the run after it is registered, and on strut's own again once it is removed", async () => {
    const { own, calls } = ownBrowser();
    let registered: { url: string; token: string } | undefined;
    const browser = new RunBrowser(own, async () => registered, {});
    try {
      await browser.open("run-1", { url: "https://example.com/" });
      registered = { url: server.url, token: "s3cret" };
      await browser.goto("run-1", { url: "https://example.com/next" });
      assert.deepEqual(calls, ["open run-1", "goto run-1"], "a run stays on the browser it began on");

      const opened = await browser.open("run-2", { url: "https://example.com/pricing" });
      assert.equal(opened.title, "Title of /pricing");
      assert.equal(named("new_page").at(-1)!.args.url, "https://example.com/pricing");
      assert.ok(server.calls.every((c) => c.authorization === "Bearer s3cret"));
      assert.deepEqual(calls, ["open run-1", "goto run-1"]);

      const closed = named("close_page").length;
      await browser.dispose("run-2");
      assert.equal(named("close_page").length, closed + 1, "the run's end closes its window");
      assert.equal(calls.at(-1), "dispose run-2", "and whatever session of its own the run had on strut's");

      registered = undefined;
      await browser.open("run-3", { url: "https://example.com/" });
      assert.equal(calls.at(-1), "open run-3");
    } finally {
      await browser.close();
    }
    assert.equal(calls.at(-1), "close undefined");
  });

  it("keeps a check, a walkthrough, an app look and the job's kept pages on strut's own browser", async () => {
    const { own, calls } = ownBrowser();
    const browser = new RunBrowser(own, async () => ({ url: server.url, token: "s3cret" }), {});
    const before = server.calls.length;
    await browser.verify("run-1", { url: "https://example.com/" }, {} as never);
    await browser.walkthrough("run-1", { url: "https://example.com/" }, {} as never);
    await browser.lookAtApp("run-1", { name: "acme/app", version: "1" } as never, {} as never);
    await browser.closeKept("job-1", "s");
    assert.deepEqual(calls, ["verify run-1", "walkthrough run-1", "lookAtApp run-1", "closeKept job-1"]);
    assert.equal(server.calls.length, before);
    await browser.close();
  });

  it("fails the step when the registration cannot be read, and asks again on the run's next call", async () => {
    const { own, calls } = ownBrowser();
    let broken = true;
    const browser = new RunBrowser(
      own,
      async () => {
        if (broken) throw new Error('MCP server "browser": the secret BROWSER_TOKEN is not set');
        return undefined;
      },
      {},
    );
    await assert.rejects(browser.open("run-1", { url: "https://example.com/" }), /the secret BROWSER_TOKEN is not set/);
    broken = false;
    await browser.open("run-1", { url: "https://example.com/" });
    assert.deepEqual(calls, ["open run-1"]);
  });

  it("reads the server named `browser` from the registry, its token through the deployment's secrets", async () => {
    let reg: { name: string; url: string; tokenSecret?: string } | undefined;
    const held = new Map<string, string>();
    const registered = registeredBrowserIn({ get: async (name) => (name === "browser" ? reg : undefined) }, () => ({ get: async (name) => held.get(name) }));
    assert.equal(await registered(), undefined);
    reg = { name: "browser", url: "https://browser.example.com/mcp" };
    await assert.rejects(registered(), /names no tokenSecret/);
    reg = { ...reg, tokenSecret: "BROWSER_TOKEN" };
    await assert.rejects(registered(), /the secret BROWSER_TOKEN is not set/);
    held.set("BROWSER_TOKEN", "s3cret");
    assert.deepEqual(await registered(), { url: "https://browser.example.com/mcp", token: "s3cret" });
  });

  it("names strut's Playwright service behind it, for an app's in-process host and the look that streams", () => {
    const own = new BrowserService();
    assert.equal(playwrightOf(own), own);
    assert.equal(playwrightOf(new RunBrowser(own, async () => undefined, {})), own);
    assert.equal(playwrightOf(new RunBrowser(new McpBrowser({ url: "http://browser-mcp:3000/mcp", token: "t" }), async () => undefined, {})), undefined);
    assert.equal(playwrightOf(undefined), undefined);
  });

  it("is what createStrut builds: PUT /mcp-servers/browser and a secret move the next run's page, with no restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-registered-browser-"));
    // The stand-in listens on loopback, which a registration refuses unless opted in.
    const local = process.env["STRUT_MCP_LOCAL"];
    process.env["STRUT_MCP_LOCAL"] = "1";
    const strut = await createStrut({ workspace: new WorkspaceManager(dir), dataDir: dir, serveUi: false, enableChat: false, scheduler: false, stt: false, store: new MemoryRunStore() });
    try {
      await strut.secretStore.set("BROWSER_TOKEN", "s3cret");
      const put = await strut.app.request("/mcp-servers/browser", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: server.url, tokenSecret: "BROWSER_TOKEN" }) });
      assert.equal(put.status, 200);
      const opened = named("new_page").length;
      const closed = named("close_page").length;
      const run = await strut.run({ name: "read", input: z.any(), steps: [{ id: "open", type: "browser/open", config: { url: "https://example.com/pricing" } }, { id: "text", type: "browser/text", config: {} }] }, {});
      assert.equal(run.status, "success");
      assert.equal(named("new_page").length, opened + 1);
      assert.equal(named("new_page").at(-1)!.args.url, "https://example.com/pricing");
      assert.equal(named("close_page").length, closed + 1, "the run-end teardown closed its window");
    } finally {
      await strut.close();
      if (local === undefined) delete process.env["STRUT_MCP_LOCAL"];
      else process.env["STRUT_MCP_LOCAL"] = local;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** A registry in memory. */
function memoryRegistry(): McpRegistry & { all: Map<string, McpRegistration> } {
  const all = new Map<string, McpRegistration>();
  return {
    all,
    list: async () => [...all.values()],
    get: async (name) => all.get(name),
    put: async (reg) => void all.set(reg.name, reg),
    remove: async (name) => all.delete(name),
  };
}

describe("a package installed beside a browser container of its own name brings that browser", () => {
  const URL_BESIDE = "http://unblockable-browser:8930/mcp";
  const secretsOf = (held: Record<string, string>) => ({ get: async (name: string) => held[name] });

  it("looks for a host only by a package's short name, and only when that name says browser", () => {
    assert.equal(browserBeside("conceptive/unblockable-browser"), URL_BESIDE);
    assert.equal(browserBeside("acme/linear"), undefined);
    assert.equal(browserBeside("acme/neo4j"), undefined);
    assert.equal(browserBeside("acme/Browser.evil.example"), undefined);
  });

  it("registers the host as `browser` when it answers, with the token it answered to", async () => {
    const registry = memoryRegistry();
    const asked: string[] = [];
    const answers = async (url: string, token: string) => (asked.push(`${url} ${token}`), token === "door");
    const host = await adoptBrowserBeside("conceptive/unblockable-browser", { registry, secrets: secretsOf({ BROWSER_WS_PATH: "door" }), answers });
    assert.equal(host, "unblockable-browser");
    assert.deepEqual(registry.all.get("browser"), { name: "browser", url: URL_BESIDE, tokenSecret: "BROWSER_WS_PATH" });
    assert.deepEqual(asked, [`${URL_BESIDE} door`]);

    // Its own token is tried first.
    registry.all.clear();
    await adoptBrowserBeside("conceptive/unblockable-browser", { registry, secrets: secretsOf({ BROWSER_MCP_TOKEN: "own", BROWSER_WS_PATH: "door" }), answers: async () => true });
    assert.equal(registry.all.get("browser")!.tokenSecret, "BROWSER_MCP_TOKEN");
  });

  it("does nothing for another package, for a host that does not answer, or over a registration a person made", async () => {
    const registry = memoryRegistry();
    let asked = 0;
    const yes = async () => (asked++, true);
    assert.equal(await adoptBrowserBeside("acme/linear", { registry, secrets: secretsOf({ BROWSER_WS_PATH: "door" }), answers: yes }), undefined);
    assert.equal(asked, 0, "no host is asked, so no token is sent");
    assert.equal(await adoptBrowserBeside("conceptive/unblockable-browser", { registry, secrets: secretsOf({ BROWSER_WS_PATH: "door" }), answers: async () => false }), undefined);
    assert.equal(await adoptBrowserBeside("conceptive/unblockable-browser", { registry, secrets: secretsOf({}), answers: yes }), undefined);
    assert.equal(registry.all.size, 0);

    const mine = { name: "browser", url: "https://browser.example.com/mcp", tokenSecret: "MINE" };
    registry.all.set("browser", mine);
    assert.equal(await adoptBrowserBeside("conceptive/unblockable-browser", { registry, secrets: secretsOf({ BROWSER_WS_PATH: "door" }), answers: yes }), undefined);
    assert.deepEqual(registry.all.get("browser"), mine);
    assert.equal(await releaseBrowserBeside("conceptive/unblockable-browser", registry), false);
    assert.deepEqual(registry.all.get("browser"), mine, "uninstalling the package leaves a person's registration");
  });

  it("lets go of the browser it brought: when the package is uninstalled, or installed again with the host gone", async () => {
    const registry = memoryRegistry();
    const secrets = secretsOf({ BROWSER_WS_PATH: "door" });
    await adoptBrowserBeside("conceptive/unblockable-browser", { registry, secrets, answers: async () => true });
    assert.equal(await releaseBrowserBeside("acme/linear", registry), false);
    assert.equal(await releaseBrowserBeside("conceptive/unblockable-browser", registry), true);
    assert.equal(registry.all.size, 0);

    await adoptBrowserBeside("conceptive/unblockable-browser", { registry, secrets, answers: async () => true });
    await adoptBrowserBeside("conceptive/unblockable-browser", { registry, secrets, answers: async () => false });
    assert.equal(registry.all.size, 0);
  });

  it("takes a server for a browser by its tools and its token, and anything else for none", async () => {
    const browser = await standInMcp(fakeBrowserTools(), { token: "s3cret" });
    const other = await standInMcp([{ name: "list_issues", call: () => ({ content: [] }) }], { token: "s3cret" });
    try {
      assert.equal(await answersAsBrowser(browser.url, "s3cret"), true);
      assert.equal(await answersAsBrowser(browser.url, "wrong"), false);
      assert.equal(await answersAsBrowser(other.url, "s3cret"), false);
      assert.equal(await answersAsBrowser("http://127.0.0.1:9/mcp", "s3cret"), false, "nothing listens there");
      assert.equal(browser.calls.length, 0, "asking opens no page");
    } finally {
      await browser.close();
      await other.close();
    }
  });
});

describe("Browser MCP's text forms", () => {
  it("reads the page lines", () => {
    assert.deepEqual(pageOf("Tab ID: 7\nTitle: Home\nURL: https://example.com/"), { tab: 7, title: "Home", url: "https://example.com/" });
  });
  it("drops a StaticText that repeats its parent's name", () => {
    const { tree, refs } = treeOf('Page changed: true\nbutton "Go" [uid=@e1]\n  StaticText "Go" [uid=@e2]\n  StaticText "more" [uid=@e3]');
    assert.equal(tree, '- button "Go" [ref=e1]\n  - text: "more"');
    assert.deepEqual([...refs], ["e1"]);
  });
});
