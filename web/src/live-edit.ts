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
export const LIVE_EDIT_UPDATE_MESSAGE = "strut:live-edit:update";
export const LIVE_EDIT_UPDATED_MESSAGE = "strut:live-edit:updated";

export type LiveEditTargetKind = "text" | "element";

export type TextRange = readonly [start: number, end: number];

export interface LiveEditAppliedHint {
  editId: string;
  seq: number;
  targetKind?: LiveEditTargetKind;
  targetQuote?: string;
  targetSelector?: string;
}

export interface LiveEditUpdatedMessage {
  editId?: string;
  highlightedCount: number;
  scrollX: number;
  scrollY: number;
  needsReload?: boolean;
}

export interface LiveEditBridgeInit {
  textEnabled?: boolean;
  pickObject?: boolean;
  initialScroll?: { x: number; y: number };
  initialHighlight?: { selector?: string; texts?: readonly string[] };
}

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

/** Validate an in-place update ack posted from the sandboxed HTML iframe bridge. */
export function parseLiveEditUpdatedMessage(data: unknown): LiveEditUpdatedMessage | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.type !== LIVE_EDIT_UPDATED_MESSAGE) return null;
  const highlightedCount = typeof d.highlightedCount === "number" && Number.isFinite(d.highlightedCount)
    ? Math.max(0, Math.floor(d.highlightedCount))
    : 0;
  const scrollX = typeof d.scrollX === "number" && Number.isFinite(d.scrollX) ? d.scrollX : 0;
  const scrollY = typeof d.scrollY === "number" && Number.isFinite(d.scrollY) ? d.scrollY : 0;
  const editId = typeof d.editId === "string" && d.editId.trim() ? d.editId.trim() : undefined;
  const needsReload = d.needsReload === true ? true : undefined;
  return {
    ...(editId ? { editId } : {}),
    highlightedCount,
    scrollX,
    scrollY,
    ...(needsReload ? { needsReload } : {}),
  };
}

/**
 * Self-contained script injected into sandboxed (`sandbox="allow-scripts"`)
 * HTML artifact iframes. Communicates strictly via `window.postMessage`:
 * - Listens for `{ type: "strut:live-edit:mode", textEnabled, pickObject }`
 * - Listens for `{ type: "strut:live-edit:update", html, edit? }` to patch the
 *   DOM in place without reloading, preserve scroll position, and highlight
 *   what changed.
 * - Posts `{ type: "strut:live-edit:select", targetKind, quote, selector, tagName?, rect }`
 * - Posts `{ type: "strut:live-edit:updated", editId?, highlightedCount, scrollX, scrollY, needsReload? }`
 */
