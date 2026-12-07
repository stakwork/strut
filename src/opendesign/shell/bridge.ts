/**
 * Tiny self-contained script injected into each sandbox="allow-scripts"
 * <iframe srcdoc> variant cell. Reports hover and click targets to the
 * OpenDesign shell via postMessage, and obeys mode switches (select, hand,
 * comment, present) from the parent.
 */
export function injectCellBridge(rawHtml: string, cellId: string): string {
  const safeId = JSON.stringify(cellId);
  const closeScript = "</" + "script>";
  const script = `<script data-opendesign-bridge>(function(){
var CELL_ID=${safeId};
var mode="select";
var lastHover=null;
function cssIdent(el){
  if(!el||el.nodeType!==1)return "";
  var tag=el.tagName.toLowerCase();
  if(el.id&&/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(el.id))return tag+"#"+el.id;
  var cls=(typeof el.className==="string"?el.className:"").trim().split(/\\s+/).filter(Boolean).slice(0,2);
  if(cls.length)return tag+"."+cls.join(".");
  var role=el.getAttribute("role");
  if(role)return tag+"[role="+role+"]";
  return tag;
}
function formatSelector(el){
  var base=cssIdent(el);
  if(!base)return "element";
  if(base.indexOf("#")!==-1||base.indexOf(".")!==-1||base.indexOf("[")!==-1)return "<"+base+">";
  return base;
}
function rectOf(el){
  var r=el.getBoundingClientRect();
  return {x:Math.round(r.left),y:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)};
}
function pickTarget(t){
  if(!t||t.nodeType!==1)return null;
  if(t===document.documentElement||t===document.body)return t;
  return t;
}
function post(type,payload){
  try{window.parent.postMessage(Object.assign({type:type,cellId:CELL_ID},payload),"*");}catch(_){}
}
document.addEventListener("mousemove",function(e){
  if(mode==="present"||mode==="hand")return;
  var el=pickTarget(e.target);
  if(!el||el===lastHover)return;
  lastHover=el;
  post("od:hover",{selector:formatSelector(el),tag:el.tagName.toLowerCase(),rect:rectOf(el)});
},true);
document.addEventListener("mouseleave",function(){
  if(lastHover){lastHover=null;post("od:hover-clear",{});}
},true);
document.addEventListener("click",function(e){
  if(mode==="present"||mode==="hand")return;
  var el=pickTarget(e.target);
  if(!el)return;
  e.preventDefault();
  e.stopPropagation();
  var text=(el.innerText||el.textContent||"").trim().replace(/\\s+/g," ").slice(0,80);
  post("od:select",{
    selector:formatSelector(el),
    tag:el.tagName.toLowerCase(),
    rect:rectOf(el),
    text:text,
    clickX:Math.round(e.clientX),
    clickY:Math.round(e.clientY)
  });
},true);
document.addEventListener("keydown",function(e){
  if(mode==="present")return;
  if(e.target&&(e.target.tagName==="INPUT"||e.target.tagName==="TEXTAREA"||e.target.isContentEditable))return;
  if(e.key==="Escape"||e.key==="v"||e.key==="V"||e.key==="h"||e.key==="H"||e.key==="c"||e.key==="C"||e.key==="p"||e.key==="P"||e.key===" "||((e.metaKey||e.ctrlKey)&&(e.key==="="||e.key==="+"||e.key==="-"||e.key==="0"||e.key==="1"))){
    if(e.key===" "||e.metaKey||e.ctrlKey)e.preventDefault();
    post("od:keydown",{key:e.key,metaKey:e.metaKey,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey});
  }
},true);
window.addEventListener("message",function(e){
  var d=e.data;
  if(!d||typeof d!=="object")return;
  if(d.type==="od:mode"){
    mode=d.mode||"select";
    document.documentElement.style.cursor=mode==="comment"?"crosshair":mode==="select"?"default":"";
    if(mode==="present"||mode==="hand"){lastHover=null;}
  }
});
})();${closeScript}`;

  // Ensure the document has a basic wrapper if a fragment was provided
  const trimmed = rawHtml.trim();
  const hasDoc = /<html[\s>]/i.test(trimmed) || /<!doctype/i.test(trimmed);
  if (!hasDoc) {
    return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}*,*::before,*::after{box-sizing:inherit;}</style></head><body>${trimmed}${script}</body></html>`;
  }
  if (/<\/body>/i.test(trimmed)) {
    return trimmed.replace(/<\/body>/i, `${script}</body>`);
  }
  if (/<\/html>/i.test(trimmed)) {
    return trimmed.replace(/<\/html>/i, `${script}</html>`);
  }
  return trimmed + script;
}
