export type BoardTheme = "dark" | "light";

export interface FrameArtboard {
  kind: "frame";
  id: string;
  title: string;
  badge?: string;
  description?: string;
  width: number;
  height: number;
  html: string;
}

export interface MatrixColumn {
  id: string;
  title: string;
  subtitle?: string;
  width?: number;
}

export interface MatrixCell {
  html: string;
  height?: number;
}

export interface MatrixRow {
  id: string;
  title: string;
  badge?: string;
  description?: string;
  cells: Record<string, MatrixCell>;
}

export interface MatrixArtboard {
  kind: "matrix";
  id: string;
  title: string;
  columns: MatrixColumn[];
  rows: MatrixRow[];
  footer?: {
    title?: string;
    text: string;
  };
}

export type Artboard = FrameArtboard | MatrixArtboard;

export interface Page {
  id: string;
  name: string;
  notes?: string;
  artboards: Artboard[];
}

export interface BoardData {
  title: string;
  theme?: BoardTheme;
  pages: Page[];
}

export type ToolMode = "select" | "hand" | "comment";
export type ViewMode = "grid" | "single";

export interface CellMeta {
  cellId: string;
  artboardId: string;
  artboardTitle: string;
  artboardKind: "frame" | "matrix";
  rowId?: string;
  rowTitle?: string;
  columnId?: string;
  columnTitle?: string;
  html: string;
  width: number;
  height: number;
}

export interface ElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HoveredElement {
  cellId: string;
  selector: string;
  tag: string;
  rect: ElementRect;
}

export interface SelectedElement extends HoveredElement {
  text?: string;
  clickX: number;
  clickY: number;
}

export interface CommentPin {
  id: string;
  number: number;
  pageId: string;
  cellId: string;
  locationLabel: string;
  selector?: string;
  x: number;
  y: number;
  comment: string;
}

export interface FeedbackMessage {
  type: "strut:opendesign:feedback";
  boardTitle: string;
  page: string;
  markdown: string;
  pins: CommentPin[];
}
