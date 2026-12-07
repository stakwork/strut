import { injectCellBridge } from "./bridge.js";
import type {
  Artboard,
  BoardData,
  CellMeta,
  CommentPin,
  FeedbackMessage,
  HoveredElement,
  MatrixArtboard,
  Page,
  SelectedElement,
  ToolMode,
  ViewMode,
} from "./types.js";

const ICON_LOGO = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="2" y="2" width="5" height="5" rx="1.2" fill="currentColor"/><rect x="9" y="2" width="5" height="5" rx="1.2" fill="currentColor" opacity=".65"/><rect x="2" y="9" width="5" height="5" rx="1.2" fill="currentColor" opacity=".65"/><rect x="9" y="9" width="5" height="5" rx="1.2" fill="currentColor"/></svg>`;
const ICON_CHEVRON = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M4.5 6.5L8 10l3.5-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_GRID = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="2" y="2" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.4"/><rect x="9" y="2" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.4"/><rect x="2" y="9" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.4"/><rect x="9" y="9" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.4"/></svg>`;
const ICON_SINGLE = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="2.5" y="3" width="11" height="10" rx="1.5" stroke="currentColor" stroke-width="1.4"/></svg>`;
const ICON_PLAY = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M5 3.5l8 4.5-8 4.5v-9z" fill="currentColor"/></svg>`;
const ICON_DOWNLOAD = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M8 2.5v7.5m0 0l-3-3m3 3l3-3M3 13h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_SELECT = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M3.5 2.5l9 5.2-4.1 1.2-1.8 4.1-3.1-10.5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>`;
const ICON_HAND = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M6.5 8V3.5a1 1 0 112 0V7m0-2.5a1 1 0 112 0V7m0-1.5a1 1 0 112 0v4.2a4.3 4.3 0 01-4.3 4.3H7.4a3.9 3.9 0 01-3.4-2L2.6 9.3a1 1 0 011.6-1.2L5 9.2V4.5a1 1 0 111.5-.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_PIN = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 2.2a4.8 4.8 0 014.8 4.8c0 3.2-4.8 6.8-4.8 6.8S3.2 10.2 3.2 7A4.8 4.8 0 018 2.2z" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="7" r="1.4" fill="currentColor"/></svg>`;
const ICON_SPARK = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M8 1.5l1.6 4.4L14 7.5l-4.4 1.6L8 13.5l-1.6-4.4L2 7.5l4.4-1.6L8 1.5z" fill="currentColor"/></svg>`;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | undefined>,
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined) continue;
      if (k === "class") node.className = v;
      else if (k === "html") node.innerHTML = v;
      else node.setAttribute(k, v);
    }
  }
  for (const child of children) {
    if (child == null) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function formatFeedbackMarkdown(boardTitle: string, pageName: string, pins: CommentPin[]): string {
  const header = `Design board feedback — "${boardTitle}" (${pageName}):`;
  if (!pins.length) {
    return `${header}\n(No pinned comments yet — add your feedback below.)`;
  }
  const lines = pins.map((pin, idx) => {
    const sel = pin.selector ? ` \`${pin.selector}\`` : "";
    return `${idx + 1}. [${pin.locationLabel}]${sel} — ${pin.comment}`;
  });
  return [header, ...lines].join("\n");
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "design-board"
  );
}

function loadBoardData(): BoardData {
  const script = document.getElementById("opendesign-data");
  if (!script || !script.textContent) {
    throw new Error("Missing #opendesign-data script tag");
  }
  return JSON.parse(script.textContent) as BoardData;
}

class OpenDesignApp {
  private data: BoardData;
  private root: HTMLElement;

  private pageIndex = 0;
  private viewMode: ViewMode = "grid";
  private singleIndex = 0;
  private toolMode: ToolMode = "select";
  private presentMode = false;
  private spaceHeld = false;

  private zoom = 1;
  private tx = 40;
  private ty = 32;

  private cells = new Map<string, { meta: CellMeta; container: HTMLElement; iframe: HTMLIFrameElement }>();
  private hovered: HoveredElement | null = null;
  private selected: SelectedElement | null = null;
  private pins: CommentPin[] = [];
  private nextPinNumber = 1;

  private openMenu: "page" | "zoom" | null = null;
  private pendingPin: {
    cellId: string;
    locationLabel: string;
    selector?: string;
    x: number;
    y: number;
    clientX: number;
    clientY: number;
  } | null = null;
  private activePinId: string | null = null;
  private pendingAckTimer: number | null = null;
  private pendingAckMarkdown: string | null = null;

  // DOM refs
  private viewport!: HTMLElement;
  private stage!: HTMLElement;
  private artboardsEl!: HTMLElement;
  private topbar!: HTMLElement;
  private notesStrip!: HTMLElement;
  private toolbar!: HTMLElement;
  private selectionBar: HTMLElement | null = null;
  private popoverEl: HTMLElement | null = null;
  private modalEl: HTMLElement | null = null;
  private toastEl: HTMLElement | null = null;
  private toastTimer: number | null = null;

  private pageBtnLabel!: HTMLElement;
  private pageMenu!: HTMLElement;
  private zoomBtnLabel!: HTMLElement;
  private zoomMenu!: HTMLElement;
  private gridBtn!: HTMLButtonElement;
  private singleBtn!: HTMLButtonElement;
  private singleNav!: HTMLElement;
  private singleNavLabel!: HTMLElement;
  private selectToolBtn!: HTMLButtonElement;
  private handToolBtn!: HTMLButtonElement;
  private commentToolBtn!: HTMLButtonElement;
  private askJamieBtn!: HTMLButtonElement;
  private askJamieBadge!: HTMLElement;

