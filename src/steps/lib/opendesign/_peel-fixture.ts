import type { BoardData } from "./_render.js";

const BASE_CSS = `
*{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif}
body{background:#121316;color:#f4f4f5;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:12px}
.surface{width:100%;background:#1a1b20;border:1px solid #2b2d36;border-radius:12px;overflow:hidden}
.tile-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:10px}
.tile{background:#252730;border-radius:8px;height:66px;display:flex;align-items:flex-end;padding:6px 8px;font-size:11px;color:#d4d4d8;position:relative}
.tile.speaking{box-shadow:inset 0 0 0 1.5px #22c55e}
.controls{display:flex;align-items:center;justify-content:center;gap:6px;padding:8px 10px;background:#141519;border-top:1px solid #262830}
.btn{border:none;border-radius:999px;padding:5px 10px;font-size:11px;font-weight:600;background:#2a2c35;color:#f4f4f5;cursor:pointer}
.btn.icon{padding:5px 8px}
.btn.share{background:#2563eb;color:#fff}
.btn.leave{background:#dc2626;color:#fff}
.card{width:100%;background:#1a1b20;border:1px solid #2b2d36;border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:10px}
.card-head{display:flex;align-items:center;justify-content:space-between;font-size:12px;font-weight:600}
.dot{width:7px;height:7px;border-radius:50%;background:#22c55e;display:inline-block;margin-right:6px}
.meta{font-size:11px;color:#a1a1aa}
.pill-bar{display:inline-flex;align-items:center;gap:8px;background:#18191e;border:1px solid #2f313b;border-radius:999px;padding:6px 10px;box-shadow:0 8px 24px rgba(0,0,0,.4)}
.pill-bar.pick{border-color:#22c55e66;background:#161a18}
`;

