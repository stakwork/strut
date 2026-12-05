/**
 * WEB journeys without a browser (docs/apps.md "Web journeys"): the parser's
 * web target, `personas.yaml`, a folder's check, the player's sign-in and
 * values over a stand-in driver, and the web runner — warm-up, the shell,
 * replay and `flaky` — over a stand-in browser. The real browser is
 * web-journeys.live.test.ts.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JourneyError, envNames, parseJourney, parseWebPersonas, stepLabel, webOpenOf, withValues, type JourneyStep, type WebPersona } from "./journey.js";
import { checkFolder, memoryFolder } from "./files.js";
import { CHECK_SAID, playJourney, type PlayDeps } from "./play.js";
import { commandAnswer, runWebJourneys, type Shell } from "./web.js";
import { MAIN_LINK, type WebBrowser, type WebDriver } from "./web-driver.js";
import type { ShotSink } from "../browser/shot.js";
import type { BrowserService } from "../browser/service.js";
import type { StepContext } from "../core.js";
import { jobRoot } from "../jobs.js";
import { createJourneys, webRunOf } from "./runner.js";
import { journeyRows, nodeVersion } from "./claims.js";

/** The plan's first workspace journey, as a workspace's setup would write it. */
const SIGN_IN = `claim: The test user signs in with the Dev toggle and lands on Jamie
steps:
  - open: /
  - expect: { url: "/signin" }
  - tap: Dev
  - fill: { label: Email, value: test@example.com }
  - press: Enter
  - expect: { text: [Jamie, Calls], no_errors: true }
`;

const INVITE = `claim: Inviting a member sends them an email
as: admin
seed: { run: "reset-db --keep-users" }
steps:
  - open: { link: admin, path: /members }
  - tap: Invite
  - fill: { label: Email, value: "new-{{ run }}@example.com" }
  - upload: { label: Avatar, file: fixtures/face.png }
  - check: { run: "curl -s localhost:8025/api?to=new-{{ run }}@example.com", expect: { messages_count: 1, exit: 0 } }
  - back
`;

const PERSONAS = `admin:
  sign_in:
    - open: /signin
    - fill: { label: Password, value: "{{ env.ADMIN_PASSWORD }}" }
    - tap: Sign in
operator:
  link: { path: "/?key=pod-dev-key" }
`;

const web = (source: string, personas: string[] = []) => parseJourney(source, "j", { target: "web", personas });
const enc = (s: string) => new TextEncoder().encode(s);