  // Pan state
  private isPanning = false;
  private panStartX = 0;
  private panStartY = 0;
  private panOriginTx = 0;
  private panOriginTy = 0;

  constructor(root: HTMLElement, data: BoardData) {
    this.root = root;
    this.data = data;
    document.documentElement.setAttribute("data-theme", data.theme === "light" ? "light" : "dark");
    document.title = data.title;
    this.mount();
    this.bindEvents();
    this.renderPage();
    requestAnimationFrame(() => this.fitToScreen());
  }

  private currentPage(): Page {
    return this.data.pages[this.pageIndex] ?? this.data.pages[0]!;
  }

  private effectiveMode(): ToolMode | "present" {
    if (this.presentMode) return "present";
    if (this.spaceHeld) return "hand";
    return this.toolMode;
  }

  private mount(): void {
    this.root.innerHTML = "";

    // Top bar
    const pageMenuWrap = el("div", { class: "od-menu-wrap" });
    this.pageBtnLabel = el("span", {}, this.currentPage().name);
    const pageBtn = el(
      "button",
      {
        class: "od-btn od-btn-surface",
        type: "button",
        "data-testid": "page-switcher",
        "aria-label": "Switch page",
      },
      this.pageBtnLabel,
      el("span", { html: ICON_CHEVRON }),
    );
    pageBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleMenu("page");
    });
    this.pageMenu = el("div", { class: "od-menu", "data-testid": "page-menu" });
    pageMenuWrap.append(pageBtn, this.pageMenu);

    const topLeft = el(
      "div",
      { class: "od-topbar-left" },
      el("span", { class: "od-logo", html: ICON_LOGO }),
      el("span", { class: "od-board-title", title: this.data.title, "data-testid": "board-title" }, this.data.title),
      el("span", { class: "od-divider" }),
      pageMenuWrap,
    );

    // Center: Grid / Single toggle + single artboard prev/next
    this.gridBtn = el(
      "button",
      { class: "od-btn is-active", type: "button", "data-testid": "view-grid", title: "Grid view" },
      el("span", { html: ICON_GRID }),
      "Grid",
    );
    this.singleBtn = el(
      "button",
      { class: "od-btn", type: "button", "data-testid": "view-single", title: "Single artboard view" },
      el("span", { html: ICON_SINGLE }),
      "Single",
    );
    this.gridBtn.addEventListener("click", () => this.setViewMode("grid"));
    this.singleBtn.addEventListener("click", () => this.setViewMode("single"));

    const prevArtBtn = el("button", { class: "od-btn od-btn-icon", type: "button", title: "Previous artboard" }, "‹");
    const nextArtBtn = el("button", { class: "od-btn od-btn-icon", type: "button", title: "Next artboard" }, "›");
    this.singleNavLabel = el("span", { style: "font-size:12px;color:var(--od-text-muted);padding:0 4px;" }, "1 / 1");
    prevArtBtn.addEventListener("click", () => this.stepSingle(-1));
    nextArtBtn.addEventListener("click", () => this.stepSingle(1));
    this.singleNav = el("div", { style: "display:none;align-items:center;gap:2px;" }, prevArtBtn, this.singleNavLabel, nextArtBtn);

    const topCenter = el(
      "div",
      { class: "od-topbar-center" },
      el("div", { class: "od-segmented" }, this.gridBtn, this.singleBtn),
      this.singleNav,
    );

    // Right: Zoom dropdown, Present, Download
    const zoomMenuWrap = el("div", { class: "od-menu-wrap" });
    this.zoomBtnLabel = el("span", { "data-testid": "zoom-label" }, "100%");
    const zoomBtn = el(
      "button",
      { class: "od-btn od-btn-surface", type: "button", "data-testid": "zoom-menu-btn", "aria-label": "Zoom options" },
      this.zoomBtnLabel,
      el("span", { html: ICON_CHEVRON }),
    );
    zoomBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleMenu("zoom");
    });
    this.zoomMenu = el("div", { class: "od-menu is-right", "data-testid": "zoom-menu" });
    this.buildZoomMenu();
    zoomMenuWrap.append(zoomBtn, this.zoomMenu);

    const presentBtn = el(
      "button",
      { class: "od-btn", type: "button", "data-testid": "present-btn", title: "Present mode (P)" },
      el("span", { html: ICON_PLAY }),
      "Present",
    );
    presentBtn.addEventListener("click", () => this.setPresentMode(!this.presentMode));

    const downloadBtn = el(
      "button",
      { class: "od-btn", type: "button", "data-testid": "download-btn", title: "Download standalone board.html" },
      el("span", { html: ICON_DOWNLOAD }),
      "Download",
    );
    downloadBtn.addEventListener("click", () => this.downloadStandaloneHtml());

    const topRight = el("div", { class: "od-topbar-right" }, zoomMenuWrap, presentBtn, downloadBtn);
    this.topbar = el("header", { class: "od-topbar" }, topLeft, topCenter, topRight);

    // Present mode exit button
    const exitPresentBtn = el(
      "button",
      { class: "od-btn od-present-exit", type: "button", "data-testid": "exit-present-btn" },
      "Exit Present (Esc)",
    );
    exitPresentBtn.addEventListener("click", () => this.setPresentMode(false));

    // Optional page notes strip
    this.notesStrip = el("div", { class: "od-notes-strip", style: "display:none" });

    // Viewport + Stage
    this.artboardsEl = el("div", { class: "od-artboards" });
    this.stage = el("div", { class: "od-stage" }, this.artboardsEl);
    this.viewport = el("main", { class: "od-viewport", "data-testid": "canvas-viewport" }, this.stage);

    // Bottom floating toolbar
    this.selectToolBtn = el(
      "button",
      { class: "od-btn is-active", type: "button", "data-testid": "tool-select", title: "Select & inspect (V)", "aria-pressed": "true" },
      el("span", { html: ICON_SELECT }),
      "Select",
    );
    this.handToolBtn = el(
      "button",
      { class: "od-btn", type: "button", "data-testid": "tool-hand", title: "Hand pan (H or Space)", "aria-pressed": "false" },
      el("span", { html: ICON_HAND }),
      "Hand",
    );
    this.commentToolBtn = el(
      "button",
      { class: "od-btn", type: "button", "data-testid": "tool-comment", title: "Drop comment pin (C)", "aria-pressed": "false" },
      el("span", { html: ICON_PIN }),
      "Comment",
    );
    this.selectToolBtn.addEventListener("click", () => this.setToolMode("select"));
    this.handToolBtn.addEventListener("click", () => this.setToolMode("hand"));
    this.commentToolBtn.addEventListener("click", () => this.setToolMode("comment"));

    this.askJamieBadge = el("span", { class: "od-count-badge", style: "display:none", "data-testid": "pin-count" }, "0");
    this.askJamieBtn = el(
      "button",
      { class: "od-btn od-btn-primary", type: "button", "data-testid": "ask-jamie-btn" },
      el("span", { html: ICON_SPARK }),
      "Ask Jamie",
      this.askJamieBadge,
    );
    this.askJamieBtn.addEventListener("click", () => this.handleAskJamie());

    this.toolbar = el(
      "div",
      { class: "od-toolbar", "data-testid": "bottom-toolbar" },
      this.selectToolBtn,
      this.handToolBtn,
      this.commentToolBtn,
      el("span", { class: "od-divider" }),
      this.askJamieBtn,
    );

    this.root.append(this.topbar, exitPresentBtn, this.notesStrip, this.viewport, this.toolbar);
  }

  private buildZoomMenu(): void {
    this.zoomMenu.innerHTML = "";
    const addItem = (label: string, kbd: string, onClick: () => void, testId?: string) => {
      const btn = el(
        "button",
        { class: "od-menu-item", type: "button", "data-testid": testId },
        el("span", {}, label),
        kbd ? el("span", { class: "od-menu-kbd" }, kbd) : null,
      );
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.closeMenus();
        onClick();
      });
      this.zoomMenu.append(btn);
    };
    addItem("Zoom in", "⌘+", () => this.zoomBy(1.25), "zoom-in");
    addItem("Zoom out", "⌘-", () => this.zoomBy(0.8), "zoom-out");
    addItem("Fit to screen", "⌘0", () => this.fitToScreen(), "zoom-fit");
    this.zoomMenu.append(el("div", { class: "od-menu-sep" }));
    for (const pct of [25, 50, 75, 100, 150]) {
      addItem(`${pct}%`, pct === 100 ? "⌘1" : "", () => this.setZoomCentered(pct / 100), `zoom-${pct}`);
    }
  }

  private renderPageMenu(): void {
    this.pageMenu.innerHTML = "";
    this.data.pages.forEach((p, idx) => {
      const item = el(
        "button",
        {
          class: `od-menu-item${idx === this.pageIndex ? " is-selected" : ""}`,
          type: "button",
          "data-testid": `page-option-${idx}`,
        },
        el("span", {}, p.name),
        idx === this.pageIndex ? el("span", {}, "✓") : null,
      );
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        this.closeMenus();
        if (idx !== this.pageIndex) {
          this.pageIndex = idx;
          this.singleIndex = 0;
          this.clearSelection();
          this.closePopover();
          this.renderPage();
          requestAnimationFrame(() => this.fitToScreen());
        }
      });
      this.pageMenu.append(item);
    });
  }

  private toggleMenu(which: "page" | "zoom"): void {
    if (this.openMenu === which) {
      this.closeMenus();
      return;
    }
    this.closeMenus();
    this.openMenu = which;
    if (which === "page") {
      this.renderPageMenu();
      this.pageMenu.classList.add("is-open");
    } else {
      this.zoomMenu.classList.add("is-open");
    }
  }

  private closeMenus(): void {
    this.openMenu = null;
    this.pageMenu.classList.remove("is-open");
    this.zoomMenu.classList.remove("is-open");
  }

  private setViewMode(mode: ViewMode): void {
    this.viewMode = mode;
    this.gridBtn.classList.toggle("is-active", mode === "grid");
    this.singleBtn.classList.toggle("is-active", mode === "single");
    this.clearSelection();
    this.closePopover();
    this.renderPage();
    requestAnimationFrame(() => this.fitToScreen());
  }

  private stepSingle(delta: number): void {
    const count = this.currentPage().artboards.length;
    if (count <= 1) return;
    this.singleIndex = (this.singleIndex + delta + count) % count;
    this.clearSelection();
    this.closePopover();
    this.renderPage();
    requestAnimationFrame(() => this.fitToScreen());
  }

  private setToolMode(mode: ToolMode): void {
    this.toolMode = mode;
    this.selectToolBtn.classList.toggle("is-active", mode === "select");
    this.handToolBtn.classList.toggle("is-active", mode === "hand");
    this.commentToolBtn.classList.toggle("is-active", mode === "comment");
    this.selectToolBtn.setAttribute("aria-pressed", String(mode === "select"));
    this.handToolBtn.setAttribute("aria-pressed", String(mode === "hand"));
    this.commentToolBtn.setAttribute("aria-pressed", String(mode === "comment"));
    this.syncViewportMode();
  }

  private setPresentMode(on: boolean): void {
    this.presentMode = on;
    this.root.classList.toggle("is-present", on);
    if (on) {
      this.clearSelection();
      this.closePopover();
      this.closeMenus();
    }
    this.syncViewportMode();
    requestAnimationFrame(() => this.fitToScreen());
  }

  private syncViewportMode(): void {
    const eff = this.effectiveMode();
    this.viewport.classList.toggle("mode-hand", eff === "hand");
    this.viewport.classList.toggle("mode-comment", eff === "comment");
    if (eff === "hand" || eff === "present") {
      this.clearHover();
    }
    for (const { iframe } of this.cells.values()) {
      try {
        iframe.contentWindow?.postMessage({ type: "od:mode", mode: eff }, "*");
      } catch {
        // ignore
      }
    }
  }

  private renderPage(): void {
    const page = this.currentPage();
    this.pageBtnLabel.textContent = page.name;

    if (page.notes && !this.presentMode) {
      this.notesStrip.style.display = "flex";
      this.notesStrip.innerHTML = "";
      this.notesStrip.append(el("strong", {}, `${page.name}:`), el("span", {}, page.notes));
    } else {
      this.notesStrip.style.display = "none";
    }

    const total = page.artboards.length;
    if (this.viewMode === "single" && total > 1) {
      this.singleNav.style.display = "inline-flex";
      this.singleIndex = clamp(this.singleIndex, 0, total - 1);
      this.singleNavLabel.textContent = `${this.singleIndex + 1} / ${total}`;
    } else {
      this.singleNav.style.display = "none";
    }

    const visibleArtboards =
      this.viewMode === "single" ? [page.artboards[clamp(this.singleIndex, 0, total - 1)]!] : page.artboards;

    this.cells.clear();
    this.artboardsEl.innerHTML = "";

    for (const ab of visibleArtboards) {
      this.artboardsEl.append(ab.kind === "matrix" ? this.renderMatrixArtboard(ab) : this.renderFrameArtboard(ab));
    }

    this.renderPinsForCurrentPage();
    this.updateAskJamieBadge();
  }

  private renderFrameArtboard(ab: Extract<Artboard, { kind: "frame" }>): HTMLElement {
    const badgeEl = ab.badge
      ? el("span", { class: `od-badge${ab.badge.toLowerCase() === "pick" ? " is-pick" : ""}` }, ab.badge)
      : null;
    const header = el("div", { class: "od-artboard-header" }, el("span", { class: "od-artboard-title" }, ab.title), badgeEl);
    const desc = ab.description ? el("div", { class: "od-artboard-desc" }, ab.description) : null;

    const cellId = `${this.currentPage().id}::${ab.id}`;
    const cellEl = this.createCell({
      cellId,
      artboardId: ab.id,
      artboardTitle: ab.title,
      artboardKind: "frame",
      html: ab.html,
      width: ab.width,
      height: ab.height,
    });

    const card = el("div", { class: "od-frame-card", style: `width:${ab.width}px;height:${ab.height}px;` }, cellEl);
    return el("section", { class: "od-artboard-wrap", "data-artboard-id": ab.id, "data-artboard-kind": "frame" }, header, desc, card);
  }

  private renderMatrixArtboard(ab: MatrixArtboard): HTMLElement {
    const outerHeader = el("div", { class: "od-artboard-header" }, el("span", { class: "od-artboard-title" }, ab.title));

    const banner = el("div", { class: "od-matrix-banner" }, el("h2", {}, ab.title));
    const table = el("div", { class: "od-matrix-table" });

    // Column header row
    const colHeadRow = el("div", { class: "od-matrix-colhead-row" }, el("div", { class: "od-matrix-gutter-head" }));
    for (const col of ab.columns) {
      colHeadRow.append(
        el(
          "div",
          { class: "od-matrix-colhead" },
          el("div", { class: "od-matrix-colhead-title" }, col.title),
          col.subtitle ? el("div", { class: "od-matrix-colhead-sub" }, col.subtitle) : null,
        ),
      );
    }
    table.append(colHeadRow);

    // Rows
    for (const row of ab.rows) {
      const isPick = row.badge?.toLowerCase() === "pick";
      const badgeEl = row.badge ? el("span", { class: `od-badge${isPick ? " is-pick" : ""}` }, row.badge) : null;
      const rowLabel = el(
        "div",
        { class: "od-matrix-row-label" },
        el("div", { class: "od-matrix-row-title-line" }, el("span", { class: "od-matrix-row-title" }, row.title), badgeEl),
        row.description ? el("div", { class: "od-matrix-row-desc" }, row.description) : null,
      );

      const tr = el("div", { class: `od-matrix-row${isPick ? " is-pick" : ""}`, "data-row-id": row.id }, rowLabel);

      for (const col of ab.columns) {
        const cellData = row.cells[col.id];
        const td = el("div", { class: "od-matrix-cell-td" });
        if (cellData) {
          const width = col.width ?? 340;
          const height = cellData.height ?? 210;
          const cellId = `${this.currentPage().id}::${ab.id}::${row.id}::${col.id}`;
          td.append(
            this.createCell({
              cellId,
              artboardId: ab.id,
              artboardTitle: ab.title,
              artboardKind: "matrix",
              rowId: row.id,
              rowTitle: row.title,
              columnId: col.id,
              columnTitle: col.title,
              html: cellData.html,
              width,
              height,
            }),
          );
        }
        tr.append(td);
      }
      table.append(tr);
    }

    const footerEl = ab.footer
      ? el(
          "div",
          { class: "od-matrix-footer", "data-testid": "matrix-footer" },
          ab.footer.title ? el("strong", {}, ab.footer.title) : null,
          el("span", {}, ab.footer.text),
        )
      : null;

    const card = el("div", { class: "od-matrix-card" }, banner, table, footerEl);
    return el("section", { class: "od-artboard-wrap", "data-artboard-id": ab.id, "data-artboard-kind": "matrix" }, outerHeader, card);
  }

  private createCell(meta: CellMeta): HTMLElement {
    const container = el("div", {
      class: "od-cell",
      style: `width:${meta.width}px;height:${meta.height}px;`,
      "data-cell-id": meta.cellId,
    });
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("title", meta.rowTitle ? `${meta.rowTitle} — ${meta.columnTitle ?? ""}` : meta.artboardTitle);
    iframe.srcdoc = injectCellBridge(meta.html, meta.cellId);
    iframe.addEventListener("load", () => {
      try {
        iframe.contentWindow?.postMessage({ type: "od:mode", mode: this.effectiveMode() }, "*");
      } catch {
        // ignore
      }
    });
    const panShield = el("div", { class: "od-cell-pan-shield" });
    container.append(iframe, panShield);
    this.cells.set(meta.cellId, { meta, container, iframe });
    return container;
  }

  private locationLabelOf(meta: CellMeta): string {
    if (meta.artboardKind === "matrix" && meta.rowTitle && meta.columnTitle) {
      return `${meta.rowTitle} / ${meta.columnTitle}`;
    }
    return meta.artboardTitle;
  }

  // ── Pan & Zoom ────────────────────────────────────────────────────────────

  private applyTransform(): void {
    this.stage.style.transform = `translate(${Math.round(this.tx)}px, ${Math.round(this.ty)}px) scale(${this.zoom})`;
    this.zoomBtnLabel.textContent = `${Math.round(this.zoom * 100)}%`;
    this.positionSelectionBar();
  }

  private fitToScreen(): void {
    const vw = this.viewport.clientWidth;
    const vh = this.viewport.clientHeight;
    const sw = this.stage.scrollWidth;
    const sh = this.stage.scrollHeight;
    if (!vw || !vh || !sw || !sh) return;
    const padX = 48;
    const padY = 64;
    const scale = clamp(Math.min((vw - padX) / sw, (vh - padY) / sh, 1), 0.15, 1.5);
    this.zoom = scale;
    this.tx = Math.max(16, (vw - sw * scale) / 2);
    this.ty = Math.max(12, (vh - sh * scale) / 2 - 12);
    this.applyTransform();
  }

  private setZoomCentered(targetZoom: number): void {
    const vw = this.viewport.clientWidth;
    const vh = this.viewport.clientHeight;
    this.zoomAt(targetZoom, vw / 2, vh / 2);
  }

  private zoomBy(factor: number): void {
    this.setZoomCentered(this.zoom * factor);
  }

  private zoomAt(nextZoom: number, viewportX: number, viewportY: number): void {
    const clamped = clamp(nextZoom, 0.15, 3);
    const ratio = clamped / this.zoom;
    this.tx = viewportX - (viewportX - this.tx) * ratio;
    this.ty = viewportY - (viewportY - this.ty) * ratio;
    this.zoom = clamped;
    this.applyTransform();
  }

  // ── Hover & Selection ─────────────────────────────────────────────────────

  private clearHover(): void {
    if (!this.hovered) return;
    const entry = this.cells.get(this.hovered.cellId);
    entry?.container.querySelector(".od-hover-box")?.remove();
    this.hovered = null;
  }

  private showHover(h: HoveredElement): void {
    this.clearHover();
    const entry = this.cells.get(h.cellId);
    if (!entry) return;
    this.hovered = h;
    const box = el(
      "div",
      {
        class: "od-hover-box",
        style: `left:${h.rect.x}px;top:${h.rect.y}px;width:${Math.max(4, h.rect.width)}px;height:${Math.max(4, h.rect.height)}px;`,
      },
      el("span", { class: "od-hover-tag" }, h.selector),
    );
    entry.container.append(box);
  }

  private clearSelection(): void {
    if (this.selected) {
      const entry = this.cells.get(this.selected.cellId);
      entry?.container.querySelector(".od-select-box")?.remove();
      this.selected = null;
    }
    this.selectionBar?.remove();
    this.selectionBar = null;
  }

  private showSelection(sel: SelectedElement): void {
    this.clearSelection();
    this.closePopover();
    const entry = this.cells.get(sel.cellId);
    if (!entry) return;
    this.selected = sel;

    const box = el(
      "div",
      {
        class: "od-select-box",
        "data-testid": "selection-box",
        style: `left:${sel.rect.x}px;top:${sel.rect.y}px;width:${Math.max(6, sel.rect.width)}px;height:${Math.max(6, sel.rect.height)}px;`,
      },
      el("span", { class: "od-handle nw" }),
      el("span", { class: "od-handle ne" }),
      el("span", { class: "od-handle sw" }),
      el("span", { class: "od-handle se" }),
    );
    entry.container.append(box);

    const pinBtn = el(
      "button",
      { class: "od-btn od-btn-surface", type: "button", "data-testid": "selection-pin-btn" },
      el("span", { html: ICON_PIN }),
      "Pin comment",
    );
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const cellRect = entry.container.getBoundingClientRect();
      const px = clamp(sel.rect.x + sel.rect.width / 2, 12, entry.meta.width - 12);
      const py = clamp(sel.rect.y + sel.rect.height / 2, 12, entry.meta.height - 12);
      this.openPinComposer({
        cellId: sel.cellId,
        locationLabel: this.locationLabelOf(entry.meta),
        selector: sel.selector,
        x: px,
        y: py,
        clientX: cellRect.left + px * this.zoom,
        clientY: cellRect.top + py * this.zoom,
      });
    });

    const copyBtn = el(
      "button",
      { class: "od-btn", type: "button", "data-testid": "selection-copy-html-btn" },
      "Copy HTML",
    );
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.copyText(entry.meta.html, "Copied variant HTML");
    });

    const closeBtn = el("button", { class: "od-btn od-btn-icon", type: "button", title: "Clear selection" }, "×");
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.clearSelection();
    });

    this.selectionBar = el(
      "div",
      { class: "od-selection-bar", "data-testid": "selection-bar" },
      el("span", { class: "od-selection-chip", title: sel.selector, "data-testid": "selection-chip" }, sel.selector),
      pinBtn,
      copyBtn,
      closeBtn,
    );
    document.body.append(this.selectionBar);
    this.positionSelectionBar();
  }

  private positionSelectionBar(): void {
    if (!this.selectionBar || !this.selected) return;
    const entry = this.cells.get(this.selected.cellId);
    if (!entry) return;
    const cellRect = entry.container.getBoundingClientRect();
    const elemTop = cellRect.top + this.selected.rect.y * this.zoom;
    const elemLeft = cellRect.left + this.selected.rect.x * this.zoom;
    const elemBottom = elemTop + this.selected.rect.height * this.zoom;

    const barRect = this.selectionBar.getBoundingClientRect();
    const top = elemTop - barRect.height - 10 > 52 ? elemTop - barRect.height - 10 : Math.min(window.innerHeight - barRect.height - 64, elemBottom + 10);
    const left = clamp(elemLeft, 12, window.innerWidth - barRect.width - 12);
    this.selectionBar.style.top = `${Math.round(top)}px`;
    this.selectionBar.style.left = `${Math.round(left)}px`;
  }

  // ── Comment Pins ──────────────────────────────────────────────────────────

  private renderPinsForCurrentPage(): void {
    for (const { container } of this.cells.values()) {
      container.querySelectorAll(".od-pin").forEach((n) => n.remove());
    }
    const pageId = this.currentPage().id;
    for (const pin of this.pins) {
      if (pin.pageId !== pageId) continue;
      const entry = this.cells.get(pin.cellId);
      if (!entry) continue;
      const pinBtn = el(
        "button",
        {
          class: `od-pin${this.activePinId === pin.id ? " is-active" : ""}`,
          type: "button",
          style: `left:${pin.x}px;top:${pin.y}px;`,
          title: `${pin.locationLabel}: ${pin.comment}`,
          "data-testid": `comment-pin-${pin.number}`,
        },
        el("span", {}, String(pin.number)),
      );
      pinBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const rect = pinBtn.getBoundingClientRect();
        this.openPinEditor(pin, rect.right + 10, rect.top);
      });
      entry.container.append(pinBtn);
    }
  }

  private closePopover(): void {
    this.popoverEl?.remove();
    this.popoverEl = null;
    this.pendingPin = null;
    this.activePinId = null;
    this.renderPinsForCurrentPage();
  }

  private openPinComposer(target: NonNullable<OpenDesignApp["pendingPin"]>): void {
    this.closePopover();
    this.pendingPin = target;

    const textarea = el("textarea", {
      placeholder: "Describe what should change…",
      "data-testid": "pin-comment-input",
    });
    const saveBtn = el("button", { class: "od-btn od-btn-primary", type: "button", "data-testid": "pin-save-btn" }, "Add pin");
    const cancelBtn = el("button", { class: "od-btn", type: "button" }, "Cancel");

    const commit = () => {
      const comment = textarea.value.trim();
      if (!comment) {
        textarea.focus();
        return;
      }
      const pin: CommentPin = {
        id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        number: this.nextPinNumber++,
        pageId: this.currentPage().id,
        cellId: target.cellId,
        locationLabel: target.locationLabel,
        selector: target.selector,
        x: target.x,
        y: target.y,
        comment,
      };
      this.pins.push(pin);
      this.closePopover();
      this.updateAskJamieBadge();
      this.showToast(`Pinned comment #${pin.number}`);
    };

    saveBtn.addEventListener("click", commit);
    cancelBtn.addEventListener("click", () => this.closePopover());
    textarea.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        this.closePopover();
      }
    });

    const headLabel = target.selector ? `${target.locationLabel} · ${target.selector}` : target.locationLabel;
    this.popoverEl = el(
      "div",
      { class: "od-popover", "data-testid": "pin-popover" },
      el("div", { class: "od-popover-head" }, el("span", { class: "od-popover-loc", title: headLabel }, headLabel)),
      textarea,
      el("div", { class: "od-popover-actions" }, el("span", {}), el("div", { class: "od-popover-actions-right" }, cancelBtn, saveBtn)),
    );
    this.popoverEl.addEventListener("click", (e) => e.stopPropagation());
    document.body.append(this.popoverEl);
    this.positionPopover(target.clientX, target.clientY);
    textarea.focus();
  }

  private openPinEditor(pin: CommentPin, clientX: number, clientY: number): void {
    this.closePopover();
    this.activePinId = pin.id;
    this.renderPinsForCurrentPage();

    const textarea = el("textarea", { "data-testid": "pin-comment-input" });
    textarea.value = pin.comment;

    const deleteBtn = el(
      "button",
      { class: "od-btn", type: "button", style: "color:#f87171;", "data-testid": "pin-delete-btn" },
      "Delete",
    );
    const saveBtn = el("button", { class: "od-btn od-btn-primary", type: "button", "data-testid": "pin-save-btn" }, "Save");
    const closeBtn = el("button", { class: "od-btn", type: "button" }, "Close");

    deleteBtn.addEventListener("click", () => {
      this.pins = this.pins.filter((p) => p.id !== pin.id);
      this.closePopover();
      this.updateAskJamieBadge();
    });
    saveBtn.addEventListener("click", () => {
      const next = textarea.value.trim();
      if (next) pin.comment = next;
      this.closePopover();
    });
    closeBtn.addEventListener("click", () => this.closePopover());

    const headLabel = `#${pin.number} · ${pin.locationLabel}${pin.selector ? ` · ${pin.selector}` : ""}`;
    this.popoverEl = el(
      "div",
      { class: "od-popover", "data-testid": "pin-popover" },
      el("div", { class: "od-popover-head" }, el("span", { class: "od-popover-loc", title: headLabel }, headLabel)),
      textarea,
      el("div", { class: "od-popover-actions" }, deleteBtn, el("div", { class: "od-popover-actions-right" }, closeBtn, saveBtn)),
    );
    this.popoverEl.addEventListener("click", (e) => e.stopPropagation());
    document.body.append(this.popoverEl);
    this.positionPopover(clientX, clientY);
  }

  private positionPopover(clientX: number, clientY: number): void {
    if (!this.popoverEl) return;
    const rect = this.popoverEl.getBoundingClientRect();
    const left = clamp(clientX + 12, 12, window.innerWidth - rect.width - 12);
    const top = clamp(clientY - 12, 54, window.innerHeight - rect.height - 72);
    this.popoverEl.style.left = `${Math.round(left)}px`;
    this.popoverEl.style.top = `${Math.round(top)}px`;
  }

  private updateAskJamieBadge(): void {
    const pagePins = this.pinsForCurrentPage();
    if (pagePins.length > 0) {
      this.askJamieBadge.style.display = "inline-flex";
      this.askJamieBadge.textContent = String(pagePins.length);
    } else {
      this.askJamieBadge.style.display = "none";
      this.askJamieBadge.textContent = "0";
    }
  }

  private pinsForCurrentPage(): CommentPin[] {
    const pageId = this.currentPage().id;
    return this.pins.filter((p) => p.pageId === pageId);
  }

  // ── Ask Jamie Feedback Bridge (Contract §3) ───────────────────────────────

  private handleAskJamie(): void {
    const page = this.currentPage();
    const pagePins = this.pinsForCurrentPage();
    const markdown = formatFeedbackMarkdown(this.data.title, page.name, pagePins);

    const payload: FeedbackMessage = {
      type: "strut:opendesign:feedback",
      boardTitle: this.data.title,
      page: page.name,
      markdown,
      pins: pagePins,
    };

    if (this.pendingAckTimer !== null) {
      window.clearTimeout(this.pendingAckTimer);
      this.pendingAckTimer = null;
    }
    this.pendingAckMarkdown = markdown;

    try {
      window.parent.postMessage(payload, "*");
    } catch {
      // ignore — fallback timer handles it
    }

    this.pendingAckTimer = window.setTimeout(() => {
      this.pendingAckTimer = null;
      const md = this.pendingAckMarkdown;
      this.pendingAckMarkdown = null;
      if (!md) return;
      this.tryClipboardSilently(md);
      this.openFeedbackModal(md);
    }, 200);
  }

  private openFeedbackModal(markdown: string): void {
    this.closeModal();
    const textarea = el("textarea", { readonly: "true", "data-testid": "feedback-markdown" });
    textarea.value = markdown;

    const copyBtn = el("button", { class: "od-btn od-btn-primary", type: "button", "data-testid": "feedback-copy-btn" }, "Copy to clipboard");
    copyBtn.addEventListener("click", () => {
      textarea.select();
      this.copyText(markdown, "Feedback copied to clipboard");
    });

    const closeBtn = el("button", { class: "od-btn", type: "button", "data-testid": "feedback-close-btn" }, "Close");
    closeBtn.addEventListener("click", () => this.closeModal());

    const modal = el(
      "div",
      { class: "od-modal", "data-testid": "feedback-modal" },
      el("h3", {}, "Send feedback to Jamie"),
      el("p", {}, "Paste this feedback into your Jamie chat to iterate on the next round."),
      textarea,
      el("div", { class: "od-modal-actions" }, closeBtn, copyBtn),
    );
    modal.addEventListener("click", (e) => e.stopPropagation());

    this.modalEl = el("div", { class: "od-modal-backdrop" }, modal);
    this.modalEl.addEventListener("click", () => this.closeModal());
    document.body.append(this.modalEl);
    textarea.focus();
    textarea.select();
  }

  private closeModal(): void {
    this.modalEl?.remove();
    this.modalEl = null;
  }

  private tryClipboardSilently(text: string): void {
    try {
      void navigator.clipboard?.writeText(text).catch(() => {});
    } catch {
      // ignore
    }
  }

  private copyText(text: string, toastMsg: string): void {
    const done = () => this.showToast(toastMsg);
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done, () => {
        this.execCommandCopy(text);
        done();
      });
    } else {
      this.execCommandCopy(text);
      done();
    }
  }

  private execCommandCopy(text: string): void {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    try {
      document.execCommand("copy");
    } catch {
      // ignore
    }
    ta.remove();
  }

  private showToast(msg: string): void {
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastEl?.remove();
    this.toastEl = el("div", { class: "od-toast", "data-testid": "toast" }, msg);
    document.body.append(this.toastEl);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl?.remove();
      this.toastEl = null;
      this.toastTimer = null;
    }, 2200);
  }

  // ── Standalone HTML Download ──────────────────────────────────────────────

  private downloadStandaloneHtml(): void {
    const clone = document.documentElement.cloneNode(true) as HTMLElement;
    const rootClone = clone.querySelector("#opendesign-root");
    if (rootClone) rootClone.innerHTML = "";
    clone.querySelectorAll(".od-selection-bar, .od-popover, .od-modal-backdrop, .od-toast").forEach((n) => n.remove());
    const html = `<!doctype html>\n${clone.outerHTML}`;
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slugify(this.data.title)}.html`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.showToast(`Downloaded ${slugify(this.data.title)}.html`);
  }

  // ── Events ────────────────────────────────────────────────────────────────

  private bindEvents(): void {
    // Global click closes menus/popovers
    document.addEventListener("click", () => {
      this.closeMenus();
    });

    // Viewport pan + click to clear selection
    this.viewport.addEventListener("pointerdown", (e) => {
      const wantPan = this.effectiveMode() === "hand" || e.button === 1;
      if (wantPan) {
        this.isPanning = true;
        this.panStartX = e.clientX;
        this.panStartY = e.clientY;
        this.panOriginTx = this.tx;
        this.panOriginTy = this.ty;
        this.viewport.classList.add("is-panning");
        this.viewport.setPointerCapture(e.pointerId);
        e.preventDefault();
        return;
      }
      if (e.target === this.viewport || e.target === this.stage || e.target === this.artboardsEl) {
        this.clearSelection();
        this.closePopover();
      }
    });

    this.viewport.addEventListener("pointermove", (e) => {
      if (!this.isPanning) return;
      this.tx = this.panOriginTx + (e.clientX - this.panStartX);
      this.ty = this.panOriginTy + (e.clientY - this.panStartY);
      this.applyTransform();
    });

    const endPan = () => {
      if (!this.isPanning) return;
      this.isPanning = false;
      this.viewport.classList.remove("is-panning");
    };
    this.viewport.addEventListener("pointerup", endPan);
    this.viewport.addEventListener("pointercancel", endPan);

    // Wheel zoom / pan
    this.viewport.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = this.viewport.getBoundingClientRect();
        if (e.ctrlKey || e.metaKey) {
          const factor = Math.exp(-e.deltaY * 0.008);
          this.zoomAt(this.zoom * factor, e.clientX - rect.left, e.clientY - rect.top);
        } else {
          this.tx -= e.deltaX;
          this.ty -= e.deltaY;
          this.applyTransform();
        }
      },
      { passive: false },
    );

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => {
      if (e.target instanceof HTMLElement && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable)) {
        return;
      }
      this.handleShortcut(e.key, e.metaKey, e.ctrlKey, () => e.preventDefault());
    });

    window.addEventListener("keyup", (e) => {
      if (e.key === " " && this.spaceHeld) {
        this.spaceHeld = false;
        this.syncViewportMode();
      }
    });

    // postMessage from variant iframes + parent host
    window.addEventListener("message", (e) => {
      const d = e.data;
      if (!d || typeof d !== "object") return;

      if (d.type === "strut:opendesign:ack") {
        if (this.pendingAckTimer !== null) {
          window.clearTimeout(this.pendingAckTimer);
          this.pendingAckTimer = null;
        }
        this.pendingAckMarkdown = null;
        this.showToast("Sent to Jamie");
        return;
      }

      if (typeof d.cellId !== "string" || !this.cells.has(d.cellId)) return;
      const entry = this.cells.get(d.cellId)!;

      if (d.type === "od:hover") {
        if (this.effectiveMode() === "select" || this.effectiveMode() === "comment") {
          this.showHover({ cellId: d.cellId, selector: String(d.selector || "element"), tag: String(d.tag || ""), rect: d.rect });
        }
      } else if (d.type === "od:hover-clear") {
        this.clearHover();
      } else if (d.type === "od:select") {
        const eff = this.effectiveMode();
        if (eff === "comment") {
          const cellRect = entry.container.getBoundingClientRect();
          const x = clamp(Number(d.clickX ?? d.rect?.x ?? 20), 12, entry.meta.width - 12);
          const y = clamp(Number(d.clickY ?? d.rect?.y ?? 20), 12, entry.meta.height - 12);
          this.openPinComposer({
            cellId: d.cellId,
            locationLabel: this.locationLabelOf(entry.meta),
            selector: String(d.selector || ""),
            x,
            y,
            clientX: cellRect.left + x * this.zoom,
            clientY: cellRect.top + y * this.zoom,
          });
        } else if (eff === "select") {
          this.showSelection({
            cellId: d.cellId,
            selector: String(d.selector || "element"),
            tag: String(d.tag || ""),
            rect: d.rect,
            text: typeof d.text === "string" ? d.text : undefined,
            clickX: Number(d.clickX ?? 0),
            clickY: Number(d.clickY ?? 0),
          });
        }
      } else if (d.type === "od:keydown") {
        this.handleShortcut(String(d.key || ""), Boolean(d.metaKey), Boolean(d.ctrlKey), () => {});
      }
    });
  }

  private handleShortcut(key: string, metaKey: boolean, ctrlKey: boolean, prevent: () => void): void {
    const mod = metaKey || ctrlKey;
    if (mod) {
      if (key === "=" || key === "+") {
        prevent();
        this.zoomBy(1.25);
      } else if (key === "-") {
        prevent();
        this.zoomBy(0.8);
      } else if (key === "0") {
        prevent();
        this.fitToScreen();
      } else if (key === "1") {
        prevent();
        this.setZoomCentered(1);
      }
      return;
    }

    if (key === "Escape") {
      if (this.modalEl) this.closeModal();
      else if (this.popoverEl) this.closePopover();
      else if (this.presentMode) this.setPresentMode(false);
      else if (this.selected) this.clearSelection();
      this.closeMenus();
    } else if (key === " " && !this.spaceHeld) {
      prevent();
      this.spaceHeld = true;
      this.syncViewportMode();
    } else if (key === "v" || key === "V") {
      this.setToolMode("select");
    } else if (key === "h" || key === "H") {
      this.setToolMode("hand");
    } else if (key === "c" || key === "C") {
      this.setToolMode("comment");
    } else if (key === "p" || key === "P") {
      this.setPresentMode(!this.presentMode);
    }
  }
}

function boot(): void {
  const root = document.getElementById("opendesign-root");
  if (!root) return;
  const data = loadBoardData();
  new OpenDesignApp(root, data);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}
