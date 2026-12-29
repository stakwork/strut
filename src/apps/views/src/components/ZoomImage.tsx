// An image to look at closely (Hive's ImagePanel): it fits its box at
// first; − and + zoom in steps from 25% to 400% of its own pixels, Fit goes
// back, and a double-click switches between 100% and fit. Its expand button
// opens a large, resizable popup modal with smooth trackpad/wheel zoom and
// pointer-drag panning. Its size in pixels shows beside the controls, so a
// screenshot reads as what it is, and so does the browser that took it
// (`source`, the PNG's own word).
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Maximize2, Minus, Plus, Scan, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  MODAL_MAX_ZOOM,
  MODAL_MIN_ZOOM,
  centerPan,
  clampModalRect,
  clampPan,
  defaultModalRect,
  fitScale,
  modalZoomStep,
  moveModalRect,
  resizeModalRect,
  wheelZoomFactor,
  zoomAroundPoint,
  zoomStep,
  type Point,
  type Rect,
  type ResizeDir,
  type Size,
} from "../lib/zoom";

export interface ImageNavigation {
  /** 0-based index of the current image in the gallery. */
  index: number;
  /** Total number of images in the gallery (navigation shown when > 1). */
  count: number;
  /** Move to the previous image (absent when at the first image). */
  onPrev?: () => void;
  /** Move to the next image (absent when at the last image). */
  onNext?: () => void;
}

export interface ZoomImageProps {
  src: string;
  alt: string;
  /** Human-readable title for the expanded modal header (falls back to `alt`). */
  title?: string;
  /** What made it: the browser that took a screenshot. */
  source?: string;
  /** Optional previous/next navigation when viewing one image in a multi-image gallery. */
  navigation?: ImageNavigation;
  /** True while the next image in a gallery is still loading (keeps the current image dimmed). */
  loading?: boolean;
  className?: string;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable;
}

const STAGE_NAV_BTN =
  "absolute top-1/2 z-10 inline-flex -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-background/85 text-foreground shadow-sm backdrop-blur-xs transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-30";

