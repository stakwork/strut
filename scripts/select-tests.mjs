/**
 * PR-scoped affected-test selector for strut.
 *
 * Parses static ESM/TypeScript import and export-from edges across `src/`,
 * `kit/src/`, `web/src/`, and `scripts/` to build a reverse dependency graph,
 * then walks transitively from a list of changed files to find all affected
 * unit test files (`scripts/test.mjs`) and Neo4j graph test files
 * (`scripts/test-graph.mjs`).
 *
 * Falls back to `mode: "full"` whenever:
 * - `--force-full` or `STRUT_FORCE_FULL_TESTS=1` is set
 * - any changed file matches core/shared infrastructure, build/dependency
 *   configs, CI workflows, or test runner scripts
 * - a changed non-test module uses an unresolvable dynamic `import(...)`
 * - a changed non-doc, non-test file is deleted or cannot be traced statically
 * - the affected test set exceeds the safety threshold (default 50%)
 *
 * Zero external dependencies — runs with plain `node scripts/select-tests.mjs`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { GRAPH_TEST_GLOBS, UNIT_TEST_GLOBS } from "./test-shards.mjs";

export const SOURCE_GLOBS = [
  "src/**/*.{ts,tsx,mts,js,jsx,mjs,cjs}",
  "kit/src/**/*.{ts,tsx,mts,js,jsx,mjs,cjs}",
  "web/src/**/*.{ts,tsx,mts,js,jsx,mjs,cjs}",
  "scripts/*.{ts,tsx,mts,js,jsx,mjs,cjs}",
];

export const DEFAULT_THRESHOLD = 0.5;

const CONCEPT_UNIT_TESTS = [
  "src/concept-seed.test.ts",
  "src/graph/seed-types.test.ts",
  "src/packages/install.test.ts",
  "src/graph/dream.test.ts",
  "src/graph/dream-readers.test.ts",
  "src/graph/branch-merge.test.ts",
  "src/job-seed.test.ts",
  "src/ai/prompts.test.ts",
];

const CONCEPT_GRAPH_TESTS = [
  "src/concept-seed.test.ts",
  "src/graph/seed-types.test.ts",
  "src/packages/install.test.ts",
  "src/graph/dream.test.ts",
  "src/graph/branch-merge.test.ts",
];

const CORE_EXACT_FILES = new Set([
  "package.json",
  "yarn.lock",
  "kit/package.json",
  "kit/yarn.lock",
  "web/package.json",
  "web/yarn.lock",
  "aieo/package.json",
  "Dockerfile",
  ".nvmrc",
  "scripts/select-tests.mjs",
  "scripts/longest-files.mjs",
  "scripts/build-kit.mjs",
  "src/index.ts",
  "src/core.ts",
  "src/runner.ts",
  "src/expr.ts",
  "src/journal.ts",
  "src/store.ts",
  "src/workspace.ts",
  "src/createStrut.ts",
  "src/server.ts",
  "src/step-runner.ts",
  "src/steps/registry.ts",
  "src/graph/engine.ts",
  "src/graph/neo4j-engine.ts",
  "src/graph/strut-schemas.ts",
  "src/graph/test-util.ts",
]);

const CORE_PATTERNS = [
  /^tsconfig(\.[^/]+)?\.json$/,
  /^(kit|web|aieo)\/tsconfig(\.[^/]+)?\.json$/,
  /^docker-compose(\.[^/]+)?\.ya?ml$/,
  /^\.github\/workflows\//,
  /^scripts\/test[^/]*\.(mjs|ts|js)$/,
  /^src\/engine\//,
  /^src\/graph\/backend[^/]*$/,
  /^src\/graph\/ladybug\//,
  /^src\/test-util\//,
  /^src\/workflows\//,
  /^third_party\//,
];

const DOC_ONLY_EXACT = new Set([
  "README.md",
  "AGENTS.md",
  "CLAUDE.md",
  "LICENSE",
  ".gitignore",
  ".dockerignore",
]);

const DOC_ONLY_PREFIXES = [
  "docs/",
  "plans/",
  "specs/",
  "deploy/",
  "images/",
  ".claude/",
];

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default",
]);

