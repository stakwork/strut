// The kit's dependency set (plans/apps.md §3.1) as the
// IMPORT MAP the app build resolves bare specifiers against: one entry per
// specifier an app may import, each the module esbuild resolves it to in the
// frozen module tree scripts/build-vendor.ts writes — one React, one
// react-query, one radix, one zod on the page.
//
// A new specifier here is a new kit version. `@/…` entries are the kit's own
// shadcn components (the app's `src/` shadows them, §2.1); `@strut/kit` is the
// kit itself.

/** The packages pinned in package.json whose versions the manifest records. */
export const PACKAGES = [
  "react", "react-dom",
  "radix-ui", "lucide-react", "class-variance-authority", "clsx", "tailwind-merge",
  "vaul", "react-day-picker", "react-resizable-panels", "sonner", "cmdk",
  "react-router", "zustand", "immer",
  "recharts", "d3", "@xyflow/react",
  "three", "@react-three/fiber",
  "@react-three/drei", "@react-three/rapier", "@react-three/postprocessing", "postprocessing",
  "@dimforge/rapier3d-compat", "@dimforge/rapier2d-compat", "three-mesh-bvh",
  "leaflet", "react-leaflet",
  "motion",
  "@tanstack/react-query", "@tanstack/react-table", "@tanstack/react-virtual",
  "@dnd-kit/core", "@dnd-kit/sortable", "@dnd-kit/utilities", "@dnd-kit/modifiers",
  "date-fns", "lodash", "zod", "react-hook-form", "@hookform/resolvers",
  "papaparse", "mathjs", "simple-statistics", "fuse.js",
  "react-markdown", "remark-gfm", "@mermaid-js/tiny",
  "@modelcontextprotocol/ext-apps", "livekit-client", "pdfjs-dist",
];

/** Bare specifiers → bundled as JS entries. Order is cosmetic. */
export const JS_ENTRIES = [
  "react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/client",
  "radix-ui", "lucide-react", "class-variance-authority", "clsx", "tailwind-merge",
  "vaul", "react-day-picker", "react-resizable-panels", "sonner", "cmdk",
  "react-router", "zustand", "zustand/middleware", "immer",
  "recharts", "d3", "@xyflow/react",
  "three", "three/addons", "@react-three/fiber",
  "@react-three/drei", "@react-three/rapier", "@react-three/postprocessing", "postprocessing",
  "@dimforge/rapier3d-compat", "@dimforge/rapier2d-compat", "three-mesh-bvh",
  "leaflet", "react-leaflet",
  "motion", "motion/react",
  "@tanstack/react-query", "@tanstack/react-table", "@tanstack/react-virtual",
  "@dnd-kit/core", "@dnd-kit/sortable", "@dnd-kit/utilities", "@dnd-kit/modifiers",
  "date-fns", "lodash", "zod", "react-hook-form", "@hookform/resolvers/zod",
  "papaparse", "mathjs", "simple-statistics", "fuse.js",
  "react-markdown", "remark-gfm", "@mermaid-js/tiny",
];

/** Package folders whose every module an app imports by path: one entry per
 *  `.js` file under `dir`, as `<prefix><path>`, the same without `.js`, and
 *  under each `also` prefix (aliases). `skip` leaves out folders of scripts a
 *  loader fetches rather than imports (three's draco and basis decoders);
 *  a module there that an addon imports is still reached through it. */
export const SUBPATHS: Array<{ prefix: string; dir: string; also: string[]; skip: string[] }> = [
  // three's addons — controls, loaders, post-processing, geometries, utils —
  // as three's own docs import them, and under their older path.
  { prefix: "three/addons/", dir: "three/examples/jsm", also: ["three/examples/jsm/"], skip: ["libs/"] },
];

/** Stylesheets an app imports by specifier (`import "@xyflow/react/dist/style.css"`). */
export const CSS_ENTRIES = [
  "@xyflow/react/dist/style.css", "@xyflow/react/dist/base.css",
  "react-day-picker/style.css",
  "leaflet/dist/leaflet.css",
];

/** A specifier models write by reflex → the entry it means. */
export const ALIASES: Record<string, string> = {
  "framer-motion": "motion/react",
  "react-router-dom": "react-router",
};

/** A file a package ships as a CLASSIC SCRIPT (an IIFE that leaves its export
 *  on `globalThis`), frozen as a CommonJS module: its line `from` is written
 *  `to`. The copy refuses a file without `from`, so a new version is looked
 *  at, never frozen broken. */
export const SCRIPT_EXPORTS: Record<string, { from: string; to: string }> = {
  // Mermaid's tiny build: every diagram but mindmap and architecture, no
  // KaTeX, 2.85 MB (the full package bundles to 5.4 MB). It declares its
  // global with a top-level `var`, which a module wrapper makes local, so
  // its last line, reading the global back, would throw.
  "node_modules/@mermaid-js/tiny/dist/mermaid.tiny.js": {
    from: `globalThis["mermaid"] = globalThis.__esbuild_esm_mermaid_nm["mermaid"].default;`,
    to: `module.exports = __esbuild_esm_mermaid_nm["mermaid"].default;`,
  },
};

/** The kit's own entries: specifier → source file. */
export const KIT_ENTRIES: Record<string, string> = {
  "@strut/kit": "src/index.ts",
  "@strut/kit/bootstrap": "src/bootstrap.ts",
  "@strut/kit/folds": "src/folds/index.ts",
  // An app's only: a host's page has no use for it, so the npm build leaves
  // it (and pdf.js) out.
  "@strut/kit/pdf": "src/pdf.ts",
  "@/lib/utils": "src/lib/utils.ts",
  "@/hooks/use-mobile": "src/hooks/use-mobile.ts",
  "@/hooks/use-theme": "src/hooks/use-theme.ts",
};

/** The output name (no extension) for a specifier: `@tanstack/react-query` →
 *  `tanstack__react-query`, `@/components/ui/button` → `ui/button`. */
export function outName(specifier: string): string {
  if (specifier.startsWith("@/components/")) return specifier.slice("@/components/".length);
  if (specifier.startsWith("@/")) return specifier.slice(2);
  return specifier.replace(/^@/, "").replace(/\//g, "__").replace(/\.css$/, "");
}
