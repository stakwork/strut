import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createInbox, INBOX_IN_MEMORY, INBOX_KEEP, INBOX_READ_MAX, type InboxMessage } from "./inbox.js";
import { createStrut, type Strut } from "./createStrut.js";
import { FileRunStore } from "./store.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import { openGraphBackend, type GraphBackend } from "./graph/backend.js";
import { GraphReader } from "./graph/search.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { testBackends } from "./graph/test-util.js";
import { isQuietType } from "./graph-writes.js";
import messageListStep from "./steps/lib/message/list.js";
import messageGetStep from "./steps/lib/message/get.js";
import messageUpdateStep from "./steps/lib/message/update.js";

type Msg = Record<string, any>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, read: () => T | undefined | Promise<T | undefined>, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function joinRoom(
  url: string,
  headers: Record<string, string>,
): Promise<{ ws: WebSocket; got: Msg[]; until: (what: string, pred: (m: Msg) => boolean) => Promise<Msg> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const got: Msg[] = [];
    ws.on("message", (data) => got.push(JSON.parse(String(data)) as Msg));
    ws.once("open", () => resolve({ ws, got, until: (what, pred) => waitFor(what, () => got.find(pred)) }));
    ws.once("unexpected-response", (_req, res) => reject(Object.assign(new Error(`refused ${res.statusCode}`), { status: res.statusCode })));
    ws.once("error", reject);
  });
}

const NO_SEEDS = {
  job: false,
  orchestrator: false,
  builder: false,
  browserWorkflows: false,
  privacyWorkflows: false,
  mediaWorkflows: false,
  views: false,
  concepts: false,
} as const;

