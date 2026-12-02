import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compileStyles, readBaseStylesheet, scanCandidates } from "./node.js";

describe("the base stylesheet", () => {
  it("compiles, maps the host's variables onto shadcn's tokens with fallbacks, and styles both dark conventions", async () => {
    const css = await compileStyles({
      candidates: ["bg-background", "text-foreground", "rounded-lg", "font-sans", "dark:bg-card", "shadow-md", "text-sm", "border-border", "text-destructive"],
      kitCandidates: [],
    });
    assert.match(css, /--background:\s*var\(--color-background-primary,\s*oklch\(1 0 0\)\)/);
    assert.match(css, /--destructive:\s*var\(--color-text-danger,/);
    assert.match(css, /--radius:\s*var\(--border-radius-md,\s*0\.625rem\)/);
    assert.match(css, /\.text-sm\s*\{[^}]*font-size:\s*var\(--font-text-sm-size,\s*0?\.875rem\)/);
    assert.match(css, /\.bg-background\s*\{[^}]*background-color:\s*var\(--background\)/);
    assert.match(css, /\.dark\\:bg-card/);
    assert.match(css, /\[data-theme="dark"\]/);
    assert.match(css, /\.font-sans\s*\{[^}]*font-family:\s*var\(--font-sans\)/);
    assert.match(css, /\.shadow-md\s*\{/);
    // The host's own names stay untouched, so an inline `--font-sans` or `--shadow-md` on <html> wins.
    assert.doesNotMatch(readBaseStylesheet(), /--font-sans:\s*var\(--font-sans/);
  });

  it("follows a brand's card, its words in the accent where they read, and its radius at every size", async () => {
    const css = await compileStyles({ candidates: ["bg-card", "text-brand", "text-success", "rounded-sm", "rounded-md", "rounded-xl", "rounded-2xl", "rounded-3xl"], kitCandidates: [] });
    assert.match(css, /--card:\s*var\(--color-background-tertiary,\s*var\(--color-background-primary,/);
    assert.match(css, /--brand:\s*var\(--foreground\)/);
    assert.match(css, /\[data-brand-text\]\s*\{\s*--brand:\s*var\(--primary\)/);
    assert.match(css, /\.text-brand\s*\{[^}]*color:\s*var\(--brand\)/);
    assert.match(css, /\.text-success\s*\{[^}]*color:\s*var\(--success\)/);
    assert.match(css, /\.rounded-sm\s*\{[^}]*border-radius:\s*calc\(var\(--radius\)\s*\*\s*0?\.6\)/);
    assert.match(css, /\.rounded-md\s*\{[^}]*border-radius:\s*calc\(var\(--radius\)\s*\*\s*0?\.8\)/);
    assert.match(css, /\.rounded-xl\s*\{[^}]*border-radius:\s*calc\(var\(--radius\)\s*\*\s*1\.4\)/);
    assert.match(css, /\.rounded-2xl\s*\{[^}]*border-radius:\s*calc\(var\(--radius\)\s*\*\s*1\.6\)/);
    assert.match(css, /\.rounded-3xl\s*\{[^}]*border-radius:\s*calc\(var\(--radius\)\s*\*\s*2\.4\)/);
  });

  it("scanCandidates keeps the classes and drops the code", async () => {
    const got = await scanCandidates(['<div className={cn("inline-flex bg-primary/90 data-[state=open]:bg-accent", props.x)} />', "const useState = 1"]);
    assert.deepEqual(got, ["bg-primary/90", "data-[state=open]:bg-accent", "inline-flex"]);
  });
});
