import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { McpRegistration, McpRegistry } from "../mcp-registry.js";
import { BROWSER_MCP_TOOLS } from "../browser/mcp.js";
import { standInMcp } from "../test-util/mcp-server.js";
import type { DeclaredImage } from "./format.js";
import { answersAsMcp, probeImage, watchImages, type ImageProbe } from "./images.js";

const DIGEST = `sha256:${"a".repeat(64)}`;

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

const browserImage = (port = 8930): DeclaredImage => ({
  name: "unblockable-browser",
  image: `ghcr.io/acme/unblockable-browser:1.0.0@${DIGEST}`,
  chromium: true,
  settings: ["BROWSER_MCP_TOKEN"],
  mcp: { port, path: "/mcp", token: "BROWSER_MCP_TOKEN", as: "browser" },
});
const searchImage: DeclaredImage = {
  name: "search-tools",
  image: `ghcr.io/acme/search-tools:2@${DIGEST}`,
  settings: ["SEARCH_TOKEN"],
  mcp: { port: 9000, path: "/", token: "SEARCH_TOKEN" },
};
const plainImage: DeclaredImage = { name: "vector-db", image: `ghcr.io/acme/vector-db:3@${DIGEST}` };

/** A watch whose hosts answer when `up` has their name, with the token `secret`. */
function setUp(held: Record<string, string> = { BROWSER_MCP_TOKEN: "s3cret", SEARCH_TOKEN: "t0ken" }) {
  const registry = memoryRegistry();
  const up = new Set<string>();
  const asked: string[] = [];
  const probe: ImageProbe = async (img, token) => (asked.push(`${img.name} ${token ?? "-"}`), up.has(img.name) && (!img.mcp || !!token));
  const watch = watchImages({ registry, secrets: () => ({ get: async (n: string) => held[n] }) as never, probe, everyMs: 3_600_000, keepMs: 0 });
  return { registry, up, asked, watch };
}