describe("web journeys: the file", () => {
  it("reads the plan's journeys: a path on the main link or another, expect.url, upload, check.run, seed.run; signed out on a desktop by default", () => {
    const j = web(SIGN_IN);
    assert.deepEqual([j.target, j.as, j.viewport, j.apps], ["web", "guest", "desktop", []]);
    assert.deepEqual(j.steps.map((s) => s.verb), ["open", "expect", "tap", "fill", "press", "expect"]);
    assert.deepEqual(webOpenOf(j.steps[0]!.arg as string, MAIN_LINK), { link: MAIN_LINK, path: "/" });
    const i = web(INVITE, ["admin"]);
    assert.equal(i.seed?.run, "reset-db --keep-users");
    assert.deepEqual(webOpenOf(i.steps[0]!.arg as { link: string; path: string }, MAIN_LINK), { link: "admin", path: "/members" });
    assert.deepEqual(i.steps.map((s) => s.verb), ["open", "tap", "fill", "upload", "check", "back"]);
    assert.deepEqual(i.steps[5], { verb: "back", arg: null, index: 5 });
  });

  it("names what is an app journey's alone, and a `{{ … }}` that is not a value", () => {
    const bad = `claim: x
steps:
  - open: strut/tasks
  - shoot: 2
  - back: host
  - expect: { app: strut/tasks }
  - check: { step: task/report, expect: { total: 1 } }
  - upload: { file: fixtures/a.png }
  - fill: { label: Email, value: "{{ secret }}" }
`;
    try {
      web(bad);
      assert.fail("should not parse");
    } catch (err) {
      assert.ok(err instanceof JourneyError);
      const all = err.problems.join("\n");
      for (const want of [/step 1: open: a path starts with \//, /step 2: "shoot" is not in a web journey/, /step 3: back:/, /step 4: expect: .*"app"/, /step 5: check: /, /step 6: upload: .*label or selector/, /step 7: fill: \{\{ secret \}\} is not a value/]) {
        assert.match(all, want);
      }
    }
    assert.throws(() => web("claim: x\nseed: { task_types: [scan] }\nsteps:\n  - open: /\n"), /seed/);
    assert.throws(() => web("claim: x\nseed: { run: \"reset {{ who }}\" }\nsteps:\n  - open: /\n"), /seed\.run: \{\{ who \}\} is not a value/);
    // …and the app target refuses the web's own.
    assert.throws(() => parseJourney("claim: x\nsteps:\n  - upload: { label: A, file: f.png }\n", "x"), /"upload" is not in an app journey/);
    assert.throws(() => parseJourney("claim: x\nsteps:\n  - expect: { url: /x }\n", "x"), /url/);
  });

  it("values: `{{ run }}` and `{{ env.NAME }}` filled in where they are written, the names read once", () => {
    const i = web(INVITE, ["admin"]);
    assert.deepEqual(envNames([i.steps, parseWebPersonas(PERSONAS)]), ["ADMIN_PASSWORD"]);
    const fill = withValues(i.steps[2]!, { run: "r1", env: {} });
    assert.deepEqual(fill.arg, { label: "Email", value: "new-r1@example.com" });
    assert.equal(stepLabel(i.steps[2]!), 'fill: {"label":"Email","value":"new-{{ run }}@example.com"}', "the step as written is untouched");
    assert.equal(withValues("{{ env.A }}-{{ env.B }}", { run: "r", env: { A: "1" } }), "1-{{ env.B }}");
  });

  it("personas.yaml: sign-in steps or a link, guest built in, every problem named", () => {
    const p = parseWebPersonas(PERSONAS);
    assert.deepEqual(Object.keys(p), ["guest", "admin", "operator"]);
    assert.deepEqual(p["operator"], { link: { path: "/?key=pod-dev-key" } });
    assert.deepEqual(p["admin"]!.sign_in!.map((s) => s.verb), ["open", "fill", "tap"]);
    assert.deepEqual(parseWebPersonas(""), { guest: {} });
    assert.throws(() => parseWebPersonas("bad:\n  link: { path: nope }\n"), /bad\.link\.path: a path starts with \//);
    try {
      parseWebPersonas("guest: { link: { path: / } }\nme@2: {}\nbad:\n  sign_in: [{ as: guest }, { shoot: 1 }]\n");
      assert.fail("should not parse");
    } catch (err) {
      assert.ok(err instanceof JourneyError);
      const all = err.problems.join("\n");
      for (const want of [/guest: built in/, /me@2: a persona's name has no "@"/, /bad: sign_in step 2: "shoot" is not in a web journey/, /bad: sign_in step 1: signing in switches to no one/]) assert.match(all, want);
    }
  });

  it("a folder's check: each file, its personas and the fixtures they upload", async () => {
    const folder = memoryFolder({
      "invite.yaml": enc(INVITE),
      "sign-in.yaml": enc(SIGN_IN),
      "broken.yml": enc("claim: x\nsteps:\n  - teleport: /\n"),
      "personas.yaml": enc(PERSONAS),
      "notes.txt": enc("not a journey"),
    });
    const out = await checkFolder(folder, "web");
    assert.deepEqual(out.journeys, ["invite", "sign-in"]);
    assert.deepEqual(out.errors, [
      'journeys/broken.yaml: step 1: unknown verb "teleport" (open, tap, fill, press, wait, scroll, back, upload, as, reload, network, expect, check, judge)',
      'journeys/invite.yaml: fixture "fixtures/face.png" is not a file in journeys/',
    ]);
    const fixed = await checkFolder(memoryFolder({ "invite.yaml": enc(INVITE), "personas.yaml": enc(PERSONAS), "fixtures/face.png": new Uint8Array([1]) }), "web");
    assert.deepEqual(fixed.errors, []);
    await assert.rejects(memoryFolder({}).read("../x"), /outside the folder/);
  });

  it("a command's answer: its output read as JSON by path, `exit` its exit code, what it said kept for a failure", () => {
    const a = commandAnswer({ output: '{"messages_count":1,"items":[{"name":"x","n":2}]}', exit: 0 }, ["messages_count", "exit"]);
    assert.deepEqual(JSON.parse(JSON.stringify(a)), { messages_count: 1, items: [{ name: "x", n: 2 }], exit: 0 });
    assert.match(String((a as Record<symbol, unknown>)[CHECK_SAID]), /messages_count/);
    assert.deepEqual(JSON.parse(JSON.stringify(commandAnswer({ output: "not json", exit: 2 }, ["count"]))), { exit: 2 });
  });
});

/** A pretend web app for a stand-in driver: pages by path and the words
 *  that lead from one to another. `failOnce`: that page's first `expect`
 *  does not hold. */
function fakeWeb(o: { pages: Record<string, { text: string; taps?: Record<string, string> }>; failOnce?: string; png?: Buffer }) {
  const did: string[] = [];
  const failed = new Set<string>();
  const driver = (key: string): WebDriver => {
    let at = "/";
    let who = "";
    const page = () => o.pages[at] ?? { text: "Not found" };
    return {
      as: async (p) => void (did.push(`${key} as ${p.name}${p.link ? ` via ${p.link.path}` : ""}`), (who = p.name)),
      signedIn: async () => void did.push(`${key} keep ${who}`),
      open: async (arg) => {
        const { link, path } = webOpenOf(arg, MAIN_LINK);
        at = path;
        did.push(`${key} open ${link}${path}`);
      },
      tap: async (t) => {
        const words = typeof t === "string" ? t : t.text!;
        const to = page().taps?.[words];
        if (!to) throw new Error(`nothing to tap that says "${words}"`);
        at = to;
      },
      fill: async (f) => void did.push(`${key} fill ${f.label}=${f.value}`),
      press: async () => undefined,
      wait: async () => undefined,
      scroll: async () => undefined,
      back: async () => undefined,
      reload: async () => undefined,
      network: async () => undefined,
      upload: async (u) => void did.push(`${key} upload ${u.file}`),
      expect: async (e) => {
        if (o.failOnce === at && !failed.has(at)) {
          failed.add(at);
          return [`"${e.text?.[0]}" on screen`];
        }
        return (e.text ?? []).filter((t) => !page().text.includes(t)).map((t) => `"${t}" on screen`);
      },
      look: async () => ({ png: o.png ?? Buffer.alloc(0), text: page().text, url: `https://app.test${at}` }),
      close: async () => undefined,
    };
  };
  const warmed: string[] = [];
  const browser: WebBrowser = {
    driver: (d) => driver(d.key),
    warm: async (links, key) => void warmed.push(`${key}: ${Object.keys(links).join(",")}`),
  };
  return { browser, did, warmed };
}

const stub = (f: ReturnType<typeof fakeWeb>) => f.browser.driver({ key: "k", links: {}, viewport: { width: 1, height: 1 }, fixture: async () => undefined });

describe("web journeys: playing", () => {
  it("signs a person in once a play: their steps on their first session, kept for a second one, values filled in for the driver alone", async () => {
    const f = fakeWeb({ pages: { "/signin": { text: "Sign in", taps: { "Sign in": "/" } }, "/": { text: "Hello" } } });
    const personas = parseWebPersonas(PERSONAS);
    const frames: string[] = [];
    const j = web(`claim: x\nas: admin\nsteps:\n  - open: /\n  - as: operator\n  - as: admin@2\n  - fill: { label: Note, value: "n-{{ run }}" }\n`, Object.keys(personas));
    const deps: PlayDeps<WebPersona> = {
      driver: stub(f),
      mode: "free",
      check: async () => ({}),
      persona: (n) => personas[n],
      signIn: (p) => personas[p]?.sign_in,
      resolve: (s: JourneyStep) => withValues(s, { run: "r9", env: { ADMIN_PASSWORD: "pw" } }),
      frame: async (caption) => void frames.push(caption),
    };
    const out = await playJourney(j, deps);
    assert.equal(out.pass, true, JSON.stringify(out.failed));
    assert.deepEqual(f.did, ["k as admin", "k open pod/signin", "k fill Password=pw", "k keep admin", "k open pod/", "k as operator via /?key=pod-dev-key", "k as admin@2", "k fill Note=n-r9"]);
    assert.deepEqual(frames.slice(0, 3), ["admin signs in · open: /signin", 'admin signs in · fill: {"label":"Password","value":"{{ env.ADMIN_PASSWORD }}"}', "admin signs in · tap: Sign in"]);
  });

  it("a person who cannot sign in fails the step that switched to them — step 0 for the journey's own", async () => {
    const f = fakeWeb({ pages: { "/signin": { text: "Sign in" } } });
    const personas = parseWebPersonas(PERSONAS);
    const deps = (): PlayDeps<WebPersona> => ({
      driver: stub(f),
      mode: "free",
      check: async () => ({}),
      persona: (n) => personas[n],
      signIn: (p) => personas[p]?.sign_in,
      frame: async () => undefined,
    });
    const own = await playJourney(web("claim: x\nas: admin\nsteps:\n  - open: /\n", ["admin"]), deps());
    assert.deepEqual([own.failed?.step, own.failed?.verb], [0, "as"]);
    assert.match(own.failed!.expected, /admin signs in \(personas\.yaml, sign_in step 3: tap: Sign in\)/);
    const later = await playJourney(web("claim: x\nsteps:\n  - open: /signin\n  - as: admin\n", ["admin"]), deps());
    assert.deepEqual([later.failed?.step, later.failed?.verb], [2, "as"]);
  });

  it("a check that does not hold says what the command said", async () => {
    const out = await playJourney(web(`claim: x\nsteps:\n  - check: { run: count, expect: { total: 2 } }\n`), {
      driver: stub(fakeWeb({ pages: {} })),
      mode: "free",
      check: async () => commandAnswer({ output: "curl: (7) Failed to connect", exit: 7 }, ["total"]),
      persona: () => ({}),
      frame: async () => undefined,
    });
    assert.deepEqual(out.failed, { step: 1, verb: "check", expected: "total = 2", seen: "total = nothing — it said: curl: (7) Failed to connect" });
  });
});

describe("web journeys: the runner", () => {
  let root: string;
  let sink: ShotSink;
  let png: Buffer;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-web-journeys-"));
    sink = { artifacts: undefined as unknown as ShotSink["artifacts"], runId: "run-1", job: { name: "web-job", root } };
    png = await (await import("sharp")).default({ create: { width: 4, height: 4, channels: 3, background: "#fff" } }).png().toBuffer();
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const files = (o: Record<string, string>) => memoryFolder(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, enc(v)])));
  const links = { [MAIN_LINK]: "https://app.test/" };

  it("warms the links up once, plays a failure again from the start, and reports one that passes then as flaky — never as passed", async () => {
    const f = fakeWeb({ pages: { "/flaky": { text: "Ready" }, "/": { text: "Home" } }, failOnce: "/flaky", png });
    const folder = files({
      "flaky.yaml": "claim: The page gets ready\nsteps:\n  - open: /flaky\n  - expect: { text: [Ready] }\n",
      "home.yaml": "claim: Home opens\nsteps:\n  - open: /\n  - expect: { text: [Nowhere] }\n",
    });
    const run = await runWebJourneys({ browser: f.browser, sink }, { what: "shop", folder, links, mode: "free", commits: { "acme/shop": "abc1234def" } }, "run-1");
    assert.deepEqual(f.warmed, ["run-1/warm-up: pod"]);
    assert.deepEqual([run.app, run.target, run.commits], ["shop", "web", { "acme/shop": "abc1234def" }]);
    const [flaky, home] = run.results;
    assert.deepEqual([flaky!.pass, flaky!.flaky, flaky!.failed?.step, flaky!.choices], [true, true, 2, undefined]);
    assert.deepEqual([home!.pass, home!.flaky, home!.failed?.step, home!.choices], [false, undefined, 2, ["fix-app", "update-test"]]);
    assert.ok(f.did.includes("run-1/journey-1/again as guest"), "played again in fresh sessions");
  });

  it("needs a shell for check.run, seed.run and {{ env.* }}: without one, step 0 and no replay; with one, values read and the seed run first", async () => {
    const f = fakeWeb({ pages: { "/": { text: "Hello" } }, png });
    const folder = files({
      "seeded.yaml": 'claim: x\nseed: { run: reset }\nsteps:\n  - open: /\n  - fill: { label: Key, value: "{{ env.API_KEY }}" }\n  - check: { run: count, expect: { n: 1, exit: 0 } }\n',
      "plain.yaml": "claim: y\nsteps:\n  - open: /\n  - expect: { text: [Hello] }\n",
    });
    const none = await runWebJourneys({ browser: f.browser, sink }, { what: "w", folder, links, mode: "free" }, "run-2");
    assert.deepEqual(none.results.map((r) => [r.journey, r.pass, r.failed?.step, r.failed?.verb]), [["plain", true, undefined, undefined], ["seeded", false, 0, "shell"]]);
    assert.ok(!f.did.some((d) => d.startsWith("run-2/journey-2")), "not played at all");
    const asked: string[] = [];
    const shell: Shell = async (cmd) => {
      asked.push(cmd);
      if (cmd === "printenv API_KEY") return { output: "dev-key\n", exit: 0 };
      if (cmd === "count") return { output: '{"n":1}', exit: 0 };
      return { output: "", exit: 0 };
    };
    const ok = await runWebJourneys({ browser: f.browser, sink }, { what: "w", folder, journeys: ["seeded"], links, shell, mode: "free" }, "run-3");
    assert.equal(ok.results[0]!.pass, true, JSON.stringify(ok.results[0]));
    assert.deepEqual(asked, ["printenv API_KEY", "reset", "count"]);
    assert.ok(f.did.includes("run-3/journey-1 fill Key=dev-key"));
    const unset = await runWebJourneys({ browser: f.browser, sink }, { what: "w", folder, journeys: ["seeded"], links, shell: async () => ({ output: "", exit: 1 }), mode: "free" }, "run-4");
    assert.deepEqual(unset.results[0]!.failed, { step: 0, verb: "env", expected: "API_KEY set where the app runs ({{ env.API_KEY }})", seen: "it is not set" });
  });

  it("refuses a run with no main link", async () => {
    const f = fakeWeb({ pages: {} });
    await assert.rejects(runWebJourneys({ browser: f.browser, sink }, { what: "w", folder: files({}), links: { admin: "https://x/" }, mode: "free" }, "r"), /links\.pod/);
  });
});

describe("web journeys: the capability a package calls", () => {
  let root: string;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-web-capability-"));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  /** A step's context as a package's step has it: no strut internals in it. */
  const stepOf = (o: { runId?: string; job?: string }) => ({ ...o, services: { dataDir: root, artifacts: {} } }) as unknown as StepContext<unknown>;
  /** A browser with nothing behind it: each call refused, and recorded. */
  const used: string[] = [];
  const none = new Proxy({}, { get: (_, k) => async () => (used.push(String(k)), Promise.reject(new Error("no browser here"))) }) as BrowserService;
  const capability = () => createJourneys({ source: {} as Parameters<typeof createJourneys>[0]["source"], browser: () => none, dataDir: root });
  const asFiles = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, enc(v)]));

  it("takes the run's id, where its walkthroughs go and judge's model from the calling step and a model's name", () => {
    const full = webRunOf(stepOf({ runId: "run-7", job: "job-7" }), "full", "haiku");
    assert.equal(full.runId, "run-7");
    assert.deepEqual([full.sink.runId, full.sink.job], ["run-7", { name: "job-7", root: jobRoot(root, "job-7") }]);
    assert.equal(typeof full.model?.judge, "function", "full mode judges");
    const free = webRunOf(stepOf({ runId: "run-8" }), "free", "haiku");
    assert.deepEqual([free.model, free.sink.job], [undefined, undefined], "free mode judges nothing; no job, the run's artifacts");
    assert.match(webRunOf(stepOf({}), "free").runId, /^journeys-/, "a run id of its own when the step has none");
  });

  it("web() plays files for a step, as a package calls it: no run id, sink or model object handed over", async () => {
    const run = await capability().web({
      what: "shop",
      files: asFiles({ "needs-shell.yaml": "claim: x\nsteps:\n  - open: /\n  - check: { run: count, expect: { exit: 0 } }\n" }),
      links: { [MAIN_LINK]: "https://shop.test/" },
      mode: "full",
      model: "haiku",
      step: stepOf({ runId: "run-9", job: "job-9" }),
    });
    assert.deepEqual([run.app, run.target], ["shop", "web"]);
    assert.deepEqual(run.results.map((r) => [r.journey, r.pass, r.failed?.step, r.failed?.verb]), [["needs-shell", false, 0, "shell"]]);
    assert.deepEqual([...new Set(used)].sort(), ["dispose", "page"], "the warm-up's try alone: the journey was never played");
  });

  it("web() with a node records the folder's journeys as its claims and each result as its check, and answers the claims", async () => {
    const asked: unknown[] = [];
    const ledger = [{ id: "c1", text: "x", status: "unknown" as const, assertedOnly: false, unverified: 1, openSlot: false, checks: [{ id: "k1", name: "needs-shell", lastVerify: { skipped: "cannot-launch" as const, reason: "not played (shell): x" } }] }];
    const journeys = createJourneys({
      source: {} as Parameters<typeof createJourneys>[0]["source"],
      browser: () => none,
      dataDir: root,
      claims: () => ({
        reconcile: async () => [],
        verify: async () => Promise.reject(new Error("not here")),
        ledger: async () => [],
        recordNode: async (node, o) => (asked.push({ node, ...o }), { claims: ledger as never }),
        nodeLedger: async () => ledger as never,
      }),
    });
    const files = asFiles({ "needs-shell.yaml": "claim: The page counts\nsteps:\n  - open: /\n  - check: { run: count, expect: { exit: 0 } }\n", "personas.yaml": "{}\n" });
    const call = { what: "stadeum", files, links: { [MAIN_LINK]: "https://shop.test/" }, mode: "free" as const, commits: { app: "abc" }, step: stepOf({ runId: "run-10", job: "job-10" }) };
    const run = await journeys.web({ ...call, node: { type: "Workspace", name: "stadeum" } });
    assert.equal(run.node, "Workspace/stadeum");
    assert.deepEqual(run.claims?.map((r) => [r.journey, r.status, r.notPlayed]), [["needs-shell", "unknown", "not played (shell): x"]]);
    assert.deepEqual(asked, [
      {
        node: "Workspace/stadeum",
        journeys: [{ journey: "needs-shell", claim: "The page counts" }],
        play: {
          key: "",
          runId: "run-10",
          version: nodeVersion({ app: "abc" }),
          commits: { app: "abc" },
          mode: "free",
          job: "job-10",
          results: [{ journey: "needs-shell", check: { notEvaluated: "not played (shell): this run was given none (a plain URL has no shell)", cost: 0 } }],
        },
      },
    ]);
    // Without a node nothing is recorded; a node name that is not a graph type's is refused before anything is played.
    asked.length = 0;
    assert.equal((await journeys.web(call)).claims, undefined);
    await assert.rejects(journeys.web({ ...call, node: { type: "Work space", name: "x" } }), /not a graph type's name/);
    await assert.rejects(journeys.web({ ...call, node: { type: "StrutApp", name: "x" } }), /strut's own type/);
    assert.deepEqual(asked, []);
    assert.deepEqual(await journeys.nodeClaims({ type: "Workspace", name: "stadeum" }), { node: "Workspace/stadeum", journeys: journeyRows(ledger as never) });
  });

  it("check() says whether a folder held in memory reads, as journeys/check says of a directory", async () => {
    const journeys = capability();
    assert.deepEqual(await journeys.check(asFiles({ "sign-in.yaml": SIGN_IN })), { ok: true, journeys: ["sign-in"], errors: [], warnings: [] });
    const broken = await journeys.check(asFiles({ "sign-in.yaml": SIGN_IN, "broken.yaml": "claim: x\nsteps:\n  - teleport: /\n", "personas.yaml": PERSONAS, "invite.yaml": INVITE }));
    assert.equal(broken.ok, false);
    assert.deepEqual(broken.journeys, ["invite", "sign-in"]);
    assert.ok(broken.errors.some((e) => e.startsWith('journeys/broken.yaml: step 1: unknown verb "teleport"')), broken.errors.join("\n"));
    assert.ok(broken.errors.includes('journeys/invite.yaml: fixture "fixtures/face.png" is not a file in journeys/'), broken.errors.join("\n"));
    assert.deepEqual(await journeys.check({}), { ok: true, journeys: [], errors: [], warnings: ["no journeys: each is a <name>.yaml file at the folder's top"] });
  });
});