describe("inbox store (in-memory fallback)", () => {
  it("isolates actors, supports dedupeKey upsert with advancing seq, and supports get/update", async () => {
    const delivered: InboxMessage[] = [];
    const inbox = createInbox(INBOX_IN_MEMORY, {
      origin: "https://strut.example.test/",
      onDeliver: (m) => delivered.push(m),
      gatherMs: 0,
    });
    try {
      assert.deepEqual(await inbox.list("alice"), { messages: [], cursor: "0" });
      assert.deepEqual(await inbox.changes("alice"), { cursor: "0", messages: [] });

      const r1 = await inbox.deliver({
        to: "alice",
        title: "Deploy waiting",
        summary: "PR #1430 needs approval",
        kind: "proposal",
        severity: "high",
        dedupeKey: "proposal:p1",
        pointer: { proposalId: "p1", jobId: null, session: "s1", about: null },
      });
      assert.equal(r1.created, true);
      assert.equal(r1.message.seq, 1);
      assert.equal(r1.message.origin, "https://strut.example.test");

      const r2 = await inbox.deliver({
        to: "bob",
        title: "Bob alert",
        kind: "alert",
        severity: "normal",
        dedupeKey: "proposal:p1",
      });
      assert.equal(r2.created, true);
      assert.equal(r2.message.seq, 2);
      assert.notEqual(r2.message.id, r1.message.id);

      const r3 = await inbox.deliver({
        to: "alice",
        title: "Deploy approved",
        summary: "PR #1430 approved and applied",
        kind: "proposal",
        severity: "normal",
        dedupeKey: "proposal:p1",
        pointer: { proposalId: "p1", jobId: null, session: "s1", about: null },
      });
      assert.equal(r3.created, false);
      assert.equal(r3.message.id, r1.message.id);
      assert.equal(r3.message.createdAt, r1.message.createdAt);
      assert.equal(r3.message.seq, 3);
      assert.equal(r3.message.title, "Deploy approved");
      assert.equal(delivered.length, 3);

      // Update status, readAt, tags, priorityScore, and meta in place.
      const readAt = "2026-12-20T12:00:00.000Z";
      const updated = await inbox.update("alice", r1.message.id, {
        status: "done",
        readAt,
        priorityScore: 0.9,
        tags: ["deploy", "urgent"],
        meta: { verdict: "notify", userFeedback: "wanted" },
      });
      assert.ok(updated);
      assert.equal(updated.status, "done");
      assert.equal(updated.readAt, readAt);
      assert.equal(updated.priorityScore, 0.9);
      assert.deepEqual(updated.tags, ["deploy", "urgent"]);
      assert.equal(updated.meta?.["verdict"], "notify");
      assert.equal(updated.meta?.["userFeedback"], "wanted");
      assert.equal(updated.seq, 4);

      // Wrong actor cannot read or update alice's message.
      assert.equal(await inbox.get("bob", r1.message.id), null);
      assert.equal(await inbox.update("bob", r1.message.id, { status: "archived" }), null);

      const got = await inbox.get("alice", r1.message.id);
      assert.ok(got);
      assert.equal(got.status, "done");
    } finally {
      await inbox.close();
    }
  });

  it("supports cursor=now, pagination, kind filtering, and long-poll wait", async () => {
    const inbox = createInbox(INBOX_IN_MEMORY, { gatherMs: 0 });
    try {
      await inbox.deliver({ to: "alice", title: "One", kind: "alert" });
      await inbox.deliver({ to: "alice", title: "Two", kind: "job" });
      await inbox.deliver({ to: "alice", title: "Three", kind: "alert" });

      const page1 = await inbox.list("alice", { limit: 2 });
      assert.equal(page1.more, true);
      assert.deepEqual(
        page1.messages.map((m) => m.title),
        ["Three", "Two"],
      );
      const page2 = await inbox.list("alice", { limit: 2, beforeSeq: page1.messages[1]!.seq });
      assert.equal(page2.more, undefined);
      assert.deepEqual(
        page2.messages.map((m) => m.title),
        ["One"],
      );
      const onlyJobs = await inbox.list("alice", { kind: "job" });
      assert.deepEqual(
        onlyJobs.messages.map((m) => m.title),
        ["Two"],
      );

      const c1 = await inbox.changes("alice", { cursor: "0", limit: 2 });
      assert.equal(c1.more, true);
      assert.equal(c1.cursor, "2");
      assert.deepEqual(
        c1.messages.map((m) => m.title),
        ["One", "Two"],
      );
      const c2 = await inbox.changes("alice", { cursor: c1.cursor, limit: 2 });
      assert.equal(c2.more, undefined);
      assert.equal(c2.cursor, "3");
      assert.deepEqual(
        c2.messages.map((m) => m.title),
        ["Three"],
      );

      const waiting = inbox.changes("alice", { cursor: "now", wait: 2000 });
      await sleep(30);
      await inbox.deliver({ to: "bob", title: "Ignored for alice" });
      await sleep(20);
      await inbox.deliver({ to: "alice", title: "Live wakeup", severity: "urgent" });
      const woken = await waiting;
      assert.equal(woken.messages.length, 1);
      assert.equal(woken.messages[0]!.title, "Live wakeup");
      assert.equal(woken.cursor, "5");
    } finally {
      await inbox.close();
    }
  });

  it("keeps a person's newest INBOX_KEEP messages; a cursor from before the dropped ones reads again with reset", async () => {
    const inbox = createInbox(INBOX_IN_MEMORY, { gatherMs: 0 });
    try {
      await inbox.deliver({ to: "bob", title: "Bob's only" });
      for (let i = 1; i <= INBOX_KEEP + 2; i++) await inbox.deliver({ to: "alice", title: `A${i}` });

      const all = await inbox.changes("alice", { cursor: "0", limit: 1 });
      assert.equal(all.reset, undefined);
      assert.equal(all.messages[0]!.title, "A3");
      const stale = await inbox.changes("alice", { cursor: "2", limit: 1 });
      assert.equal(stale.reset, true, "a cursor before a dropped message reads again");
      assert.equal(stale.messages[0]!.title, "A3");
      const current = await inbox.changes("alice", { cursor: "3", limit: 1 });
      assert.equal(current.reset, undefined, "a cursor at the newest dropped one missed nothing");
      assert.equal(current.messages[0]!.title, "A3");
      const listed = await inbox.list("alice", { limit: INBOX_READ_MAX });
      assert.equal(listed.messages.at(-1)!.title, `A${INBOX_KEEP + 2 - INBOX_READ_MAX + 1}`);

      assert.deepEqual(
        (await inbox.list("bob")).messages.map((m) => m.title),
        ["Bob's only"],
        "another person's inbox is untouched",
      );
    } finally {
      await inbox.close();
    }
  });
});

