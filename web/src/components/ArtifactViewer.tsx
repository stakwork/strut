import type { JSX } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { createPortal } from "preact/compat";
import {
  API_BASE,
  artifactUrl,
  createArtifactEdit,
  downloadArtifact,
  fetchArtifactBlob,
  fetchArtifactText,
  fileScopeOf,
  listArtifactEdits,
  type ArtifactEditRecord,
} from "../api";
import { artifactKind, artifactRel, directoryEntries, isPeerPath, isServedFilePath, parseWalkthrough, resolveArtifactLink, viewerKind, walkthroughManifest } from "@strut/kit/folds";
import { artifactSoloAddress, type ArtifactGalleryItem } from "../app-links";
import { artifactTitle, pdfFilename, pdfModeOf } from "../artifact-pdf";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  CrosshairIcon,
  DownloadIcon,
  EditIcon,
  ExternalIcon,
  FileDownIcon,
  PauseIcon,
  PlayIcon,
  ReloadIcon,
} from "../icons";
import {
  applyDomTextHighlights,
  collectDomTextNodes,
  computePopoverPosition,
  describeSelection,
  diffChangedRanges,
  extractChangedTextSnippets,
  formatEditTime,
  hasActiveArtifactEdits,
  injectLiveEditBridge,
  jobArtifactOf,
  LIVE_EDIT_MODE_MESSAGE,
  LIVE_EDIT_UPDATE_MESSAGE,
  newlyAppliedArtifactEdits,
  parseLiveEditSelectMessage,
  parseLiveEditUpdatedMessage,
  parsePdfPage,
  selectorForElement,
  supportsLiveEdit,
  type LiveEditAppliedHint,
  type LiveEditRect,
  type LiveEditSelection,
  type TextRange,
} from "../live-edit";
import { useFileBlob, useFileScope } from "../use-artifact-url";
import { Markdown, type MarkdownLink } from "./Markdown";
import { AppHost, type HostedApp } from "./AppHost";
import { ShareLinkButton } from "./CopyButton";
import { PdfArtifactView } from "./PdfArtifactView";

// ── Artifact viewer ────────────────────────────────────────────────────────
//
// A modal that shows one run artifact rendered by its kind (`artifact-view.ts`):
// markdown through the chat's renderer, images / video / audio as media,
// pdf + html in a frame (html sandboxed, scripts allowed — a step wrote it,
// and the one thing its URL holds is the run's file token), text in a pre,
// a DIRECTORY as one level of folders and files, a WALKTHROUGH (a
// `browser/walkthrough` recording's manifest, or the directory holding one:
// `walkthroughManifest`) as frames to play and scrub through.
// Opened from the eye beside
// an artifact link (`ValueFields`) — and it MOVES: a link in a markdown file
// that names a sibling (`resolveArtifactLink`) and a row of a directory open
// in place, with a back arrow over the trail; a link to anything else stays
// a link. Everything it shows is one scope's files — the run's, or the
// job's — whose listing (`useFileScope`) tells a directory from a file and
// carries the token every `src` and link needs, so the body waits for it.
// Portaled onto <body>: the events panel and the flyout are their own
// stacking contexts, so a backdrop rendered inside one would sit under the
// other.
//
// An APP the caller names (`app`: a published app, its document the path)
// renders through the app host, not as an HTML page.
//
// A PEER's file (`/peers/<id>/…`, plans/chained-orchestrators.md §5) is read
// through this strut with its token for the peer: no `?t=` opens it from a
// link, and the key must never ride in a `src`. So it is fetched with the
// UI's own credential and shown from the bytes — an image, video, audio or
// PDF from an object URL, an HTML page as the text of a frame that runs
// nothing (the read-through never serves a peer's page with scripts) — and
// a file nothing renders downloads. `solo`: in normal flow, no backdrop —
// the viewer alone in the window with nothing to close (`?artifact=…&solo=1`),
// or the app host's side panel (./AppWithPanel), which passes `onClose`.