export function liveEditBridgeScriptSource(initial: LiveEditBridgeInit = {}): string {
  const textOn = initial.textEnabled ?? true;
  const pickOn = initial.pickObject ?? false;
  const initScroll = initial.initialScroll ?? null;
  const initHighlight = initial.initialHighlight ?? null;
  return `(function(){
var MODE=${JSON.stringify(LIVE_EDIT_MODE_MESSAGE)},SELECT=${JSON.stringify(LIVE_EDIT_SELECT_MESSAGE)},UPDATE=${JSON.stringify(LIVE_EDIT_UPDATE_MESSAGE)},UPDATED=${JSON.stringify(LIVE_EDIT_UPDATED_MESSAGE)};
var textEnabled=${JSON.stringify(textOn)},pickObject=${JSON.stringify(pickOn)},hovered=null,styleEl=null;
var INIT_SCROLL=${JSON.stringify(initScroll)},INIT_HIGHLIGHT=${JSON.stringify(initHighlight)};
var SKIP_HIGHLIGHT_TAGS={SCRIPT:1,STYLE:1,NOSCRIPT:1,TEXTAREA:1,TITLE:1,OPTION:1};
function ensureStyle(){
  if(styleEl&&styleEl.parentNode)return;
  styleEl=document.createElement("style");
  styleEl.setAttribute("data-strut-live-edit","1");
  styleEl.textContent="[data-strut-live-edit-hover]{outline:2px solid #2563eb !important;outline-offset:2px !important;cursor:crosshair !important;}html[data-strut-pick-mode],html[data-strut-pick-mode] *{cursor:crosshair !important;}mark[data-strut-live-edit-highlight]{background:rgba(250,204,21,0.38) !important;color:inherit !important;border-radius:3px;padding:0 2px;box-decoration-break:clone;-webkit-box-decoration-break:clone;box-shadow:0 0 0 1px rgba(202,138,4,0.45);animation:strutLiveEditPulse 1.4s ease-out 1;}[data-strut-live-edit-highlight=\\"element\\"]{outline:2px solid rgba(202,138,4,0.85) !important;outline-offset:2px !important;background-color:rgba(250,204,21,0.14) !important;animation:strutLiveEditPulse 1.4s ease-out 1;}@keyframes strutLiveEditPulse{0%{background-color:rgba(250,204,21,0.72);}100%{background-color:rgba(250,204,21,0.38);}}";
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
function clearHighlights(){
  var marks=document.querySelectorAll("mark[data-strut-live-edit-highlight]");
  for(var i=0;i<marks.length;i++){
    var m=marks[i],p=m.parentNode;
    if(!p)continue;
    while(m.firstChild)p.insertBefore(m.firstChild,m);
    p.removeChild(m);
    p.normalize();
  }
  var els=document.querySelectorAll("[data-strut-live-edit-highlight]");
  for(var j=0;j<els.length;j++){els[j].removeAttribute("data-strut-live-edit-highlight");}
}
function tokenize(s){
  var toks=[],re=/\\S+|\\s+/g,m;
  while((m=re.exec(s))!==null)toks.push({v:m[0],s:m.index,e:m.index+m[0].length});
  return toks;
}
function diffStringRanges(prev,next){
  if(!next||prev===next)return [];
  if(!prev)return next.trim()?[[0,next.length]]:[];
  var a=tokenize(prev),b=tokenize(next);
  var p=0;
  while(p<a.length&&p<b.length&&a[p].v===b[p].v)p++;
  var sa=a.length-1,sb=b.length-1;
  while(sa>=p&&sb>=p&&a[sa].v===b[sb].v){sa--;sb--;}
  if(sb<p)return [];
  var start=b[p].s,end=b[sb].e;
  while(start<end&&/\\s/.test(next.charAt(start)))start++;
  while(end>start&&/\\s/.test(next.charAt(end-1)))end--;
  return end>start?[[start,end]]:[];
}
function wrapTextNode(node,ranges){
  if(!node||!node.parentNode||!ranges||!ranges.length)return 0;
  var p=node.parentElement;
  if(p&&SKIP_HIGHLIGHT_TAGS[p.tagName])return 0;
  var s=node.nodeValue||"",pos=0,frag=document.createDocumentFragment(),count=0;
  for(var i=0;i<ranges.length;i++){
    var r=ranges[i],rs=Math.max(pos,r[0]),re=Math.min(s.length,r[1]);
    if(re<=rs)continue;
    if(rs>pos)frag.appendChild(document.createTextNode(s.slice(pos,rs)));
    var mk=document.createElement("mark");
    mk.setAttribute("data-strut-live-edit-highlight","1");
    mk.textContent=s.slice(rs,re);
    frag.appendChild(mk);
    pos=re;count++;
  }
  if(!count)return 0;
  if(pos<s.length)frag.appendChild(document.createTextNode(s.slice(pos)));
  node.parentNode.replaceChild(frag,node);
  return count;
}
function highlightInsertedNode(node){
  if(!node)return 0;
  if(node.nodeType===3){
    var v=node.nodeValue||"";
    if(!v.trim())return 0;
    var s=0,e=v.length;
    while(s<e&&/\\s/.test(v.charAt(s)))s++;
    while(e>s&&/\\s/.test(v.charAt(e-1)))e--;
    return e>s?wrapTextNode(node,[[s,e]]):0;
  }
  if(node.nodeType!==1)return 0;
  if(SKIP_HIGHLIGHT_TAGS[node.tagName])return 0;
  var walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT,null),texts=[],n;
  while((n=walker.nextNode())){
    var pe=n.parentElement;
    if(pe&&SKIP_HIGHLIGHT_TAGS[pe.tagName])continue;
    if((n.nodeValue||"").trim())texts.push(n);
  }
  if(texts.length){
    var total=0;
    for(var i=0;i<texts.length;i++)total+=highlightInsertedNode(texts[i]);
    return total;
  }
  node.setAttribute("data-strut-live-edit-highlight","element");
  return 1;
}
function nonBridgeScripts(doc){
  var list=doc.querySelectorAll("script"),out=[];
  for(var i=0;i<list.length;i++){
    if(list[i].getAttribute("data-strut-live-edit-bridge")==="1")continue;
    out.push((list[i].getAttribute("src")||"")+"\\u0000"+(list[i].textContent||"").trim());
  }
  return out;
}
function syncHeadStyles(newDoc){
  if(!document.head||!newDoc.head)return;
  if(newDoc.title&&document.title!==newDoc.title)document.title=newDoc.title;
  var oldStyles=[],cur=document.head.querySelectorAll("style");
  for(var i=0;i<cur.length;i++){if(cur[i].getAttribute("data-strut-live-edit")!=="1")oldStyles.push(cur[i]);}
  var newStyles=newDoc.head.querySelectorAll("style");
  var same=oldStyles.length===newStyles.length;
  if(same){for(var j=0;j<oldStyles.length;j++){if(oldStyles[j].textContent!==newStyles[j].textContent){same=false;break;}}}
  if(!same){
    for(var k=0;k<oldStyles.length;k++)oldStyles[k].remove();
    for(var m=0;m<newStyles.length;m++){
      var imported=document.importNode(newStyles[m],true);
      if(styleEl&&styleEl.parentNode===document.head)document.head.insertBefore(imported,styleEl);
      else document.head.appendChild(imported);
    }
  }
}
function syncAttrs(oldEl,newEl){
  var changed=false;
  for(var i=oldEl.attributes.length-1;i>=0;i--){
    var name=oldEl.attributes[i].name;
    if(name.indexOf("data-strut-")===0)continue;
    if(!newEl.hasAttribute(name)){oldEl.removeAttribute(name);changed=true;}
  }
  for(var j=0;j<newEl.attributes.length;j++){
    var attr=newEl.attributes[j];
    if(attr.name.indexOf("data-strut-")===0)continue;
    if(oldEl.getAttribute(attr.name)!==attr.value){oldEl.setAttribute(attr.name,attr.value);changed=true;}
  }
  return changed;
}
function nonScriptChildren(el){
  var out=[];
  for(var c=el.firstChild;c;c=c.nextSibling){
    if(c.nodeType===1&&c.tagName==="SCRIPT")continue;
    out.push(c);
  }
  return out;
}
function patchChildren(oldEl,newEl){
  var oldKids=nonScriptChildren(oldEl),newKids=nonScriptChildren(newEl);
  var p=0;
  while(p<oldKids.length&&p<newKids.length&&oldKids[p].isEqualNode(newKids[p]))p++;
  var oa=oldKids.length-1,na=newKids.length-1;
  while(oa>=p&&na>=p&&oldKids[oa].isEqualNode(newKids[na])){oa--;na--;}
  var count=0;
  var anchor=oa+1<oldKids.length?oldKids[oa+1]:null;
  var oldMid=oldKids.slice(p,oa+1),newMid=newKids.slice(p,na+1);
  var minLen=Math.min(oldMid.length,newMid.length);
  for(var i=0;i<minLen;i++){
    var o=oldMid[i],n=newMid[i];
    if(o.isEqualNode(n))continue;
    if(o.nodeType===3&&n.nodeType===3){
      var prevVal=o.nodeValue||"",nextVal=n.nodeValue||"";
      o.nodeValue=nextVal;
      var ranges=diffStringRanges(prevVal,nextVal);
      if(ranges.length)count+=wrapTextNode(o,ranges);
    }else if(o.nodeType===1&&n.nodeType===1&&o.tagName===n.tagName){
      var attrChanged=syncAttrs(o,n);
      var inner=patchChildren(o,n);
      if(inner>0){count+=inner;}
      else if(attrChanged&&o!==document.body){o.setAttribute("data-strut-live-edit-highlight","element");count++;}
    }else{
      var imported=document.importNode(n,true);
      oldEl.replaceChild(imported,o);
      count+=highlightInsertedNode(imported);
    }
  }
  for(var r=minLen;r<oldMid.length;r++){
    if(oldMid[r].parentNode===oldEl)oldEl.removeChild(oldMid[r]);
  }
  for(var a=minLen;a<newMid.length;a++){
    var added=document.importNode(newMid[a],true);
    oldEl.insertBefore(added,anchor);
    count+=highlightInsertedNode(added);
  }
  return count;
}
function captureInnerScrolls(){
  var saved=[];
  var all=document.querySelectorAll("*");
  for(var i=0;i<all.length;i++){
    var el=all[i];
    if(el===document.documentElement||el===document.body)continue;
    if(el.scrollTop>0||el.scrollLeft>0){
      var sel=cssSel(el);
      if(sel)saved.push({sel:sel,top:el.scrollTop,left:el.scrollLeft});
    }
  }
  return saved;
}
function restoreInnerScrolls(saved){
  for(var i=0;i<saved.length;i++){
    try{var el=document.querySelector(saved[i].sel);if(el){el.scrollTop=saved[i].top;el.scrollLeft=saved[i].left;}}catch(e){}
  }
}
function applyFallbackHighlight(selector,texts){
  var count=0;
  if(texts&&texts.length&&document.body){
    var walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT,null),nodes=[],n;
    while((n=walker.nextNode())){
      var pe=n.parentElement;
      if(pe&&SKIP_HIGHLIGHT_TAGS[pe.tagName])continue;
      nodes.push(n);
    }
    for(var t=0;t<texts.length;t++){
      var needle=texts[t];
      if(!needle)continue;
      for(var k=0;k<nodes.length;k++){
        var val=nodes[k].nodeValue||"",idx=val.indexOf(needle);
        if(idx>=0){count+=wrapTextNode(nodes[k],[[idx,idx+needle.length]]);break;}
      }
    }
  }
  if(!count&&selector){
    try{var target=document.querySelector(selector);if(target&&target!==document.body&&target!==document.documentElement){target.setAttribute("data-strut-live-edit-highlight","element");count=1;}}catch(e){}
  }
  return count;
}
function applyInPlaceUpdate(html,edit){
  ensureStyle();
  clearHover();
  var sx=window.scrollX||document.documentElement.scrollLeft||0;
  var sy=window.scrollY||document.documentElement.scrollTop||0;
  var innerScrolls=captureInnerScrolls();
  var newDoc=new DOMParser().parseFromString(html,"text/html");
  var oldScripts=nonBridgeScripts(document),newScripts=nonBridgeScripts(newDoc);
  var scriptsChanged=oldScripts.length!==newScripts.length;
  if(!scriptsChanged){for(var i=0;i<oldScripts.length;i++){if(oldScripts[i]!==newScripts[i]){scriptsChanged=true;break;}}}
  if(scriptsChanged){
    parent.postMessage({type:UPDATED,editId:edit&&edit.editId,highlightedCount:0,scrollX:sx,scrollY:sy,needsReload:true},"*");
    return;
  }
  clearHighlights();
  syncHeadStyles(newDoc);
  var count=0;
  if(document.body&&newDoc.body){
    syncAttrs(document.body,newDoc.body);
    count=patchChildren(document.body,newDoc.body);
  }
  if(!count&&edit&&edit.targetSelector){
    count=applyFallbackHighlight(edit.targetSelector,null);
  }
  restoreInnerScrolls(innerScrolls);
  window.scrollTo(sx,sy);
  requestAnimationFrame(function(){restoreInnerScrolls(innerScrolls);window.scrollTo(sx,sy);});
  parent.postMessage({type:UPDATED,editId:edit&&edit.editId,highlightedCount:count,scrollX:sx,scrollY:sy},"*");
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
  if(e.source!==parent||!d)return;
  if(d.type===MODE){
    if(typeof d.textEnabled==="boolean")textEnabled=d.textEnabled;
    if(typeof d.pickObject==="boolean")setPickMode(d.pickObject);
  }else if(d.type===UPDATE&&typeof d.html==="string"){
    applyInPlaceUpdate(d.html,d.edit||null);
  }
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
function applyInitialState(){
  if(INIT_HIGHLIGHT){
    ensureStyle();
    applyFallbackHighlight(INIT_HIGHLIGHT.selector,INIT_HIGHLIGHT.texts);
  }
  if(INIT_SCROLL){
    window.scrollTo(INIT_SCROLL.x||0,INIT_SCROLL.y||0);
    requestAnimationFrame(function(){window.scrollTo(INIT_SCROLL.x||0,INIT_SCROLL.y||0);});
  }
}
if(INIT_SCROLL||INIT_HIGHLIGHT){
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",applyInitialState);
  else applyInitialState();
}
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
  initial: LiveEditBridgeInit = {},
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
  const scriptTag = `<script data-strut-live-edit-bridge="1">${liveEditBridgeScriptSource(initial).replace(/<\/script/gi, "<\\/script")}</script>`;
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

// ── Text & DOM diff helpers for highlighting applied edits ─────────────────

interface TokenSpan {
  v: string;
  s: number;
  e: number;
}

function tokenizeWords(s: string): TokenSpan[] {
  const toks: TokenSpan[] = [];
  const re = /\S+|\s+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    toks.push({ v: m[0], s: m.index, e: m.index + m[0].length });
  }
  return toks;
}

function trimWhitespaceRange(s: string, start: number, end: number): TextRange | null {
  let a = Math.max(0, start);
  let b = Math.min(s.length, end);
  while (a < b && /\s/.test(s[a]!)) a++;
  while (b > a && /\s/.test(s[b - 1]!)) b--;
  return b > a ? [a, b] : null;
}

function diffSingleLine(prev: string, next: string, offset = 0): TextRange[] {
  if (!next || prev === next) return [];
  if (!prev) {
    const r = trimWhitespaceRange(next, 0, next.length);
    return r ? [[r[0] + offset, r[1] + offset]] : [];
  }
  const a = tokenizeWords(prev);
  const b = tokenizeWords(next);
  let p = 0;
  while (p < a.length && p < b.length && a[p]!.v === b[p]!.v) p++;
  let sa = a.length - 1;
  let sb = b.length - 1;
  while (sa >= p && sb >= p && a[sa]!.v === b[sb]!.v) {
    sa--;
    sb--;
  }
  if (sb < p) return [];
  const r = trimWhitespaceRange(next, b[p]!.s, b[sb]!.e);
  return r ? [[r[0] + offset, r[1] + offset]] : [];
}

interface LineSpan {
  text: string;
  offset: number;
}

function splitLinesWithOffsets(s: string): LineSpan[] {
  const out: LineSpan[] = [];
  let start = 0;
  for (let i = 0; i <= s.length; i++) {
    if (i === s.length || s[i] === "\n") {
      out.push({ text: s.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  return out;
}

function lcsEqualPairs(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  const m = a.length;
  const n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const below = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? below[j + 1]! + 1 : Math.max(below[j]!, row[j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

/**
 * Compute sorted, non-overlapping `[start, end]` character ranges in `next`
 * covering text that was added or modified relative to `prev`.
 */
export function diffChangedRanges(prev: string, next: string): TextRange[] {
  if (!next || prev === next) return [];
  if (!prev) {
    const r = trimWhitespaceRange(next, 0, next.length);
    return r ? [r] : [];
  }
  if (!prev.includes("\n") && !next.includes("\n")) {
    return diffSingleLine(prev, next, 0);
  }
  const oldLines = splitLinesWithOffsets(prev);
  const newLines = splitLinesWithOffsets(next);

  let p = 0;
  while (p < oldLines.length && p < newLines.length && oldLines[p]!.text === newLines[p]!.text) p++;
  let oa = oldLines.length - 1;
  let na = newLines.length - 1;
  while (oa >= p && na >= p && oldLines[oa]!.text === newLines[na]!.text) {
    oa--;
    na--;
  }
  if (na < p) return [];

  const oldMid = oldLines.slice(p, oa + 1);
  const newMid = newLines.slice(p, na + 1);
  const ranges: TextRange[] = [];

  const diffSegment = (oSlice: LineSpan[], nSlice: LineSpan[]) => {
    const minLen = Math.min(oSlice.length, nSlice.length);
    for (let i = 0; i < minLen; i++) {
      ranges.push(...diffSingleLine(oSlice[i]!.text, nSlice[i]!.text, nSlice[i]!.offset));
    }
    for (let j = minLen; j < nSlice.length; j++) {
      const r = trimWhitespaceRange(nSlice[j]!.text, 0, nSlice[j]!.text.length);
      if (r) ranges.push([r[0] + nSlice[j]!.offset, r[1] + nSlice[j]!.offset]);
    }
  };

  if (oldMid.length === 0) {
    diffSegment([], newMid);
  } else if (oldMid.length === newMid.length) {
    diffSegment(oldMid, newMid);
  } else if (oldMid.length * newMid.length <= 4000) {
    const anchors = lcsEqualPairs(
      oldMid.map((l) => l.text),
      newMid.map((l) => l.text),
    );
    let oi = 0;
    let ni = 0;
    for (const [ai, aj] of anchors) {
      diffSegment(oldMid.slice(oi, ai), newMid.slice(ni, aj));
      oi = ai + 1;
      ni = aj + 1;
    }
    diffSegment(oldMid.slice(oi), newMid.slice(ni));
  } else {
    diffSegment(oldMid, newMid);
  }

  return ranges;
}

/**
 * Compare rendered text node strings before and after an update, returning a
 * map of `nextIndex -> TextRange[]` for text nodes that were added or modified.
 */
export function diffTextNodeLists(
  prevTexts: readonly string[],
  nextTexts: readonly string[],
): Map<number, TextRange[]> {
  const out = new Map<number, TextRange[]>();
  if (nextTexts.length === 0) return out;
  let p = 0;
  while (p < prevTexts.length && p < nextTexts.length && prevTexts[p] === nextTexts[p]) p++;
  let pa = prevTexts.length - 1;
  let na = nextTexts.length - 1;
  while (pa >= p && na >= p && prevTexts[pa] === nextTexts[na]) {
    pa--;
    na--;
  }
  if (na < p) return out;

  const oldMid = prevTexts.slice(p, pa + 1);
  const newMid = nextTexts.slice(p, na + 1);

  const recordSlice = (oStart: number, oEnd: number, nStart: number, nEnd: number) => {
    const oLen = oEnd - oStart;
    const nLen = nEnd - nStart;
    const minLen = Math.min(oLen, nLen);
    for (let i = 0; i < minLen; i++) {
      const ranges = diffChangedRanges(oldMid[oStart + i]!, newMid[nStart + i]!);
      if (ranges.length > 0) out.set(p + nStart + i, ranges);
    }
    for (let j = minLen; j < nLen; j++) {
      const s = newMid[nStart + j]!;
      const r = trimWhitespaceRange(s, 0, s.length);
      if (r) out.set(p + nStart + j, [r]);
    }
  };

  if (oldMid.length === 0 || oldMid.length === newMid.length || oldMid.length * newMid.length > 4000) {
    recordSlice(0, oldMid.length, 0, newMid.length);
  } else {
    const anchors = lcsEqualPairs(oldMid, newMid);
    let oi = 0;
    let ni = 0;
    for (const [ai, aj] of anchors) {
      recordSlice(oi, ai, ni, aj);
      oi = ai + 1;
      ni = aj + 1;
    }
    recordSlice(oi, oldMid.length, ni, newMid.length);
  }
  return out;
}

/** Extract short changed text snippets between two strings (used for script-reload fallback highlights). */
export function extractChangedTextSnippets(prev: string, next: string, maxSnippets = 6): string[] {
  const ranges = diffChangedRanges(prev, next);
  const snippets: string[] = [];
  for (const [start, end] of ranges) {
    const piece = next.slice(start, end).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (piece.length >= 2) {
      snippets.push(piece.slice(0, 120));
      if (snippets.length >= maxSnippets) break;
    }
  }
  return snippets;
}

const SKIP_DOC_HIGHLIGHT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "SVG"]);

/** Collect visible text node values inside `root` in document order. */
export function collectDomTextNodes(root: Element): string[] {
  const out: string[] = [];
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const pe = node.parentElement;
    if (pe && SKIP_DOC_HIGHLIGHT_TAGS.has(pe.tagName)) continue;
    out.push(node.nodeValue ?? "");
  }
  return out;
}

/**
 * Wrap text nodes in `root` that changed relative to `prevTexts` with
 * `<mark class="artifact-live-highlight" data-live-edit-highlight="1">`.
 * Falls back to marking `fallbackSelector` as an updated element when no text
 * diff is present. Returns the number of highlights applied.
 */
export function applyDomTextHighlights(
  root: Element,
  prevTexts: readonly string[],
  fallbackSelector?: string,
): number {
  const doc = root.ownerDocument;
  const textNodes: Text[] = [];
  const nextTexts: string[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const pe = node.parentElement;
    if (pe && SKIP_DOC_HIGHLIGHT_TAGS.has(pe.tagName)) continue;
    textNodes.push(node as Text);
    nextTexts.push(node.nodeValue ?? "");
  }

  const diffMap = diffTextNodeLists(prevTexts, nextTexts);
  let count = 0;
  for (const [idx, ranges] of diffMap.entries()) {
    const tn = textNodes[idx];
    if (!tn || !tn.parentNode) continue;
    const s = tn.nodeValue ?? "";
    let pos = 0;
    const frag = doc.createDocumentFragment();
    let wrapped = 0;
    for (const [rs, re] of ranges) {
      const a = Math.max(pos, rs);
      const b = Math.min(s.length, re);
      if (b <= a) continue;
      if (a > pos) frag.appendChild(doc.createTextNode(s.slice(pos, a)));
      const mark = doc.createElement("mark");
      mark.className = "artifact-live-highlight";
      mark.setAttribute("data-live-edit-highlight", "1");
      mark.textContent = s.slice(a, b);
      frag.appendChild(mark);
      pos = b;
      wrapped++;
    }
    if (wrapped > 0) {
      if (pos < s.length) frag.appendChild(doc.createTextNode(s.slice(pos)));
      tn.parentNode.replaceChild(frag, tn);
      count += wrapped;
    }
  }

  if (count === 0 && fallbackSelector) {
    try {
      const target = root.querySelector(fallbackSelector);
      if (target && target !== root) {
        target.setAttribute("data-live-edit-highlight", "element");
        count = 1;
      }
    } catch {
      // Ignore invalid selectors from legacy edits.
    }
  }
  return count;
}
