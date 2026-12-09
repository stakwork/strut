import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStrut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { BRAND_FILE, brandProblem, brandStyles, brandStylesFor, contrast, normalizeBrand, readBrand, textOn, textOnColor, writeBrand } from "./brand.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("the brand record", () => {
  it("accepts a hex color, a length and a font list, and refuses anything else", () => {
    assert.equal(brandProblem({}), undefined);
    assert.equal(brandProblem({ color: "#0F766E", colorDark: "#2dd4bf", radius: "0.5rem", font: `"Avenir Next", system-ui, sans-serif` }), undefined);
    assert.equal(brandProblem({ color: "#abc", radius: "6px" }), undefined);
    assert.equal(brandProblem({ color: "", font: null }), undefined);
    assert.match(brandProblem({ logo: "x" })!, /unknown field "logo"/);
    assert.match(brandProblem({ color: "teal" })!, /color is a hex color/);
    assert.match(brandProblem({ color: "oklch(0.6 0.1 180)" })!, /color is a hex color/);
    assert.match(brandProblem({ radius: "1rem; color: red" })!, /radius is a length/);
    assert.match(brandProblem({ radius: "50%" })!, /radius is a length/);
    assert.match(brandProblem({ font: "Inter; }" })!, /font is a font-family list/);
    assert.match(brandProblem({ font: "url(x)" })!, /font is a font-family list/);
    assert.match(brandProblem({ color: 7 })!, /color is a string/);
    assert.match(brandProblem([])!, /the brand is/);
    assert.match(brandProblem(null)!, /the brand is/);
  });

  it("takes a name: plain text, 1 to 60 characters; it is not a style", () => {
    assert.equal(brandProblem({ name: "Acme Labels & Co" }), undefined);
    assert.equal(brandProblem({ name: "Tareas de Ñandú" }), undefined);
    assert.equal(brandProblem({ name: null }), undefined, "null clears it");
    assert.match(brandProblem({ name: "x".repeat(61) })!, /name is plain text, 1 to 60 characters/);
    assert.match(brandProblem({ name: "two\nlines" })!, /name is plain text/);
    assert.match(brandProblem({ name: 7 })!, /name is a string/);
    assert.deepEqual(normalizeBrand({ name: "  Acme  ", color: "#ABC" }), { name: "Acme", color: "#aabbcc" });
    assert.equal(brandStyles({ name: "Acme" }), null, "a name alone sets no look");
  });

  it("keeps a color as lowercase #rrggbb and drops empty fields", () => {
    assert.deepEqual(normalizeBrand({ color: "#ABC", colorDark: "", radius: " 4px ", font: null }), { color: "#aabbcc", radius: "4px" });
  });

  it("sets nothing for an empty brand", () => {
    assert.equal(brandStyles({}), null);
  });

  it("maps the color, its text, the ring, the radius and the font onto standard names, per theme", () => {
    const s = brandStyles({ color: "#0f766e", colorDark: "#5eead4", radius: "4px", font: "Georgia, serif" })!;
    assert.deepEqual(s.light.variables, {
      "--color-background-inverse": "#0f766e",
      "--color-text-inverse": "#ffffff",
      "--color-ring-primary": "#0f766e",
      "--border-radius-md": "4px",
      "--font-sans": "Georgia, serif",
    });
    assert.equal(s.dark.variables["--color-background-inverse"], "#5eead4");
    assert.equal(s.dark.variables["--color-text-inverse"], "#0a0a0a");
    // One color serves both themes when only one is set.
    assert.equal(brandStyles({ colorDark: "#5eead4" })!.light.variables["--color-background-inverse"], "#5eead4");
    // A radius alone leaves the colors to the kit.
    assert.deepEqual(brandStyles({ radius: "0" })!.dark.variables, { "--border-radius-md": "0" });
  });

  it("carries the face of a font strut ships, and none for a font the viewer's machine must have", () => {
    const s = brandStyles({ font: `"Instrument Sans", ui-sans-serif, system-ui, sans-serif` })!;
    assert.equal(s.light.variables["--font-sans"], `"Instrument Sans", ui-sans-serif, system-ui, sans-serif`);
    assert.match(s.fonts!, /^@font-face\{font-family:"Instrument Sans";/);
    assert.match(s.fonts!, /font-weight:400 700;src:url\(data:font\/woff2;base64,d09GMg/, "the file itself, a woff2");
    // Named any way the list writes it, and once.
    const twice = brandStyles({ font: "inter, 'Inter', Figtree, sans-serif" })!.fonts!;
    assert.equal(twice.match(/@font-face/g)!.length, 2);
    assert.match(twice, /font-family:"Inter";/);
    assert.match(twice, /font-family:"Figtree";/);
    assert.equal(brandStyles({ font: `"Avenir Next", system-ui, sans-serif` })!.fonts, undefined);
    assert.equal(brandStyles({ color: "#0f766e" })!.fonts, undefined);
  });

  it("checks, keeps and sends a palette per theme", () => {
    const palette = {
      light: { background: "#F6F4EE", muted: "#ece8de", text: "#1b1a17", textMuted: "#5f5b52", border: "#e4e0d6", success: "#2f6b4f", warning: "#8a5a12", danger: "#9b3b2a" },
      dark: { background: "#161513", text: "", border: null },
    };
    assert.equal(brandProblem({ palette }), undefined);
    assert.equal(brandProblem({ palette: null }), undefined);
    assert.match(brandProblem({ palette: [] })!, /palette is \{ light\?, dark\? \}/);
    assert.match(brandProblem({ palette: { sepia: {} } })!, /unknown palette theme "sepia"/);
    assert.match(brandProblem({ palette: { light: { accent: "#000000" } } })!, /unknown palette color "accent"/);
    assert.match(brandProblem({ palette: { dark: { text: "white" } } })!, /palette\.dark\.text is a hex color/);
    assert.match(brandProblem({ palette: { dark: { text: "#fff; x" } } })!, /palette\.dark\.text is a hex color/);

    const brand = normalizeBrand({ palette });
    assert.deepEqual(brand.palette!.dark, { background: "#161513" });
    assert.equal(brand.palette!.light!.background, "#f6f4ee");
    assert.deepEqual(normalizeBrand({ palette: { light: { text: "" } } }), {});

    const s = brandStyles(brand)!;
    assert.deepEqual(s.light.variables, {
      "--color-background-primary": "#f6f4ee",
      "--color-background-secondary": "#ece8de",
      "--color-background-tertiary": "#ece8de",
      "--color-text-primary": "#1b1a17",
      "--color-text-secondary": "#5f5b52",
      "--color-border-primary": "#e4e0d6",
      "--color-text-success": "#2f6b4f",
      "--color-text-warning": "#8a5a12",
      "--color-text-danger": "#9b3b2a",
    });
    assert.deepEqual(s.dark.variables, { "--color-background-primary": "#161513" });
  });

  it("sends a card of its own as the tertiary background", () => {
    const vars = brandStyles({ palette: { dark: { background: "#0d3b29", muted: "#21503c", card: "#1a4a35" } } })!.dark.variables;
    assert.equal(vars["--color-background-secondary"], "#21503c");
    assert.equal(vars["--color-background-tertiary"], "#1a4a35");
    assert.equal(brandStyles({ palette: { dark: { card: "#1a4a35" } } })!.dark.variables["--color-background-tertiary"], "#1a4a35");
  });

  it("holds every page to one scheme when it is set, and refuses any other", () => {
    assert.equal(brandProblem({ scheme: "dark" }), undefined);
    assert.equal(brandProblem({ scheme: null }), undefined);
    assert.match(brandProblem({ scheme: "sepia" })!, /scheme is "light" or "dark"/);
    assert.match(brandProblem({ scheme: 1 })!, /scheme is a string/);
    assert.deepEqual(normalizeBrand({ scheme: "dark", color: "" }), { scheme: "dark" });
    assert.equal(brandStyles({ scheme: "dark" })!.scheme, "dark", "a scheme alone is a look");
    assert.equal(brandStyles({ color: "#0f766e" })!.scheme, undefined);
  });

  it("validates, normalizes and applies per-app unbranded opt-outs", () => {
    assert.equal(brandProblem({ unbranded: [] }), undefined);
    assert.equal(brandProblem({ unbranded: ["strut/jamie", "book-scanner"] }), undefined);
    assert.equal(brandProblem({ unbranded: null }), undefined);
    assert.match(brandProblem({ unbranded: "strut/jamie" })!, /unbranded is an array/);
    assert.match(brandProblem({ unbranded: [""] })!, /non-empty app names/);
    assert.match(brandProblem({ unbranded: [42] })!, /non-empty app names/);
    assert.match(brandProblem({ unbranded: ["book-scanner@v2"] })!, /"@" is reserved/);
    assert.match(brandProblem({ unbranded: ["../evil"] })!, /Invalid app name/);

    assert.deepEqual(normalizeBrand({ unbranded: [" strut/jamie ", "book-scanner", "strut/jamie"] }), {
      unbranded: ["book-scanner", "strut/jamie"],
    });
    assert.deepEqual(normalizeBrand({ unbranded: [] }), {});
    assert.equal(brandStyles({ unbranded: ["strut/jamie"] }), null, "unbranded alone sets no look");

    const brand = { color: "#0f766e", scheme: "dark" as const, unbranded: ["book-scanner", "strut/jamie"] };
    assert.equal(brandStylesFor(brand, "book-scanner"), null);
    assert.equal(brandStylesFor(brand, "book-scanner@v3"), null);
    assert.equal(brandStylesFor(brand, "strut/jamie@preview-0123456789ab"), null);
    assert.equal(brandStylesFor(brand, "other-app")?.scheme, "dark");
    assert.equal(brandStylesFor(brand, undefined)?.scheme, "dark");
  });

  it("writes on the brand's color in the page's own background when it reads there", () => {
    // Open Work: dark green on lime.
    const s = brandStyles({ color: "#d0ff4f", scheme: "dark", palette: { dark: { background: "#0d3b29" } } })!;
    assert.equal(s.dark.variables["--color-text-inverse"], "#0d3b29");
    // A light theme with no palette: black or white, as before.
    assert.equal(s.light.variables["--color-text-inverse"], "#0a0a0a");
    // A background too close to the color to read on it: black or white.
    assert.equal(textOnColor("#0f766e", "#115e59"), "#ffffff");
    assert.equal(textOnColor("#d0ff4f", "#0d3b29"), "#0d3b29");
    assert.ok(contrast("#000000", "#ffffff") > 20);
    assert.equal(contrast("#123456", "#123456"), 1);
  });

  it("picks the text color that reads better", () => {
    assert.equal(textOn("#000000"), "#ffffff");
    assert.equal(textOn("#1e3a8a"), "#ffffff");
    assert.equal(textOn("#ffffff"), "#0a0a0a");
    assert.equal(textOn("#facc15"), "#0a0a0a");
    assert.equal(textOn("#fff"), "#0a0a0a");
  });

  it("every variable it sends is one the MCP Apps client accepts and the kit's stylesheet reads", async () => {
    const full = { background: "#ffffff", muted: "#eeeeee", card: "#f6f6f6", text: "#111111", textMuted: "#666666", border: "#dddddd", success: "#2f6b4f", warning: "#8a5a12", danger: "#9b3b2a" };
    const vars = brandStyles({ color: "#0f766e", radius: "4px", font: "Georgia", palette: { light: full } })!.light.variables;
    // The client checks the host's variables against the spec's list, and
    // refuses the whole context over one name it does not know.
    const req = createRequire(join(ROOT, "kit", "package.json"));
    const { McpUiHostContextSchema } = (await import(req.resolve("@modelcontextprotocol/ext-apps"))) as {
      McpUiHostContextSchema: { safeParse(v: unknown): { success: boolean } };
    };
    assert.equal(McpUiHostContextSchema.safeParse({ theme: "light", styles: { variables: vars } }).success, true);
    assert.equal(McpUiHostContextSchema.safeParse({ theme: "light", styles: { variables: { "--primary": "#0f766e" } } }).success, false);
    // `--font-sans` is Tailwind's own name; the rest the stylesheet maps.
    const css = await readFile(join(ROOT, "kit", "src", "styles", "base.css"), "utf8");
    for (const name of Object.keys(vars).filter((n) => n !== "--font-sans")) {
      assert.ok(css.includes(`var(${name},`), `base.css reads ${name}`);
    }
  });
});

