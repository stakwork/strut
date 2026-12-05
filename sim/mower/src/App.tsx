import { useEffect, useMemo, useRef, useState } from "react";
import { Canvas } from "@react-three/fiber";
import { LocalVideoTrack, Room, RoomEvent } from "livekit-client";
import {
  MowerSim,
  TELEMETRY_HZ,
  type MowerCommand,
  type MowerHoldEvent,
  type MowerScenarioId,
  type MowerTelemetry,
} from "./mower-sim.js";
import { MowerScene } from "./MowerScene.js";

interface SimConfig {
  wsUrl?: string;
  lkUrl?: string;
  lkToken?: string;
  scenario: MowerScenarioId;
  fps: number;
  activeActor?: string;
}

function readConfig(): SimConfig {
  const q = new URLSearchParams(window.location.search);
  const scenarioRaw = q.get("scenario") ?? "tree_root";
  const scenario: MowerScenarioId =
    scenarioRaw === "curb_wedge" || scenarioRaw === "slope_slip" || scenarioRaw === "tree_root"
      ? scenarioRaw
      : "tree_root";
  const fpsNum = Number(q.get("fps") ?? "15");
  return {
    wsUrl: q.get("ws") || undefined,
    lkUrl: q.get("lkUrl") || undefined,
    lkToken: q.get("lkToken") || undefined,
    scenario,
    fps: Number.isFinite(fpsNum) && fpsNum >= 1 && fpsNum <= 30 ? fpsNum : 15,
    activeActor: q.get("activeActor") || undefined,
  };
}

declare global {
  interface Window {
    __mowerSim?: {
      getTelemetry: () => MowerTelemetry;
      getStatus: () => { wsConnected: boolean; lkConnected: boolean; videoPublished: boolean; scenario: MowerScenarioId };
      applyCommand: (cmd: MowerCommand, fromActor?: string) => boolean;
      applyHoldEvent: (ev: MowerHoldEvent, fromActor?: string) => boolean;
    };
  }
}

export function App() {
  const cfg = useMemo(readConfig, []);
  const sim = useMemo(() => new MowerSim({ scenario: cfg.scenario, activeActor: cfg.activeActor }), [cfg.scenario, cfg.activeActor]);
  const [canvasEl, setCanvasEl] = useState<HTMLCanvasElement | null>(null);
  const statusRef = useRef({ wsConnected: false, lkConnected: false, videoPublished: false, scenario: cfg.scenario });

  // Expose debug handle for headless Playwright verification
  useEffect(() => {
    window.__mowerSim = {
      getTelemetry: () => sim.telemetry(),
      getStatus: () => ({ ...statusRef.current }),
      applyCommand: (cmd, fromActor) => sim.applyCommand(cmd, fromActor),
      applyHoldEvent: (ev, fromActor) => sim.applyHoldEvent(ev, fromActor),
    };
    return () => {
      delete window.__mowerSim;
    };
  }, [sim]);

  // Connect to Strut Device Channel Bridge WebSocket + publish 15 Hz telemetry
  useEffect(() => {
    if (!cfg.wsUrl) return;
    let closed = false;
    const ws = new WebSocket(cfg.wsUrl);
    let telemetryTimer: ReturnType<typeof setInterval> | undefined;

    const handleChannelMessage = (msg: { from?: { actor?: string }; key?: string; data?: unknown }) => {
      if (!msg || typeof msg !== "object" || !msg.data || typeof msg.data !== "object") return;
      const fromActor = msg.from?.actor;
      const d = msg.data as Record<string, unknown>;
      if (msg.key === "cmd") {
        sim.applyCommand(d as unknown as MowerCommand, fromActor);
      } else if (d["type"] === "hold" || d["type"] === "estop") {
        sim.applyHoldEvent(d as unknown as MowerHoldEvent, fromActor);
      }
    };

    ws.onopen = () => {
      if (closed) return;
      statusRef.current.wsConnected = true;
      telemetryTimer = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify({
            op: "send",
            messages: [{ key: "telemetry", data: sim.telemetry() }],
          }),
        );
      }, Math.round(1000 / TELEMETRY_HZ));
    };

    ws.onmessage = (ev) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (frame["op"] === "message" && frame["message"]) {
        handleChannelMessage(frame["message"] as { from?: { actor?: string }; key?: string; data?: unknown });
      } else if (frame["op"] === "joined" && Array.isArray(frame["messages"])) {
        for (const m of frame["messages"]) {
          handleChannelMessage(m as { from?: { actor?: string }; key?: string; data?: unknown });
        }
      }
    };

    ws.onclose = () => {
      statusRef.current.wsConnected = false;
      if (telemetryTimer) clearInterval(telemetryTimer);
    };

    return () => {
      closed = true;
      statusRef.current.wsConnected = false;
      if (telemetryTimer) clearInterval(telemetryTimer);
      ws.close();
    };
  }, [cfg.wsUrl, sim]);

  // Publish POV canvas stream to LiveKit via canvas.captureStream()
  useEffect(() => {
    if (!canvasEl || !cfg.lkUrl || !cfg.lkToken) return;
    let cancelled = false;
    const room = new Room();
    let localTrack: LocalVideoTrack | null = null;

    room.on(RoomEvent.Disconnected, () => {
      statusRef.current.lkConnected = false;
      statusRef.current.videoPublished = false;
    });

    void (async () => {
      try {
        await room.connect(cfg.lkUrl!, cfg.lkToken!);
        if (cancelled) {
          await room.disconnect();
          return;
        }
        statusRef.current.lkConnected = true;
        const stream = canvasEl.captureStream(cfg.fps);
        const mediaTrack = stream.getVideoTracks()[0];
        if (!mediaTrack) throw new Error("canvas.captureStream returned no video track");
        localTrack = new LocalVideoTrack(mediaTrack, undefined, false);
        await room.localParticipant.publishTrack(localTrack);
        if (!cancelled) {
          statusRef.current.videoPublished = true;
        }
      } catch (err) {
        console.error("[mower-sim] LiveKit publish failed:", err);
      }
    })();

    return () => {
      cancelled = true;
      statusRef.current.lkConnected = false;
      statusRef.current.videoPublished = false;
      if (localTrack) {
        localTrack.stop();
      }
      void room.disconnect().catch(() => {});
    };
  }, [canvasEl, cfg.lkUrl, cfg.lkToken, cfg.fps]);

  return (
    <div style={{ width: "100vw", height: "100vh", margin: 0, padding: 0, overflow: "hidden", background: "#0a0a0c" }}>
      <Canvas
        dpr={1}
        camera={{ fov: 72, near: 0.05, far: 60 }}
        gl={{ preserveDrawingBuffer: true, antialias: false, powerPreference: "low-power" }}
        onCreated={({ gl }) => {
          setCanvasEl(gl.domElement);
        }}
      >
        <MowerScene sim={sim} />
      </Canvas>
    </div>
  );
}