export function normalizePath(filePath) {
  return String(filePath).trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

export function isTestFile(filePath) {
  const p = normalizePath(filePath);
  return /\.test\.(ts|tsx|mts|js|jsx|mjs|cjs)$/.test(p);
}

export function isSourceFile(filePath) {
  const p = normalizePath(filePath);
  return /\.(ts|tsx|mts|js|jsx|mjs|cjs)$/.test(p);
}

export function isCoreFile(filePath) {
  const p = normalizePath(filePath);
  if (isTestFile(p)) return false;
  if (CORE_EXACT_FILES.has(p)) return true;
  return CORE_PATTERNS.some((re) => re.test(p));
}

export function isDocOnlyFile(filePath) {
  const p = normalizePath(filePath);
  if (DOC_ONLY_EXACT.has(p)) return true;
  return DOC_ONLY_PREFIXES.some((prefix) => p.startsWith(prefix));
}

/**
 * Lightweight JS/TS lexer that strips comments, preserves string literals,
 * tracks template literals with `${...}` interpolations, and avoids desyncing
 * on regex literals.
 */
function tokenize(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;

  const prevAllowsRegex = () => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.type === "punct") {
      return prev.value !== ")" && prev.value !== "]";
    }
    if (prev.type === "ident") {
      return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    }
    return false;
  };

  const scanString = (quote) => {
    i++; // opening quote
    let val = "";
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        if (i + 1 < len) {
          val += source[i + 1];
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === quote) {
        i++;
        break;
      }
      val += ch;
      i++;
    }
    return val;
  };

  const scanTemplate = () => {
    i++; // opening backtick
    let val = "";
    let hasExpr = false;
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        if (i + 1 < len) {
          val += source[i + 1];
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === "`") {
        i++;
        break;
      }
      if (ch === "$" && source[i + 1] === "{") {
        if (!hasExpr) {
          hasExpr = true;
          tokens.push({ type: "template", value: "`...`" });
        }
        i += 2;
        // Scan tokens inside `${...}` until matching `}`
        scanBlock(1);
        continue;
      }
      val += ch;
      i++;
    }
    if (!hasExpr) {
      tokens.push({ type: "string", value: val });
    }
  };

  const scanBlock = (stopAtBraceDepth = 0) => {
    let braceDepth = stopAtBraceDepth;
    while (i < len) {
      const ch = source[i];

      // Whitespace
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
        i++;
        continue;
      }

      // Line comment
      if (ch === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < len && source[i] !== "\n") i++;
        continue;
      }

      // Block comment
      if (ch === "/" && source[i + 1] === "*") {
        i += 2;
        while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
        i += 2;
        continue;
      }

      // Hashbang
      if (ch === "#" && source[i + 1] === "!" && i === 0) {
        while (i < len && source[i] !== "\n") i++;
        continue;
      }

      // Strings
      if (ch === "'" || ch === '"') {
        tokens.push({ type: "string", value: scanString(ch) });
        continue;
      }

      // Template literal
      if (ch === "`") {
        scanTemplate();
        continue;
      }

      // Regex literal
      if (ch === "/" && prevAllowsRegex()) {
        i++;
        let inClass = false;
        while (i < len) {
          const r = source[i];
          if (r === "\\") {
            i += 2;
            continue;
          }
          if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) {
            i++;
            while (i < len && /[a-z]/i.test(source[i])) i++;
            break;
          } else if (r === "\n") {
            break;
          }
          i++;
        }
        tokens.push({ type: "regex", value: "/.../" });
        continue;
      }

      // Identifiers / keywords
      if (/[A-Za-z_$]/.test(ch)) {
        const start = i;
        i++;
        while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i++;
        tokens.push({ type: "ident", value: source.slice(start, i) });
        continue;
      }

      // Numbers
      if (/[0-9]/.test(ch)) {
        const start = i;
        i++;
        while (i < len && /[0-9a-zA-Z_.]/.test(source[i])) i++;
        tokens.push({ type: "number", value: source.slice(start, i) });
        continue;
      }

      // Template expression closing brace
      if (stopAtBraceDepth > 0) {
        if (ch === "{") {
          braceDepth++;
          tokens.push({ type: "punct", value: ch });
          i++;
          continue;
        }
        if (ch === "}") {
          braceDepth--;
          if (braceDepth === 0) {
            i++;
            return;
          }
          tokens.push({ type: "punct", value: ch });
          i++;
          continue;
        }
      }

      tokens.push({ type: "punct", value: ch });
      i++;
    }
  };

  scanBlock(0);
  return tokens;
}