export function ArtifactViewer(props: {
  path: string;
  /** Short human-readable title shown in the header instead of the raw path. */
  title?: string;
  /** Optional sibling image gallery to step through with prev/next arrows and arrow keys. */
  gallery?: readonly ArtifactGalleryItem[];
  onClose?: () => void;
  solo?: boolean;
  /** An app to render through the host (the path is its document). */
  app?: HostedApp;
  /** A strut link the app opened (`ui/open-link`). */
  onNavigate?: (params: Record<string, string>) => void;
  /** Active conversation id when opened beside Jamie chat (wired in orchestrator-live-update). */
  conversationId?: string;
  /** Called immediately after a live-edit comment is recorded in the graph queue. */
  onEditSubmitted?: (edit: ArtifactEditRecord) => void;
}) {
  const [path, setPath] = useState(props.path);
  const [trail, setTrail] = useState<string[]>([]);
  const [reload, setReload] = useState(0);
  const [textLoading, setTextLoading] = useState(false);
  const [frameLoading, setFrameLoading] = useState(false);
  useEffect(() => { setPath(props.path); setTrail([]); setReload(0); setFrameLoading(false); }, [props.path]);

  const gallery = props.gallery && props.gallery.length > 1 && trail.length === 0 ? props.gallery : undefined;
  const galleryIndex = gallery ? gallery.findIndex((g) => g.path === path) : -1;
  const hasGallery = !!gallery && galleryIndex >= 0;
  const canPrev = hasGallery && galleryIndex > 0;
  const canNext = hasGallery && galleryIndex < gallery.length - 1;
  const galleryTitle = hasGallery ? gallery[galleryIndex]?.title : undefined;
  const goGallery = (nextIndex: number) => {
    const item = gallery?.[nextIndex];
    if (!item) return;
    setPath(item.path);
    setReload(0);
  };

  const scope = useFileScope(path, reload);
  const files = scope?.files ?? null;
  const kind = viewerKind(path, files);
  // The file shown: the path, or for a recording's directory its manifest.
  const file = (kind === "walkthrough" ? walkthroughManifest(path, files) : null) ?? path;
  const peer = isPeerPath(path);
  const hosted = props.app && path === props.path ? props.app : null;
  const jobArt = !hosted && !peer ? jobArtifactOf(file) : null;
  const liveEditCapable = supportsLiveEdit(file, kind, Boolean(hosted));
  const wantsText = !hosted && (kind === "markdown" || kind === "text" || kind === "walkthrough" || (kind === "html" && (peer || liveEditCapable)));
  const wantsBlob = !hosted && peer && (kind === "image" || kind === "video" || kind === "audio" || kind === "pdf");
  const blob = useFileBlob(wantsBlob ? path : null, kind === "pdf" ? "application/pdf" : undefined, reload);
  const url = !scope ? undefined : peer ? blob.url ?? undefined : artifactUrl(file, scope.token);
  const viewUrl = !scope ? undefined : peer ? blob.url ?? undefined : artifactUrl(file, scope.token, reload || undefined);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [pdfBusy, setPdfBusy] = useState(false);
  useEffect(() => { setFrameLoading(false); }, [file, kind]);

  // ── Live Edit state (ON by default for local job HTML/Markdown/text/PDF) ──
  const [liveEditEnabled, setLiveEditEnabled] = useState(true);
  const [pickObject, setPickObject] = useState(false);
  const [selection, setSelection] = useState<LiveEditSelection | null>(null);
  const [commentText, setCommentText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [savedNotice, setSavedNotice] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [edits, setEdits] = useState<ArtifactEditRecord[]>([]);
  const [editsLoading, setEditsLoading] = useState(false);
  const [editsError, setEditsError] = useState("");

  const bodyRef = useRef<HTMLDivElement>(null);
  const htmlFrameRef = useRef<HTMLIFrameElement>(null);
  const docStageRef = useRef<HTMLDivElement>(null);
  const docHoveredRef = useRef<Element | null>(null);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const prevEditsRef = useRef<ArtifactEditRecord[]>([]);
  const editsLoadedRef = useRef(false);

  // In-place live refresh state (avoids tearing down HTML iframes or losing scroll).
  const [iframeSrcDoc, setIframeSrcDoc] = useState<string>("");
  const [iframeHardKey, setIframeHardKey] = useState(0);
  const [mdVersion, setMdVersion] = useState(0);
  const [plainHighlightRanges, setPlainHighlightRanges] = useState<TextRange[]>([]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const kindRef = useRef(kind);
  kindRef.current = kind;
  const fileRef = useRef(file);
  fileRef.current = file;
  const textRef = useRef<string | null>(text);
  textRef.current = text;
  const liveEditEnabledRef = useRef(liveEditEnabled);
  liveEditEnabledRef.current = liveEditEnabled;
  const pickObjectRef = useRef(pickObject);
  pickObjectRef.current = pickObject;
  const iframeLoadedRef = useRef(false);
  const pendingIframeUpdateRef = useRef<{ html: string; prevHtml: string; edit: LiveEditAppliedHint } | null>(null);
  const pendingScriptFallbackRef = useRef<{ html: string; prevHtml: string; edit: LiveEditAppliedHint } | null>(null);
  const pendingDocHighlightRef = useRef<{
    prevTexts: string[];
    scrollTop: number;
    scrollLeft: number;
    selector?: string;
  } | null>(null);
  const pendingPlainScrollRef = useRef<{ scrollTop: number; scrollLeft: number } | null>(null);
  const pendingPdfScrollRef = useRef<{ scrollTop: number; scrollLeft: number } | null>(null);

  const clearDocHover = () => {
    if (docHoveredRef.current) {
      docHoveredRef.current.removeAttribute("data-live-edit-hover");
      docHoveredRef.current = null;
    }
  };

  // HTML iframe bridge: inject `<base href>` + postMessage script for `srcdoc`
  // while preserving `sandbox="allow-scripts"`.
  const htmlBaseHref = useMemo(() => {
    if (!liveEditCapable || kind !== "html" || typeof location === "undefined") return undefined;
    const dir = file.slice(0, file.lastIndexOf("/") + 1);
    try {
      return new URL(`${API_BASE}${dir}`, location.origin).href;
    } catch {
      return undefined;
    }
  }, [liveEditCapable, kind, file]);
  const htmlBaseHrefRef = useRef(htmlBaseHref);
  htmlBaseHrefRef.current = htmlBaseHref;

  // Reset transient selection / pick / highlight state when navigating to a different artifact.
  useEffect(() => {
    setPickObject(false);
    setSelection(null);
    setCommentText("");
    setSubmitError("");
    setIframeSrcDoc("");
    setIframeHardKey(0);
    setMdVersion(0);
    setPlainHighlightRanges([]);
    iframeLoadedRef.current = false;
    pendingIframeUpdateRef.current = null;
    pendingScriptFallbackRef.current = null;
    pendingDocHighlightRef.current = null;
    pendingPlainScrollRef.current = null;
    pendingPdfScrollRef.current = null;
    prevEditsRef.current = [];
    editsLoadedRef.current = false;
    clearDocHover();
  }, [file]);

  useEffect(() => {
    if (!liveEditEnabled) {
      setPickObject(false);
      setSelection(null);
      clearDocHover();
    }
  }, [liveEditEnabled]);

  useEffect(() => {
    if (!pickObject) clearDocHover();
  }, [pickObject]);

  useEffect(() => {
    if (selection) {
      setTimeout(() => commentInputRef.current?.focus(), 0);
    }
  }, [selection]);

  useEffect(() => {
    if (!savedNotice) return;
    const t = setTimeout(() => setSavedNotice(""), 2600);
    return () => clearTimeout(t);
  }, [savedNotice]);

  // Apply newly completed edits in place without reloading the whole page or
  // losing the user's scroll position, highlighting what changed.
  const applyLiveEditRefresh = (applied: readonly ArtifactEditRecord[]) => {
    const curFile = fileRef.current;
    const curKind = kindRef.current;
    const latest = applied[applied.length - 1]!;
    const editHint: LiveEditAppliedHint = {
      editId: latest.editId,
      seq: latest.seq,
      targetKind: latest.targetKind,
      ...(latest.targetQuote ? { targetQuote: latest.targetQuote } : {}),
      ...(latest.targetSelector ? { targetSelector: latest.targetSelector } : {}),
    };
    const notice =
      applied.length === 1
        ? `Updated (#${latest.seq})`
        : `Updated (${applied.length} edits applied)`;

    if (curKind === "pdf") {
      if (bodyRef.current) {
        pendingPdfScrollRef.current = {
          scrollTop: bodyRef.current.scrollTop,
          scrollLeft: bodyRef.current.scrollLeft,
        };
      }
      setReload((n) => n + 1);
      setSavedNotice(notice);
      return;
    }

    if (curKind !== "html" && curKind !== "markdown" && curKind !== "text") {
      setReload((n) => n + 1);
      setSavedNotice(notice);
      return;
    }

    fetchArtifactText(curFile, { cache: "no-store" }).then(
      (nextText) => {
        if (!mountedRef.current || fileRef.current !== curFile) return;
        const prevText = textRef.current ?? "";
        textRef.current = nextText;

        if (curKind === "html") {
          setText(nextText);
          const win = htmlFrameRef.current?.contentWindow;
          if (win && iframeLoadedRef.current) {
            pendingScriptFallbackRef.current = { html: nextText, prevHtml: prevText, edit: editHint };
            win.postMessage({ type: LIVE_EDIT_UPDATE_MESSAGE, html: nextText, edit: editHint }, "*");
          } else {
            pendingIframeUpdateRef.current = { html: nextText, prevHtml: prevText, edit: editHint };
          }
        } else if (curKind === "markdown") {
          const prevTexts = docStageRef.current ? collectDomTextNodes(docStageRef.current) : [];
          pendingDocHighlightRef.current = {
            prevTexts,
            scrollTop: bodyRef.current?.scrollTop ?? 0,
            scrollLeft: bodyRef.current?.scrollLeft ?? 0,
            ...(editHint.targetSelector ? { selector: editHint.targetSelector } : {}),
          };
          setText(nextText);
          setMdVersion((v) => v + 1);
        } else if (curKind === "text") {
          pendingPlainScrollRef.current = {
            scrollTop: bodyRef.current?.scrollTop ?? 0,
            scrollLeft: bodyRef.current?.scrollLeft ?? 0,
          };
          setPlainHighlightRanges(diffChangedRanges(prevText, nextText));
          setText(nextText);
        }
        setSavedNotice(notice);
      },
      () => {
        if (!mountedRef.current || fileRef.current !== curFile) return;
        // Fall back to standard reload if direct text fetch failed.
        setReload((n) => n + 1);
        setSavedNotice(notice);
      },
    );
  };

  // Load chronological edit history for this local job artifact. When polling
  // (`quiet: true`), detect edits that newly transitioned to `applied` and
  // update the artifact in place with scroll retention and change highlighting.
  const refreshEdits = (
    jobId: string,
    relPath: string,
    opts?: { cancelled?: () => boolean; quiet?: boolean },
  ) => {
    if (!opts?.quiet) {
      setEditsLoading(true);
      setEditsError("");
    }
    listArtifactEdits(jobId, { path: relPath }).then(
      (res) => {
        if (opts?.cancelled?.()) return;
        const sorted = [...(res.edits ?? [])].sort((a, b) => a.seq - b.seq);
        if (editsLoadedRef.current) {
          const applied = newlyAppliedArtifactEdits(prevEditsRef.current, sorted);
          if (applied.length > 0) {
            applyLiveEditRefresh(applied);
          }
        }
        prevEditsRef.current = sorted;
        editsLoadedRef.current = true;
        setEdits(sorted);
        if (!opts?.quiet) setEditsLoading(false);
      },
      (err) => {
        if (opts?.cancelled?.()) return;
        const msg = err instanceof Error ? err.message : String(err);
        // If graph backend is not configured (501), treat history as empty quietly.
        if (msg.includes("501") || msg.includes("graph backend is not configured")) {
          setEdits([]);
          setEditsError("");
        } else if (!opts?.quiet) {
          setEditsError(msg);
        }
        if (!opts?.quiet) setEditsLoading(false);
      },
    );
  };

  useEffect(() => {
    if (!liveEditCapable || !jobArt) {
      setEdits([]);
      setEditsError("");
      setHistoryOpen(false);
      prevEditsRef.current = [];
      editsLoadedRef.current = false;
      return;
    }
    let off = false;
    refreshEdits(jobArt.jobId, jobArt.relPath, { cancelled: () => off });
    return () => { off = true; };
  }, [liveEditCapable, jobArt?.jobId, jobArt?.relPath]);

  const hasActiveEdits = hasActiveArtifactEdits(edits);

  // Poll edit history while edits are pending or in progress so History updates
  // live and the artifact updates in place as each edit reaches `applied`.
  useEffect(() => {
    if (!liveEditCapable || !jobArt || !hasActiveEdits) return;
    let off = false;
    const id = setInterval(() => {
      if (!off) refreshEdits(jobArt.jobId, jobArt.relPath, { cancelled: () => off, quiet: true });
    }, 1500);
    return () => {
      off = true;
      clearInterval(id);
    };
  }, [liveEditCapable, jobArt?.jobId, jobArt?.relPath, hasActiveEdits]);

  // Also check quietly when the window regains focus so edits applied from
  // another tab or side panel update the artifact in place right away.
  useEffect(() => {
    if (!liveEditCapable || !jobArt) return;
    let off = false;
    const onWake = () => {
      if (off || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
      refreshEdits(jobArt.jobId, jobArt.relPath, { cancelled: () => off, quiet: true });
    };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      off = true;
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [liveEditCapable, jobArt?.jobId, jobArt?.relPath]);

  // Convert a viewport-relative rect to coordinates inside `bodyRef` (including scroll).
  const toBodyRect = (viewportRect: LiveEditRect): LiveEditRect => {
    const bodyEl = bodyRef.current;
    if (!bodyEl) return viewportRect;
    const br = bodyEl.getBoundingClientRect();
    return {
      top: viewportRect.top - br.top + bodyEl.scrollTop,
      left: viewportRect.left - br.left + bodyEl.scrollLeft,
      width: viewportRect.width,
      height: viewportRect.height,
    };
  };

  const openSelection = (sel: LiveEditSelection, alreadyBodyRelative = false) => {
    const rect = alreadyBodyRelative ? sel.rect : toBodyRect(sel.rect);
    setSelection({ ...sel, rect });
    setCommentText("");
    setSubmitError("");
    if (sel.targetKind === "element") setPickObject(false);
  };

  const syncIframeMode = () => {
    const win = htmlFrameRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ type: LIVE_EDIT_MODE_MESSAGE, textEnabled: liveEditEnabledRef.current, pickObject: pickObjectRef.current }, "*");
  };

  useEffect(() => {
    if (!liveEditCapable || kind !== "html") return;
    syncIframeMode();
  }, [liveEditCapable, kind, liveEditEnabled, pickObject]);

  useEffect(() => {
    if (!liveEditCapable || kind !== "html") return;
    const onMessage = (e: MessageEvent) => {
      const frame = htmlFrameRef.current;
      if (!frame || e.source !== frame.contentWindow) return;
      const updated = parseLiveEditUpdatedMessage(e.data);
      if (updated) {
        const pending = pendingScriptFallbackRef.current;
        pendingScriptFallbackRef.current = null;
        if (updated.needsReload && pending) {
          // A <script> changed: fall back to a srcdoc reload that restores scroll & highlights.
          const snippets = extractChangedTextSnippets(pending.prevHtml, pending.html);
          iframeLoadedRef.current = false;
          setIframeSrcDoc(
            injectLiveEditBridge(pending.html, htmlBaseHrefRef.current, {
              textEnabled: liveEditEnabledRef.current,
              pickObject: pickObjectRef.current,
              initialScroll: { x: updated.scrollX, y: updated.scrollY },
              initialHighlight: {
                ...(pending.edit.targetSelector ? { selector: pending.edit.targetSelector } : {}),
                ...(snippets.length > 0 ? { texts: snippets } : {}),
              },
            }),
          );
          setIframeHardKey((k) => k + 1);
        }
        return;
      }
      const parsed = parseLiveEditSelectMessage(e.data);
      if (!parsed) return;
      const fr = frame.getBoundingClientRect();
      openSelection({
        ...parsed,
        rect: {
          top: fr.top + parsed.rect.top,
          left: fr.left + parsed.rect.left,
          width: parsed.rect.width,
          height: parsed.rect.height,
        },
      });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [liveEditCapable, kind]);

  // Apply post-commit highlights and restore scroll for Markdown updates.
  useLayoutEffect(() => {
    const pending = pendingDocHighlightRef.current;
    if (!pending) return;
    pendingDocHighlightRef.current = null;
    if (docStageRef.current) {
      applyDomTextHighlights(docStageRef.current, pending.prevTexts, pending.selector);
    }
    if (bodyRef.current) {
      bodyRef.current.scrollTop = pending.scrollTop;
      bodyRef.current.scrollLeft = pending.scrollLeft;
    }
    requestAnimationFrame(() => {
      if (bodyRef.current) {
        bodyRef.current.scrollTop = pending.scrollTop;
        bodyRef.current.scrollLeft = pending.scrollLeft;
      }
    });
  }, [mdVersion]);

  // Restore scroll position after plain-text in-place updates.
  useLayoutEffect(() => {
    const pending = pendingPlainScrollRef.current;
    if (!pending) return;
    pendingPlainScrollRef.current = null;
    if (bodyRef.current) {
      bodyRef.current.scrollTop = pending.scrollTop;
      bodyRef.current.scrollLeft = pending.scrollLeft;
    }
    requestAnimationFrame(() => {
      if (bodyRef.current) {
        bodyRef.current.scrollTop = pending.scrollTop;
        bodyRef.current.scrollLeft = pending.scrollLeft;
      }
    });
  }, [text, plainHighlightRanges]);

  // Markdown & plain-text selection + object picking.
  const pickableDocTarget = (node: EventTarget | null): Element | null => {
    const root = docStageRef.current;
    if (!root || !(node instanceof Node)) return null;
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    if (!el || !root.contains(el) || el === root) return null;
    const svg = el.closest("svg");
    if (svg && root.contains(svg)) return svg;
    const block = el.closest("table, pre, blockquote, figure, img, h1, h2, h3, h4, h5, h6, p, ul, ol, li, .mermaid-block");
    if (block && root.contains(block)) return block;
    return el;
  };

  const onDocMouseUp = () => {
    if (!liveEditCapable || !liveEditEnabled || pickObject) return;
    const root = docStageRef.current;
    const sel = window.getSelection();
    if (!root || !sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const quote = sel.toString().replace(/\s+/g, " ").trim();
    if (!quote) return;
    const range = sel.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) return;
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const anc = range.commonAncestorContainer;
    const el = anc.nodeType === 1 ? (anc as Element) : anc.parentElement;
    openSelection({
      targetKind: "text",
      quote: quote.slice(0, 500),
      selector: selectorForElement(el, root),
      rect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
    });
  };

  const onDocMouseMove = (e: MouseEvent) => {
    if (!liveEditCapable || !liveEditEnabled || !pickObject) return;
    const target = pickableDocTarget(e.target);
    if (target === docHoveredRef.current) return;
    clearDocHover();
    if (target) {
      docHoveredRef.current = target;
      target.setAttribute("data-live-edit-hover", "1");
    }
  };

  const onDocClick = (e: MouseEvent) => {
    if (!liveEditCapable || !liveEditEnabled || !pickObject) return;
    const root = docStageRef.current;
    const target = pickableDocTarget(e.target);
    if (!root || !target) return;
    e.preventDefault();
    e.stopPropagation();
    clearDocHover();
    const r = target.getBoundingClientRect();
    const label = target.getAttribute("aria-label") || target.getAttribute("alt") || target.getAttribute("title") || "";
    const txt = (label.trim() || (target.textContent ?? "").replace(/\s+/g, " ").trim()).slice(0, 160);
    const tag = target.tagName.toLowerCase();
    openSelection({
      targetKind: "element",
      quote: txt || `<${tag}>`,
      selector: selectorForElement(target, root),
      tagName: tag,
      rect: { top: r.top, left: r.left, width: r.width, height: r.height },
    });
  };

  const submitEdit = async () => {
    if (!jobArt || !selection || submitting) return;
    const comment = commentText.trim();
    if (!comment) return;
    setSubmitting(true);
    setSubmitError("");
    try {
      const { edit, runId, queued } = await createArtifactEdit(jobArt.jobId, {
        path: jobArt.relPath,
        title: displayTitle,
        targetKind: selection.targetKind,
        ...(selection.quote ? { targetQuote: selection.quote } : {}),
        ...(selection.selector ? { targetSelector: selection.selector } : {}),
        comment,
        ...(props.conversationId ? { conversationId: props.conversationId } : {}),
      });
      setEdits((prev) => {
        const next = [...prev.filter((e) => e.editId !== edit.editId), edit].sort((a, b) => a.seq - b.seq);
        prevEditsRef.current = next;
        editsLoadedRef.current = true;
        return next;
      });
      setSelection(null);
      setCommentText("");
      try { window.getSelection()?.removeAllRanges(); } catch {}
      setSavedNotice(
        queued
          ? `Queued edit #${edit.seq}`
          : runId
            ? `Applying edit #${edit.seq}…`
            : `Saved edit #${edit.seq}`,
      );
      props.onEditSubmitted?.(edit);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const onReload = () => {
    setReload((n) => n + 1);
    if (!hosted && !peer && (kind === "html" || kind === "pdf")) setFrameLoading(true);
    if (liveEditCapable && jobArt) refreshEdits(jobArt.jobId, jobArt.relPath);
  };
  const reloading = textLoading || frameLoading;

  const walkthroughTitle = kind === "walkthrough" && text ? parseWalkthrough(text, file)?.title : undefined;
  const explicitTitle = galleryTitle ?? (path === props.path ? props.title : undefined);
  const displayTitle = hosted
    ? (props.title?.trim() || hosted.name)
    : artifactTitle(path, {
        title: explicitTitle,
        text,
        kind,
        walkthroughTitle,
      });
  const pdfMode = hosted ? null : pdfModeOf(kind);

  const downloadPdf = async () => {
    if (!scope || !pdfMode || pdfBusy) return;
    setPdfBusy(true);
    try {
      const { buildArtifactPdf, savePdfBlob } = await import("../artifact-pdf-build");
      let pdfBlob: Blob;
      const freshInit = reload > 0 ? { cache: "no-store" as const } : undefined;
      if (pdfMode === "markdown" || pdfMode === "text") {
        const content = text ?? await fetchArtifactText(file, freshInit);
        pdfBlob = await buildArtifactPdf({ mode: pdfMode, title: displayTitle, text: content });
      } else if (pdfMode === "image") {
        const imageBlob = await fetchArtifactBlob(file, undefined, freshInit);
        pdfBlob = await buildArtifactPdf({ mode: "image", title: displayTitle, imageBlob });
      } else {
        const html = (peer && text != null) ? text : await fetchArtifactText(file, freshInit);
        pdfBlob = await buildArtifactPdf({ mode: "html", title: displayTitle, text: html, runScripts: !peer });
      }
      savePdfBlob(pdfBlob, pdfFilename(displayTitle));
    } catch (e) {
      console.error("[artifact-pdf] failed", e);
    } finally {
      setPdfBusy(false);
    }
  };

  useEffect(() => {
    const close = props.onClose;
    if (!close && !hasGallery && !selection && !pickObject) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (selection) {
          e.preventDefault();
          setSelection(null);
          setSubmitError("");
          return;
        }
        if (pickObject) {
          e.preventDefault();
          setPickObject(false);
          return;
        }
        if (close) {
          close();
          return;
        }
      }
      if (!hasGallery || e.altKey || e.ctrlKey || e.metaKey) return;
      const t = e.target;
      if (t instanceof HTMLElement && (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable)) {
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (canPrev) goGallery(galleryIndex - 1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (canNext) goGallery(galleryIndex + 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.onClose, hasGallery, canPrev, canNext, galleryIndex, gallery, selection, pickObject]);

  useEffect(() => {
    if (!wantsText) { setTextLoading(false); return; }
    let cancelled = false;
    if (reload === 0) setText(null);
    setError("");
    setTextLoading(true);
    fetchArtifactText(file, reload > 0 ? { cache: "no-store" } : undefined).then(
      (t) => {
        if (cancelled) return;
        textRef.current = t;
        setText(t);
        if (liveEditCapable && kind === "html") {
          iframeLoadedRef.current = false;
          setIframeSrcDoc(
            injectLiveEditBridge(t, htmlBaseHrefRef.current, {
              textEnabled: liveEditEnabledRef.current,
              pickObject: pickObjectRef.current,
            }),
          );
        }
        setTextLoading(false);
      },
      (e) => { if (!cancelled) { setError(e instanceof Error ? e.message : String(e)); setTextLoading(false); } },
    );
    return () => { cancelled = true; };
  }, [file, wantsText, reload, liveEditCapable, kind]);

  const go = (to: string) => { setTrail((t) => [...t, path]); setPath(to); setReload(0); };
  const back = () => {
    const prev = trail[trail.length - 1];
    if (prev === undefined) return;
    setTrail((t) => t.slice(0, -1));
    setPath(prev);
    setReload(0);
  };

  // Where a link in this file leads: a file of the scope opens in place when
  // something renders it, and is a link to the served file when nothing
  // does (a peer's downloads); anything outside the scope is left as written.
  const token = scope?.token ?? "";
  const resolveLink = (href: string): MarkdownLink | null => {
    const to = resolveArtifactLink(path, href);
    if (!to) return null;
    return {
      url: artifactUrl(to, token),
      open: viewerKind(to, files) ? () => go(to) : peer ? () => void downloadArtifact(to).catch(() => {}) : undefined,
      img: (alt) => <FileImg class="md-img" path={to} token={token} alt={alt} reload={reload} />,
    };
  };

  // Memoize rendered Markdown so UI state changes (popover, history, pick mode)
  // do not re-render the subtree and clear active live-edit `<mark>` highlights.
  const markdownContent = useMemo(
    () => (kind === "markdown" && text != null ? <Markdown key={mdVersion} source={text} resolveLink={resolveLink} /> : null),
    [kind, mdVersion, text, path, token, reload, files, peer],
  );

  const plainTextContent = useMemo(() => {
    if (kind !== "text" || text == null) return null;
    if (plainHighlightRanges.length === 0) return text;
    const parts: (string | JSX.Element)[] = [];
    let pos = 0;
    for (let i = 0; i < plainHighlightRanges.length; i++) {
      const [s, e] = plainHighlightRanges[i]!;
      const a = Math.max(pos, s);
      const b = Math.min(text.length, e);
      if (b <= a) continue;
      if (a > pos) parts.push(text.slice(pos, a));
      parts.push(
        <mark key={i} class="artifact-live-highlight" data-live-edit-highlight="1">
          {text.slice(a, b)}
        </mark>,
      );
      pos = b;
    }
    if (pos < text.length) parts.push(text.slice(pos));
    return parts;
  }, [kind, text, plainHighlightRanges]);

  const body = () => {
    if (hosted) return <AppHost app={hosted} reload={reload} {...(props.onNavigate ? { onNavigate: props.onNavigate } : {})} />;
    if (error || blob.error) return <div class="artifact-status tone-error">{error || blob.error}</div>;
    if (!scope || (wantsText && text == null) || (wantsBlob && !url)) return <div class="artifact-status">Loading…</div>;
    switch (kind) {
      case "markdown": return (
        <div
          ref={docStageRef}
          class={`artifact-doc-stage${liveEditCapable && liveEditEnabled && pickObject ? " is-picking" : ""}`}
          onMouseUp={onDocMouseUp}
          onMouseMove={onDocMouseMove}
          onMouseLeave={clearDocHover}
          onClick={onDocClick}
        >
          {markdownContent}
        </div>
      );
      case "text": return (
        <div
          ref={docStageRef}
          class={`artifact-doc-stage${liveEditCapable && liveEditEnabled && pickObject ? " is-picking" : ""}`}
          onMouseUp={onDocMouseUp}
          onMouseMove={onDocMouseMove}
          onMouseLeave={clearDocHover}
          onClick={onDocClick}
        >
          <pre class="artifact-text">{plainTextContent}</pre>
        </div>
      );
      case "image": return (
        <div class="artifact-img-stage">
          {hasGallery && (
            <button
              type="button"
              class="artifact-gallery-nav is-prev"
              onClick={() => goGallery(galleryIndex - 1)}
              disabled={!canPrev}
              aria-label="Previous image"
              title="Previous image (←)"
              data-testid="artifact-gallery-prev"
            >
              <ChevronLeftIcon size={18} />
            </button>
          )}
          <img key={`${path}:${reload}`} class="artifact-img" src={viewUrl} alt={displayTitle} />
          {hasGallery && (
            <button
              type="button"
              class="artifact-gallery-nav is-next"
              onClick={() => goGallery(galleryIndex + 1)}
              disabled={!canNext}
              aria-label="Next image"
              title="Next image (→)"
              data-testid="artifact-gallery-next"
            >
              <ChevronRightIcon size={18} />
            </button>
          )}
        </div>
      );
      case "video": return <video key={reload} class="artifact-media" src={viewUrl} controls />;
      case "audio": return <audio key={reload} class="artifact-audio" src={viewUrl} controls />;
      case "pdf": return liveEditCapable
        ? (
          <PdfArtifactView
            file={file}
            fallbackUrl={viewUrl}
            reload={reload}
            liveEditEnabled={liveEditEnabled}
            pickObject={pickObject}
            onSelect={(sel) => openSelection(sel)}
            onReady={() => {
              setFrameLoading(false);
              const pending = pendingPdfScrollRef.current;
              if (pending && bodyRef.current) {
                pendingPdfScrollRef.current = null;
                bodyRef.current.scrollTop = pending.scrollTop;
                bodyRef.current.scrollLeft = pending.scrollLeft;
                requestAnimationFrame(() => {
                  if (bodyRef.current) {
                    bodyRef.current.scrollTop = pending.scrollTop;
                    bodyRef.current.scrollLeft = pending.scrollLeft;
                  }
                });
              }
            }}
          />
        )
        : <iframe key={reload} class="artifact-frame" src={viewUrl} title={path} onLoad={() => setFrameLoading(false)} />;
      case "html": return peer
        ? <iframe key={reload} class="artifact-frame" srcdoc={text ?? ""} title={path} sandbox="" />
        : liveEditCapable
        ? (
          <iframe
            ref={htmlFrameRef}
            key={`${file}:${iframeHardKey}`}
            class="artifact-frame"
            srcdoc={iframeSrcDoc}
            title={path}
            sandbox="allow-scripts"
            onLoad={() => {
              setFrameLoading(false);
              iframeLoadedRef.current = true;
              syncIframeMode();
              const pending = pendingIframeUpdateRef.current;
              if (pending && htmlFrameRef.current?.contentWindow) {
                pendingIframeUpdateRef.current = null;
                pendingScriptFallbackRef.current = pending;
                htmlFrameRef.current.contentWindow.postMessage(
                  { type: LIVE_EDIT_UPDATE_MESSAGE, html: pending.html, edit: pending.edit },
                  "*",
                );
              }
            }}
          />
        )
        : <iframe key={reload} class="artifact-frame" src={viewUrl} title={path} sandbox="allow-scripts" onLoad={() => setFrameLoading(false)} />;
      case "directory": return <Directory files={scope.files} path={path} token={scope.token} onOpen={go} />;
      case "walkthrough": return <WalkthroughView key={`${file}:${reload}`} text={text ?? ""} manifest={file} token={scope.token} reload={reload} />;
      default: return <div class="artifact-status">No inline viewer for this file type.</div>;
    }
  };

  const popoverPos = selection && bodyRef.current
    ? computePopoverPosition(selection.rect, {
        width: bodyRef.current.clientWidth,
        height: bodyRef.current.clientHeight,
        scrollTop: bodyRef.current.scrollTop,
        scrollLeft: bodyRef.current.scrollLeft,
      })
    : selection
    ? { top: Math.max(12, selection.rect.top + selection.rect.height + 8), left: Math.max(12, selection.rect.left) }
    : null;

  const view = (
    <>
      <div class="artifact-dialog-head">
        {trail.length > 0 && (
          <button class="copy-btn" onClick={back} aria-label="Back" title="Back"><ArrowLeftIcon /></button>
        )}
        <span class="artifact-dialog-title" title={displayTitle}>{displayTitle}</span>
        {hasGallery && (
          <span class="artifact-gallery-count" data-testid="artifact-gallery-count">{galleryIndex + 1} / {gallery.length}</span>
        )}
        {liveEditCapable && (
          <div class="artifact-live-controls" data-testid="artifact-live-controls">
            <button
              type="button"
              class={`artifact-live-btn${liveEditEnabled ? " is-active" : ""}`}
              aria-pressed={liveEditEnabled}
              onClick={() => setLiveEditEnabled((v) => !v)}
              title={liveEditEnabled ? "Live Edit is on — highlight text to comment (click to pause)" : "Live Edit is paused (click to resume)"}
              data-testid="live-edit-toggle"
            >
              <EditIcon size={12} />
              <span>{liveEditEnabled ? "Live Edit" : "Paused"}</span>
            </button>
            <button
              type="button"
              class={`artifact-live-btn${pickObject ? " is-active" : ""}`}
              aria-pressed={pickObject}
              onClick={() => {
                if (!liveEditEnabled) {
                  setLiveEditEnabled(true);
                  setPickObject(true);
                } else {
                  setPickObject((v) => !v);
                }
              }}
              title="Click any chart, card, table, image, or element to comment on it"
              data-testid="live-edit-pick-object"
            >
              <CrosshairIcon size={12} />
              <span>Pick object</span>
            </button>
            <button
              type="button"
              class={`artifact-live-btn${historyOpen ? " is-active" : ""}`}
              aria-pressed={historyOpen}
              onClick={() => {
                const next = !historyOpen;
                setHistoryOpen(next);
                if (next && jobArt) refreshEdits(jobArt.jobId, jobArt.relPath);
              }}
              title="Show edit history"
              data-testid="live-edit-history-toggle"
            >
              <ClockIcon size={12} />
              <span>History{edits.length > 0 ? ` (${edits.length})` : ""}</span>
              {hasActiveEdits && <span class="artifact-live-dot" aria-hidden="true" data-testid="live-edit-active-dot" />}
            </button>
          </div>
        )}
        {!peer && url && kind !== "directory" && (
          <a
            class="copy-btn"
            href={url}
            target="_blank"
            rel="noopener"
            aria-label="Open in new tab"
            title="Open in new tab"
          >
            <ExternalIcon />
          </a>
        )}
        {scope && pdfMode && (
          <button
            type="button"
            class="copy-btn"
            disabled={pdfBusy || (wantsText && text == null)}
            onClick={() => void downloadPdf()}
            aria-label={pdfBusy ? "Making PDF…" : "Download PDF"}
            title={pdfBusy ? "Making PDF…" : "Download PDF"}
          >
            <FileDownIcon />
          </button>
        )}
        {scope && kind !== "directory" && (
          <button
            type="button"
            class="copy-btn"
            onClick={() => void downloadArtifact(file).catch(() => {})}
            aria-label="Download"
            title="Download"
          >
            <DownloadIcon />
          </button>
        )}
        <button
          type="button"
          class={`copy-btn hold-reload${reloading ? " is-loading" : ""}`}
          onClick={onReload}
          aria-label="Reload"
          title="Reload"
        >
          <ReloadIcon />
        </button>
        {!hosted && isServedFilePath(path) && (
          <ShareLinkButton
            url={artifactSoloAddress(location.href, path, explicitTitle)}
            label={`Share ${displayTitle}`}
          />
        )}
        {props.onClose && (
          <button class="copy-btn" onClick={props.onClose} aria-label="Close" title="Close"><CloseIcon /></button>
        )}
      </div>
      <div class="artifact-dialog-main">
        <div class="artifact-dialog-body" ref={bodyRef}>
          {body()}
          {selection && popoverPos && (
            <div
              class="artifact-comment-popover"
              style={{ top: `${popoverPos.top}px`, left: `${popoverPos.left}px` }}
              role="dialog"
              aria-label="Add edit comment"
              data-testid="live-edit-popover"
              onMouseDown={(e) => e.stopPropagation()}
              onMouseUp={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
            >
              <div class="artifact-comment-head">
                <span class="artifact-comment-preview" title={selection.quote || selection.selector}>
                  {describeSelection(selection)}
                </span>
                <button
                  type="button"
                  class="copy-btn"
                  onClick={() => { setSelection(null); setSubmitError(""); }}
                  aria-label="Cancel comment"
                  title="Cancel (Esc)"
                >
                  <CloseIcon size={12} />
                </button>
              </div>
              <textarea
                ref={commentInputRef}
                class="artifact-comment-input"
                rows={3}
                placeholder="Describe the change you want…"
                value={commentText}
                disabled={submitting}
                data-testid="live-edit-comment-input"
                onInput={(e) => setCommentText((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void submitEdit();
                  }
                }}
              />
              {submitError && (
                <div class="artifact-comment-error" role="alert">{submitError}</div>
              )}
              <div class="artifact-comment-actions">
                <span class="artifact-comment-hint">⌘/Ctrl+Enter to send</span>
                <div class="artifact-comment-btns">
                  <button
                    type="button"
                    class="artifact-comment-cancel"
                    disabled={submitting}
                    onClick={() => { setSelection(null); setSubmitError(""); }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    class="artifact-comment-send"
                    disabled={submitting || !commentText.trim()}
                    onClick={() => void submitEdit()}
                    data-testid="live-edit-send"
                  >
                    {submitting ? "Sending…" : "Send"}
                  </button>
                </div>
              </div>
            </div>
          )}
          {savedNotice && (
            <div class="artifact-live-toast" role="status" data-testid="live-edit-toast">
              <CheckIcon size={12} />
              <span>{savedNotice}</span>
            </div>
          )}
        </div>
        {liveEditCapable && historyOpen && (
          <ArtifactEditHistoryPanel
            edits={edits}
            loading={editsLoading}
            error={editsError}
            onClose={() => setHistoryOpen(false)}
          />
        )}
      </div>
    </>
  );
  if (props.solo) return <div class="artifact-solo" aria-label={displayTitle}>{view}</div>;
  return createPortal(
    <div class="dialog-backdrop" onClick={(e) => { if (e.target === e.currentTarget) props.onClose?.(); }}>
      <div class="dialog artifact-dialog" role="dialog" aria-label={displayTitle}>{view}</div>
    </div>,
    document.body,
  );
}

const EDIT_STATUS_LABEL: Record<ArtifactEditRecord["status"], string> = {
  pending: "pending",
  in_progress: "in progress",
  applied: "applied",
  failed: "failed",
};

/** Compact chronological history drawer for sequenced artifact edits. */
function ArtifactEditHistoryPanel(props: {
  edits: readonly ArtifactEditRecord[];
  loading: boolean;
  error: string;
  onClose: () => void;
}) {
  return (
    <aside class="artifact-history-panel" aria-label="Edit history" data-testid="live-edit-history-panel">
      <div class="artifact-history-head">
        <span class="artifact-history-title">Edit history</span>
        <button
          type="button"
          class="copy-btn"
          onClick={props.onClose}
          aria-label="Close edit history"
          title="Close edit history"
        >
          <CloseIcon size={12} />
        </button>
      </div>
      <div class="artifact-history-list">
        {props.loading && props.edits.length === 0 && (
          <div class="artifact-history-empty">Loading history…</div>
        )}
        {props.error && (
          <div class="artifact-history-error" role="alert">{props.error}</div>
        )}
        {!props.loading && !props.error && props.edits.length === 0 && (
          <div class="artifact-history-empty">
            No edits yet. Highlight any text or use Pick object to leave a comment.
          </div>
        )}
        {props.edits.map((edit) => {
          const pdfPage = parsePdfPage(edit.targetSelector);
          const snippet = edit.targetQuote?.trim() || edit.targetSelector?.trim() || "";
          const done = edit.status === "applied";
          return (
            <div
              key={edit.editId}
              class={`artifact-history-item is-${edit.status}`}
              data-testid="live-edit-history-item"
            >
              <div class="artifact-history-meta">
                <span class="artifact-history-seq">#{edit.seq}</span>
                <span class="artifact-history-author" title={edit.authorActor}>{edit.authorName}</span>
                <span class="artifact-history-time" title={edit.createdAt}>{formatEditTime(edit.createdAt)}</span>
                <span class={`artifact-history-status is-${edit.status}`}>
                  {done && <CheckIcon size={10} />}
                  <span>{EDIT_STATUS_LABEL[edit.status] ?? edit.status}</span>
                </span>
              </div>
              {snippet && (
                <div class="artifact-history-quote" title={edit.targetSelector ?? snippet}>
                  {pdfPage ? `Page ${pdfPage} · ` : ""}{snippet}
                </div>
              )}
              <div class="artifact-history-comment">{edit.comment}</div>
              {edit.summary && (
                <div class="artifact-history-summary">{edit.summary}</div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}

/** An image of a served file: by its tokened URL here, from its bytes for a
 *  peer's (`useFileBlob`). */
function FileImg(props: { path: string; token: string; alt: string; class?: string; loading?: "lazy"; reload?: number }) {
  const peer = isPeerPath(props.path);
  const blob = useFileBlob(peer ? props.path : null, undefined, props.reload ?? 0);
  const src = peer ? blob.url : artifactUrl(props.path, props.token, props.reload || undefined);
  if (!src) return <span class="artifact-status">{blob.error || "Loading…"}</span>;
  return <img class={props.class} src={src} alt={props.alt} {...(props.loading ? { loading: props.loading } : {})} />;
}

/** One level of a directory: folders first, then files. A row the viewer
 *  can render opens in place; one it cannot downloads. */
function Directory(props: { files: string[]; path: string; token: string; onOpen: (path: string) => void }) {
  const scope = fileScopeOf(props.path) ?? "";
  const rel = artifactRel(props.path) ?? "";
  const { dirs, files } = directoryEntries(props.files, rel);
  const at = (name: string) => `${scope}/${rel ? `${rel}/` : ""}${name}`;
  if (!dirs.length && !files.length) return <div class="artifact-status">Empty directory.</div>;
  return (
    <ul class="artifact-dir">
      {dirs.map((d) => (
        <li key={`d:${d}`}>
          <button class="artifact-dir-row is-dir" onClick={() => props.onOpen(`${at(d)}/`)}>{d}/</button>
        </li>
      ))}
      {files.map((f) => {
        const p = at(f);
        return (
          <li key={`f:${f}`}>
            {artifactKind(p)
              ? <button class="artifact-dir-row" onClick={() => props.onOpen(p)}>{f}</button>
              : <button class="artifact-dir-row" onClick={() => void downloadArtifact(p).catch(() => {})}>{f} ↓</button>}
          </li>
        );
      })}
    </ul>
  );
}

/** How long each frame shows while a walkthrough plays. */
const STEP_MS = 800;
/** How often a recording still in progress is read again. */
const RECORDING_POLL_MS = 3000;
const STATUS_WORDS: Record<string, string> = { recording: "Recording…", done: "Done", stopped: "Stopped" };

/** A walkthrough, played like a video: every frame mounted and stacked, all
 *  hidden but the one showing, so the browser has them by the time the
 *  reader plays or scrubs to one; under it the step count, the caption and
 *  where the page was, Play (a frame every STEP_MS; at the end it starts
 *  over), a bar with a segment per step, those still ahead faded, to click
 *  or drag, and a filmstrip. ← → step through while the player has focus.
 *  A recording still in progress (`status: "recording"`) is read again
 *  every few seconds, and the player follows its newest frame until the
 *  reader picks one. A frame where the recording stopped is outlined in
 *  red, with why. The manifest as text when it does not parse — a
 *  half-written one is still worth reading. Keyed by the manifest. */
function WalkthroughView(props: { text: string; manifest: string; token: string; reload?: number }) {
  const [text, setText] = useState(props.text);
  const w = parseWalkthrough(text, props.manifest);
  const recording = w?.status === "recording";
  const count = w?.frames.length ?? 0;
  // Null follows the newest frame: a recording opens on it, a finished one on its first.
  const [at, setAt] = useState<number | null>(() => (recording ? null : 0));
  const [playing, setPlaying] = useState(false);
  const i = Math.max(0, Math.min(at ?? count - 1, count - 1));
  const root = useRef<HTMLDivElement>(null);

  // The arrows are the player's while it has focus, which it takes on opening.
  useEffect(() => { root.current?.focus({ preventScroll: true }); }, []);

  // Read a recording in progress again till it is done. A read that fails,
  // or finds the manifest half-written, keeps what is shown.
  useEffect(() => {
    if (!recording) return;
    let on = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      timer = setTimeout(() => {
        fetchArtifactText(props.manifest, { cache: "no-store" })
          .then((t) => { if (on && parseWalkthrough(t, props.manifest)) setText(t); }, () => {})
          .finally(() => { if (on) later(); });
      }, RECORDING_POLL_MS);
    };
    later();
    return () => { on = false; clearTimeout(timer); };
  }, [recording, props.manifest]);

  // Playing: the next frame every STEP_MS from wherever the reader is, until the last.
  useEffect(() => {
    if (!playing) return;
    const t = setTimeout(() => {
      setAt(Math.min(i + 1, count - 1));
      if (i + 1 >= count - 1) setPlaying(false);
    }, STEP_MS);
    return () => clearTimeout(t);
  }, [playing, i, count]);

  const togglePlay = () => {
    // At the end, Play starts over.
    if (!playing && i >= count - 1) setAt(0);
    setPlaying(!playing);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    // The slider steps on its own arrows.
    if (e.target instanceof HTMLInputElement) return;
    if (e.key === "ArrowLeft") { e.preventDefault(); setAt(Math.max(0, i - 1)); }
    if (e.key === "ArrowRight") { e.preventDefault(); setAt(Math.min(count - 1, i + 1)); }
  };

  if (!w) return <pre class="artifact-text">{text}</pre>;
  const frame = w.frames[i];
  const title = w.title ?? "Walkthrough";
  return (
    <div class="walkthrough" ref={root} tabIndex={0} onKeyDown={onKeyDown} aria-label={title}>
      <div class="walkthrough-head">
        <span class="walkthrough-title">{title}</span>
        {w.status && <span class={`walkthrough-status is-${w.status}`}>{STATUS_WORDS[w.status] ?? w.status}</span>}
      </div>
      {!frame ? (
        <div class="artifact-status">{recording ? "Recording — no frames yet." : "No frames."}</div>
      ) : (
        <>
          <div class="walkthrough-stage">
            {w.frames.map((f, n) => (
              <div key={f.path} class={`walkthrough-cell${n === i ? "" : " is-hidden"}`} aria-hidden={n !== i || undefined}>
                <FileImg
                  class={`walkthrough-frame${f.failed ? " is-failed" : ""}`}
                  path={f.path}
                  token={props.token}
                  alt={f.caption}
                  {...(props.reload ? { reload: props.reload } : {})}
                  {...(n !== i ? { loading: "lazy" as const } : {})}
                />
              </div>
            ))}
          </div>
          <div class="walkthrough-caption">
            <span class="walkthrough-count">{i + 1} / {count}</span>
            <span class="walkthrough-text">{frame.caption}</span>
            {frame.pageUrl && <span class="walkthrough-page" title={frame.pageUrl}>{frame.pageUrl}</span>}
          </div>
          {frame.failed && <div class="artifact-status tone-error">{frame.failed}</div>}
          {count > 1 && (
            <div class="walkthrough-controls">
              <button type="button" class="walkthrough-play" onClick={togglePlay} aria-label={playing ? "Pause" : "Play"} title={playing ? "Pause" : "Play"}>
                {playing ? <PauseIcon /> : <PlayIcon />}
              </button>
              <div class="walkthrough-bar">
                {/* A segment per step between two frames; the ones still ahead are faded. */}
                <div class="walkthrough-steps" aria-hidden="true">
                  {Array.from({ length: count - 1 }, (_, n) => <span key={n} class={`walkthrough-step${n >= i ? " is-ahead" : ""}`} />)}
                </div>
                <input
                  class="walkthrough-range"
                  type="range"
                  min={0}
                  max={count - 1}
                  value={i}
                  aria-label="Frame"
                  onInput={(e) => setAt(Number(e.currentTarget.value))}
                />
              </div>
            </div>
          )}
          {count > 1 && (
            <div class="walkthrough-strip">
              {w.frames.map((f, n) => (
                <button
                  key={f.path}
                  type="button"
                  class={`walkthrough-thumb${n === i ? " is-current" : ""}${f.failed ? " is-failed" : ""}`}
                  onClick={() => setAt(n)}
                  title={f.caption}
                >
                  <FileImg path={f.path} token={props.token} alt={f.caption} loading="lazy" {...(props.reload ? { reload: props.reload } : {})} />
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {w.failed.length > 0 && !w.frames.some((f) => f.failed) && (
        <div class="artifact-status tone-error">{w.failed.join(" · ")}</div>
      )}
    </div>
  );
}