for (const tb of testBackends()) {
  describe(`graph-native inbox (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;

    before(async () => {
      b = await tb.open();
      if (b.kind === "neo4j") await seedStrutDomain(b);
    });

    after(async () => {
      if (b) await tb.close(b);
    });

    beforeEach(async () => {
      await tb.clear(b);
    });

    it("stores StrutMessage nodes, links FOR/FROM/ABOUT edges, upserts by dedupeKey, and updates in place", async () => {
      const inbox = createInbox(b, { origin: "https://box.example.test/", gatherMs: 0 });
      try {
        // Seed a Concept node to link via ABOUT.
        const concept = await b.nodes.write({ type: "Concept", data: { name: "Release Checklist", description: "Steps" } }, "create");

        const r1 = await inbox.deliver({
          to: "alice",
          title: "Deploy waiting",
          summary: "Check release checklist",
          kind: "job",
          severity: "high",
          dedupeKey: "job:release-1",
          sender: "tom",
          pointer: { jobId: "job-1", about: concept.ref_id },
          tags: ["release"],
          priorityScore: 0.75,
        });
        assert.equal(r1.created, true);
        assert.equal(r1.message.seq, 1);
        assert.equal(r1.message.origin, "https://box.example.test");
        assert.equal(r1.message.severity, "high");
        assert.equal(r1.message.sender, "tom");

        // Verify FOR, FROM, and ABOUT edges in the graph.
        const d = b.dialect;
        const forRows = await b.query(
          `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", ref_id: "$id" })}-[:\`FOR\`]->${d.node("p", "Person")}
           RETURN p.actor AS actor`,
          { ns: b.namespace, id: r1.message.id },
        );
        assert.equal(forRows.length, 1);
        assert.equal(forRows[0]!["actor"], "alice");

        const fromRows = await b.query(
          `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", ref_id: "$id" })}-[:\`FROM\`]->${d.node("p", "Person")}
           RETURN p.actor AS actor`,
          { ns: b.namespace, id: r1.message.id },
        );
        assert.equal(fromRows.length, 1);
        assert.equal(fromRows[0]!["actor"], "tom");

        const aboutRows = await b.query(
          `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", ref_id: "$id" })}-[:\`ABOUT\`]->(t)
           RETURN t.ref_id AS ref_id`,
          { ns: b.namespace, id: r1.message.id },
        );
        assert.equal(aboutRows.length, 1);
        assert.equal(aboutRows[0]!["ref_id"], concept.ref_id);

        // Same dedupeKey for another actor creates a separate StrutMessage node.
        const bobMsg = await inbox.deliver({
          to: "bob",
          title: "Bob release",
          kind: "job",
          severity: "info",
          dedupeKey: "job:release-1",
        });
        assert.equal(bobMsg.created, true);
        assert.notEqual(bobMsg.message.id, r1.message.id);
        assert.equal(bobMsg.message.severity, "info");

        // Upsert alice's dedupeKey preserves ref_id & createdAt and advances seq.
        const r2 = await inbox.deliver({
          to: "alice",
          title: "Deploy merged",
          kind: "job",
          severity: "normal",
          dedupeKey: "job:release-1",
          sender: "tom",
          pointer: { jobId: "job-1", about: concept.ref_id },
        });
        assert.equal(r2.created, false);
        assert.equal(r2.message.id, r1.message.id);
        assert.equal(r2.message.createdAt, r1.message.createdAt);
        assert.equal(r2.message.seq, 3);
        assert.equal(r2.message.summary, undefined, "omitted summary cleared on upsert");

        // Update verdict, feedback, readAt, status on the StrutMessage node in place.
        const readAt = "2026-12-20T15:00:00.000Z";
        const resolvedAt = "2026-12-20T15:05:00.000Z";
        const updated = await inbox.update("alice", r1.message.id, {
          status: "done",
          readAt,
          resolvedAt,
          priorityScore: 0.95,
          tags: ["release", "done"],
          meta: { verdict: "notify", verdictReason: "matched rule", deliveredVia: ["banner"], userFeedback: "wanted" },
        });
        assert.ok(updated);
        assert.equal(updated.id, r1.message.id);
        assert.equal(updated.status, "done");
        assert.equal(updated.readAt, readAt);
        assert.equal(updated.resolvedAt, resolvedAt);
        assert.equal(updated.priorityScore, 0.95);
        assert.deepEqual(updated.tags, ["release", "done"]);
        assert.equal(updated.meta?.["verdict"], "notify");
        assert.equal(updated.meta?.["userFeedback"], "wanted");
        assert.equal(updated.seq, 4);

        // Filter listRecords by status and unreadOnly.
        const doneList = await inbox.listRecords("alice", { status: "done" });
        assert.equal(doneList.messages.length, 1);
        assert.equal(doneList.messages[0]!.id, r1.message.id);

        const unreadList = await inbox.listRecords("alice", { unreadOnly: true });
        assert.equal(unreadList.messages.length, 0);
      } finally {
        await inbox.close();
      }
    });

    it("keeps StrutMessage out of untyped search and global /graph/changes, while typed search finds it", async () => {
      const inbox = createInbox(b, { gatherMs: 0 });
      try {
        // Quiet type rule for global /graph/changes.
        assert.equal(isQuietType("StrutMessage"), true);

        const note = await b.nodes.write({ type: "Concept", data: { name: "xylophone quarterly report", description: "searchable concept" } }, "create");
        const msg = await inbox.deliver({
          to: "alice",
          title: "xylophone quarterly report alert",
          summary: "raw inbox message should stay out of untyped memory search",
          kind: "alert",
          severity: "high",
        });

        if (b.kind === "neo4j") await b.bolt.run("CALL db.awaitIndexes(60)");

        // Untyped search finds the Concept and excludes StrutMessage.
        const untyped = await b.reader.search({ q: "xylophone quarterly", limit: 10 });
        assert.ok(untyped.nodes.some((r) => r.ref_id === note.ref_id), "untyped search finds Concept");
        assert.ok(!untyped.nodes.some((r) => r.ref_id === msg.message.id), "untyped search excludes StrutMessage");

        // Typed search for StrutMessage DOES find it.
        const typed = await b.reader.search({ q: "xylophone quarterly", types: ["StrutMessage"], limit: 10 });
        assert.ok(typed.nodes.some((r) => r.ref_id === msg.message.id), "typed search finds StrutMessage");
      } finally {
        await inbox.close();
      }
    });

    it("trims oldest live messages past keep and returns reset:true for stale cursors", async () => {
      const inbox = createInbox(b, { keep: 3, gatherMs: 0 });
      try {
        await inbox.deliver({ to: "bob", title: "Bob 1" }); // seq 1
        await inbox.deliver({ to: "alice", title: "A1" }); // seq 2 (will be dropped)
        await inbox.deliver({ to: "alice", title: "A2" }); // seq 3 (will be dropped)
        await inbox.deliver({ to: "alice", title: "A3" }); // seq 4
        await inbox.deliver({ to: "alice", title: "A4" }); // seq 5
        await inbox.deliver({ to: "alice", title: "A5" }); // seq 6

        const listed = await inbox.list("alice");
        assert.deepEqual(
          listed.messages.map((m) => m.title),
          ["A5", "A4", "A3"],
        );

        const stale = await inbox.changes("alice", { cursor: "2" });
        assert.equal(stale.reset, true);
        assert.deepEqual(
          stale.messages.map((m) => m.title),
          ["A3", "A4", "A5"],
        );

        const fresh = await inbox.changes("alice", { cursor: "3" });
        assert.equal(fresh.reset, undefined);
        assert.deepEqual(
          fresh.messages.map((m) => m.title),
          ["A3", "A4", "A5"],
        );
      } finally {
        await inbox.close();
      }
    });
  });
}

const ladybugSkip = testBackends().find((b) => b.kind === "ladybug")!.skip;

describe("LadybugDB inbox persistence across reopen and upgrade", { skip: ladybugSkip }, () => {
  it("persists StrutMessage nodes, seq cursor, and dropped watermark across reopen", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-inbox-lbug-reopen-"));
    try {
      const dbPath = join(dir, "graph.lbug");
      const b1 = await openGraphBackend({ kind: "ladybug", path: dbPath, skipBoot: true });
      const inbox1 = createInbox(b1, { origin: "https://local.peel", keep: 2, gatherMs: 0 });
      const m1 = await inbox1.deliver({ to: "alice", title: "First", dedupeKey: "k1" });
      const m2 = await inbox1.deliver({ to: "alice", title: "Second" });
      const m3 = await inbox1.deliver({ to: "alice", title: "Third" }); // drops First (seq 1)
      assert.equal(m1.message.seq, 1);
      assert.equal(m2.message.seq, 2);
      assert.equal(m3.message.seq, 3);
      await inbox1.close();
      await b1.close();

      // Reopen the same LadybugDB file — simulating restart.
      const b2 = await openGraphBackend({ kind: "ladybug", path: dbPath, skipBoot: true });
      const inbox2 = createInbox(b2, { origin: "https://local.peel", keep: 2, gatherMs: 0 });
      try {
        const noNew = await inbox2.changes("alice", { cursor: "3" });
        assert.equal(noNew.reset, undefined);
        assert.equal(noNew.cursor, "3");
        assert.deepEqual(noNew.messages, []);

        // Cursor before dropped seq 1 still triggers reset after restart.
        const stale = await inbox2.changes("alice", { cursor: "0" });
        assert.equal(stale.reset, undefined);
        assert.deepEqual(
          stale.messages.map((m) => m.title),
          ["Second", "Third"],
        );

        const m4 = await inbox2.deliver({ to: "alice", title: "Fourth" });
        assert.equal(m4.message.seq, 4, "seq continues monotonically after restart");
      } finally {
        await inbox2.close();
        await b2.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("automatically upgrades an older LadybugDB file lacking StrutMessage columns and FOR/FROM rel tables", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-inbox-lbug-upgrade-"));
    try {
      const dbPath = join(dir, "graph.lbug");
      const { loadLadybug } = await import("./graph/ladybug/db.js");
      const lbug = await loadLadybug();
      const rawDb = new lbug.Database(dbPath);
      const rawConn = new lbug.Connection(rawDb);
      // Create a minimal older Node table without StrutMessage columns or FOR/FROM rel tables.
      await rawConn.query("CREATE NODE TABLE Node(`ref_id` STRING PRIMARY KEY, `node_type` STRING, `title` STRING)");
      await rawConn.query("CREATE NODE TABLE Migration(`migration_id` STRING PRIMARY KEY, `executed_at` INT64)");
      await rawConn.close();
      await rawDb.close();

      // Opening via openGraphBackend automatically adds StrutMessage columns, FOR/FROM rel tables, and seeds StrutMessage.
      const b = await openGraphBackend({ kind: "ladybug", path: dbPath, skipBoot: true });
      const inbox = createInbox(b, { gatherMs: 0 });
      try {
        const res = await inbox.deliver({
          to: "alice",
          title: "Post-upgrade alert",
          summary: "Schema and rel tables upgraded automatically",
          kind: "alert",
          severity: "high",
          sender: "tom",
        });
        assert.equal(res.created, true);
        assert.equal(res.message.seq, 1);
        const got = await inbox.get("alice", res.message.id);
        assert.ok(got);
        assert.equal(got.title, "Post-upgrade alert");
      } finally {
        await inbox.close();
        await b.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("inbox HTTP endpoints, PATCH /inbox/:id, message/* steps, deliver step, and GET /rooms push", { skip: ladybugSkip }, () => {
  const saved = {
    api: process.env["STRUT_API_KEY"],
    peer: process.env["STRUT_PEER_KEY"],
    pub: process.env["STRUT_PUBLIC_URL"],
  };
  let dir: string;
  let strut: Strut;
  let graph: GraphBackend;
  let base: string;
  let tomToken: string;
  let bobToken: string;

  async function bootServer(dataDir: string): Promise<{ strut: Strut; graph: GraphBackend; base: string }> {
    const g = await openGraphBackend({ kind: "ladybug", path: join(dataDir, "graph.lbug"), skipBoot: true });
    const s = await createStrut({
      workspace: new GraphWorkspaceStore(g),
      store: new FileRunStore(join(dataDir, "runs")),
      dataDir,
      autoResume: false,
      seeds: NO_SEEDS,
    });
    const port = await s.listen(0, "127.0.0.1");
    return { strut: s, graph: g, base: `http://127.0.0.1:${port}` };
  }

  before(async () => {
    process.env["STRUT_API_KEY"] = "deploy-key";
    process.env["STRUT_PEER_KEY"] = "peer-key";
    process.env["STRUT_PUBLIC_URL"] = "https://stakwork.stadeum.test";
    dir = await mkdtemp(join(tmpdir(), "strut-inbox-http-"));
    const booted = await bootServer(dir);
    strut = booted.strut;
    graph = booted.graph;
    base = booted.base;

    const mint = async (actor: string): Promise<string> => {
      const res = await fetch(`${base}/peers/tokens`, {
        method: "POST",
        headers: { authorization: "Bearer deploy-key", "content-type": "application/json" },
        body: JSON.stringify({ actor }),
      });
      assert.equal(res.status, 200);
      return ((await res.json()) as { token: string }).token;
    };
    tomToken = await mint("tom-1");
    bobToken = await mint("bob-2");

    const wfRes = await fetch(`${base}/workflows`, {
      method: "POST",
      headers: { authorization: "Bearer deploy-key", "content-type": "application/json" },
      body: JSON.stringify({
        name: "alert-user",
        yaml: [
          "name: alert-user",
          "steps:",
          "  - id: send",
          "    type: deliver",
          "    config:",
          '      title: "{{ input.title }}"',
          '      summary: "{{ input.summary }}"',
          '      kind: "{{ input.kind }}"',
          '      severity: "{{ input.severity }}"',
          '      dedupeKey: "{{ input.dedupeKey }}"',
          "      pointer:",
          '        jobId: "{{ input.jobId }}"',
        ].join("\n"),
      }),
    });
    assert.equal(wfRes.status, 201);
  });

  after(async () => {
    await strut?.close();
    await sleep(100);
    await graph?.close();
    for (const [k, v] of [
      ["STRUT_API_KEY", saved.api],
      ["STRUT_PEER_KEY", saved.peer],
      ["STRUT_PUBLIC_URL", saved.pub],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("enforces auth boundaries on GET /inbox, GET /inbox/changes, and PATCH /inbox/:id", async () => {
    assert.equal((await fetch(`${base}/inbox`)).status, 401);
    assert.equal((await fetch(`${base}/inbox/changes`)).status, 401);
    assert.equal((await fetch(`${base}/inbox/nope`, { method: "PATCH", body: "{}" })).status, 401);

    assert.equal(
      (await fetch(`${base}/inbox`, { headers: { authorization: "Bearer peer-key", "x-strut-actor": "tom-1" } })).status,
      403,
    );
    assert.equal(
      (await fetch(`${base}/inbox/changes`, { headers: { authorization: "Bearer peer-key", "x-strut-actor": "tom-1" } })).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${base}/inbox/nope`, {
          method: "PATCH",
          headers: { authorization: "Bearer peer-key", "x-strut-actor": "tom-1", "content-type": "application/json" },
          body: JSON.stringify({ status: "done" }),
        })
      ).status,
      403,
    );

    assert.equal((await fetch(`${base}/inbox`, { headers: { authorization: "Bearer deploy-key" } })).status, 403);
    assert.equal(
      (await fetch(`${base}/inbox`, { headers: { authorization: "Bearer deploy-key", "x-strut-actor": "tom-1" } })).status,
      200,
    );

    assert.equal((await fetch(`${base}/inbox`, { headers: { authorization: `Bearer ${tomToken}` } })).status, 200);
    assert.equal((await fetch(`${base}/inbox/changes`, { headers: { authorization: `Bearer ${tomToken}` } })).status, 200);
  });

  it("delivers via workflow step with zero inbox.db, pushes over GET /rooms, supports PATCH /inbox/:id & message/* steps, and catches up across restart", async () => {
    const wsUrl = base.replace(/^http/, "ws") + "/rooms";
    const room = await joinRoom(wsUrl, { authorization: `Bearer ${tomToken}` });

    const run1 = await fetch(`${base}/workflows/alert-user/run`, {
      method: "POST",
      headers: {
        authorization: "Bearer deploy-key",
        "x-strut-actor": "tom-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        input: {
          title: "Build ready for review",
          summary: "Work item 1 passed tests.",
          kind: "job",
          severity: "high",
          dedupeKey: "job:job_42",
          jobId: "job_42",
        },
      }),
    });
    assert.equal(run1.status, 202);

    const pushed = await room.until("inbox.message frame", (m) => m["event"] === "inbox.message");
    assert.equal(pushed["message"]["title"], "Build ready for review");
    assert.equal(pushed["message"]["summary"], "Work item 1 passed tests.");
    assert.equal(pushed["message"]["kind"], "job");
    assert.equal(pushed["message"]["severity"], "high");
    assert.equal(pushed["message"]["dedupeKey"], "job:job_42");
    assert.equal(pushed["message"]["origin"], "https://stakwork.stadeum.test");
    assert.equal(pushed["message"]["pointer"]["jobId"], "job_42");
    const lastSeq: number = pushed["message"]["seq"];
    assert.ok(Number.isInteger(lastSeq) && lastSeq >= 1);

    // No SQLite inbox.db created on disk!
    assert.equal(existsSync(join(dir, "inbox.db")), false);

    // Bob's inbox is isolated and sees none of Tom's messages.
    const bobInbox = (await (await fetch(`${base}/inbox`, { headers: { authorization: `Bearer ${bobToken}` } })).json()) as {
      messages: Msg[];
    };
    assert.deepEqual(bobInbox.messages, []);

    // PATCH /inbox/:id updates verdict/feedback/readAt/status for Tom, 404 for Bob.
    const msgId: string = pushed["message"]["id"];
    const bobPatch = await fetch(`${base}/inbox/${encodeURIComponent(msgId)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });
    assert.equal(bobPatch.status, 404);

    const tomPatch = await fetch(`${base}/inbox/${encodeURIComponent(msgId)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${tomToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        status: "open",
        readAt: "2026-12-20T16:00:00.000Z",
        meta: { verdict: "notify", userFeedback: "wanted" },
      }),
    });
    assert.equal(tomPatch.status, 200);
    const patched = (await tomPatch.json()) as { message: Msg };
    assert.equal(patched.message["readAt"], "2026-12-20T16:00:00.000Z");
    assert.equal(patched.message["meta"]["verdict"], "notify");
    assert.equal(patched.message["meta"]["userFeedback"], "wanted");

    // Verify message/list, message/get, message/update lib steps directly.
    const stepCtx = { actor: "tom-1", services: strut.services } as any;
    const stepList = await messageListStep.run({ limit: 10 }, stepCtx);
    assert.equal(stepList.messages.length, 1);
    assert.equal(stepList.messages[0]["id"], msgId);

    const stepGet = await messageGetStep.run({ id: msgId }, stepCtx);
    assert.equal(stepGet.message?.["id"], msgId);

    const stepUpdated = await messageUpdateStep.run(
      { id: msgId, status: "done", resolvedAt: "2026-12-20T16:10:00.000Z", meta: { interactedAt: "2026-12-20T16:10:00.000Z" } },
      stepCtx,
    );
    assert.equal(stepUpdated.message["status"], "done");
    assert.equal(stepUpdated.message["meta"]["verdict"], "notify", "existing meta preserved on merge");
    assert.equal(stepUpdated.message["meta"]["interactedAt"], "2026-12-20T16:10:00.000Z");

    // Client disconnects.
    room.ws.close();
    await sleep(50);

    // While disconnected, update the same dedupeKey and deliver a second alert.
    await strut.inbox.deliver({
      to: "tom-1",
      title: "Build merged",
      summary: "Work item 1 was merged.",
      kind: "job",
      severity: "normal",
      dedupeKey: "job:job_42",
      pointer: { jobId: "job_42" },
    });
    await strut.inbox.deliver({
      to: "tom-1",
      title: "Urgent incident",
      kind: "alert",
      severity: "urgent",
    });

    // Restart the entire Strut server over the same LadybugDB graph!
    await strut.close();
    await graph.close();
    const restarted = await bootServer(dir);
    strut = restarted.strut;
    graph = restarted.graph;
    base = restarted.base;

    // Peel reconnects with its peer:person token and catches up from lastSeq with NO reset!
    const catchUpRes = await fetch(`${base}/inbox/changes?cursor=${lastSeq}`, {
      headers: { authorization: `Bearer ${tomToken}` },
    });
    assert.equal(catchUpRes.status, 200);
    const catchUp = (await catchUpRes.json()) as { cursor: string; reset?: true; messages: Msg[] };
    assert.equal(catchUp.reset, undefined, "persistent cursor must not reset across server restart");
    assert.equal(catchUp.messages.length, 2);
    assert.equal(catchUp.messages[0]!["id"], msgId, "dedupeKey update preserves id");
    assert.equal(catchUp.messages[0]!["title"], "Build merged");
    assert.equal(catchUp.messages[1]!["title"], "Urgent incident");
    assert.equal(catchUp.messages[1]!["severity"], "urgent");
    assert.equal(Number(catchUp.cursor), catchUp.messages[1]!["seq"]);

    // Verify GET /inbox returns newest first with matching cursor.
    const listRes = await fetch(`${base}/inbox`, {
      headers: { authorization: `Bearer ${tomToken}` },
    });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as { cursor: string; messages: Msg[] };
    assert.equal(listed.cursor, catchUp.cursor);
    assert.deepEqual(
      listed.messages.map((m) => m["title"]),
      ["Urgent incident", "Build merged"],
    );
  });

  it("leaves proposals to their own feed: a proposal is not copied into the inbox", async () => {
    const proposalsCap = (strut.services as Record<string, any>)["proposals"] as {
      propose: (p: Record<string, unknown>) => Promise<{ id: string }>;
    };
    const created = await proposalsCap.propose({
      step: "log",
      input: { message: "hello" },
      title: "Approve production deploy",
      by: { workflow: "deploy", runId: "r-prop-1", path: "deploy/step", actor: "bob-2", session: "bob-2/s1" },
    });
    const auth = { authorization: `Bearer ${bobToken}` };
    const feed = (await (await fetch(`${base}/proposals/changes`, { headers: auth })).json()) as { events: Msg[] };
    assert.ok(feed.events.some((e) => e["id"] === created.id && e["event"] === "created"), "the proposal feed has it");
    const inbox = (await (await fetch(`${base}/inbox?kind=proposal`, { headers: auth })).json()) as { messages: Msg[] };
    assert.deepEqual(inbox.messages, [], "the inbox does not");
  });
});
