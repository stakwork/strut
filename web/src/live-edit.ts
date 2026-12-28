import { isPeerPath, type ArtifactKind } from "@strut/kit/folds";

// ── Live Edit pure helpers ─────────────────────────────────────────────────
//
// Shared logic for default-on Live Edit in ArtifactViewer across local job
// HTML, Markdown/text, and PDF artifacts:
// - Path eligibility (`jobArtifactOf`, `supportsLiveEdit`)
// - Sandboxed HTML iframe `postMessage` bridge (`injectLiveEditBridge`,
//   `liveEditBridgeScriptSource`, `parseLiveEditSelectMessage`)
// - PDF normalized locator formatting (`formatPdfSelector`, `parsePdfPage`)
// - Floating comment popover positioning (`computePopoverPosition`)
// - Selection previews and chronological timestamps

export const LIVE_EDIT_MODE_MESSAGE = "strut:live-edit:mode";
export const LIVE_EDIT_SELECT_MESSAGE = "strut:live-edit:select";

export type LiveEditTargetKind = "text" | "element";

export interface LiveEditRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface LiveEditSelection {
  targetKind: LiveEditTargetKind;
  quote: string;
  selector: string;
  tagName?: string;
  rect: LiveEditRect;
}

export interface JobArtifactRef {
  jobId: string;
  relPath: string;
}

const JOB_FILE_RE = /^\/jobs\/([^/]+)\/files\/(.+)$/;

/** Parse a local job artifact path (`/jobs/<id>/files/<rel>`) into its job id
 *  and relative file path. Returns null for peer paths, run artifacts, app
 *  files, or directories (trailing slash / empty relPath). */
