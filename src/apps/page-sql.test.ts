import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createStrut, type Strut } from "../createStrut.js";
import { FileWorkspaceStore } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { appIdentity } from "../auth.js";
import { kitForTests } from "../test-util/app-kit.js";
import { p256Key, p256Sign } from "../test-util/public-door.js";
import type { PublicViewNeeds } from "../public-view.js";
import { withCaller, type SqlCaller } from "../steps/lib/sqlite/_shared.js";
import { createAppDatabases, runExec, runQuery } from "./data.js";
import { STEP_RUN_TOOL } from "./tools.js";
import { checksCaller, pageSql, pageSqlRefusal, unowned } from "./page-sql.js";

describe("the SQL a page holds", () => {
  it("strings, and strings joined from constants, wherever they stand", async () => {
    const got = await pageSql(`
      const COLUMNS = "id, text";
      export const LIST = \`SELECT \${COLUMNS} FROM posts\`;
      var LATER; const load = () => { LATER = "SELECT 'later' FROM posts"; };
      const ORDERS = { new: "at DESC", top: "likes DESC" };
      function Page({ mine, sort }) {
        let where = "";
        if (mine) where = " WHERE owner = :actor";
        run("SELECT * FROM posts" + where);
        run(\`SELECT * FROM posts ORDER BY \${ORDERS[sort] ?? ORDERS.new}\`);
        run(["SELECT id", "FROM drafts"].join(" "));
        run(mine ? "DELETE FROM a WHERE x = 1" : "DELETE FROM b WHERE x = 1");
        run(LATER, LIST);
      }
    `);
    assert.deepEqual(got.statements, [
      "DELETE FROM a WHERE x = 1",
      "DELETE FROM b WHERE x = 1",
      "SELECT * FROM posts",
      "SELECT * FROM posts ORDER BY at DESC",
      "SELECT * FROM posts ORDER BY likes DESC",
      "SELECT * FROM posts WHERE owner = :actor",
      "SELECT 'later' FROM posts",
      "SELECT id FROM drafts",
      "SELECT id, text FROM posts",
    ].sort());
    assert.equal(got.made, undefined);
  });

  it("one that takes a value from the page is made while it runs, and named; a sentence is not SQL", async () => {
    const got = await pageSql(`
      const BASE = "SELECT * FROM posts";
      function save(field, ids, table) {
        run(\`UPDATE posts SET \${field} = ? WHERE id = ?\`);
        run("SELECT * FROM posts WHERE id IN (" + ids.map(() => "?").join(",") + ")");
        let sql = "SELECT * FROM drafts"; if (table) sql += " WHERE t = " + table; run(sql);
        run(BASE.replace("posts", table));
        say(\`Update your \${field}\`, \`Select \${ids.length} posts\`, \`Delete \${table}?\`);
      }
      function shadow(BASE) { return \`SELECT 1 FROM x WHERE y = \${BASE}\`; }
    `);
    assert.deepEqual(got.made, [
      "SELECT * FROM drafts…",
      "SELECT * FROM posts WHERE id IN (…)",
      "SELECT * FROM posts…",
      "SELECT 1 FROM x WHERE y = …",
      "UPDATE posts SET … = ? WHERE id = ?",
    ]);
  });

  it("a part of a statement is none of its own: it would read or change everyone's", async () => {
    const got = await pageSql(`
      const NOTES = "SELECT * FROM notes";
      const PARTS = { all: "DELETE FROM notes", mine: " WHERE owner = :actor" };
      const WHOLE = { list: "SELECT 1 FROM a", other: "SELECT 2 FROM a" };
      function Page({ x }) {
        run(NOTES + " WHERE owner = :actor");
        run(\`\${PARTS.all}\${PARTS.mine}\`);
        let grown = "SELECT * FROM grown"; grown += " WHERE owner = :actor"; run(grown);
        let again = "SELECT * FROM again"; if (x) again = again + " WHERE owner = :actor"; run(again);
        run("DELETE FROM posts" + where(x));
        run(["UPDATE posts SET text = 1", where(x)].join(" "));
        run(WHOLE.list);
      }
    `);
    assert.deepEqual(got.statements, ["DELETE FROM notes WHERE owner = :actor", "SELECT * FROM notes WHERE owner = :actor", "SELECT 1 FROM a"]);
    assert.deepEqual(got.made, ["DELETE FROM posts…", "SELECT * FROM again…", "SELECT * FROM grown…", "UPDATE posts SET text = 1 …"]);
  });

  it("one cut or changed out of another is made, so no member's page stops", async () => {
    const got = await pageSql(`
      const SCHEMA = "CREATE TABLE a (x); CREATE TABLE b (y)"; for (const s of SCHEMA.split(";")) run(s);
      const LIST = "SELECT x FROM a ORDER BY $o"; (o) => run(LIST.replace("$o", o));
      const BOTH = ["SELECT 1 FROM a", "SELECT 2 FROM a"]; BOTH.forEach((q) => run(q));
      run(" SELECT 3 FROM a ".trim());
    `);
    assert.deepEqual(got.made, ["CREATE TABLE a (x); CREATE TABLE b (y)…", "SELECT x FROM a ORDER BY $o…"]);
    assert.deepEqual(got.statements, ["SELECT 1 FROM a", "SELECT 2 FROM a", "SELECT 3 FROM a"]);
  });

  it("a list or a table of them handed on whole, trimmed or not, is every one of them", async () => {
    const got = await pageSql(`
      const LIST = ["SELECT 1 FROM a", "SELECT 2 FROM a"]; LIST.map((q) => run(q));
      const TABLE = { x: "SELECT 3 FROM a", y: { z: "SELECT 4 FROM a" } }; each(TABLE);
      const LONG = \`
        SELECT 5
        FROM a\`.trim();
      const { q } = { q: "SELECT 6 FROM a" };
      each(LONG, { sql: "SELECT 7 FROM a", params: [1] });
    `);
    assert.deepEqual(got.statements.map((s) => s.replace(/\s+/g, " ")).sort(), [1, 2, 3, 4, 5, 6, 7].map((n) => `SELECT ${n} FROM a`));
  });

  it("a page written to grow without end is read as quickly as any", async () => {
    const lines = ['const a0 = "SELECT x";'];
    for (let i = 1; i < 60; i++) lines.push(`const a${i} = c ? a${i - 1} + a${i - 1} : \`\${a${i - 1}}\${a${i - 1}}\`;`);
    const at = Date.now();
    await pageSql(`let c = 1; ${lines.join("\n")}; let r = "SELECT 1"; r = r + r; use(a59, r);`);
    assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
  });

  it("a change checks who is asking, or is named", () => {
    const checks: Array<[boolean, string]> = [
      [true, "SELECT * FROM posts"],
      [true, "INSERT INTO posts (owner, text) VALUES (:actor, :text)"],
      [false, "INSERT INTO posts (owner, text) VALUES (:owner, :text)"],
      [true, "UPDATE posts SET text = :text WHERE id = :id AND (owner = :actor OR :admin)"],
      [false, "UPDATE posts SET text = :text, by = :actor WHERE id = :id"],
      [false, "UPDATE posts SET n = (SELECT count(*) FROM likes WHERE owner = :actor)"],
      [false, "UPDATE bottles SET loves = loves + 1 WHERE id = ?"],
      [true, "DELETE FROM posts WHERE :admin AND id = :id"],
      [false, "DELETE FROM posts WHERE id = :id -- owner = :actor"],
      [false, "DELETE FROM posts WHERE name = ':actor'"],
      [true, "INSERT INTO likes (post, owner) VALUES (:post, :actor) ON CONFLICT (post, owner) DO NOTHING"],
      [true, "INSERT INTO scores (owner, best) VALUES (:actor, :best) ON CONFLICT (owner) DO UPDATE SET best = excluded.best"],
      [false, "INSERT INTO posts (id, owner, text) VALUES (:id, :actor, :text) ON CONFLICT (id) DO UPDATE SET text = excluded.text"],
      [true, "INSERT INTO posts (id, owner, text) VALUES (:id, :actor, :text) ON CONFLICT (id) DO UPDATE SET text = excluded.text WHERE owner = :actor"],
      [false, "INSERT OR REPLACE INTO posts (id, owner, text) VALUES (:id, :actor, :text)"],
      [true, "WITH mine AS (SELECT id FROM posts WHERE owner = :actor) SELECT * FROM mine"],
      [false, "WITH mine AS (SELECT id FROM posts WHERE owner = :actor) DELETE FROM posts WHERE id = 1"],
      [false, "DROP TABLE posts"],
    ];
    for (const [ok, sql] of checks) assert.equal(checksCaller(sql), ok, sql);
    assert.deepEqual(unowned(["Delete this post?", "Drop it", "Update your name", "DELETE FROM posts"]), ["DELETE FROM posts"], "a sentence is no change");
  });

  it("holds a visitor always, and a member where it stops no app that works", () => {
    const sql = { statements: ["SELECT 1"] };
    const visitor = { visitor: true, shared: false, templates: false };
    const member = { ...visitor, visitor: false };
    const no = /runs only the SQL written in its published code/;
    assert.equal(pageSqlRefusal("sqlite/query", { sql: " SELECT 1\n" }, sql, visitor), null);
    assert.match(pageSqlRefusal("sqlite/query", { sql: "SELECT 2" }, sql, visitor)!, no);
    assert.match(pageSqlRefusal("sqlite/query", { sql: "SELECT 2" }, sql, member)!, no);
    assert.match(pageSqlRefusal("sqlite/batch", { statements: ["SELECT 1", { sql: "SELECT 2" }] }, sql, visitor)!, /"SELECT 2"/);
    assert.match(pageSqlRefusal("sqlite/batch", { statements: "{{ input.all }}" }, sql, visitor)!, no);
    assert.match(pageSqlRefusal("sqlite/query", {}, sql, visitor)!, no);
    const filled = { statements: ["SELECT '{{ input.x }}'"] };
    assert.equal(pageSqlRefusal("sqlite/query", { sql: "SELECT '{{ input.x }}'" }, filled, visitor), null);
    assert.match(pageSqlRefusal("sqlite/query", { sql: "SELECT '{{ input.x }}'" }, filled, { ...visitor, templates: true })!, no, "filled in after the check");
    // Built before this was read; makes SQL while it runs; its data is written to from other computers.
    const any = { sql: "SELECT 2" };
    for (const [held, o] of [[undefined, {}], [{ ...sql, made: ["SELECT …"] }, {}], [sql, { shared: true }]] as const) {
      assert.equal(pageSqlRefusal("sqlite/query", any, held, { ...member, ...o }), null);
      assert.match(pageSqlRefusal("sqlite/query", any, held, { ...visitor, ...o })!, no);
    }
  });
});

