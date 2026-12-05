/**
 * Zero-GPU headless Chromium launcher for the simulated robotic lawn mower.
 *
 * Bundles `sim/mower/src/main.tsx` once (resolving React/R3F/Rapier from
 * `kit/node_modules` and `livekit-client` from `web/node_modules`), serves it
 * on an ephemeral localhost HTTP port, and opens it in headless Chromium with
 * SwiftShader WebGL enabled so it streams live 3D POV video into LiveKit via
 * `canvas.captureStream()` and speaks Strut's Device Channel Bridge.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import type { MowerScenarioId, MowerTelemetry } from "./mower-sim.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

let cachedBundle: string | null = null;

export async function buildMowerSimBundle(): Promise<string> {
  if (cachedBundle) return cachedBundle;
  const result = await build({
    entryPoints: [path.join(__dirname, "main.tsx")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    jsx: "automatic",
    nodePaths: [
      path.join(repoRoot, "kit/node_modules"),
      path.join(repoRoot, "web/node_modules"),
      path.join(repoRoot, "node_modules"),
    ],
    define: {
      "process.env.NODE_ENV": '"production"',
    },
    logLevel: "warning",
  });
  const out = result.outputFiles?.[0]?.text;
  if (!out) throw new Error("esbuild produced no mower simulator bundle");
  cachedBundle = out;
  return out;
}

export interface LaunchMowerSimOptions {
  wsUrl?: string;
  livekitUrl?: string;
  livekitToken?: string;
  scenario?: MowerScenarioId;
  fps?: number;
  activeActor?: string;
  viewport?: { width: number; height: number };
}

export interface RunningMowerSim {
  url: string;
  page: Page;
  getTelemetry(): Promise<MowerTelemetry>;
  getStatus(): Promise<{ wsConnected: boolean; lkConnected: boolean; videoPublished: boolean; scenario: MowerScenarioId }>;
  close(): Promise<void>;
}

const INDEX_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Mower Simulator</title>
    <style>html,body,#root{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0a0a0c;}</style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/bundle.js"></script>
  </body>
</html>`;

export async function launchMowerSim(opts: LaunchMowerSimOptions = {}): Promise<RunningMowerSim> {
  const bundle = await buildMowerSimBundle();

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/bundle.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(bundle);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(INDEX_HTML);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const qs = new URLSearchParams();
  if (opts.wsUrl) qs.set("ws", opts.wsUrl);
  if (opts.livekitUrl) qs.set("lkUrl", opts.livekitUrl);
  if (opts.livekitToken) qs.set("lkToken", opts.livekitToken);
  if (opts.scenario) qs.set("scenario", opts.scenario);
  if (opts.fps) qs.set("fps", String(opts.fps));
  if (opts.activeActor) qs.set("activeActor", opts.activeActor);
  const url = `http://127.0.0.1:${port}/?${qs.toString()}`;

  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"]
        ? { executablePath: process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"] }
        : {}),
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--autoplay-policy=no-user-gesture-required",
      ],
    });
  } catch (err) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw err;
  }

  const context = await browser.newContext({
    viewport: opts.viewport ?? { width: 640, height: 360 },
  });
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean((window as unknown as { __mowerSim?: unknown }).__mowerSim), { timeout: 20_000 });
  } catch (err) {
    await browser.close().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw err;
  }

  return {
    url,
    page,
    async getTelemetry() {
      return page.evaluate(() => (window as unknown as { __mowerSim: { getTelemetry: () => MowerTelemetry } }).__mowerSim.getTelemetry());
    },
    async getStatus() {
      return page.evaluate(() =>
        (window as unknown as { __mowerSim: { getStatus: () => { wsConnected: boolean; lkConnected: boolean; videoPublished: boolean; scenario: MowerScenarioId } } }).__mowerSim.getStatus(),
      );
    },
    async close() {
      await browser.close().catch(() => {});
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
