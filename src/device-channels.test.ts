import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WebSocket } from "ws";
import { createStrut, type Strut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { kitForTests } from "./test-util/app-kit.js";
import { derivedChannelName, deviceChannelToken } from "./auth.js";
import { CHANNEL_MESSAGE_MAX_BYTES, CHANNEL_SEND_BURST } from "./channels.js";
import deviceTokenStep from "./steps/lib/channel/device-token.js";
import revokeStep from "./steps/lib/channel/revoke.js";

type Frame = Record<string, any>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, read: () => T | undefined, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = read();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

interface OpenWs {
  ws: WebSocket;
  got: Frame[];
  closed: Promise<number>;
  until: (what: string, pred: (f: Frame) => boolean) => Promise<Frame>;
  send: (frame: unknown) => void;
}

function openWs(url: string, headers: Record<string, string> = {}): Promise<OpenWs> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const got: Frame[] = [];
    let resolveClose!: (code: number) => void;
    const closed = new Promise<number>((r) => {
      resolveClose = r;
    });
    ws.on("message", (data) => got.push(JSON.parse(String(data)) as Frame));
    ws.on("close", (code) => resolveClose(code));
    ws.once("open", () =>
      resolve({
        ws,
        got,
        closed,
        until: (what, pred) => waitFor(what, () => got.find(pred)),
        send: (frame) => ws.send(JSON.stringify(frame)),
      }),
    );
    ws.once("unexpected-response", (_req, res) => reject(Object.assign(new Error(`refused ${res.statusCode}`), { status: res.statusCode })));
    ws.once("error", reject);
  });
}

const statusOf = (url: string) =>
  openWs(url).then(
    ({ ws }) => {
      ws.close();
      return 101;
    },
    (err: { status?: number }) => err.status,
  );

const QUIET = {
  scheduler: false,
  serveUi: false,
  enableChat: false,
  job: false,
  orchestrator: false,
  builder: false,
  browserWorkflows: false,
  privacyWorkflows: false,
  mediaWorkflows: false,
  views: false,
  concepts: false,
} as const;