describe("the App page's \"Whose data is it?\"", () => {
  it("its code does what it says, played as two people and an admin", async () => {
    const guide = await readFile(join(import.meta.dirname, "..", "concepts", "App.md"), "utf8");
    const section = guide.split("\n## Whose data is it?\n")[1]!.split("\n## ")[0]!;
    const block = (lang: string) => section.split("```" + lang + "\n")[1]!.split("```")[0]!;
    const { statements, made } = await pageSql(block("tsx"));
    assert.equal(made, undefined);
    const scores = section.match(/`(INSERT INTO scores[^`]*)`/)![1]!;
    assert.deepEqual(unowned([...statements, scores]), [], "a build has nothing to warn of");
    const find = (start: string) => statements.find((s) => s.startsWith(start)) ?? assert.fail(start);

    const db = await createAppDatabases({ memory: true }).open("guide");
    db.exec(`${block("sql")} CREATE TABLE drafts (id INTEGER PRIMARY KEY, owner TEXT, text TEXT); CREATE TABLE scores (owner TEXT PRIMARY KEY, best INTEGER);`);
    const [ann, bob, admin] = [{ actor: "ann" }, { actor: "bob" }, { actor: "ada", admin: true }];
    const run = (who: SqlCaller, sql: string, params = {}) => runExec(db, sql, withCaller(sql, params, who)).changes;
    const rows = (who: SqlCaller, sql: string) => runQuery(db, sql, withCaller(sql, undefined, who)).rows;
    run(ann, find("INSERT INTO posts"), { text: "ann's" });
    assert.deepEqual(rows(bob, find("SELECT id, text, owner")), [{ id: 1, text: "ann's", mine: 0 }]);
    assert.equal(run(bob, find("UPDATE posts"), { id: 1, text: "bob's" }), 0);
    assert.equal(run(bob, find("DELETE FROM posts"), { id: 1 }), 0);
    assert.equal(run(ann, find("UPDATE posts"), { id: 1, text: "ann's own" }), 1);
    for (const n of [1, 0]) assert.equal(run(bob, find("INSERT INTO likes"), { post: 1 }), n, "a like is one per person");
    for (const best of [5, 3]) run(ann, scores, { best });
    run(bob, scores, { best: 9 });
    assert.deepEqual(rows(ann, "SELECT owner, best FROM scores ORDER BY owner"), [{ owner: "ann", best: 5 }, { owner: "bob", best: 9 }]);
    db.exec("INSERT INTO drafts (owner, text) VALUES ('ann', 'secret')");
    assert.deepEqual([rows(ann, find("SELECT id, text FROM drafts")).length, rows(bob, find("SELECT id, text FROM drafts")).length], [1, 0]);
    assert.equal(run(admin, find("DELETE FROM posts"), { id: 1 }), 1, "an admin moderates");
  });
});

const KEY = "page-sql-key";
const json = { "content-type": "application/json", accept: "application/json, text/event-stream" };

const ADD = "INSERT INTO posts (owner, text) VALUES (:actor, :text)";
const EDIT = "UPDATE posts SET text = :text WHERE id = :id AND (owner = :actor OR :admin)";
const LIST = "SELECT id, text, owner = :actor AS mine FROM posts ORDER BY id";
const MINE = "SELECT text FROM posts WHERE owner = :actor";
const LOVE = "UPDATE posts SET loves = loves + 1 WHERE id = :id";
const page = (statements: string[]) => `const SQL = ${JSON.stringify(statements)};\nexport default function App() { return <p className="p-2">{SQL.length}</p>; }\n`;

describe("whose row is it, through a strut server", () => {
  const saved = process.env["STRUT_API_KEY"];
  let root: string;
  let strut: Strut;
  const versions: Record<string, string> = {};
  const identities: Record<string, string> = {};
  const warnings: Record<string, string[]> = {};
  type Who = { door: "/mcp" | "/public/mcp"; headers: Record<string, string> };
  let ann: Who;
  let bob: Who;
  let annActor: string;
  let member: Who;
  let other: Who;
  const nobody: Who = { door: "/public/mcp", headers: {} };
  const admin: Who = { door: "/mcp", headers: { authorization: `Bearer ${KEY}`, "x-strut-actor": "ada" } };

  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://posts.example${path}`, init);
  const send = async (who: Who, type: string, config: Record<string, unknown>, app = "posts", input?: unknown) => {
    const res = await req(who.door, {
      method: "POST",
      headers: { ...json, ...who.headers },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: STEP_RUN_TOOL, arguments: { type, config, app: who.door === "/mcp" ? appIdentity(app, versions[app]!) : identities[app], ...(input ? { input } : {}) } },
      }),
    });
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    const { result } = JSON.parse(line ? line.slice(6) : text) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    const body = JSON.parse(result.content[0]!.text) as any;
    return result.isError ? { error: body.error as string } : { result: body };
  };
  const exec = (who: Who, sql: string, params: Record<string, unknown> = {}, app?: string) => send(who, "sqlite/exec", { sql, params }, app);
  const query = (who: Who, sql: string, app?: string) => send(who, "sqlite/query", { sql }, app);
  const texts = async () => ((await query(admin, LIST)).result.rows as Array<{ text: string }>).map((r) => r.text);

  const visitor = async (): Promise<[Who, string]> => {
    const { challenge } = (await (await req("/visitors/challenge")).json()) as { challenge: string };
    const signed = await p256Sign(await p256Key(), challenge);
    const got = (await (await req("/visitors/session", { method: "POST", headers: json, body: JSON.stringify({ challenge, method: "key", ...signed }) })).json()) as { actor: string; token: string };
    return [{ door: "/public/mcp", headers: { authorization: `Bearer ${got.token}` } }, got.actor];
  };
  const memberOf = async (actor: string): Promise<Who> => {
    const { ticket } = (await (await req("/auth/ticket", { method: "POST", headers: { ...json, authorization: `Bearer ${KEY}` }, body: JSON.stringify({ actor, role: "member" }) })).json()) as { ticket: string };
    const session = await req("/auth/session", { method: "POST", headers: json, body: JSON.stringify({ ticket }) });
    return { door: "/mcp", headers: { cookie: (session.headers.get("set-cookie") ?? "").split(";")[0]!, "x-strut-ui": "1" } };
  };

  before(async () => {
    process.env["STRUT_API_KEY"] = KEY;
    root = await mkdtemp(join(tmpdir(), "strut-page-sql-"));
    strut = await createStrut({
      workspace: new FileWorkspaceStore(join(root, "ws")),
      store: new MemoryRunStore(),
      kit: await kitForTests(),
      scheduler: false, serveUi: false, enableChat: false, enableMcp: true, views: false, jamie: false, knowledge: false, earnings: false,
      job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    const db = { "db/001-posts.sql": "CREATE TABLE posts (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, text TEXT, loves INTEGER NOT NULL DEFAULT 0);" };
    const apps: Record<string, Record<string, string>> = {
      posts: { ...db, "app.yaml": "title: Posts\ngrants: { sqlite: true }\ndata: { visitors: true }\n", "src/App.tsx": page([ADD, EDIT, LIST, MINE, LOVE]) },
      closed: { ...db, "app.yaml": "title: Closed\ngrants: { sqlite: true }\n", "src/App.tsx": page([LIST, LOVE]) },
      made: { ...db, "app.yaml": "title: Made\ngrants: { sqlite: true }\ndata: { visitors: true }\n", "src/App.tsx": "export default function App({ by }: { by: string }) { return <p>{`SELECT * FROM posts ORDER BY ${by}`}</p>; }\n" },
    };
    for (const [name, files] of Object.entries(apps)) {
      const dir = join(root, "src", name);
      for (const [file, text] of Object.entries(files)) {
        await mkdir(dirname(join(dir, file)), { recursive: true });
        await writeFile(join(dir, file), text);
      }
      const r = await strut.apps.publish(dir, name, { surface: "person" });
      assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
      versions[name] = r.version;
      warnings[name] = r.warnings;
    }
    const view = await req("/public-view", {
      method: "PUT",
      headers: { ...json, authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ apps: Object.keys(apps).map((name) => ({ name })), visitors: { signIn: ["key"], limits: { writesPerDay: 6 } } }),
    });
    assert.equal(view.status, 200, await view.text());
    for (const name of Object.keys(apps)) identities[name] = (await (await req(`/public/apps/${name}/document`)).text()).match(/<meta name="strut-app-token" content="([^"]+)">/)![1]!.replace(/&amp;/g, "&");
    [ann, annActor] = await visitor();
    [bob] = await visitor();
    member = await memberOf("mia");
    other = await memberOf("max");
  });
  after(async () => {
    await strut?.close();
    await rm(root, { recursive: true, force: true });
    if (saved === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = saved;
  });

  it("two visitors: each changes their own, whatever their page sends", async () => {
    assert.equal((await exec(ann, ADD, { text: "ann's" })).result?.changes, 1);
    assert.deepEqual((await query(bob, LIST)).result?.rows, [{ id: 1, text: "ann's", mine: 0 }], "everyone reads it");
    assert.deepEqual((await query(bob, MINE)).result?.rows, []);
    assert.equal((await exec(bob, EDIT, { id: 1, text: "bob was here" })).result?.changes, 0);
    assert.equal((await exec(bob, EDIT, { id: 1, text: "bob was here", actor: annActor, admin: 1 })).result?.changes, 0, "nobody says who they are, or that they are an admin");
    // Not the app's SQL: refused before it runs, alone, in a batch, or filled in after.
    const theft = "UPDATE posts SET text = 'bob was here'";
    const no = /runs only the SQL written in its published code/;
    assert.match((await exec(bob, theft)).error!, no);
    assert.match((await send(bob, "sqlite/batch", { statements: [{ sql: ADD, params: { text: "b" } }, theft] })).error!, no);
    assert.match((await send(bob, "sqlite/exec", { sql: "{{ input.sql }}" }, "posts", { sql: theft })).error!, no);
    assert.match((await send(bob, "sqlite/query", { sql: "SELECT owner FROM posts" })).error!, no);
    assert.deepEqual(await texts(), ["ann's"]);
    assert.equal((await exec(ann, EDIT, { id: 1, text: "ann's own" })).result?.changes, 1);
    assert.deepEqual(await texts(), ["ann's own"]);
  });

  it("signed out, a visitor reads and saves nothing", async () => {
    assert.deepEqual((await query(nobody, LIST)).result?.rows, [{ id: 1, text: "ann's own", mine: null }]);
    assert.deepEqual((await query(nobody, MINE)).result?.rows, []);
    assert.match((await exec(nobody, LOVE, { id: 1 })).error!, /sign in first/);
  });

  it("two members are held to it as visitors are, and an admin moderates", async () => {
    assert.equal((await exec(member, ADD, { text: "mia's" })).result?.changes, 1);
    assert.equal((await exec(other, EDIT, { id: 2, text: "max was here", admin: 1 })).result?.changes, 0);
    assert.match((await exec(other, "DELETE FROM posts")).error!, /runs only the SQL written/);
    assert.equal((await exec(member, EDIT, { id: 2, text: "mia's own" })).result?.changes, 1);
    assert.equal((await exec(admin, EDIT, { id: 1, text: "(removed)" })).result?.changes, 1);
    assert.deepEqual(await texts(), ["(removed)", "mia's own"]);
  });

  it("a visitor's saves count against their day", async () => {
    let last: { error?: string } = {};
    for (let i = 0; i < 6 && !last.error; i++) last = await exec(ann, LOVE, { id: 1 });
    assert.match(last.error!, /visitor_limit:/);
    assert.ok((await query(ann, LIST)).result, "reading goes on");
  });

  it("an app that does not open its tables keeps them from visitors, and `data.visitors` needs tables", async () => {
    for (const who of [ann, nobody]) assert.match((await query(who, LIST, "closed")).error!, /does not open its tables to visitors/);
    assert.match((await exec(ann, LOVE, { id: 1 }, "closed")).error!, /does not open its tables to visitors/);
    assert.ok((await query(member, LIST, "closed")).result);
    const dir = join(root, "src", "none");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), "title: None\ndata: { visitors: true }\n");
    await writeFile(join(dir, "src", "App.tsx"), "export default function App() { return null; }\n");
    const built = await strut.apps.build(dir);
    assert.match(!built.ok ? built.errors.join("\n") : "", /data\.visitors: opens the app's own tables, which it does not have/);
  });

  it("an app that makes SQL while it runs goes on working for members, with a warning; a visitor sends none of it", async () => {
    assert.match(warnings["made"]!.join("\n"), /SQL made while the page runs: "SELECT \* FROM posts ORDER BY …"/);
    assert.ok((await query(member, "SELECT * FROM posts ORDER BY id", "made")).result);
    assert.match((await query(ann, "SELECT * FROM posts ORDER BY id", "made")).error!, /runs only the SQL written/);
  });

  it("says which changes any visitor can make: at the publish, and to the admin who puts it online", async () => {
    assert.deepEqual(warnings["posts"]!.filter((w) => w.includes("any signed-in visitor")).length, 1);
    assert.match(warnings["posts"]!.join("\n"), /"UPDATE posts SET loves = loves \+ 1 WHERE id = :id", which does not check who is asking/);
    assert.ok(!warnings["closed"]!.some((w) => w.includes("visitor")), "nothing to say of tables no visitor reaches");
    const needs = (await (await req("/public-view/needs?app=posts", { headers: { authorization: `Bearer ${KEY}` } })).json()) as PublicViewNeeds;
    assert.deepEqual(needs.app?.tables, { unowned: [LOVE] });
    const { makePublicCard } = await import("../public-view.js");
    const card = makePublicCard({ name: "posts" }, { needs, version: "v1", listed: false, visitors: { signIn: ["key"], set: true } });
    assert.deepEqual(card.fields!.find((f) => f.label === "Any signed-in visitor can change"), { label: "Any signed-in visitor can change", value: LOVE, danger: true });
    assert.equal(card.fields!.find((f) => f.label === "Its tables")?.value, "Open to visitors: anyone reads, whoever signs in saves");
  });
});