describe("the brand file", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-brand-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads back what was written, and an empty brand removes the file", async () => {
    assert.deepEqual(await readBrand(dir), {});
    await writeBrand(dir, { color: "#0f766e" });
    assert.deepEqual(await readBrand(dir), { color: "#0f766e" });
    await writeBrand(dir, {});
    await assert.rejects(stat(join(dir, BRAND_FILE)), /ENOENT/);
    assert.deepEqual(await readBrand(dir), {});
  });

  it("keeps a brand that is only a name", async () => {
    await writeBrand(dir, { name: "Acme" });
    assert.deepEqual(await readBrand(dir), { name: "Acme" });
  });

  it("keeps a brand that only lists unbranded apps, and removes it when empty", async () => {
    await writeBrand(dir, { unbranded: ["strut/jamie"] });
    assert.deepEqual(await readBrand(dir), { unbranded: ["strut/jamie"] });
    await writeBrand(dir, { unbranded: [] });
    await assert.rejects(stat(join(dir, BRAND_FILE)), /ENOENT/);
  });
});

describe("the /brand routes", () => {
  const KEY = "brand-key";
  const PEER = "brand-peer";
  const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
  let dir: string;
  let saved: Record<string, string | undefined>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-brand-routes-"));
    saved = { STRUT_API_KEY: process.env["STRUT_API_KEY"], STRUT_PEER_KEY: process.env["STRUT_PEER_KEY"] };
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });

  const boot = () => createStrut({ workspace: new WorkspaceManager(join(dir, "ws")), store: new MemoryRunStore(), serveUi: false, scheduler: false, enableChat: false });

  it("a person sets the brand; every credential reads it; nothing else writes it", async () => {
    const strut = await boot();
    const get = async (headers: Record<string, string> = auth) => strut.app.request("/brand", { headers });
    assert.deepEqual(await (await get()).json(), { brand: {}, styles: null });

    const put = await strut.app.request("/brand", { method: "PUT", headers: auth, body: JSON.stringify({ color: "#0F766E", radius: "4px" }) });
    assert.equal(put.status, 200);
    const set = (await put.json()) as { brand: unknown; styles: { light: { variables: Record<string, string> } } };
    assert.deepEqual(set.brand, { color: "#0f766e", radius: "4px" });
    assert.equal(set.styles.light.variables["--color-background-inverse"], "#0f766e");
    assert.deepEqual(JSON.parse(await readFile(join(dir, "ws", BRAND_FILE), "utf8")), { color: "#0f766e", radius: "4px" });

    // Another strut reads it; only the key writes it.
    const peerRead = await get({ authorization: `Bearer ${PEER}` });
    assert.equal(peerRead.status, 200);
    assert.deepEqual(((await peerRead.json()) as { brand: unknown }).brand, { color: "#0f766e", radius: "4px" });
    assert.equal((await strut.app.request("/brand", { method: "PUT", headers: { authorization: `Bearer ${PEER}` }, body: "{}" })).status, 403);
    assert.equal((await get({})).status, 401);
    assert.equal((await strut.app.request("/brand", { method: "PUT", body: "{}" })).status, 401);

    // A bad field is refused and changes nothing; a PUT replaces the whole brand.
    const bad = await strut.app.request("/brand", { method: "PUT", headers: auth, body: JSON.stringify({ color: "teal" }) });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /hex color/);
    await strut.app.request("/brand", { method: "PUT", headers: auth, body: JSON.stringify({ font: "Georgia, serif" }) });
    assert.deepEqual(((await (await get()).json()) as { brand: unknown }).brand, { font: "Georgia, serif" });
    await strut.app.request("/brand", { method: "PUT", headers: auth, body: "{}" });
    assert.deepEqual(await (await get()).json(), { brand: {}, styles: null });
    await strut.close();
  });

  it("the look on GET /public/brand, which answers a visitor's page without a key; never the name or unbranded list", async () => {
    const strut = await boot();
    const pub = async (q = "") => (await strut.app.request(`/public/brand${q}`)).json();
    assert.deepEqual(await pub(), { styles: null });
    const put = await strut.app.request("/brand", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ name: "Acme", color: "#0f766e", font: "Georgia, serif", scheme: "dark", unbranded: ["secret-app", "book-scanner", "secret-app"] }),
    });
    assert.equal(put.status, 200);
    const saved = (await put.json()) as { brand: { unbranded?: string[] }; styles: unknown };
    assert.deepEqual(saved.brand.unbranded, ["book-scanner", "secret-app"]);

    // Authenticated /brand supports ?app= too.
    const authOptOut = (await (await strut.app.request("/brand?app=book-scanner@v2", { headers: auth })).json()) as { brand: { unbranded?: string[] }; styles: unknown };
    assert.deepEqual(authOptOut.brand.unbranded, ["book-scanner", "secret-app"]);
    assert.equal(authOptOut.styles, null);
    const authBranded = (await (await strut.app.request("/brand?app=other-app", { headers: auth })).json()) as { styles: { scheme?: string } | null };
    assert.equal(authBranded.styles?.scheme, "dark");

    // Public /public/brand?app= returns null for opted-out apps and never leaks unbranded or name.
    const body = (await pub()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body), ["styles"]);
    const styles = body.styles as { dark: { variables: Record<string, string> }; scheme?: string };
    assert.equal(styles.dark.variables["--color-background-inverse"], "#0f766e");
    assert.equal(styles.dark.variables["--font-sans"], "Georgia, serif");
    assert.equal(styles.scheme, "dark");
    assert.ok(!JSON.stringify(body).includes("Acme"));
    assert.ok(!JSON.stringify(body).includes("secret-app"));

    assert.deepEqual(await pub("?app=book-scanner"), { styles: null });
    assert.deepEqual(await pub("?app=book-scanner@v5"), { styles: null });
    assert.deepEqual(await pub("?app=secret-app@preview-0123456789ab"), { styles: null });
    const other = (await pub("?app=other-app")) as { styles: { scheme?: string } | null };
    assert.equal(other.styles?.scheme, "dark");
    await strut.close();
  });

  it("the name: on the invite page, which answers without a key, escaped; none, \"You're invited\"", async () => {
    const strut = await boot();
    const join = async () => (await strut.app.request("/public/join")).text();
    assert.match(await join(), /<h1>You're invited<\/h1>/);
    const put = await strut.app.request("/brand", { method: "PUT", headers: auth, body: JSON.stringify({ name: "Acme & <Co>" }) });
    assert.equal(put.status, 200);
    assert.deepEqual(((await put.json()) as { brand: unknown; styles: unknown }), { brand: { name: "Acme & <Co>" }, styles: null });
    const page = await join();
    assert.match(page, /<title>Acme &amp; &lt;Co&gt; invites you<\/title>/);
    assert.match(page, /<h1>Acme &amp; &lt;Co&gt; invites you<\/h1>/);
    assert.ok(!page.includes("<Co>"), "never raw");
    await strut.close();
  });
});