describe("a package's own images", () => {
  it("registers an image's MCP server once it answers, under its `as` or its name, with its token by name", async () => {
    const { registry, up, asked, watch } = setUp();
    try {
      up.add("unblockable-browser");
      assert.deepEqual(await watch.adopt("acme/browser", [browserImage(), searchImage, plainImage]), ["browser"]);
      assert.deepEqual(registry.all.get("browser"), { name: "browser", url: "http://unblockable-browser:8930/mcp", tokenSecret: "BROWSER_MCP_TOKEN" });
      assert.equal(registry.all.size, 1, "search-tools does not answer yet; vector-db has no MCP server");
      assert.ok(asked.includes("unblockable-browser s3cret"), "asked with the token's value");

      // A sweep asks again for what is not registered, and registers it once it answers.
      assert.deepEqual(await watch.sweep(), []);
      up.add("search-tools");
      assert.deepEqual(await watch.sweep(), ["search-tools"]);
      assert.deepEqual(registry.all.get("search-tools"), { name: "search-tools", url: "http://search-tools:9000/", tokenSecret: "SEARCH_TOKEN" });
      asked.length = 0;
      assert.deepEqual(await watch.sweep(), []);
      assert.deepEqual(asked, [], "nothing is left to ask for");
    } finally {
      watch.close();
    }
  });

  it("never registers one whose token has no value", async () => {
    const { registry, up, watch } = setUp({});
    try {
      up.add("unblockable-browser");
      assert.deepEqual(await watch.adopt("acme/browser", [browserImage()]), []);
      assert.equal(registry.all.size, 0);
    } finally {
      watch.close();
    }
  });

  it("leaves a registration a person made under that name for another server", async () => {
    const { registry, up, watch } = setUp();
    try {
      const mine = { name: "browser", url: "https://browser.example.com/mcp", tokenSecret: "MINE" };
      registry.all.set("browser", mine);
      up.add("unblockable-browser");
      assert.deepEqual(await watch.adopt("acme/browser", [browserImage()]), []);
      assert.deepEqual(registry.all.get("browser"), mine);
      await watch.release("acme/browser");
      assert.deepEqual(registry.all.get("browser"), mine, "uninstalling the package leaves it too");
    } finally {
      watch.close();
    }
  });

  it("keeps a registered server that stops answering, and replaces its own when an update moves it", async () => {
    const { registry, up, watch } = setUp();
    try {
      up.add("unblockable-browser");
      await watch.adopt("acme/browser", [browserImage()]);
      up.clear();
      await watch.adopt("acme/browser", [browserImage()]);
      assert.equal(registry.all.get("browser")?.url, "http://unblockable-browser:8930/mcp", "no quiet fallback to strut's own browser");

      up.add("unblockable-browser");
      assert.deepEqual(await watch.adopt("acme/browser", [browserImage(8931)]), ["browser"]);
      assert.equal(registry.all.get("browser")?.url, "http://unblockable-browser:8931/mcp");
    } finally {
      watch.close();
    }
  });

  it("lets go of what its images registered when the package goes, unless another package declares the same server", async () => {
    const { registry, up, watch } = setUp();
    try {
      up.add("unblockable-browser");
      await watch.adopt("acme/browser", [browserImage()]);
      await watch.adopt("acme/other", [browserImage()]);
      await watch.release("acme/browser");
      assert.ok(registry.all.has("browser"), "acme/other still declares it");
      await watch.release("acme/other");
      assert.equal(registry.all.size, 0);
      await watch.release("acme/never-installed");
    } finally {
      watch.close();
    }
  });

  it("lets go of an image's server when a release no longer declares it", async () => {
    const { registry, up, watch } = setUp();
    try {
      up.add("unblockable-browser").add("search-tools");
      await watch.adopt("acme/browser", [browserImage(), searchImage]);
      assert.equal(registry.all.size, 2);
      assert.deepEqual(await watch.adopt("acme/browser", [browserImage()]), []);
      assert.deepEqual([...registry.all.keys()], ["browser"]);
    } finally {
      watch.close();
    }
  });

  it("says which images do not answer, by name, sorted", async () => {
    const { up, watch } = setUp();
    up.add("vector-db");
    assert.deepEqual(await watch.missing([searchImage, plainImage, browserImage()]), ["search-tools", "unblockable-browser"]);
    assert.deepEqual(await watch.missing([]), []);
  });
});

describe("asking an image whether it answers", () => {
  it("takes a server for the browser by its tools and its token, and any server for another name", async () => {
    const tools = BROWSER_MCP_TOOLS.map((name) => ({ name, call: () => ({ content: [] }) }));
    const browser = await standInMcp(tools, { token: "s3cret" });
    const other = await standInMcp([{ name: "list_issues", call: () => ({ content: [] }) }], { token: "s3cret" });
    try {
      const at = (url: string, as?: string): DeclaredImage => {
        const u = new URL(url);
        return { name: u.hostname, image: `x@${DIGEST}`, settings: ["T"], mcp: { port: Number(u.port), path: u.pathname, token: "T", ...(as ? { as } : {}) } };
      };
      assert.equal(await probeImage(at(browser.url, "browser"), "s3cret"), true);
      assert.equal(await probeImage(at(browser.url, "browser"), "wrong"), false);
      assert.equal(await probeImage(at(browser.url, "browser"), undefined), false, "no token, no call");
      assert.equal(await probeImage(at(other.url, "browser"), "s3cret"), false, "not a Browser MCP server");
      assert.equal(await probeImage(at(other.url, "linear"), "s3cret"), true);
      assert.equal(await answersAsMcp("http://127.0.0.1:9/mcp", "s3cret"), false, "nothing listens there");
      assert.equal(browser.calls.length, 0, "asking opens no page");
    } finally {
      await browser.close();
      await other.close();
    }
  });
});
