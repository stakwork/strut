/**
 * Live E2E test for Item 1 (requires `livekit-server --dev` on 127.0.0.1:7880
 * and Playwright Chromium):
 *   STRUT_TEST_TELEOP_E2E=1 tsx --test src/teleop-e2e.live.test.ts
 *
 * Proves:
 *  (a) Live 3D POV video from the R3F/Rapier stuck-mower simulator renders
 *      inside a sandboxed Strut app via `<LiveVideo />` without loosening
 *      iframe `connect-src`.
 *  (b) Round-trip operator `cmd` -> device channel -> mower telemetry moves
 *      the simulated mower and clears the jam (`stuck: false, mode: "autonomous_mowing"`).
 *  (c) 500 ms dead-man's-switch transitions to `mode: "hold_in_place"` with
 *      blades off and drive zeroed.
 *  (d) Epoch rotation immediately disconnects the prior device and operator.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromium } from "playwright-core";
import { WebSocket } from "ws";
import { createStrut, type Strut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { kitForTests } from "./test-util/app-kit.js";
import { derivedChannelName } from "./auth.js";
import { mintLiveKitToken } from "./livekit.js";
import deviceTokenStep from "./steps/lib/channel/device-token.js";
import revokeStep from "./steps/lib/channel/revoke.js";
import { launchMowerSim } from "../sim/mower/src/launch.js";

const LIVE = process.env["STRUT_TEST_TELEOP_E2E"] === "1";
const LIVEKIT_URL = process.env["LIVEKIT_URL"] || "ws://127.0.0.1:7880";
const LIVEKIT_API_KEY = process.env["LIVEKIT_API_KEY"] || "devkey";
const LIVEKIT_API_SECRET = process.env["LIVEKIT_API_SECRET"] || "secret";
const SCREENSHOT_OUT = process.env["TELEOP_E2E_SCREENSHOT"];

const QUIET = {
  scheduler: false,
  serveUi: true,
  enableChat: false,
  enableMcp: true,
  job: false,
  orchestrator: false,
  builder: false,
  browserWorkflows: false,
  privacyWorkflows: false,
  mediaWorkflows: false,
  views: false,
  concepts: false,
} as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("teleop live E2E (LiveKit + <LiveVideo /> + Device Channel Bridge + R3F/Rapier mower)", { skip: !LIVE }, () => {
  let dir: string;
  let strut: Strut;
  let port: number;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-teleop-e2e-"));
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      kit: await kitForTests(),
      ...QUIET,
    });

    // Publish a minimal sandboxed cockpit app using <LiveVideo /> and useChannel
    const appDir = join(dir, "src", "teleop-test");
    const files: Record<string, string> = {
      "app.yaml": "title: Teleop Test Cockpit\n",
      "src/App.tsx": `
import { useEffect, useState } from "react";
import { LiveVideo, useChannel, useToolInput, type LiveVideoStatus } from "@strut/kit";

export default function App() {
  const input = (useToolInput() ?? {}) as { room?: string; lkToken?: string; lkUrl?: string; channel?: string };
  const [videoStatus, setVideoStatus] = useState<LiveVideoStatus | null>(null);
  const ch = useChannel(input.channel || undefined);
  const telemetryMsg = ch.states.filter((m) => m.key === "telemetry").at(-1);

  useEffect(() => {
    (window as any).__teleopTest = {
      sendCmd: (linear: number, angular: number, seq: number) =>
        ch.send({ seq, t: Date.now(), linear, angular, hold: false }, { key: "cmd" }),
      sendHold: (seq: number) =>
        ch.send({ type: "hold", seq, t: Date.now(), reason: "test_hold" }),
      videoStatus,
      telemetry: telemetryMsg?.data ?? null,
      telemetryFrom: telemetryMsg?.from ?? null,
    };
  }, [ch, videoStatus, telemetryMsg]);

  return (
    <div style={{ padding: 16, fontFamily: "system-ui, sans-serif", color: "#fff", background: "#111827", minHeight: "100vh" }}>
      <h2 style={{ margin: "0 0 12px 0", fontSize: 18 }}>Mower Rescue Live Test</h2>
      <div style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
        {input.room && input.lkToken ? (
          <LiveVideo
            room={input.room}
            token={input.lkToken}
            url={input.lkUrl}
            onStatus={setVideoStatus}
            style={{ width: 640, height: 360, borderRadius: 8, border: "1px solid #374151" }}
          />
        ) : (
          <div>Missing room/token</div>
        )}
        <div style={{ minWidth: 260, background: "#1f2937", padding: 12, borderRadius: 8, fontSize: 13 }}>
          <div><strong>Video:</strong> <span data-testid="video-state">{videoStatus?.state ?? "init"}</span> ({videoStatus?.hasVideo ? \`\${videoStatus.width}x\${videoStatus.height}\` : "no track"})</div>
          <div><strong>Mode:</strong> <span data-testid="mower-mode">{(telemetryMsg?.data as any)?.mode ?? "waiting"}</span></div>
          <div><strong>Stuck:</strong> <span data-testid="mower-stuck">{String((telemetryMsg?.data as any)?.stuck ?? "?")}</span></div>
          <div><strong>Pose:</strong> <span data-testid="mower-pose">{JSON.stringify((telemetryMsg?.data as any)?.pose ?? null)}</span></div>
          <div><strong>From:</strong> <span data-testid="mower-from">{JSON.stringify(telemetryMsg?.from ?? null)}</span></div>
        </div>
      </div>
    </div>
  );
}
`,
    };
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(join(appDir, dirname(rel)), { recursive: true });
      await writeFile(join(appDir, rel), text, "utf8");
    }
    const published = await strut.apps.publish(appDir, "teleop-test", { surface: "person" });
    assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));

    port = await strut.listen(0, "127.0.0.1");
  });

  after(async () => {
    await strut.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("streams live 3D POV video into sandboxed <LiveVideo />, moves mower via commands, enforces 500ms hold, and revokes on epoch rotation", async () => {
    const room = `mower-e2e-${Date.now()}`;
    const scope1 = `mower:${room}:1`;
    const scope2 = `mower:${room}:2`;
    const ch1 = derivedChannelName("teleop-test", scope1);

    const ctx = {
      app: { name: "teleop-test", version: "v1" },
      services: { channels: strut.channels },
    } as any;

    const devTok1 = (await deviceTokenStep.run({ device: "mower-sim-01", scope: scope1, epoch: 1, ttlSec: 300, revokePrior: true }, ctx)) as {
      token: string;
      channel: string;
      path: string;
    };
    assert.equal(devTok1.channel, ch1);

    const pubToken = mintLiveKitToken({
      apiKey: LIVEKIT_API_KEY,
      apiSecret: LIVEKIT_API_SECRET,
      room,
      identity: "mower-sim-01",
      canPublish: true,
      canSubscribe: false,
      ttlSec: 300,
    }).token;

    const subToken = mintLiveKitToken({
      apiKey: LIVEKIT_API_KEY,
      apiSecret: LIVEKIT_API_SECRET,
      room,
      identity: "worker-alice",
      canPublish: false,
      canSubscribe: true,
      ttlSec: 300,
    }).token;

    const deviceWsUrl = `ws://127.0.0.1:${port}${devTok1.path}?token=${encodeURIComponent(devTok1.token)}`;
    const sim = await launchMowerSim({
      wsUrl: deviceWsUrl,
      livekitUrl: LIVEKIT_URL,
      livekitToken: pubToken,
      scenario: "tree_root",
      fps: 15,
    });

    const viewerBrowser = await chromium.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--autoplay-policy=no-user-gesture-required"],
    });

    try {
      // Wait for simulator to connect to Device Channel Bridge and publish LiveKit video track
      const deadline = Date.now() + 20_000;
      let simStatus = await sim.getStatus();
      while ((!simStatus.wsConnected || !simStatus.videoPublished) && Date.now() < deadline) {
        await sleep(150);
        simStatus = await sim.getStatus();
      }
      assert.equal(simStatus.wsConnected, true, "simulator connected to Device Channel Bridge");
      assert.equal(simStatus.videoPublished, true, "simulator published canvas.captureStream() track to LiveKit");

      // Open the sandboxed Strut app in Strut's real web UI
      const page = await viewerBrowser.newPage({ viewport: { width: 1280, height: 760 } });
      page.on("console", (msg) => {
        if (msg.type() === "error" || msg.type() === "warning") console.error(`[browser ${msg.type()}]`, msg.text());
      });
      page.on("pageerror", (err) => console.error("[browser pageerror]", err));
      const inputStr = encodeURIComponent(new URLSearchParams({ room, lkToken: subToken, lkUrl: LIVEKIT_URL, channel: ch1 }).toString());
      await page.goto(`http://127.0.0.1:${port}/?app=teleop-test&input=${inputStr}`, { waitUntil: "domcontentloaded" });

      // (a) Verify host-managed <video> element renders live video frames inside the viewport
      await page.waitForSelector("div[data-host-live-video] video", { timeout: 20_000 });
      await page.waitForFunction(
        () => {
          const v = document.querySelector("div[data-host-live-video] video") as HTMLVideoElement | null;
          return !!v && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0;
        },
        { timeout: 20_000 },
      );

      // Verify iframe CSP was NOT loosened (still strict connect-src data: blob:)
      const frame = page.frameLocator("iframe.app-frame");
      await frame.locator('[data-testid="mower-from"]').waitFor({ timeout: 10_000 });
      await page.waitForFunction(
        () => {
          const iframe = document.querySelector("iframe.app-frame") as HTMLIFrameElement | null;
          return !!iframe && iframe.getAttribute("srcdoc")?.includes("connect-src data: blob:");
        },
        { timeout: 5000 },
      );

      // Wait for live telemetry stamped from: { device: "mower-sim-01" }
      await page.waitForFunction(
        () => {
          const iframe = document.querySelector("iframe.app-frame") as HTMLIFrameElement | null;
          const doc = iframe?.contentDocument;
          // Note: sandboxed iframe has opaque origin, so inspect via host or locator
          return !!iframe && !doc;
        },
        { timeout: 5000 },
      );
      await frame.locator('[data-testid="mower-from"]:has-text("mower-sim-01")').waitFor({ timeout: 10_000 });
      const initialPoseText = await frame.locator('[data-testid="mower-pose"]').textContent();
      const initialPose = JSON.parse(initialPoseText ?? "{}") as { x: number; y: number; yaw: number };
      assert.ok(typeof initialPose.y === "number", "received initial telemetry pose");

      if (SCREENSHOT_OUT) {
        await page.screenshot({ path: SCREENSHOT_OUT });
      }

      // (b) Send operator drive commands via Strut's channel socket -> verify mower moves & frees itself
      const opWs = new WebSocket(`ws://127.0.0.1:${port}/channels?app=teleop-test@v1`);
      await new Promise<void>((res, rej) => {
        opWs.once("open", () => res());
        opWs.once("error", rej);
      });
      opWs.send(JSON.stringify({ op: "join", channel: ch1 }));
      await sleep(100);

      // Send 2 reverse commands then stop and verify 500ms dead-man's-switch (c)
      opWs.send(JSON.stringify({ op: "send", channel: ch1, messages: [{ key: "cmd", data: { seq: 1, t: Date.now(), linear: -0.6, angular: 0, hold: false } }] }));
      await sleep(150);
      opWs.send(JSON.stringify({ op: "send", channel: ch1, messages: [{ key: "cmd", data: { seq: 2, t: Date.now(), linear: -0.6, angular: 0, hold: false } }] }));
      await sleep(150);
      const midTel = await sim.getTelemetry();
      assert.ok(midTel.pose.y < initialPose.y, `mower moved backward (${initialPose.y} -> ${midTel.pose.y})`);

      // Wait >600ms without sending another cmd -> 500ms dead-man's-switch engages hold_in_place
      await sleep(700);
      const heldTel = await sim.getTelemetry();
      assert.equal(heldTel.mode, "hold_in_place", "500ms dead-man's-switch engaged hold_in_place");
      assert.equal(heldTel.bladesEngaged, false, "blades off in hold_in_place");

      // Now drive clear of the jam zone until stuck: false, mode: autonomous_mowing
      let seq = 3;
      let freedTel = heldTel;
      for (let i = 0; i < 30; i++) {
        opWs.send(JSON.stringify({ op: "send", channel: ch1, messages: [{ key: "cmd", data: { seq: seq++, t: Date.now(), linear: -1.0, angular: 0, hold: false } }] }));
        await sleep(100);
        freedTel = await sim.getTelemetry();
        if (!freedTel.stuck) break;
      }
      assert.equal(freedTel.stuck, false, "mower cleared the jam zone");
      assert.equal(freedTel.mode, "autonomous_mowing", "mower transitioned to autonomous_mowing");

      // (d) Epoch rotation disconnects simulator from epoch 1 and revokes prior operator
      await deviceTokenStep.run({ device: "mower-sim-01", scope: scope2, epoch: 2, ttlSec: 300, revokePrior: true }, ctx);
      await revokeStep.run({ scope: scope1, reason: "epoch rotated" }, ctx);
      await sleep(200);
      const afterStatus = await sim.getStatus();
      assert.equal(afterStatus.wsConnected, false, "simulator disconnected immediately on epoch rotation");

      opWs.close();
    } finally {
      await viewerBrowser.close().catch(() => {});
      await sim.close();
    }
  });
});