export function jobArtifactOf(path: string): JobArtifactRef | null {
  if (!path || isPeerPath(path)) return null;
  const clean = path.split("#")[0]!.split("?")[0]!;
  if (clean.endsWith("/")) return null;
  const m = clean.match(JOB_FILE_RE);
  if (!m) return null;
  let jobId: string;
  try {
    jobId = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  const relPath = m[2]!.replace(/^\/+/, "");
  if (!jobId || !relPath) return null;
  return { jobId, relPath };
}

/** Whether Live Edit is enabled for this artifact in the viewer: local job
 *  HTML, Markdown, plain text, or PDF artifacts (never hosted apps or peers). */
export function supportsLiveEdit(path: string, kind: ArtifactKind | null, hosted = false): boolean {
  if (hosted || !kind) return false;
  if (kind !== "html" && kind !== "markdown" && kind !== "text" && kind !== "pdf") return false;
  return jobArtifactOf(path) !== null;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function round4(n: number): string {
  return String(Math.round(clamp01(n) * 10_000) / 10_000);
}

/** Format a PDF selection locator: `pdf:page=<n>;rect=<x,y,w,h>` with
 *  normalized [0..1] page coordinates, or `pdf:page=<n>` without a rect. */
export function formatPdfSelector(
  page: number,
  rect?: { x: number; y: number; w: number; h: number },
): string {
  const p = Math.max(1, Math.floor(page));
  if (!rect) return `pdf:page=${p}`;
  return `pdf:page=${p};rect=${round4(rect.x)},${round4(rect.y)},${round4(rect.w)},${round4(rect.h)}`;
}

/** Extract the 1-based page number from a PDF selector (`pdf:page=<n>...`), or null. */
export function parsePdfPage(selector?: string): number | null {
  if (!selector) return null;
  const m = selector.match(/^pdf:page=(\d+)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

/** Validate a selection message posted from the sandboxed HTML iframe bridge. */
export function parseLiveEditSelectMessage(data: unknown): LiveEditSelection | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.type !== LIVE_EDIT_SELECT_MESSAGE) return null;
  if (d.targetKind !== "text" && d.targetKind !== "element") return null;
  const quote = typeof d.quote === "string" ? d.quote.trim() : "";
  const selector = typeof d.selector === "string" ? d.selector.trim() : "";
  if (d.targetKind === "text" && !quote) return null;
  if (!selector && !quote) return null;
  const rawRect = d.rect;
  if (!rawRect || typeof rawRect !== "object") return null;
  const r = rawRect as Record<string, unknown>;
  const top = typeof r.top === "number" && Number.isFinite(r.top) ? r.top : 0;
  const left = typeof r.left === "number" && Number.isFinite(r.left) ? r.left : 0;
  const width = typeof r.width === "number" && Number.isFinite(r.width) && r.width >= 0 ? r.width : 0;
  const height = typeof r.height === "number" && Number.isFinite(r.height) && r.height >= 0 ? r.height : 0;
  const tagName = typeof d.tagName === "string" && d.tagName.trim() ? d.tagName.trim().toLowerCase() : undefined;
  return {
    targetKind: d.targetKind,
    quote: quote.slice(0, 500),
    selector: selector.slice(0, 500),
    ...(tagName ? { tagName } : {}),
    rect: { top, left, width, height },
  };
}

/**
 * Self-contained script injected into sandboxed (`sandbox="allow-scripts"`)
 * HTML artifact iframes. Communicates strictly via `window.postMessage`:
 * - Listens for `{ type: "strut:live-edit:mode", textEnabled, pickObject }`
 * - Posts `{ type: "strut:live-edit:select", targetKind, quote, selector, tagName?, rect }`
 */
export function liveEditBridgeScriptSource(initial: { textEnabled?: boolean; pickObject?: boolean } = {}): string {
  const textOn = initial.textEnabled ?? true;
  const pickOn = initial.pickObject ?? false;
  return `(function(){
var MODE=${JSON.stringify(LIVE_EDIT_MODE_MESSAGE)},SELECT=${JSON.stringify(LIVE_EDIT_SELECT_MESSAGE)};
var textEnabled=${JSON.stringify(textOn)},pickObject=${JSON.stringify(pickOn)},hovered=null,styleEl=null;
function ensureStyle(){
  if(styleEl)return;
  styleEl=document.createElement("style");
  styleEl.setAttribute("data-strut-live-edit","1");
  styleEl.textContent="[data-strut-live-edit-hover]{outline:2px solid #2563eb !important;outline-offset:2px !important;cursor:crosshair !important;}html[data-strut-pick-mode],html[data-strut-pick-mode] *{cursor:crosshair !important;}";
  (document.head||document.documentElement).appendChild(styleEl);
}
function clearHover(){
  if(hovered){try{hovered.removeAttribute("data-strut-live-edit-hover");}catch(e){}hovered=null;}
}
function setPickMode(on){
  pickObject=!!on;
  if(pickObject){ensureStyle();document.documentElement.setAttribute("data-strut-pick-mode","1");}
  else{clearHover();document.documentElement.removeAttribute("data-strut-pick-mode");}
}
function cssSel(el){
  if(!el||el.nodeType!==1)return "";
  var parts=[],cur=el,depth=0;
  while(cur&&cur.nodeType===1&&cur!==document.documentElement&&depth<6){
    var tag=cur.tagName.toLowerCase();
    if(cur.id&&/^[A-Za-z_][A-Za-z0-9_:-]*$/.test(cur.id)){parts.unshift("#"+cur.id);break;}
    var seg=tag;
    var sib=cur.parentElement?cur.parentElement.children:null;
    if(sib&&sib.length>1){
      var idx=1,same=0;
      for(var i=0;i<sib.length;i++){if(sib[i].tagName===cur.tagName){same++;if(sib[i]===cur)idx=same;}}
      if(same>1)seg+=":nth-of-type("+idx+")";
    }
    parts.unshift(seg);
    if(tag==="body")break;
    cur=cur.parentElement;depth++;
  }
  return parts.join(" > ");
}
function pickTarget(node){
  var el=node&&node.nodeType===1?node:node&&node.parentElement;
  if(!el||el===document.documentElement||el===document.body)return null;
  var svg=el.closest?el.closest("svg"):null;
  if(svg)return svg;
  return el;
}
function quoteForEl(el){
  var label=el.getAttribute("aria-label")||el.getAttribute("alt")||el.getAttribute("title")||"";
  if(label.trim())return label.trim().slice(0,160);
  var txt=(el.innerText||el.textContent||"").replace(/\\s+/g," ").trim();
  if(txt)return txt.slice(0,160);
  return "<"+el.tagName.toLowerCase()+">";
}
function sendTextSelection(){
  if(!textEnabled||pickObject)return;
  var sel=window.getSelection();
  if(!sel||sel.isCollapsed||sel.rangeCount===0)return;
  var quote=sel.toString().replace(/\\s+/g," ").trim();
  if(!quote)return;
  var range=sel.getRangeAt(0);
  var rect=range.getBoundingClientRect();
  if(!rect||(rect.width===0&&rect.height===0))return;
  var anc=range.commonAncestorContainer;
  var el=anc&&anc.nodeType===1?anc:anc&&anc.parentElement;
  parent.postMessage({type:SELECT,targetKind:"text",quote:quote.slice(0,500),selector:cssSel(el),rect:{top:rect.top,left:rect.left,width:rect.width,height:rect.height}},"*");
}
window.addEventListener("message",function(e){
  var d=e.data;
  if(e.source!==parent||!d||d.type!==MODE)return;
  if(typeof d.textEnabled==="boolean")textEnabled=d.textEnabled;
  if(typeof d.pickObject==="boolean")setPickMode(d.pickObject);
});
document.addEventListener("mouseup",function(){if(!pickObject)setTimeout(sendTextSelection,0);});
document.addEventListener("touchend",function(){if(!pickObject)setTimeout(sendTextSelection,50);});
document.addEventListener("mousemove",function(e){
  if(!pickObject)return;
  var t=pickTarget(e.target);
  if(t===hovered)return;
  clearHover();
  if(t){hovered=t;t.setAttribute("data-strut-live-edit-hover","1");}
},true);
document.addEventListener("mouseleave",function(){if(pickObject)clearHover();});
document.addEventListener("click",function(e){
  if(!pickObject)return;
  var t=pickTarget(e.target);
  if(!t)return;
  e.preventDefault();e.stopPropagation();
  clearHover();
  var r=t.getBoundingClientRect();
  parent.postMessage({type:SELECT,targetKind:"element",quote:quoteForEl(t),selector:cssSel(t),tagName:t.tagName.toLowerCase(),rect:{top:r.top,left:r.left,width:r.width,height:r.height}},"*");
},true);
if(pickObject)setPickMode(true);
})();`;
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Inject optional `<base href>` (when absent) and the Live Edit `postMessage`
 *  bridge script into an HTML artifact document for `srcdoc` rendering. */
export function injectLiveEditBridge(
  html: string,
  baseHref?: string,
  initial: { textEnabled?: boolean; pickObject?: boolean } = {},
): string {
  let out = html;
  if (baseHref && !/<base[\s>]/i.test(out)) {
    const baseTag = `<base href="${escapeAttr(baseHref)}">`;
    const headMatch = out.match(/<head(?:\s[^>]*)?>/i);
    if (headMatch && headMatch.index !== undefined) {
      const insertAt = headMatch.index + headMatch[0].length;
      out = out.slice(0, insertAt) + baseTag + out.slice(insertAt);
    } else {
      out = baseTag + out;
    }
  }
  const scriptTag = `<script>${liveEditBridgeScriptSource(initial).replace(/<\/script/gi, "<\\/script")}</script>`;
  const bodyEnd = out.toLowerCase().lastIndexOf("</body>");
  return bodyEnd === -1 ? out + scriptTag : out.slice(0, bodyEnd) + scriptTag + out.slice(bodyEnd);
}

/** Compute a clamped `(top, left)` position inside the viewer body for the
 *  inline comment popover, preferring directly below the selection anchor. */
export function computePopoverPosition(
  anchor: LiveEditRect,
  container: { width: number; height: number; scrollTop?: number; scrollLeft?: number },
  popover: { width: number; height: number } = { width: 320, height: 196 },
): { top: number; left: number } {
  const pad = 12;
  const gap = 8;
  const scrollTop = container.scrollTop ?? 0;
  const scrollLeft = container.scrollLeft ?? 0;
  const minLeft = scrollLeft + pad;
  const maxLeft = Math.max(minLeft, scrollLeft + container.width - popover.width - pad);
  const preferredLeft = anchor.left + Math.min(anchor.width / 2, 80) - popover.width / 2;
  const left = Math.round(Math.max(minLeft, Math.min(maxLeft, preferredLeft)));

  const belowTop = anchor.top + anchor.height + gap;
  const visibleBottom = scrollTop + container.height - pad;
  const aboveTop = anchor.top - popover.height - gap;
  const minTop = scrollTop + pad;

  let top: number;
  if (belowTop + popover.height <= visibleBottom) {
    top = belowTop;
  } else if (aboveTop >= minTop) {
    top = aboveTop;
  } else {
    top = Math.max(minTop, Math.min(belowTop, visibleBottom - popover.height));
  }
  return { top: Math.round(top), left };
}

/** Short human-readable label for what the user selected, shown at the top of
 *  the inline comment popover. */
export function describeSelection(sel: Pick<LiveEditSelection, "targetKind" | "quote" | "selector" | "tagName">): string {
  const page = parsePdfPage(sel.selector);
  const prefix = page ? `Page ${page} · ` : "";
  const q = sel.quote.replace(/\s+/g, " ").trim();
  if (sel.targetKind === "element") {
    const tag = sel.tagName ? `<${sel.tagName}>` : "element";
    if (q && q !== tag) {
      const short = q.length > 72 ? `${q.slice(0, 71)}…` : q;
      return `${prefix}${tag} — "${short}"`;
    }
    return `${prefix}${tag}`;
  }
  const short = q.length > 84 ? `${q.slice(0, 83)}…` : q;
  return `${prefix}"${short}"`;
}

/** Compact relative/calendar timestamp for the edit history panel. */
export function formatEditTime(iso: string, now = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const d = new Date(ts);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[d.getMonth()]} ${d.getDate()}`;
}

/** Build a compact CSS selector for a DOM element relative to a container root
 *  (used for Markdown and plain-text live edit selections). */
export function selectorForElement(el: Element | null, root: Element | null): string {
  if (!el || el === root) return "";
  const parts: string[] = [];
  let cur: Element | null = el;
  let depth = 0;
  while (cur && cur !== root && depth < 6) {
    const tag = cur.tagName.toLowerCase();
    if (cur.id && /^[A-Za-z_][A-Za-z0-9_:-]*$/.test(cur.id)) {
      parts.unshift(`#${cur.id}`);
      break;
    }
    let seg = tag;
    const parent: Element | null = cur.parentElement;
    if (parent && parent.children.length > 1) {
      let idx = 1;
      let same = 0;
      for (let i = 0; i < parent.children.length; i++) {
        const child = parent.children[i]!;
        if (child.tagName === cur.tagName) {
          same++;
          if (child === cur) idx = same;
        }
      }
      if (same > 1) seg += `:nth-of-type(${idx})`;
    }
    parts.unshift(seg);
    cur = parent;
    depth++;
  }
  return parts.join(" > ");
}

export interface ArtifactEditStatusLike {
  editId: string;
  seq: number;
  status: "pending" | "in_progress" | "applied" | "failed";
  appliedAt?: string;
}

/** Whether any edit in the artifact's queue is still pending or in progress. */
export function hasActiveArtifactEdits(edits: readonly ArtifactEditStatusLike[]): boolean {
  return edits.some((e) => e.status === "pending" || e.status === "in_progress");
}

/** Return edits in `next` that newly transitioned to `applied` compared to
 *  `prev` (sorted by `seq` ascending), used to trigger live artifact reloads. */
export function newlyAppliedArtifactEdits<T extends ArtifactEditStatusLike>(
  prev: readonly T[],
  next: readonly T[],
): T[] {
  const prevApplied = new Map<string, string | undefined>();
  for (const e of prev) {
    if (e.status === "applied") prevApplied.set(e.editId, e.appliedAt);
  }
  return next
    .filter((e) => e.status === "applied" && (!prevApplied.has(e.editId) || prevApplied.get(e.editId) !== e.appliedAt))
    .sort((a, b) => a.seq - b.seq);
}
