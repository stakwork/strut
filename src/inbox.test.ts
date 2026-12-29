import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createInbox, inboxPath, INBOX_IN_MEMORY, INBOX_KEEP, INBOX_READ_MAX, type InboxMessage } from "./inbox.js";
import { createStrut, type Strut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { FileRunStore } from "./store.js";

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

describe("inbox store", () => {
  it("opens lazily on disk, isolates actors, and supports dedupeKey upsert with advancing seq", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-inbox-unit-"));
    try {
      const dbFile = inboxPath(dir);
      const delivered: InboxMessage[] = [];
      const inbox = createInbox(dbFile, {
        origin: "https://strut.example.test/",
        onDeliver: (m) => delivered.push(m),
        gatherMs: 0,
      });

      // Reading before any write creates no database file on disk.
      const emptyList = await inbox.list("alice");
      assert.deepEqual(emptyList, { messages: [], cursor: "0" });
      const emptyChanges = await inbox.changes("alice");
      assert.deepEqual(emptyChanges, { cursor: "0", messages: [] });
      assert.equal(existsSync(dbFile), false);

      // Deliver initial messages to alice and bob.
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
      assert.equal(existsSync(dbFile), true);

      const r2 = await inbox.deliver({
        to: "bob",
        title: "Bob alert",
        kind: "alert",
        severity: "normal",
        dedupeKey: "proposal:p1", // Same dedupeKey, different actor -> separate record
      });
      assert.equal(r2.created, true);
      assert.equal(r2.message.seq, 2);
      assert.notEqual(r2.message.id, r1.message.id);

      // Upsert alice's proposal:p1 -> keeps id and createdAt, advances seq to 3.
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

      // Alice's list has 1 deduplicated item; Bob's has 1.
      const aliceList = await inbox.list("alice");
      assert.equal(aliceList.messages.length, 1);
      assert.equal(aliceList.messages[0]!.id, r1.message.id);
      assert.equal(aliceList.messages[0]!.seq, 3);
      assert.equal(aliceList.cursor, "3");

      const bobList = await inbox.list("bob");
      assert.equal(bobList.messages.length, 1);
      assert.equal(bobList.messages[0]!.id, r2.message.id);

      // Changes since cursor "1" for alice sees the updated message at seq 3.
      const diff = await inbox.changes("alice", { cursor: "1" });
      assert.equal(diff.reset, undefined);
      assert.equal(diff.cursor, "3");
      assert.equal(diff.messages.length, 1);
      assert.equal(diff.messages[0]!.title, "Deploy approved");

      await inbox.close();

      // Re-open the same file (simulating server restart): sequence cursor persists!
      const reopened = createInbox(dbFile, { origin: "https://strut.example.test", gatherMs: 0 });
      const noNew = await reopened.changes("alice", { cursor: "3" });
      assert.equal(noNew.reset, undefined);
      assert.equal(noNew.cursor, "3");
      assert.deepEqual(noNew.messages, []);

      const r4 = await reopened.deliver({
        to: "alice",
        title: "Job finished",
        kind: "job",
        severity: "info",
      });
      assert.equal(r4.message.seq, 4);

      const caughtUp = await reopened.changes("alice", { cursor: "3" });
      assert.equal(caughtUp.reset, undefined);
      assert.equal(caughtUp.cursor, "4");
      assert.equal(caughtUp.messages.length, 1);
      assert.equal(caughtUp.messages[0]!.id, r4.message.id);

      // Invalid or future cursor resets cleanly.
      const bad = await reopened.changes("alice", { cursor: "999" });
      assert.equal(bad.reset, true);
      assert.equal(bad.messages.length, 2);
      assert.deepEqual(
        bad.messages.map((m) => m.seq),
        [3, 4],
      );

      await reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports cursor=now, pagination, kind filtering, and long-poll wait", async () => {
    const inbox = createInbox(INBOX_IN_MEMORY, { gatherMs: 0 });
    try {
      await inbox.deliver({ to: "alice", title: "One", kind: "alert" });
      await inbox.deliver({ to: "alice", title: "Two", kind: "job" });
      await inbox.deliver({ to: "alice", title: "Three", kind: "alert" });

      // List pagination (newest first) + kind filter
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

      // Changes pagination (oldest first)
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

      // Long-poll with cursor=now wakes on matching actor delivery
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

  it("drops the proposal copies an earlier build wrote, once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-inbox-copies-"));
    try {
      const file = inboxPath(dir);
      // A store as that build left it: a proposal copy beside other messages.
      const old = createInbox(file, { gatherMs: 0 });
      await old.deliver({ to: "bob", title: "Alert", kind: "alert" });
      await old.deliver({ to: "bob", title: "Copied proposal", kind: "proposal", dedupeKey: "proposal:p1", pointer: { proposalId: "p1", status: "pending" } });
      await old.deliver({ to: "bob", title: "A workflow's own", kind: "proposal", dedupeKey: "proposal:p2", sender: "tom" });
      await old.close();
      const { DatabaseSync } = await import("node:sqlite");
      const raw = new DatabaseSync(file);
      raw.exec("DELETE FROM inbox_meta WHERE k = 'proposal-copies-dropped'");
      raw.close();

      const inbox = createInbox(file, { gatherMs: 0 });
      assert.deepEqual(
        (await inbox.list("bob")).messages.map((m) => m.title),
        ["A workflow's own", "Alert"],
      );
      // Once: a message of that shape delivered now survives a reopen.
      await inbox.deliver({ to: "bob", title: "Delivered later", kind: "proposal", dedupeKey: "proposal:p3" });
      await inbox.close();
      const again = createInbox(file, { gatherMs: 0 });
      assert.equal((await again.list("bob")).messages[0]!.title, "Delivered later");
      await again.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a person's newest INBOX_KEEP messages; a cursor from before the dropped ones reads again with reset", async () => {
    const inbox = createInbox(INBOX_IN_MEMORY, { gatherMs: 0 });
    try {
      await inbox.deliver({ to: "bob", title: "Bob's only" }); // seq 1
      // seq 2 … INBOX_KEEP + 3: the first two of alice's go.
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

describe("inbox HTTP endpoints, deliver step, peer:person tokens, and GET /rooms push", () => {
  const saved = {
    api: process.env["STRUT_API_KEY"],
    peer: process.env["STRUT_PEER_KEY"],
    pub: process.env["STRUT_PUBLIC_URL"],
  };
  let dir: string;
  let strut: Strut;
  let base: string;
  let tomToken: string;
  let bobToken: string;

  async function bootServer(dataDir: string): Promise<{ strut: Strut; base: string }> {
    const s = await createStrut({
      workspace: new WorkspaceManager(join(dataDir, "workspace")),
      store: new FileRunStore(join(dataDir, "runs")),
      dataDir,
      autoResume: false,
      seeds: NO_SEEDS,
    });
    const port = await s.listen(0, "127.0.0.1");
    return { strut: s, base: `http://127.0.0.1:${port}` };
  }

  before(async () => {
    process.env["STRUT_API_KEY"] = "deploy-key";
    process.env["STRUT_PEER_KEY"] = "peer-key";
    process.env["STRUT_PUBLIC_URL"] = "https://stakwork.stadeum.test";
    dir = await mkdtemp(join(tmpdir(), "strut-inbox-http-"));
    const booted = await bootServer(dir);
    strut = booted.strut;
    base = booted.base;

    // Mint peer:person tokens for tom and bob (as linked Peel clients hold).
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

    // Publish a workflow using the `deliver` core step.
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

  it("enforces auth boundaries on GET /inbox and GET /inbox/changes", async () => {
    // Unauthenticated -> 401
    assert.equal((await fetch(`${base}/inbox`)).status, 401);
    assert.equal((await fetch(`${base}/inbox/changes`)).status, 401);

    // Plain peer key (even with x-strut-actor) -> 403
    assert.equal(
      (await fetch(`${base}/inbox`, { headers: { authorization: "Bearer peer-key", "x-strut-actor": "tom-1" } })).status,
      403,
    );
    assert.equal(
      (await fetch(`${base}/inbox/changes`, { headers: { authorization: "Bearer peer-key", "x-strut-actor": "tom-1" } })).status,
      403,
    );

    // Full key without actor -> 403; with x-strut-actor -> 200
    assert.equal((await fetch(`${base}/inbox`, { headers: { authorization: "Bearer deploy-key" } })).status, 403);
    assert.equal(
      (await fetch(`${base}/inbox`, { headers: { authorization: "Bearer deploy-key", "x-strut-actor": "tom-1" } })).status,
      200,
    );

    // peer:person token -> 200
    assert.equal((await fetch(`${base}/inbox`, { headers: { authorization: `Bearer ${tomToken}` } })).status, 200);
    assert.equal((await fetch(`${base}/inbox/changes`, { headers: { authorization: `Bearer ${tomToken}` } })).status, 200);
  });

  it("delivers via workflow step, pushes compact envelope over GET /rooms to peer:person, and catches up across disconnect and server restart", async () => {
    const wsUrl = base.replace(/^http/, "ws") + "/rooms";
    const room = await joinRoom(wsUrl, { authorization: `Bearer ${tomToken}` });

    // Run `alert-user` workflow as tom-1.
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

    // Connected Peel client receives the compact envelope over GET /rooms.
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

    // Bob's inbox is isolated and sees none of Tom's messages.
    const bobInbox = (await (await fetch(`${base}/inbox`, { headers: { authorization: `Bearer ${bobToken}` } })).json()) as {
      messages: Msg[];
    };
    assert.deepEqual(bobInbox.messages, []);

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

    // Restart the entire Strut server over the same dataDir!
    await strut.close();
    const restarted = await bootServer(dir);
    strut = restarted.strut;
    base = restarted.base;

    // Peel reconnects with its peer:person token and catches up from lastSeq with NO reset!
    const catchUpRes = await fetch(`${base}/inbox/changes?cursor=${lastSeq}`, {
      headers: { authorization: `Bearer ${tomToken}` },
    });
    assert.equal(catchUpRes.status, 200);
    const catchUp = (await catchUpRes.json()) as { cursor: string; reset?: true; messages: Msg[] };
    assert.equal(catchUp.reset, undefined, "persistent cursor must not reset across server restart");
    assert.equal(catchUp.messages.length, 2);
    assert.equal(catchUp.messages[0]!["id"], pushed["message"]["id"], "dedupeKey update preserves id");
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