function cell(body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS}</style></head><body>${body}</body></html>`;
}

/**
 * Peel-style comparison board fixture covering both `matrix` (rows x surface
 * columns + `pick` badge + `The rule.` footer) and `frame` artboards across
 * two pages/rounds.
 */
export const PEEL_FIXTURE_BOARD: BoardData = {
  title: "Peel floating call pill",
  theme: "dark",
  pages: [
    {
      id: "page-1",
      name: "Page 1",
      notes: "Comparing baseline against three unified call-control directions across Window, Sidebar card, and Floating bar.",
      artboards: [
        {
          kind: "matrix",
          id: "peel-matrix",
          title: "Window, sidebar card, floating bar: one design",
          columns: [
            { id: "window", title: "Call window", subtitle: "In-app active call", width: 320 },
            { id: "sidebar", title: "Sidebar card", subtitle: "Docked in rail", width: 250 },
            { id: "floating", title: "Floating bar", subtitle: "Pinned over other apps", width: 290 },
          ],
          rows: [
            {
              id: "today",
              title: "Today",
              badge: "Today",
              description: "Each surface invented its own chrome: square buttons in the sidebar, pill buttons in the call window, clipped label in the floating bar.",
              cells: {
                window: {
                  height: 175,
                  html: cell(`<div class="surface"><div class="tile-grid"><div class="tile speaking">Alex</div><div class="tile">Maya</div></div><div class="controls"><button class="btn">Mute</button><button class="btn">Camera</button><button class="btn share">Share screen</button><button class="btn leave">End</button></div></div>`),
                },
                sidebar: {
                  height: 175,
                  html: cell(`<div class="card"><div class="card-head"><span><span class="dot"></span>Design sync</span><span class="meta">14:22</span></div><div class="meta">Alex, Maya in call</div><div style="display:flex;gap:6px"><button class="btn" style="border-radius:6px;flex:1">Mute</button><button class="btn leave" style="border-radius:6px;flex:1">Leave</button></div></div>`),
                },
                floating: {
                  height: 175,
                  html: cell(`<div class="pill-bar"><span class="dot"></span><span style="font-size:12px;font-weight:600">Design sy…</span><button class="btn">Mute</button><button class="btn share">Share</button><button class="btn leave">End</button></div>`),
                },
              },
            },
            {
              id: "s1",
              title: "S1 · One header",
              description: "Shared header strip across all three surfaces. Clear hierarchy, though the controls bar feels slightly tall in the call window.",
              cells: {
                window: {
                  height: 175,
                  html: cell(`<div class="surface"><div style="display:flex;justify-content:space-between;padding:7px 10px;border-bottom:1px solid #262830;font-size:11px"><span><span class="dot"></span>Design sync</span><span class="meta">14:22</span></div><div class="tile-grid"><div class="tile speaking" style="height:52px">Alex</div><div class="tile" style="height:52px">Maya</div></div><div class="controls"><button class="btn">Mute</button><button class="btn share">Share</button><button class="btn leave">Leave</button></div></div>`),
                },
                sidebar: {
                  height: 175,
                  html: cell(`<div class="card"><div class="card-head"><span><span class="dot"></span>Design sync</span><span class="meta">14:22</span></div><div style="display:flex;gap:6px"><button class="btn" style="flex:1">Mute</button><button class="btn share" style="flex:1">Share</button><button class="btn leave" style="flex:1">Leave</button></div></div>`),
                },
                floating: {
                  height: 175,
                  html: cell(`<div class="pill-bar"><span class="dot"></span><span style="font-size:12px;font-weight:600">14:22</span><button class="btn">Mute</button><button class="btn share">Share</button><button class="btn leave">Leave</button></div>`),
                },
              },
            },
            {
              id: "s2",
              title: "S2 · The card is the bar, stacked",
              badge: "pick",
              description: "Same pill language everywhere: the sidebar card is literally the floating bar stacked vertically, with identical button order and radius.",
              cells: {
                window: {
                  height: 175,
                  html: cell(`<div class="surface"><div class="tile-grid"><div class="tile speaking">Alex</div><div class="tile">Maya</div></div><div class="controls"><div class="pill-bar pick" style="padding:4px 8px;box-shadow:none"><button class="btn icon">Mic</button><button class="btn icon share">Share</button><button class="btn leave">Leave</button></div></div></div>`),
                },
                sidebar: {
                  height: 175,
                  html: cell(`<div class="card" style="border-color:#22c55e55"><div class="card-head"><span><span class="dot"></span>Design sync</span><span class="meta">14:22</span></div><div style="display:flex;gap:6px"><button class="btn icon" style="flex:1">Mic</button><button class="btn icon share" style="flex:1">Share</button><button class="btn leave" style="flex:1">Leave</button></div></div>`),
                },
                floating: {
                  height: 175,
                  html: cell(`<div class="pill-bar pick"><span class="dot"></span><span style="font-size:12px;font-weight:600">14:22</span><button class="btn icon">Mic</button><button class="btn icon share">Share</button><button class="btn leave">Leave</button></div>`),
                },
              },
            },
          ],
          footer: {
            title: "The rule.",
            text: "Why S2. Every surface shares one pill grammar (Mic · Share · Leave), so moving from the call window to the sidebar card or floating bar requires zero re-learning.",
          },
        },
      ],
    },
    {
      id: "page-2",
      name: "Round 2 · S2 details",
      notes: "Focused frame exploration of S2 at full size.",
      artboards: [
        {
          kind: "frame",
          id: "s2-desktop",
          title: "S2 · Active call window",
          badge: "pick",
          description: "Full-width call canvas with floating S2 pill anchored at bottom center.",
          width: 640,
          height: 360,
          html: cell(`<div class="surface" style="height:330px;display:flex;flex-direction:column"><div class="tile-grid" style="flex:1"><div class="tile speaking" style="height:100%">Alex · Host</div><div class="tile" style="height:100%">Maya</div></div><div class="controls"><div class="pill-bar pick"><button class="btn icon">Mic</button><button class="btn icon">Cam</button><button class="btn icon share">Share</button><button class="btn leave">Leave</button></div></div></div>`),
        },
        {
          kind: "frame",
          id: "s2-mobile",
          title: "S2 · Compact sheet",
          description: "Narrow viewport keeping the same 3-button S2 pill.",
          width: 340,
          height: 360,
          html: cell(`<div class="card" style="height:330px;justify-content:space-between;border-color:#22c55e55"><div class="card-head"><span><span class="dot"></span>Design sync</span><span class="meta">14:22</span></div><div class="tile speaking" style="height:190px">Alex · Speaking</div><div style="display:flex;gap:8px"><button class="btn" style="flex:1">Mic</button><button class="btn share" style="flex:1">Share</button><button class="btn leave" style="flex:1">Leave</button></div></div>`),
        },
      ],
    },
  ],
};