/**
 * Extract static import/export-from/require specifiers and detect unresolvable
 * dynamic `import(...)` calls from a JS/TS source string.
 */
export function extractImports(source) {
  const tokens = tokenize(source);
  const specifiers = new Set();
  const dynamicImports = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const isProperty = prev && prev.type === "punct" && prev.value === ".";

    if (tok.type === "ident" && tok.value === "import" && !isProperty) {
      const next = tokens[i + 1];
      if (!next) continue;

      // import.meta
      if (next.type === "punct" && next.value === ".") continue;

      // Dynamic import(...)
      if (next.type === "punct" && next.value === "(") {
        const arg = tokens[i + 2];
        const afterArg = tokens[i + 3];
        if (
          arg &&
          arg.type === "string" &&
          afterArg &&
          afterArg.type === "punct" &&
          (afterArg.value === ")" || afterArg.value === ",")
        ) {
          specifiers.add(arg.value);
        } else {
          // Collect a short preview of the expression inside import(...)
          const preview = [];
          let depth = 1;
          let j = i + 2;
          while (j < tokens.length && depth > 0) {
            if (tokens[j].type === "punct" && tokens[j].value === "(") depth++;
            else if (tokens[j].type === "punct" && tokens[j].value === ")") {
              depth--;
              if (depth === 0) break;
            }
            if (preview.length < 8) preview.push(tokens[j].value);
            j++;
          }
          dynamicImports.push(preview.join(" ") || "<expression>");
        }
        continue;
      }

      // Side-effect import: `import "./foo.js"`
      if (next.type === "string") {
        specifiers.add(next.value);
        continue;
      }

      // Static `import ... from "spec"`
      let j = i + 1;
      let braceDepth = 0;
      while (j < tokens.length) {
        const t = tokens[j];
        if (t.type === "punct" && t.value === "{") braceDepth++;
        else if (t.type === "punct" && t.value === "}") braceDepth = Math.max(0, braceDepth - 1);
        else if (t.type === "punct" && t.value === ";" && braceDepth === 0) break;
        else if (
          braceDepth === 0 &&
          t.type === "ident" &&
          t.value === "from" &&
          tokens[j + 1]?.type === "string"
        ) {
          specifiers.add(tokens[j + 1].value);
          i = j + 1;
          break;
        }
        j++;
      }
      continue;
    }

    // Re-exports: `export ... from "spec"`
    if (tok.type === "ident" && tok.value === "export" && !isProperty) {
      let j = i + 1;
      if (tokens[j]?.type === "ident" && tokens[j].value === "type") j++;
      const head = tokens[j];
      if (!head) continue;

      // Only `export * ... from "spec"` and `export { ... } from "spec"` are re-exports
      if (head.type === "punct" && head.value === "*") {
        j++;
        if (tokens[j]?.type === "ident" && tokens[j].value === "as") j += 2;
        if (tokens[j]?.type === "ident" && tokens[j].value === "from" && tokens[j + 1]?.type === "string") {
          specifiers.add(tokens[j + 1].value);
          i = j + 1;
        }
      } else if (head.type === "punct" && head.value === "{") {
        let braceDepth = 1;
        j++;
        while (j < tokens.length && braceDepth > 0) {
          if (tokens[j].type === "punct" && tokens[j].value === "{") braceDepth++;
          else if (tokens[j].type === "punct" && tokens[j].value === "}") braceDepth--;
          j++;
        }
        if (tokens[j]?.type === "ident" && tokens[j].value === "from" && tokens[j + 1]?.type === "string") {
          specifiers.add(tokens[j + 1].value);
          i = j + 1;
        }
      }
      continue;
    }

    // CommonJS / createRequire static string: `require("./foo")`
    if (tok.type === "ident" && tok.value === "require" && !isProperty) {
      if (
        tokens[i + 1]?.type === "punct" &&
        tokens[i + 1].value === "(" &&
        tokens[i + 2]?.type === "string" &&
        tokens[i + 3]?.type === "punct" &&
        tokens[i + 3].value === ")"
      ) {
        specifiers.add(tokens[i + 2].value);
      }
    }
  }

  return { specifiers: [...specifiers], dynamicImports };
}