describe("external device channel bridge", () => {
  const savedApi = process.env["STRUT_API_KEY"];
  let dir: string;
  let strut: Strut;
  let base: string;

  before(async () => {
    process.env["STRUT_API_KEY"] = "deploy-key";
    dir = await mkdtemp(join(tmpdir(), "strut-devch-"));
    strut = await createStrut({ workspace: new WorkspaceManager(join(dir, "ws")), store: new MemoryRunStore(), kit: await kitForTests(), ...QUIET });
    const src = join(dir, "src", "mower-cockpit");
    for (const [rel, text] of Object.entries({
      "app.yaml": "title: Mower Cockpit\n",
      "src/App.tsx": "export default function App() { return <p>cockpit</p>; }\n",
    })) {
      await mkdir(join(src, dirname(rel)), { recursive: true });
      await writeFile(join(src, rel), text, "utf8");
    }
    const published = await strut.apps.publish(src, "mower-cockpit", { surface: "person" });
    assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));
    base = `127.0.0.1:${await strut.listen(0, "127.0.0.1")}`;
  });

  after(async () => {
    await strut.close();
    await rm(dir, { recursive: true, force: true });
    if (savedApi === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = savedApi;
  });

  it("refuses missing, invalid, expired tokens and non-WS HTTP GET", async () => {
    assert.equal(await statusOf(`ws://${base}/channels/device`), 401);
    assert.equal(await statusOf(`ws://${base}/channels/device?token=not-valid`), 401);
    const expired = deviceChannelToken({ app: "mower-cockpit", channel: "ch1", device: "mower-01" }, -1000).token;
    assert.equal(await statusOf(`ws://${base}/channels/device?token=${encodeURIComponent(expired)}`), 401);

    const valid = deviceChannelToken({ app: "mower-cockpit", channel: "ch1", device: "mower-01" }, 60_000).token;
    const httpRes = await fetch(`http://${base}/channels/device?token=${encodeURIComponent(valid)}`);
    assert.equal(httpRes.status, 426);
  });

  it("bridges operator cmd/hold <-> device telemetry stamped from: { device }, and scopes device to one channel", async () => {
    const scope = "mower:inc-1:1";
    const channel = derivedChannelName("mower-cockpit", scope);
    const { token } = deviceChannelToken({ app: "mower-cockpit", version: "v1", channel, device: "mower-sim-01", epoch: 1 }, 60_000);

    // Mint operator ticket
    const ticketRes = await fetch(`http://${base}/apps/mower-cockpit/channel-ticket`, {
      method: "POST",
      headers: { authorization: "Bearer deploy-key", "content-type": "application/json", "x-strut-actor": "alice" },
      body: JSON.stringify({ version: "v1" }),
    });
    assert.equal(ticketRes.status, 200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const op = await openWs(`ws://${base}/channels?ticket=${encodeURIComponent(ticket)}`);
    const dev = await openWs(`ws://${base}/channels/device?token=${encodeURIComponent(token)}`);

    try {
      // Device auto-joins its single channel
      const devJoined = await dev.until("device joined", (f) => f["op"] === "joined" && f["channel"] === channel);
      assert.equal(devJoined["channel"], channel);

      // Operator joins same derived channel and sees device in members
      op.send({ op: "join", channel });
      const opJoined = await op.until("op joined", (f) => f["op"] === "joined" && f["channel"] === channel);
      assert.ok((opJoined["members"] as Array<{ device?: string }>).some((m) => m.device === "mower-sim-01"));

      // Operator sends cmd -> device receives it stamped with actor
      op.send({ op: "send", channel, messages: [{ key: "cmd", data: { seq: 1, t: 1000, linear: 0.5, angular: -0.2, hold: false } }] });
      const gotCmd = await dev.until("device cmd", (f) => f["op"] === "message" && f["message"]?.key === "cmd");
      assert.equal(gotCmd["message"].from.actor, "alice");
      assert.equal(gotCmd["message"].data.linear, 0.5);

      // Device sends telemetry -> operator receives it stamped strictly as { device: "mower-sim-01" }
      dev.send({ op: "send", messages: [{ key: "telemetry", data: { seq: 1, mode: "manual", stuck: true, pose: { x: 0, y: 2.2, yaw: 0 } } }] });
      const gotTel = await op.until("op telemetry", (f) => f["op"] === "message" && f["message"]?.key === "telemetry");
      assert.deepEqual(gotTel["message"].from, { device: "mower-sim-01" });
      assert.equal(gotTel["message"].data.mode, "manual");

      // Device attempting to touch another channel is refused
      dev.send({ op: "join", channel: "other-room" });
      const scopeErr = await dev.until("scope error", (f) => f["op"] === "error" && String(f["error"]).includes("scoped to channel"));
      assert.ok(scopeErr);
    } finally {
      op.ws.close();
      dev.ws.close();
    }
  });

  it("enforces 8 KB payload cap and 30 Hz rate limit on device sockets", async () => {
    const channel = derivedChannelName("mower-cockpit", "mower:limits:1");
    const { token } = deviceChannelToken({ app: "mower-cockpit", version: "v1", channel, device: "mower-lim-01", epoch: 1 }, 60_000);
    const dev = await openWs(`ws://${base}/channels/device?token=${encodeURIComponent(token)}`);
    try {
      await dev.until("device joined", (f) => f["op"] === "joined");

      // 8 KB payload cap
      const huge = "x".repeat(CHANNEL_MESSAGE_MAX_BYTES + 200);
      dev.send({ op: "send", messages: [{ key: "telemetry", data: { blob: huge } }] });
      const sizeErr = await dev.until("size error", (f) => f["op"] === "error" && String(f["error"]).includes("CHANNEL_MESSAGE_MAX_BYTES"));
      assert.ok(sizeErr);

      // 30 Hz rate limit (burst = 60)
      for (let i = 0; i < CHANNEL_SEND_BURST + 5; i++) {
        dev.send({ op: "send", messages: [{ key: "telemetry", data: { seq: i } }] });
      }
      const rateErr = await dev.until("rate error", (f) => f["op"] === "error" && String(f["error"]).includes("CHANNEL_SEND_RATE"));
      assert.ok(rateErr);
    } finally {
      dev.ws.close();
    }
  });

  it("immediately disconnects device on token expiry and on epoch rotation (and cuts off prior operator on channel/revoke)", async () => {
    // 1. Short TTL token disconnects immediately upon expiry
    const expCh = derivedChannelName("mower-cockpit", "mower:exp:1");
    const { token: shortToken } = deviceChannelToken({ app: "mower-cockpit", version: "v1", channel: expCh, device: "mower-exp-01", epoch: 1 }, 180);
    const expDev = await openWs(`ws://${base}/channels/device?token=${encodeURIComponent(shortToken)}`);
    await expDev.until("exp joined", (f) => f["op"] === "joined");
    const t0 = Date.now();
    await expDev.closed;
    assert.ok(Date.now() - t0 < 1500, "device socket should close promptly on token expiry");

    // 2. Epoch rotation via channel/device-token disconnects old device socket, and channel/revoke kicks prior operator
    const scope1 = "mower:rot:1";
    const scope2 = "mower:rot:2";
    const ch1 = derivedChannelName("mower-cockpit", scope1);
    const ctx = {
      app: { name: "mower-cockpit", version: "v1" },
      services: { channels: strut.channels },
    } as any;

    const minted1 = (await deviceTokenStep.run({ device: "mower-rot-01", scope: scope1, epoch: 1, ttlSec: 60, revokePrior: true }, ctx)) as {
      token: string;
      channel: string;
    };
    assert.equal(minted1.channel, ch1);

    const ticketRes = await fetch(`http://${base}/apps/mower-cockpit/channel-ticket`, {
      method: "POST",
      headers: { authorization: "Bearer deploy-key", "content-type": "application/json", "x-strut-actor": "old-operator" },
      body: JSON.stringify({ version: "v1" }),
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const oldOp = await openWs(`ws://${base}/channels?ticket=${encodeURIComponent(ticket)}`);
    const dev1 = await openWs(`ws://${base}/channels/device?token=${encodeURIComponent(minted1.token)}`);

    try {
      await dev1.until("dev1 joined", (f) => f["op"] === "joined");
      oldOp.send({ op: "join", channel: ch1 });
      await oldOp.until("oldOp joined", (f) => f["op"] === "joined");

      // Advance epoch to 2 -> dev1 is immediately disconnected
      const minted2 = (await deviceTokenStep.run({ device: "mower-rot-01", scope: scope2, epoch: 2, ttlSec: 60, revokePrior: true }, ctx)) as {
        token: string;
        channel: string;
      };
      assert.notEqual(minted2.channel, ch1);
      await dev1.closed;

      // Revoke epoch 1 channel -> oldOp receives revocation error and can no longer send to ch1
      const rev = (await revokeStep.run({ scope: scope1, reason: "epoch rotated" }, ctx)) as { disconnected: number };
      assert.ok(rev.disconnected >= 1);
      const opErr = await oldOp.until("oldOp revoked", (f) => f["op"] === "error" && String(f["error"]).includes("epoch rotated"));
      assert.ok(opErr);
      oldOp.send({ op: "send", channel: ch1, messages: [{ key: "cmd", data: { seq: 99, linear: 1, angular: 0 } }] });
      const sendRefused = await oldOp.until("oldOp send refused", (f) => f["op"] === "error" && String(f["error"]).includes("join the channel"));
      assert.ok(sendRefused);
    } finally {
      oldOp.ws.close();
      dev1.ws.close();
    }
  });
});
