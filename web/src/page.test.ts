import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orderApps, pickPage } from "./page";

describe("pickPage", () => {
  it("a visitor's session is none of this page's: the shell, never a member's list, and no ?shell=1 on a served box", () => {
    const visitor = { actor: "p256:02ab", role: "visitor" as const };
    assert.deepEqual(pickPage("", visitor), { kind: "shell" });
    assert.deepEqual(pickPage("?shell=1", visitor, { app: "acme/moon/game", key: false }), { kind: "app", app: "acme/moon/game", input: null, visitor: true });
  });

  const admin = { role: "admin" as const };
  const member = { role: "member" as const };

  it("the store front for whoever asks", () => {
    for (const s of [null, {}, admin, member]) assert.deepEqual(pickPage("?store=1", s), { kind: "store" });
  });

  it("?solo=1 shows an app or a file alone, for anyone", () => {
    for (const s of [null, {}, admin, member]) {
      assert.deepEqual(pickPage("?app=strut%2Fjamie&solo=1&input=session%3Dada-1%2Fs1&theme=light", s), {
        kind: "app",
        app: "strut/jamie",
        input: "session=ada-1/s1",
        visitor: false,
        theme: "light",
      });
      assert.deepEqual(pickPage("?artifact=%2Fjobs%2Fj1%2Ffiles%2Fplan.md&solo=1", s), { kind: "artifact", artifact: "/jobs/j1/files/plan.md" });
      assert.deepEqual(pickPage("?artifact=%2Fjobs%2Fj1%2Ffiles%2Fplan.md&title=My+Plan&solo=1", s), { kind: "artifact", artifact: "/jobs/j1/files/plan.md", title: "My Plan" });
    }
    assert.deepEqual(pickPage("?app=acme%2Fsite&solo=1&public=1", null), { kind: "app", app: "acme/site", input: null, visitor: true });
    assert.deepEqual(pickPage("?app=acme%2Fsite&solo=1&public=1&account=none", null), { kind: "app", app: "acme/site", input: null, visitor: true, noAccount: true });
    assert.deepEqual(pickPage("?app=acme%2Fsite&from=https%3A%2F%2Facme.example&account=none", null), {
      kind: "app",
      app: "acme/site",
      input: null,
      visitor: true,
      from: "https://acme.example",
      noAccount: true,
    });
    assert.deepEqual(pickPage("?account=none", null, { app: "acme/site", key: false }), {
      kind: "app",
      app: "acme/site",
      input: null,
      visitor: true,
      noAccount: true,
    });
  });

  it("the shell for the key, the key login, an admin, and a page with no session", () => {
    for (const s of [null, {}, admin]) {
      assert.deepEqual(pickPage("", s), { kind: "shell" });
      assert.deepEqual(pickPage("?wf=job&run=17", s), { kind: "shell" });
      assert.deepEqual(pickPage("?solo=1", s), { kind: "shell" });
      // Without solo, `?app=` selects the app in the shell.
      assert.deepEqual(pickPage("?app=strut%2Fjamie", s), { kind: "shell" });
    }
  });

  it("a member never gets the shell: their apps beside the rail, or the app or file a link names, alone", () => {
    const apps = { kind: "apps", app: null, input: null, member: true };
    for (const q of ["", "?wf=job&run=17", "?secrets=1", "?solo=1", "?job=j1", "?chat=c1"]) assert.deepEqual(pickPage(q, member), apps, q);
    assert.deepEqual(pickPage("?app=strut%2Fjamie&input=session%3Dada-1%2Fs1", member), { kind: "app", app: "strut/jamie", input: "session=ada-1/s1", visitor: false });
    assert.deepEqual(pickPage("?artifact=%2Fartifacts%2F17%2Fout.png", member), { kind: "artifact", artifact: "/artifacts/17/out.png" });
    assert.deepEqual(pickPage(new URLSearchParams({ app: "" }), member), apps);
    assert.deepEqual(pickPage("?apps=1&app=acme%2Fsite&input=x%3D1", member), { kind: "apps", app: "acme/site", input: "x=1", member: true }, "the rail's own address");
  });

  it("?apps=1 is the apps beside the rail, for the key and a session, the app it names shown", () => {
    for (const s of [null, {}, admin]) {
      assert.deepEqual(pickPage("?apps=1", s), { kind: "apps", app: null, input: null });
      assert.deepEqual(pickPage("?apps=1&app=acme%2Fsite&input=x%3D1&theme=light", s), { kind: "apps", app: "acme/site", input: "x=1", theme: "light" });
      assert.deepEqual(pickPage("?apps=1&app=acme%2Fsite&solo=1", s).kind, "app", "solo still means the app alone");
    }
  });

  it("a served box is its app alone, as a visitor's page, or another public app named by ?app= on the same origin", () => {
    const served = { app: "acme/moon/game", key: false };
    for (const s of [null, {}, admin, member]) {
      for (const q of ["", "?wf=job", "?store=1", "?shell=1&solo=1", "?app=", "?app=%20"]) {
        if (q.startsWith("?shell=1") && s) continue;
        assert.deepEqual(pickPage(q, s, served), { kind: "app", app: "acme/moon/game", input: null, visitor: true }, q);
      }
      // Same-origin downstream app hop (e.g. strut/tasks -> book-scanner&back=strut/tasks):
      // always visitor: true so SoloApp validates via GET /public/apps/<app> and blocks non-public apps.
      assert.deepEqual(
        pickPage("?app=book-scanner&input=type%3Dbook-scan&back=acme%2Fmoon%2Fgame&theme=light", s, served),
        { kind: "app", app: "book-scanner", input: "type=book-scan", visitor: true, theme: "light" },
        "same-origin ?app= hop stays visitor",
      );
      assert.deepEqual(
        pickPage("?app=strut%2Fjamie&solo=1", s, served),
        { kind: "app", app: "strut/jamie", input: null, visitor: true },
        "even ?solo=1 stays visitor so non-public apps are refused by /public/apps",
      );
      // ?from= is ignored on a served box so remote links never fall back to a local app of the same name.
      assert.deepEqual(
        pickPage("?app=book-scanner&from=https%3A%2F%2Fother.example", s, served),
        { kind: "app", app: "acme/moon/game", input: null, visitor: true },
        "?from= stays on served.app",
      );
    }
    assert.deepEqual(pickPage("?input=level%3D3&theme=light", null, served), { kind: "app", app: "acme/moon/game", input: "level=3", visitor: true, theme: "light" }, "a deep link opens the app where it says");
    assert.deepEqual(pickPage("", null, { app: "", key: false }), { kind: "unserved" }, "nothing deployed yet");
    assert.deepEqual(pickPage("?app=book-scanner", null, { app: "", key: false }), { kind: "unserved" }, "unserved domain ignores ?app=");
  });

  it("a served box's ?shell=1 is the operator's console, only with the key or a session", () => {
    assert.deepEqual(pickPage("?shell=1", null, { app: "acme/moon/game", key: true }), { kind: "shell" });
    assert.deepEqual(pickPage("?shell=1", {}, { app: "acme/moon/game", key: false }), { kind: "shell" });
    assert.deepEqual(pickPage("?shell=1&wf=job", admin, { app: "", key: false }), { kind: "shell" });
    assert.deepEqual(pickPage("?shell=1", null, { app: "acme/moon/game", key: false }).kind, "app", "a visitor never sees it");
    assert.deepEqual(pickPage("?shell=1", member, { app: "acme/moon/game", key: false }), { kind: "apps", app: null, input: null, member: true }, "a member's session is still a member's");
  });
});

describe("orderApps", () => {
  it("the assistant first, then by title, pinned or not; no libraries", () => {
    const apps = [
      { name: "acme/zeta", title: "Zeta" },
      { name: "strut/views", title: "Strut views" },
      { name: "acme/alpha", title: "Alpha" },
      { name: "acme/pinned", title: "Pinned", pinned: true },
      { name: "strut/jamie", title: "Jamie" },
    ];
    assert.deepEqual(orderApps(apps).map((a) => a.name), ["strut/jamie", "acme/alpha", "acme/pinned", "acme/zeta"]);
  });
});
