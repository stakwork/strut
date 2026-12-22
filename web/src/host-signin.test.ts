import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { hostSignIn, hostSignInUrl } from "./host-signin.js";

const g = globalThis as Record<string, unknown>;
const saved = { window: g.window, document: g.document, location: g.location };

/** A page at strut.box.test whose sign-in meta says `content`. */
function page(content: string | null, framed = false): void {
  const window: Record<string, unknown> = {};
  window.top = framed ? {} : window;
  g.window = window;
  g.location = { href: "https://strut.box.test/?wf=a&run=1#x" };
  g.document = { querySelector: (sel: string) => (sel === 'meta[name="strut-sign-in"]' && content !== null ? { getAttribute: () => content } : null) };
}

describe("signing in through the host", () => {
  afterEach(() => Object.assign(g, saved));

  it("goes to the host with the page's own address as `next`, keeping the host's query", () => {
    const to = new URL(hostSignInUrl("https://box.test/strut?a=1", "https://strut.box.test/?wf=a&run=1#x"));
    assert.equal(to.origin + to.pathname, "https://box.test/strut");
    assert.equal(to.searchParams.get("a"), "1");
    assert.equal(to.searchParams.get("next"), "/?wf=a&run=1#x");
  });

  it("only when the page names a host, and never in a frame", () => {
    page("https://box.test/strut");
    assert.equal(hostSignIn(), hostSignInUrl("https://box.test/strut", "https://strut.box.test/?wf=a&run=1#x"));
    page(null);
    assert.equal(hostSignIn(), null);
    page("https://box.test/strut", true);
    assert.equal(hostSignIn(), null);
  });
});