export function ZoomImage({ src, alt, title, source, navigation, loading = false, className }: ZoomImageProps) {
  /** null: fit the box; else a share of the image's own pixels. */
  const [zoom, setZoom] = useState<number | null>(null);
  const [size, setSize] = useState<Size | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);

  // Reset inline zoom when navigating to another image, and sync natural size if already decoded.
  useEffect(() => {
    setZoom(null);
    const img = imgRef.current;
    if (img?.complete && img.naturalWidth > 0) {
      setSize({ w: img.naturalWidth, h: img.naturalHeight });
    }
  }, [src]);

  const hasNav = !!navigation && navigation.count > 1;
  const canPrev = hasNav && navigation.index > 0 && !!navigation.onPrev;
  const canNext = hasNav && navigation.index < navigation.count - 1 && !!navigation.onNext;

  const goPrev = () => {
    if (!canPrev || !navigation?.onPrev) return;
    if (navigation.index - 1 <= 0) rootRef.current?.focus({ preventScroll: true });
    navigation.onPrev();
  };
  const goNext = () => {
    if (!canNext || !navigation?.onNext) return;
    if (navigation.index + 1 >= navigation.count - 1) rootRef.current?.focus({ preventScroll: true });
    navigation.onNext();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!hasNav || modalOpen || e.altKey || e.ctrlKey || e.metaKey || isEditableTarget(e.target)) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (canPrev) goPrev();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (canNext) goNext();
    }
  };

  return (
    <div
      ref={rootRef}
      tabIndex={hasNav ? 0 : undefined}
      onKeyDown={onKeyDown}
      className={cn("flex flex-col gap-1 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring/60 rounded-md", className)}
      data-testid="zoom-image"
    >
      <div className="relative">
        <div className="max-h-[70vh] overflow-auto rounded-md border bg-muted/30">
          <img
            ref={imgRef}
            src={src}
            alt={alt}
            onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
            onDoubleClick={() => setZoom((z) => (z === null ? 1 : null))}
            style={zoom !== null && size ? { width: Math.round(size.w * zoom), maxWidth: "none" } : undefined}
            className={cn(
              "block transition-opacity",
              zoom === null ? "mx-auto max-h-[70vh] max-w-full object-contain" : "cursor-zoom-out",
              loading && "opacity-60",
            )}
          />
        </div>
        {hasNav && (
          <>
            <button
              type="button"
              onClick={goPrev}
              disabled={!canPrev}
              aria-label="Previous image"
              title="Previous image (←)"
              data-testid="zoom-image-prev"
              className={cn(STAGE_NAV_BTN, "left-2 size-8")}
            >
              <ChevronLeft className="size-4" />
            </button>
            <button
              type="button"
              onClick={goNext}
              disabled={!canNext}
              aria-label="Next image"
              title="Next image (→)"
              data-testid="zoom-image-next"
              className={cn(STAGE_NAV_BTN, "right-2 size-8")}
            >
              <ChevronRight className="size-4" />
            </button>
          </>
        )}
      </div>
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <Button variant="ghost" size="icon" className="size-6" aria-label="Zoom out" title="Zoom out" disabled={zoom !== null && zoom <= 0.25} onClick={() => setZoom((z) => zoomStep(z, -1))}>
          <Minus />
        </Button>
        <span className="w-10 text-center tabular-nums">{zoom === null ? "Fit" : `${Math.round(zoom * 100)}%`}</span>
        <Button variant="ghost" size="icon" className="size-6" aria-label="Zoom in" title="Zoom in" disabled={zoom !== null && zoom >= 4} onClick={() => setZoom((z) => zoomStep(z, 1))}>
          <Plus />
        </Button>
        <Button variant="ghost" size="icon" className="size-6" aria-label="Fit" title="Fit to view" disabled={zoom === null} onClick={() => setZoom(null)}>
          <Scan />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-6"
          aria-label="Open in large modal"
          title="Open in large modal"
          data-testid="zoom-image-expand"
          onClick={() => setModalOpen(true)}
        >
          <Maximize2 />
        </Button>
        {hasNav && (
          <span className="ml-1 border-l pl-2 tabular-nums" data-testid="zoom-image-counter">
            {navigation.index + 1} / {navigation.count}
          </span>
        )}
        {source && (
          <span className="ml-auto min-w-0 truncate pr-2" data-testid="zoom-image-source" title={source}>
            {source}
          </span>
        )}
        {size && <span className={cn("shrink-0 tabular-nums", !source && "ml-auto")}>{size.w} × {size.h}</span>}
      </div>
      {modalOpen && (
        <ImageModal
          src={src}
          alt={alt}
          title={title || alt}
          source={source}
          initialSize={size}
          navigation={navigation}
          loading={loading}
          onClose={() => setModalOpen(false)}
        />
      )}
    </div>
  );
}

const RESIZE_HANDLES: { dir: ResizeDir; className: string; label: string }[] = [
  { dir: "n", className: "inset-x-3 -top-1 h-2 cursor-ns-resize", label: "Resize top" },
  { dir: "s", className: "inset-x-3 -bottom-1 h-2 cursor-ns-resize", label: "Resize bottom" },
  { dir: "e", className: "inset-y-3 -right-1 w-2 cursor-ew-resize", label: "Resize right" },
  { dir: "w", className: "inset-y-3 -left-1 w-2 cursor-ew-resize", label: "Resize left" },
  { dir: "nw", className: "-left-1 -top-1 size-3.5 cursor-nwse-resize", label: "Resize top-left" },
  { dir: "ne", className: "-right-1 -top-1 size-3.5 cursor-nesw-resize", label: "Resize top-right" },
  { dir: "sw", className: "-bottom-1 -left-1 size-3.5 cursor-nesw-resize", label: "Resize bottom-left" },
  { dir: "se", className: "-bottom-1 -right-1 size-4 cursor-nwse-resize", label: "Resize bottom-right" },
];

interface ModalView {
  scale: number;
  pan: Point;
}