function resolveCandidate(basePath, existingFiles) {
  const clean = normalizePath(basePath);
  const candidates = [];

  if (clean.endsWith(".js")) {
    const stem = clean.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, clean, `${stem}.mjs`);
  } else if (clean.endsWith(".jsx")) {
    const stem = clean.slice(0, -4);
    candidates.push(`${stem}.tsx`, clean, `${stem}.ts`);
  } else if (clean.endsWith(".mjs")) {
    const stem = clean.slice(0, -4);
    candidates.push(`${stem}.mts`, clean, `${stem}.ts`);
  } else if (clean.endsWith(".cjs")) {
    const stem = clean.slice(0, -4);
    candidates.push(`${stem}.cts`, clean);
  } else {
    candidates.push(
      clean,
      `${clean}.ts`,
      `${clean}.tsx`,
      `${clean}.mts`,
      `${clean}.js`,
      `${clean}.jsx`,
      `${clean}.mjs`,
      `${clean}.cjs`,
      `${clean}/index.ts`,
      `${clean}/index.tsx`,
      `${clean}/index.mts`,
      `${clean}/index.js`,
      `${clean}/index.jsx`,
      `${clean}/index.mjs`,
    );
  }

  for (const candidate of candidates) {
    if (existingFiles.has(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve an import specifier from `fromFile` to a repo-relative file path
 * present in `existingFiles`, or `null` for external/unresolved specifiers.
 */
export function resolveSpecifier(fromFile, specifier, existingFiles) {
  if (!specifier || specifier.startsWith("node:")) return null;

  // Relative import
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const dir = path.posix.dirname(normalizePath(fromFile));
    const joined = path.posix.normalize(path.posix.join(dir, specifier));
    return resolveCandidate(joined, existingFiles);
  }

  // @strut/kit aliases
  if (specifier === "@strut/kit") {
    return resolveCandidate("kit/src/index", existingFiles);
  }
  if (specifier.startsWith("@strut/kit/")) {
    const sub = specifier.slice("@strut/kit/".length);
    return resolveCandidate(`kit/src/${sub}`, existingFiles);
  }

  // strut/views alias (used by strut/jamie)
  if (specifier === "strut/views") {
    return resolveCandidate("src/apps/views/src/index", existingFiles);
  }
  if (specifier.startsWith("strut/views/")) {
    const sub = specifier.slice("strut/views/".length);
    return resolveCandidate(`src/apps/views/src/${sub}`, existingFiles);
  }

  // `@/` path alias (kit, web, embedded apps)
  if (specifier.startsWith("@/")) {
    const sub = specifier.slice(2);
    const from = normalizePath(fromFile);
    const bases = [];
    if (from.startsWith("src/apps/jamie/src/")) {
      bases.push("src/apps/jamie/src", "src/apps/views/src", "kit/src");
    } else if (from.startsWith("src/apps/views/src/")) {
      bases.push("src/apps/views/src", "kit/src");
    } else if (from.startsWith("kit/src/")) {
      bases.push("kit/src");
    } else if (from.startsWith("web/src/")) {
      bases.push("web/src");
    } else {
      const m = /^src\/apps\/([^/]+)\/src\//.exec(from);
      if (m) bases.push(`src/apps/${m[1]}/src`, "kit/src");
    }
    for (const base of bases) {
      const hit = resolveCandidate(`${base}/${sub}`, existingFiles);
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Scan source files under `root` and build the reverse dependency graph.
 */
export function buildImportGraph(root = process.cwd()) {
  const sourceFiles = [...new Set(globSync(SOURCE_GLOBS, { cwd: root }).map(normalizePath))].sort();
  const existingFiles = new Set(sourceFiles);
  const reverseGraph = new Map();
  const unresolvableDynamicImports = new Map();

  for (const file of sourceFiles) {
    const abs = path.join(root, file);
    let content;
    try {
      content = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const { specifiers, dynamicImports } = extractImports(content);
    if (dynamicImports.length > 0) {
      unresolvableDynamicImports.set(file, dynamicImports);
    }
    for (const spec of specifiers) {
      const target = resolveSpecifier(file, spec, existingFiles);
      if (!target || target === file) continue;
      let importers = reverseGraph.get(target);
      if (!importers) {
        importers = new Set();
        reverseGraph.set(target, importers);
      }
      importers.add(file);
    }
  }

  return { sourceFiles, existingFiles, reverseGraph, unresolvableDynamicImports };
}

function discoverTests(root, globs) {
  const found = new Set();
  for (const entry of globs) {
    if (/[*?[\]{}]/.test(entry)) {
      for (const m of globSync(entry, { cwd: root })) found.add(normalizePath(m));
    } else if (existsSync(path.join(root, entry))) {
      found.add(normalizePath(entry));
    }
  }
  return [...found].sort();
}

/**
 * Select affected unit and graph tests for a list of changed files.
 */
export function selectTests(changedFiles, options = {}) {
  const root = options.root ?? process.cwd();
  const threshold = options.threshold ?? DEFAULT_THRESHOLD;
  const forceFull = Boolean(options.forceFull);

  const allUnitTests = discoverTests(root, UNIT_TEST_GLOBS);
  const allGraphTests = discoverTests(root, GRAPH_TEST_GLOBS);
  const unitTestSet = new Set(allUnitTests);
  const graphTestSet = new Set(allGraphTests);

  const fullResult = (reason) => ({
    mode: "full",
    reason,
    unitTests: allUnitTests,
    graphTests: allGraphTests,
    runAieoBuild: true,
    runJamieTypecheck: true,
  });

  if (forceFull) {
    return fullResult("full suite forced via override");
  }

  const normalized = [...new Set((changedFiles ?? []).map(normalizePath).filter(Boolean))];
  if (normalized.length === 0) {
    return {
      mode: "none",
      reason: "no changed files",
      unitTests: [],
      graphTests: [],
      runAieoBuild: false,
      runJamieTypecheck: false,
    };
  }

  // Fast check for core/shared files before building the import graph
  for (const file of normalized) {
    if (isCoreFile(file)) {
      return fullResult(`core/shared file changed: ${file}`);
    }
  }

  const { existingFiles, reverseGraph, unresolvableDynamicImports } = buildImportGraph(root);

  const queue = [];
  const visited = new Set();
  const affectedUnit = new Set();
  const affectedGraph = new Set();
  let runAieoBuild = false;
  let runJamieTypecheck = false;

  const enqueue = (file) => {
    if (!visited.has(file)) {
      visited.add(file);
      queue.push(file);
    }
  };

  for (const file of normalized) {
    if (isDocOnlyFile(file)) continue;

    if (file.startsWith("src/aieo/") || file.startsWith("aieo/")) {
      runAieoBuild = true;
    }
    if (
      file.startsWith("src/apps/jamie/") ||
      file.startsWith("src/apps/views/") ||
      file.startsWith("kit/src/")
    ) {
      runJamieTypecheck = true;
    }

    // Seeded Concepts map to their dedicated Concept-seeding suites
    if (file.startsWith("src/concepts/")) {
      for (const t of CONCEPT_UNIT_TESTS) if (unitTestSet.has(t)) affectedUnit.add(t);
      for (const t of CONCEPT_GRAPH_TESTS) if (graphTestSet.has(t)) affectedGraph.add(t);
      continue;
    }

    // aieo/ build packaging files outside src/
    if (file.startsWith("aieo/")) {
      continue;
    }

    // Known scanned source/test module
    if (existingFiles.has(file)) {
      if (!isTestFile(file)) {
        const dyn = unresolvableDynamicImports.get(file);
        if (dyn && dyn.length > 0) {
          return fullResult(`unresolvable dynamic import in ${file} (${dyn[0]})`);
        }
      }
      enqueue(file);

      // Lib steps are dynamically loaded by src/steps/registry.ts: include sibling tests in the same namespace
      const libMatch = /^src\/steps\/lib\/([^/]+)\//.exec(file);
      if (libMatch && !isTestFile(file)) {
        const nsPrefix = `src/steps/lib/${libMatch[1]}/`;
        for (const t of allUnitTests) {
          if (t.startsWith(nsPrefix)) affectedUnit.add(t);
        }
        for (const t of allGraphTests) {
          if (t.startsWith(nsPrefix)) affectedGraph.add(t);
        }
      }
      continue;
    }

    // Deleted test file: nothing to run for it
    if (isTestFile(file) && !existsSync(path.join(root, file))) {
      continue;
    }

    // Any other untraced or deleted file under code directories falls back to full for safety
    if (
      file.startsWith("src/") ||
      file.startsWith("kit/") ||
      file.startsWith("web/") ||
      file.startsWith("scripts/")
    ) {
      return fullResult(`untraced or deleted file changed: ${file}`);
    }
  }

  // Transitive BFS over the reverse import graph
  while (queue.length > 0) {
    const current = queue.shift();
    if (unitTestSet.has(current)) affectedUnit.add(current);
    if (graphTestSet.has(current)) affectedGraph.add(current);

    const importers = reverseGraph.get(current);
    if (!importers) continue;
    for (const importer of importers) {
      enqueue(importer);
    }
  }

  // Safety threshold: if too large a fraction of either suite is affected, run full
  if (
    allUnitTests.length > 0 &&
    affectedUnit.size / allUnitTests.length > threshold
  ) {
    return fullResult(
      `affected unit tests (${affectedUnit.size}/${allUnitTests.length}) exceeded safety threshold (${Math.round(threshold * 100)}%)`,
    );
  }
  if (
    allGraphTests.length > 0 &&
    affectedGraph.size / allGraphTests.length > threshold
  ) {
    return fullResult(
      `affected graph tests (${affectedGraph.size}/${allGraphTests.length}) exceeded safety threshold (${Math.round(threshold * 100)}%)`,
    );
  }

  const unitTests = [...affectedUnit].sort();
  const graphTests = [...affectedGraph].sort();

  if (unitTests.length === 0 && graphTests.length === 0 && !runAieoBuild && !runJamieTypecheck) {
    return {
      mode: "none",
      reason: "changed files do not affect any tests or builds",
      unitTests: [],
      graphTests: [],
      runAieoBuild: false,
      runJamieTypecheck: false,
    };
  }

  return {
    mode: "targeted",
    reason: `selected ${unitTests.length} unit and ${graphTests.length} graph test file(s) from ${normalized.length} changed file(s)`,
    unitTests,
    graphTests,
    runAieoBuild,
    runJamieTypecheck,
  };
}

function getGitChangedFiles(root, base, head) {
  const args = head
    ? ["diff", "--name-only", `${base}...${head}`]
    : ["diff", "--name-only", base];
  const out = execFileSync("git", args, { cwd: root, encoding: "utf8" });
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseCliArgs(argv) {
  const opts = {
    files: [],
    base: null,
    head: null,
    stdin: false,
    forceFull: false,
    threshold: DEFAULT_THRESHOLD,
    root: process.cwd(),
    pretty: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base") {
      opts.base = argv[++i];
    } else if (arg === "--head") {
      opts.head = argv[++i];
    } else if (arg === "--stdin") {
      opts.stdin = true;
    } else if (arg === "--force-full") {
      opts.forceFull = true;
    } else if (arg === "--pretty") {
      opts.pretty = true;
    } else if (arg === "--root") {
      opts.root = path.resolve(argv[++i]);
    } else if (arg === "--threshold") {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val <= 0 || val > 1) {
        throw new Error(`--threshold must be a number in (0, 1], got ${val}`);
      }
      opts.threshold = val;
    } else if (arg === "--") {
      opts.files.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.files.push(arg);
    }
  }

  return opts;
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  const envForce = /^(1|true|yes)$/i.test(process.env.STRUT_FORCE_FULL_TESTS ?? "");
  const forceFull = opts.forceFull || envForce;

  let changedFiles = [...opts.files];

  if (opts.base) {
    changedFiles.push(...getGitChangedFiles(opts.root, opts.base, opts.head));
  }

  if (opts.stdin || (changedFiles.length === 0 && !opts.base && !process.stdin.isTTY)) {
    const raw = readFileSync(0, "utf8");
    changedFiles.push(
      ...raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
  }

  const result = selectTests(changedFiles, {
    root: opts.root,
    threshold: opts.threshold,
    forceFull,
  });

  process.stdout.write(JSON.stringify(result, null, opts.pretty ? 2 : 0) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
