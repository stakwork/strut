import { useEffect, useRef, useState } from "preact/hooks";
import { fetchArtifactBlob } from "../api";
import { formatPdfSelector, type LiveEditSelection } from "../live-edit";

// ── PDF.js artifact renderer with selectable text layer ────────────────────
//
// Renders local job PDFs page-by-page onto canvases with an aligned transparent
// pdf.js TextLayer so highlighting text opens the Live Edit comment modal with
// `targetKind: "text"`, `targetQuote`, and `pdf:page=<n>;rect=<x,y,w,h>`.
// Falls back to the native PDF `<iframe>` if pdf.js fails to load or parse.

export interface PdfArtifactViewProps {
  file: string;
  fallbackUrl?: string;
  reload: number;
  liveEditEnabled: boolean;
  pickObject: boolean;
  /** Viewport-relative selection rect + locator metadata. */
  onSelect: (sel: LiveEditSelection) => void;
  onReady?: () => void;
}

const MAX_PAGE_WIDTH = 820;

export function PdfArtifactView(props: PdfArtifactViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "fallback">("loading");
  const [pageCount, setPageCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let destroyDoc: (() => Promise<void>) | null = null;
    const isRefresh = props.reload > 0 && Boolean(hostRef.current && hostRef.current.childElementCount > 0);
    if (!isRefresh) {
      setStatus("loading");
      setPageCount(0);
      const host = hostRef.current;
      if (host) host.innerHTML = "";
    }

    (async () => {
      try {
        const [pdfjs, worker, blob] = await Promise.all([
          import("pdfjs-dist/legacy/build/pdf.mjs"),
          import("pdfjs-dist/legacy/build/pdf.worker.mjs"),
          fetchArtifactBlob(props.file, "application/pdf", props.reload > 0 ? { cache: "no-store" } : undefined),
        ]);
        if (cancelled) return;
        (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = {
          WorkerMessageHandler: worker.WorkerMessageHandler,
        };
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (cancelled) return;
        const task = pdfjs.getDocument({
          data: bytes,
          verbosity: pdfjs.VerbosityLevel.ERRORS,
        });
        destroyDoc = () => task.destroy();
        const doc = await task.promise;
        if (cancelled) {
          await task.destroy().catch(() => {});
          return;
        }
        setPageCount(doc.numPages);
        const container = hostRef.current;
        if (!container) return;

        const availWidth = Math.max(320, Math.min(MAX_PAGE_WIDTH, (container.clientWidth || MAX_PAGE_WIDTH) - 8));
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const targetParent: DocumentFragment | HTMLDivElement = isRefresh ? document.createDocumentFragment() : container;
        if (!isRefresh) container.innerHTML = "";

        for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
          if (cancelled) return;
          const page = await doc.getPage(pageNum);
          if (cancelled) return;
          const baseVp = page.getViewport({ scale: 1 });
          const cssScale = Math.min(2, availWidth / Math.max(1, baseVp.width));
          const viewport = page.getViewport({ scale: cssScale });
          const renderViewport = page.getViewport({ scale: cssScale * dpr });

          const wrap = document.createElement("div");
          wrap.className = "pdf-page-wrap";
          wrap.dataset.pdfPage = String(pageNum);
          wrap.style.width = `${Math.floor(viewport.width)}px`;
          wrap.style.height = `${Math.floor(viewport.height)}px`;
          wrap.style.setProperty("--total-scale-factor", String(viewport.scale));
          wrap.style.setProperty("--scale-round-x", "1px");
          wrap.style.setProperty("--scale-round-y", "1px");

          const canvas = document.createElement("canvas");
          canvas.className = "pdf-page-canvas";
          canvas.width = Math.floor(renderViewport.width);
          canvas.height = Math.floor(renderViewport.height);
          canvas.style.width = `${Math.floor(viewport.width)}px`;
          canvas.style.height = `${Math.floor(viewport.height)}px`;
          wrap.appendChild(canvas);

          const textDiv = document.createElement("div");
          textDiv.className = "pdf-text-layer textLayer";
          wrap.appendChild(textDiv);

          const badge = document.createElement("div");
          badge.className = "pdf-page-badge";
          badge.textContent = `${pageNum} / ${doc.numPages}`;
          wrap.appendChild(badge);

          targetParent.appendChild(wrap);

          await page.render({ canvas, viewport: renderViewport }).promise;
          if (cancelled) return;
          const textContent = await page.getTextContent();
          if (cancelled) return;
          const textLayer = new pdfjs.TextLayer({
            textContentSource: textContent,
            container: textDiv,
            viewport,
          });
          await textLayer.render();
        }

        if (!cancelled) {
          if (isRefresh) {
            container.replaceChildren(targetParent);
          }
          setStatus("ready");
          props.onReady?.();
        }
      } catch (err) {
        if (!cancelled) {
          console.warn("[pdf-live-edit] falling back to native PDF iframe:", err);
          setStatus("fallback");
          props.onReady?.();
        }
      }
    })();

    return () => {
      cancelled = true;
      if (destroyDoc) void destroyDoc().catch(() => {});
    };
  }, [props.file, props.reload]);

  const handleMouseUp = () => {
    if (!props.liveEditEnabled || props.pickObject || status !== "ready") return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const quote = sel.toString().replace(/\s+/g, " ").trim();
    if (!quote) return;
    const range = sel.getRangeAt(0);
    const root = hostRef.current;
    if (!root || !root.contains(range.commonAncestorContainer)) return;

    const startNode = range.startContainer;
    const startEl = startNode.nodeType === 1 ? (startNode as Element) : startNode.parentElement;
    const pageWrap = startEl?.closest<HTMLElement>(".pdf-page-wrap");
    if (!pageWrap) return;
    const pageNum = Number(pageWrap.dataset.pdfPage || "1");
    const selRect = range.getBoundingClientRect();
    const pageRect = pageWrap.getBoundingClientRect();
    if (selRect.width === 0 && selRect.height === 0) return;
    if (pageRect.width <= 0 || pageRect.height <= 0) return;

    const norm = {
      x: (selRect.left - pageRect.left) / pageRect.width,
      y: (selRect.top - pageRect.top) / pageRect.height,
      w: selRect.width / pageRect.width,
      h: selRect.height / pageRect.height,
    };
    props.onSelect({
      targetKind: "text",
      quote: quote.slice(0, 500),
      selector: formatPdfSelector(pageNum, norm),
      rect: {
        top: selRect.top,
        left: selRect.left,
        width: selRect.width,
        height: selRect.height,
      },
    });
  };

  const handleClick = (e: MouseEvent) => {
    if (!props.liveEditEnabled || !props.pickObject || status !== "ready") return;
    const target = e.target as Element | null;
    const pageWrap = target?.closest<HTMLElement>(".pdf-page-wrap");
    if (!pageWrap) return;
    e.preventDefault();
    e.stopPropagation();
    const pageNum = Number(pageWrap.dataset.pdfPage || "1");
    const pageRect = pageWrap.getBoundingClientRect();
    const relX = pageRect.width > 0 ? (e.clientX - pageRect.left) / pageRect.width : 0;
    const relY = pageRect.height > 0 ? (e.clientY - pageRect.top) / pageRect.height : 0;
    props.onSelect({
      targetKind: "element",
      quote: `Page ${pageNum}`,
      selector: formatPdfSelector(pageNum, { x: relX, y: relY, w: 0.05, h: 0.05 }),
      tagName: "page",
      rect: {
        top: e.clientY - 8,
        left: e.clientX - 8,
        width: 16,
        height: 16,
      },
    });
  };

  if (status === "fallback") {
    return (
      <iframe
        key={props.reload}
        class="artifact-frame"
        src={props.fallbackUrl}
        title={props.file}
        onLoad={props.onReady}
      />
    );
  }

  return (
    <div
      class={`pdf-viewer-stage${props.pickObject ? " is-picking" : ""}`}
      onMouseUp={handleMouseUp}
      onClick={handleClick}
      data-testid="pdf-live-viewer"
    >
      {status === "loading" && (
        <div class="artifact-status">
          {pageCount > 0 ? `Rendering PDF (${pageCount} ${pageCount === 1 ? "page" : "pages"})…` : "Loading PDF…"}
        </div>
      )}
      <div class="pdf-pages" ref={hostRef} />
    </div>
  );
}
