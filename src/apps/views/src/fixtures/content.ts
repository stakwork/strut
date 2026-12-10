// The gallery's files (`run/files`) and transcript.
import type { TranscriptMark } from "@strut/kit";
import type { RunFile } from "../components/ArtifactView";
import { REF } from "./runs";

function b64(text: string): string {
  let s = "";
  for (const b of new TextEncoder().encode(text)) s += String.fromCharCode(b);
  return btoa(s);
}

/** A frame of a recording: a page sketched as an SVG. */
function frameSvg(title: string, highlight: number): string {
  const rows = [0, 1, 2].map((i) => `<rect x="40" y="${110 + i * 60}" width="560" height="44" rx="8" fill="${i === highlight ? "#fde68a" : "#f1f5f9"}" stroke="#cbd5e1"/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#ffffff"/><rect width="640" height="56" fill="#0f172a"/><text x="24" y="36" font-family="sans-serif" font-size="20" fill="#ffffff">${title}</text>${rows}</svg>`;
}

/** A phone's frame (390×844, a journey's `viewport: phone`): a list of rows, one lit. */
function phoneSvg(title: string, rows: string[], lit: number): string {
  const cards = rows
    .map((r, i) => `<rect x="20" y="${150 + i * 96}" width="350" height="80" rx="14" fill="${i === lit ? "#1f3b2e" : "#1c1c1c"}" stroke="#333"/><text x="40" y="${197 + i * 96}" font-family="sans-serif" font-size="18" fill="#f1f1f1">${r}</text>`)
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844" viewBox="0 0 390 844"><rect width="390" height="844" fill="#0b0b0b"/><text x="20" y="80" font-family="sans-serif" font-size="30" font-weight="600" fill="#ffffff">${title}</text>${cards}<rect x="20" y="760" width="350" height="56" rx="28" fill="#ededed"/><text x="195" y="795" text-anchor="middle" font-family="sans-serif" font-size="17" fill="#111">Scan a page</text></svg>`;
}

const CHART = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="240" viewBox="0 0 480 240"><rect width="480" height="240" fill="#ffffff"/>${[60, 110, 90, 160, 140, 200]
  .map((h, i) => `<rect x="${30 + i * 72}" y="${220 - h}" width="48" height="${h}" rx="4" fill="#6366f1"/>`)
  .join("")}<line x1="20" y1="220" x2="460" y2="220" stroke="#64748b"/></svg>`;

const svgFile = (path: string, svg: string): RunFile => ({ path, mediaType: "image/svg+xml", bytes: svg.length, base64: b64(svg) });

/** A journey's frames as src/journeys writes them: the caption `<verb>: <JSON>`, the step, the time since it began. */
const journeyFrames = (frames: Array<[file: string, step: Record<string, unknown>, ms: number]>) =>
  frames.map(([file, step, ms]) => {
    const [verb, arg] = Object.entries(step)[0]!;
    return { file, caption: `${verb}: ${typeof arg === "string" ? arg : JSON.stringify(arg)}`, step, ms };
  });

export const FILES: Record<string, RunFile> = {
  "report.md": {
    path: "report.md",
    mediaType: "text/markdown",
    bytes: 512,
    text: [
      "# Atrial fibrillation in hypertension",
      "",
      "Hypertension is the **leading modifiable risk factor** for AF (about 1.5× the risk).",
      "",
      "| Finding | Source |",
      "| --- | --- |",
      "| Intensive BP control cut incident AF by 26% | SPRINT-AF |",
      "| Early rhythm control preferred | ESC 2026 |",
      "",
      "- Treat blood pressure to < 130/80",
      "- Screen for AF in long-standing hypertension",
    ].join("\n"),
  },
  "chart.svg": svgFile("chart.svg", CHART),
  // An HTML page a step wrote (a converted document): what DocumentView keeps
  // of it — the text, the headings, the table — and what it drops: the
  // script, the styles, the inline handler, a javascript: link.
  "memo.html": {
    path: "memo.html",
    mediaType: "text/html",
    bytes: 1_400,
    text: [
      "<!doctype html><html><head><title>Memo</title><style>body{color:red}</style><script>alert('never runs')</script></head><body>",
      '<h1 style="font-size:40px">Atrial fibrillation in hypertension</h1>',
      '<p class="lead" onclick="alert(1)">Hypertension is the <strong>leading modifiable risk factor</strong> for atrial fibrillation: about 1.5× the risk.</p>',
      "<h2>What the sources say</h2>",
      "<table><thead><tr><th>Finding</th><th>Source</th></tr></thead><tbody>",
      "<tr><td>Intensive BP control cut incident AF by 26%</td><td>SPRINT-AF, Table 2</td></tr>",
      '<tr><td>Treat blood pressure to &lt; 130/80</td><td><a href="https://example.org/esc-2026">ESC guideline 2026</a></td></tr>',
      "</tbody></table>",
      '<p>Screen for atrial fibrillation in long-standing hypertension. <a href="javascript:alert(2)">Not a link</a>.</p>',
      "<ul><li>Rhythm control early</li><li>Rate control when rhythm control fails</li></ul>",
      "</body></html>",
    ].join("\n"),
  },
  "notes.txt": { path: "notes.txt", mediaType: "text/plain", bytes: 64, text: "walk depth 2 · 6 nodes read · 1 node written\nchild run summarize 1790000000500" },
  "report.pdf": { path: "report.pdf", mediaType: "application/pdf", bytes: 48_213, base64: "" },
  "walkthrough/walkthrough.json": {
    path: "walkthrough/walkthrough.json",
    mediaType: "application/json",
    bytes: 400,
    text: JSON.stringify({
      title: "Settings page",
      url: "https://app.example.org/settings",
      status: "done",
      frames: [
        { file: "frame-1.svg", caption: "Open the settings page", pageUrl: "https://app.example.org/settings" },
        { file: "frame-2.svg", caption: "Pick the notifications row", pageUrl: "https://app.example.org/settings#notifications" },
        { file: "frame-3.svg", caption: "Save — the toggle stays on", pageUrl: "https://app.example.org/settings#notifications" },
      ],
    }),
  },
  // The same flow stopped at its second step: the frame where it failed, and why.
  "walkthrough-stopped/walkthrough.json": {
    path: "walkthrough-stopped/walkthrough.json",
    mediaType: "application/json",
    bytes: 420,
    text: JSON.stringify({
      title: "Settings page, saved",
      url: "https://app.example.org/settings",
      status: "stopped",
      frames: [
        { file: "../walkthrough/frame-1.svg", caption: "Open the settings page", pageUrl: "https://app.example.org/settings" },
        { file: "../walkthrough/frame-2.svg", caption: "Save the notifications row", failed: "The Save button never became enabled (waited 10 s)." },
      ],
      failed: ["The Save button never became enabled (waited 10 s)."],
    }),
  },
  // A journey played the flow: each frame carries its step, drawn under it in place of the caption.
  "walkthrough-journey/walkthrough.json": {
    path: "walkthrough-journey/walkthrough.json",
    mediaType: "application/json",
    bytes: 900,
    text: JSON.stringify({
      title: "settings · turn-on-notifications: A person turns notifications on and they stay on",
      url: "app/settings",
      status: "done",
      frames: journeyFrames([
        ["../walkthrough/frame-1.svg", { open: "settings" }, 1200],
        ["../walkthrough/frame-2.svg", { tap: { selector: "[data-testid=row] >> nth=1" } }, 1650],
        ["../walkthrough/frame-2.svg", { expect: { text: ["Notifications"], selector: ["[data-testid=toggle]"] } }, 1800],
        ["../walkthrough/frame-3.svg", { tap: "Save" }, 2300],
        ["../walkthrough/frame-3.svg", { wait: { text: "Saved", ms: 10000 } }, 5400],
        ["../walkthrough/frame-3.svg", { expect: { text: ["Saved"], no_text: ["Error"] } }, 5550],
        // A check longer than the line: it wraps, nothing cut off.
        ["../walkthrough/frame-3.svg", { expect: { text: ["You'll get a notification when someone replies to you"], selector: ["[data-testid=toggle] >> nth=0"], no_text: ["Something went wrong"], debug: { "settings.notify": true } } }, 5700],
      ]),
    }),
  },
  // The same journey stopped at a check: the cross, and what was missing.
  "walkthrough-journey-stopped/walkthrough.json": {
    path: "walkthrough-journey-stopped/walkthrough.json",
    mediaType: "application/json",
    bytes: 700,
    text: JSON.stringify({
      title: "settings · turn-on-notifications: A person turns notifications on and they stay on",
      url: "app/settings",
      status: "stopped",
      frames: [
        ...journeyFrames([
          ["../walkthrough/frame-1.svg", { open: "settings" }, 1200],
          ["../walkthrough/frame-2.svg", { tap: { selector: "[data-testid=row] >> nth=1" } }, 1650],
        ]),
        {
          file: "../walkthrough/frame-2.svg",
          caption: 'expect: {"text":["Saved"]}',
          step: { expect: { text: ["Saved"] } },
          ms: 11800,
          failed: 'step 3 (expect): expected "Saved" on screen; saw Settings Notifications Save',
        },
      ],
      failed: ['step 3 (expect): expected "Saved" on screen; saw Settings Notifications Save'],
    }),
  },
  // A journey played on a phone: tall frames, drawn at their own shape with the step and its list beside them.
  "walkthrough-phone/walkthrough.json": {
    path: "walkthrough-phone/walkthrough.json",
    mediaType: "application/json",
    bytes: 900,
    text: JSON.stringify({
      title: "scanner · retake-and-reorder: A worker retakes a page before sending and the count holds",
      url: "app/scanner",
      status: "done",
      frames: journeyFrames([
        ["phone-1.svg", { open: "scanner" }, 900],
        ["phone-2.svg", { tap: "Scan a page" }, 1400],
        ["phone-2.svg", { shoot: 3 }, 2600],
        ["phone-3.svg", { expect: { text: ["3 pages"] } }, 2800],
        ["phone-3.svg", { tap: { text: "Retake", near: "Page 2" } }, 3300],
        ["phone-3.svg", { shoot: 1 }, 3900],
        ["phone-4.svg", { tap: "Send" }, 4400],
        ["phone-4.svg", { expect: { text: ["Tidal Patterns", "3 pages", "Under review"], selector: ["[data-testid=row-sent]"] } }, 4700],
      ]),
    }),
  },
  "walkthrough-phone/phone-1.svg": svgFile("walkthrough-phone/phone-1.svg", phoneSvg("Scan a dissertation", ["Tidal Patterns"], -1)),
  "walkthrough-phone/phone-2.svg": svgFile("walkthrough-phone/phone-2.svg", phoneSvg("New scan", ["Page 1", "Page 2", "Page 3"], -1)),
  "walkthrough-phone/phone-3.svg": svgFile("walkthrough-phone/phone-3.svg", phoneSvg("3 pages", ["Page 1", "Page 2 · retaken", "Page 3"], 1)),
  "walkthrough-phone/phone-4.svg": svgFile("walkthrough-phone/phone-4.svg", phoneSvg("Your dissertations", ["Tidal Patterns · 3 pages", "Under review"], 0)),
  "walkthrough/frame-1.svg": svgFile("walkthrough/frame-1.svg", frameSvg("Settings", -1)),
  "walkthrough/frame-2.svg": svgFile("walkthrough/frame-2.svg", frameSvg("Settings", 1)),
  "walkthrough/frame-3.svg": svgFile("walkthrough/frame-3.svg", frameSvg("Settings · saved", 1)),
};

/** An agent's session as strut stores it (AI SDK model messages). */
export const TRANSCRIPT: Array<{ role: string; content: unknown }> = [
  { role: "system", content: "You research clinical questions against the graph." },
  { role: "user", content: "What drives atrial fibrillation in hypertensive patients?" },
  {
    role: "assistant",
    content: [
      { type: "text", text: "I'll start from the Arrhythmia concept and walk out from Cardiology." },
      { type: "tool-call", toolCallId: "call_1", toolName: "graph_graph_get", input: { ref_id: REF.arrhythmia } },
      { type: "tool-call", toolCallId: "call_2", toolName: "graph_walk", input: { ref_id: REF.cardiology, goal: "risk factors for AF" } },
    ],
  },
  {
    role: "tool",
    content: [
      { type: "tool-result", toolCallId: "call_1", toolName: "graph_graph_get", output: { type: "json", value: { ref_id: REF.arrhythmia, name: "Arrhythmia", node_type: "Concept" } } },
      { type: "tool-result", toolCallId: "call_2", toolName: "graph_walk", output: { type: "json", value: { stopped: "enough", nodes: 3 } } },
    ],
  },
  {
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: "call_3", toolName: "meta_run_workflow", input: { name: "summarize", input: { ref_id: REF.guideline } } }],
  },
  {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: "call_3", toolName: "meta_run_workflow", output: { type: "error-text", value: "workflow \"summarize\" timed out once; retried" } }],
  },
  { role: "user", content: "[run-notification] run 1790000000500 of summarize succeeded in 14s\nOutput: {\"summary\":\"…\"}" },
  {
    role: "assistant",
    content: [
      {
        type: "text",
        text: "**Hypertension** is the leading modifiable risk factor:\n\n1. Long-standing pressure load remodels the left atrium.\n2. Intensive control cut incident AF by 26% (SPRINT-AF).\n\nThe report is in `report.md`.",
      },
    ],
  },
];

export const TRANSCRIPT_MARKS: TranscriptMark[] = [{ at: 1, label: "Turn 1", detail: "run 1790000000100" }];