function ImageModal({
  src,
  alt,
  title,
  source,
  initialSize,
  navigation,
  loading = false,
  onClose,
}: {
  src: string;
  alt: string;
  title: string;
  source?: string;
  initialSize: Size | null;
  navigation?: ImageNavigation;
  loading?: boolean;
  onClose: () => void;
}) {
  const [rect, setRect] = useState<Rect>(() => defaultModalRect({ w: window.innerWidth, h: window.innerHeight }));
  const [image, setImage] = useState<Size | null>(initialSize);
  const [viewport, setViewport] = useState<Size | null>(null);
  /** null = Fit mode (auto-refits when modal resizes); non-null = explicit zoom + pan. */
  const [view, setView] = useState<ModalView | null>(null);
  const [panning, setPanning] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const imageRef = useRef<Size | null>(image);
  imageRef.current = image;

  const hasNav = !!navigation && navigation.count > 1;
  const canPrev = hasNav && navigation.index > 0 && !!navigation.onPrev;
  const canNext = hasNav && navigation.index < navigation.count - 1 && !!navigation.onNext;

  // Reset pan/zoom to fit when switching to another image in the gallery.
  useEffect(() => {
    setView(null);
    const img = imgRef.current;
    if (img?.complete && img.naturalWidth > 0) {
      setImage({ w: img.naturalWidth, h: img.naturalHeight });
    }
  }, [src]);

  const panDragRef = useRef<{ pointerId: number; startX: number; startY: number; startPan: Point; scale: number } | null>(null);
  const frameDragRef = useRef<
    | { kind: "move"; pointerId: number; startX: number; startY: number; startRect: Rect }
    | { kind: "resize"; dir: ResizeDir; pointerId: number; startX: number; startY: number; startRect: Rect }
    | null
  >(null);

  const fitted = image && viewport ? fitScale(viewport, image) : 1;
  const effectiveScale = view ? view.scale : fitted;
  const effectivePan =
    view && image && viewport
      ? clampPan(view.pan, viewport, image, view.scale)
      : image && viewport
        ? centerPan(viewport, image, fitted)
        : { x: 0, y: 0 };
  const canPan = !!(image && viewport && (image.w * effectiveScale > viewport.w + 1 || image.h * effectiveScale > viewport.h + 1));

  // Keep modal inside the window on browser resize.
  useEffect(() => {
    const onResize = () => setRect((r) => clampModalRect(r, { w: window.innerWidth, h: window.innerHeight }));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Track the viewport box size as the modal is resized.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => setViewport({ w: el.clientWidth, h: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const stepZoom = useCallback((dir: 1 | -1) => {
    const el = viewportRef.current;
    const img = imageRef.current;
    if (!el || !img) return;
    const vp = { w: el.clientWidth, h: el.clientHeight };
    if (vp.w <= 0 || vp.h <= 0) return;
    const center = { x: vp.w / 2, y: vp.h / 2 };
    setView((prev) => {
      const curScale = prev ? prev.scale : fitScale(vp, img);
      const curPan = prev ? clampPan(prev.pan, vp, img, prev.scale) : centerPan(vp, img, curScale);
      const nextScale = modalZoomStep(curScale, dir);
      return zoomAroundPoint({ pan: curPan, scale: curScale, nextScale, point: center, viewport: vp, image: img });
    });
  }, []);

  // Keyboard shortcuts: Esc closes, +/- zooms, 0 fits, Left/Right steps gallery.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        stepZoom(1);
      } else if (e.key === "-") {
        e.preventDefault();
        stepZoom(-1);
      } else if (e.key === "0") {
        e.preventDefault();
        setView(null);
      } else if (hasNav && !e.altKey && !e.ctrlKey && !e.metaKey && !isEditableTarget(e.target)) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          if (canPrev) navigation?.onPrev?.();
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          if (canNext) navigation?.onNext?.();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, stepZoom, hasNav, canPrev, canNext, navigation]);

  // Smooth trackpad pinch-to-zoom (ctrlKey) and wheel zoom around the pointer.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const img = imageRef.current;
      if (!img) return;
      const vp = { w: el.clientWidth, h: el.clientHeight };
      if (vp.w <= 0 || vp.h <= 0) return;
      const bounds = el.getBoundingClientRect();
      const point = { x: e.clientX - bounds.left, y: e.clientY - bounds.top };
      const isPinch = e.ctrlKey || e.metaKey;

      if (!isPinch && e.deltaY === 0 && e.deltaX !== 0) {
        setView((prev) => {
          if (!prev) return prev;
          return {
            scale: prev.scale,
            pan: clampPan({ x: prev.pan.x - e.deltaX, y: prev.pan.y }, vp, img, prev.scale),
          };
        });
        return;
      }
      if (e.deltaY === 0) return;

      const factor = wheelZoomFactor(e.deltaY, isPinch, e.deltaMode);
      setView((prev) => {
        const curScale = prev ? prev.scale : fitScale(vp, img);
        const curPan = prev ? clampPan(prev.pan, vp, img, prev.scale) : centerPan(vp, img, curScale);
        return zoomAroundPoint({
          pan: curPan,
          scale: curScale,
          nextScale: curScale * factor,
          point,
          viewport: vp,
          image: img,
        });
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const onViewportPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !canPan) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    panDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startPan: effectivePan,
      scale: effectiveScale,
    };
    setPanning(true);
  };

  const onViewportPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const el = viewportRef.current;
    const img = imageRef.current;
    if (!el || !img) return;
    const vp = { w: el.clientWidth, h: el.clientHeight };
    const nextPan = clampPan(
      { x: drag.startPan.x + (e.clientX - drag.startX), y: drag.startPan.y + (e.clientY - drag.startY) },
      vp,
      img,
      drag.scale,
    );
    setView({ scale: drag.scale, pan: nextPan });
  };

  const endPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    panDragRef.current = null;
    setPanning(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const onViewportDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = viewportRef.current;
    const img = imageRef.current;
    if (!el || !img) return;
    if (view !== null) {
      setView(null);
      return;
    }
    const vp = { w: el.clientWidth, h: el.clientHeight };
    const bounds = el.getBoundingClientRect();
    const point = { x: e.clientX - bounds.left, y: e.clientY - bounds.top };
    const curScale = fitScale(vp, img);
    const curPan = centerPan(vp, img, curScale);
    const targetScale = curScale < 0.95 ? 1 : curScale * 2;
    setView(zoomAroundPoint({ pan: curPan, scale: curScale, nextScale: targetScale, point, viewport: vp, image: img }));
  };

  const startResize = (dir: ResizeDir) => (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    frameDragRef.current = { kind: "resize", dir, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, startRect: rect };
  };

  const startMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    frameDragRef.current = { kind: "move", pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, startRect: rect };
  };

  const onFramePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = frameDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const win = { w: window.innerWidth, h: window.innerHeight };
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (drag.kind === "resize") {
      setRect(resizeModalRect(drag.startRect, drag.dir, dx, dy, win));
    } else {
      setRect(moveModalRect(drag.startRect, dx, dy, win));
    }
  };

  const endFrameDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = frameDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    frameDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const modal = (
    <div
      className="fixed inset-0 z-50 bg-black/75"
      onClick={onClose}
      data-testid="zoom-image-modal-backdrop"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="zoom-image-modal"
        onClick={(e) => e.stopPropagation()}
        style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
        className="fixed flex flex-col rounded-lg border bg-background text-foreground shadow-2xl"
      >
        <div
          onPointerDown={startMove}
          onPointerMove={onFramePointerMove}
          onPointerUp={endFrameDrag}
          onPointerCancel={endFrameDrag}
          className="flex shrink-0 cursor-move select-none items-center gap-2 border-b px-3 py-2"
        >
          <span className="min-w-0 flex-1 truncate text-sm font-medium" title={title}>
            {title}
          </span>
          {hasNav && (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground" data-testid="zoom-image-modal-counter">
              {navigation.index + 1} / {navigation.count}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label="Zoom out"
              title="Zoom out (-)"
              disabled={effectiveScale <= MODAL_MIN_ZOOM + 1e-4}
              onClick={() => stepZoom(-1)}
            >
              <Minus />
            </Button>
            <span className="w-12 text-center tabular-nums" data-testid="zoom-image-modal-zoom">
              {view === null ? "Fit" : `${Math.round(effectiveScale * 100)}%`}
            </span>
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label="Zoom in"
              title="Zoom in (+)"
              disabled={effectiveScale >= MODAL_MAX_ZOOM - 1e-4}
              onClick={() => stepZoom(1)}
            >
              <Plus />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label="Fit"
              title="Fit to modal (0)"
              disabled={view === null}
              onClick={() => setView(null)}
            >
              <Scan />
            </Button>
          </div>
          {source && (
            <span className="hidden max-w-44 shrink-0 truncate text-xs text-muted-foreground sm:inline" title={source}>
              {source}
            </span>
          )}
          {image && (
            <span className="hidden shrink-0 text-xs tabular-nums text-muted-foreground sm:inline">
              {image.w} × {image.h}
            </span>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label="Close"
            title="Close (Esc)"
            data-testid="zoom-image-modal-close"
            onClick={onClose}
          >
            <X />
          </Button>
        </div>

        <div
          ref={viewportRef}
          data-testid="zoom-image-modal-viewport"
          onPointerDown={onViewportPointerDown}
          onPointerMove={onViewportPointerMove}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          onDoubleClick={onViewportDoubleClick}
          className={cn(
            "relative min-h-0 flex-1 overflow-hidden rounded-b-lg bg-muted/30 select-none touch-none",
            panning ? "cursor-grabbing" : canPan ? "cursor-grab" : "cursor-zoom-in",
          )}
        >
          <img
            ref={imgRef}
            src={src}
            alt={alt}
            draggable={false}
            onLoad={(e) => setImage({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
            style={
              image && viewport
                ? {
                    width: image.w,
                    height: image.h,
                    maxWidth: "none",
                    transformOrigin: "0 0",
                    transform: `translate3d(${effectivePan.x}px, ${effectivePan.y}px, 0) scale(${effectiveScale})`,
                  }
                : undefined
            }
            className={cn(
              "block will-change-transform transition-opacity",
              image && viewport ? "absolute left-0 top-0" : "mx-auto max-h-full max-w-full object-contain",
              loading && "opacity-60",
            )}
          />
          {hasNav && (
            <>
              <button
                type="button"
                disabled={!canPrev}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  if (canPrev) navigation?.onPrev?.();
                }}
                aria-label="Previous image"
                title="Previous image (←)"
                data-testid="zoom-image-modal-prev"
                className={cn(STAGE_NAV_BTN, "left-3 size-9")}
              >
                <ChevronLeft className="size-5" />
              </button>
              <button
                type="button"
                disabled={!canNext}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  if (canNext) navigation?.onNext?.();
                }}
                aria-label="Next image"
                title="Next image (→)"
                data-testid="zoom-image-modal-next"
                className={cn(STAGE_NAV_BTN, "right-3 size-9")}
              >
                <ChevronRight className="size-5" />
              </button>
            </>
          )}
        </div>

        {RESIZE_HANDLES.map((h) => (
          <div
            key={h.dir}
            role="presentation"
            aria-label={h.label}
            data-testid={`zoom-image-resize-${h.dir}`}
            onPointerDown={startResize(h.dir)}
            onPointerMove={onFramePointerMove}
            onPointerUp={endFrameDrag}
            onPointerCancel={endFrameDrag}
            className={cn("absolute z-10 touch-none", h.className)}
          >
            {h.dir === "se" && (
              <svg
                aria-hidden="true"
                viewBox="0 0 12 12"
                className="pointer-events-none absolute bottom-1 right-1 size-3 text-muted-foreground/70"
              >
                <path d="M11 3L3 11M11 7L7 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            )}
          </div>
        ))}
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
