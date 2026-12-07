import { z } from "zod";
import { SHELL_CSS, SHELL_JS } from "./_shell.js";

export const FrameArtboardSchema = z.object({
  kind: z.literal("frame"),
  id: z.string().min(1),
  title: z.string().min(1),
  badge: z.string().optional(),
  description: z.string().optional(),
  width: z.number().int().min(100).max(4096),
  height: z.number().int().min(80).max(4096),
  html: z.string(),
});

export const MatrixColumnSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  subtitle: z.string().optional(),
  width: z.number().int().min(120).max(2400).optional(),
});

export const MatrixCellSchema = z.object({
  html: z.string(),
  height: z.number().int().min(40).max(2400).optional(),
});

export const MatrixRowSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  badge: z.string().optional(),
  description: z.string().optional(),
  cells: z.record(z.string(), MatrixCellSchema),
});

export const MatrixArtboardSchema = z.object({
  kind: z.literal("matrix"),
  id: z.string().min(1),
  title: z.string().min(1),
  columns: z.array(MatrixColumnSchema).min(1),
  rows: z.array(MatrixRowSchema).min(1),
  footer: z
    .object({
      title: z.string().optional(),
      text: z.string().min(1),
    })
    .optional(),
});

export const ArtboardSchema = z.discriminatedUnion("kind", [FrameArtboardSchema, MatrixArtboardSchema]);

export const PageSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  notes: z.string().optional(),
  artboards: z.array(ArtboardSchema).min(1),
});

export const BoardDataSchema = z.object({
  title: z.string().min(1),
  theme: z.enum(["dark", "light"]).default("dark"),
  pages: z.array(PageSchema).min(1),
});

export type BoardData = z.infer<typeof BoardDataSchema>;

function escapeHtmlText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Serialize JSON safely for embedding inside a <script type="application/json"> tag:
 * escaping `<` prevents `</script>` or `<!--` in variant HTML from breaking out.
 */
function safeJsonScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Render a validated BoardData into a single zero-network standalone HTML document
 * containing the prebuilt OpenDesign shell and the embedded board JSON.
 */
export function renderBoardHtml(raw: BoardData): string {
  const data = BoardDataSchema.parse(raw);
  const safeShellJs = SHELL_JS.replace(/<\/script>/gi, "<\\/script>");
  return `<!doctype html>
<html lang="en" data-theme="${data.theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtmlText(data.title)}</title>
<style>${SHELL_CSS}</style>
</head>
<body>
<div id="opendesign-root"></div>
<script type="application/json" id="opendesign-data">${safeJsonScript(data)}</script>
<script>${safeShellJs}</script>
</body>
</html>
`;
}
