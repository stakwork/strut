import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  extractImports,
  isCoreFile,
  isDocOnlyFile,
  resolveSpecifier,
  selectTests,
} from "./select-tests.mjs";
import { parseShard, parseTestFiles } from "./test-shards.mjs";

function makeTempRepo(files) {
  const dir = mkdtempSync(path.join(tmpdir(), "strut-select-tests-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

describe("extractImports", () => {
  it("extracts static imports, re-exports, and static dynamic imports", () => {
    const src = `
      import a from "./a.js";
      import {
        b,
        type C,
      } from "../b.js";
      import type { D } from "./d.ts";
      import "./side-effect.js";
      export * from "./reexport-all.js";
      export * as ns from "./reexport-ns.js";
      export { x, y } from "./reexport-named.js";
      export type { Z } from "./reexport-type.js";
      const lazy = await import("./lazy.js");
      const lazyTpl = await import(\`./lazy-tpl.js\`);
      const cjs = require("./cjs.cjs");
      export function notAReExport() { return 1; }
    `;
    const { specifiers, dynamicImports } = extractImports(src);
    assert.deepEqual(specifiers.sort(), [
      "../b.js",
      "./a.js",
      "./cjs.cjs",
      "./d.ts",
      "./lazy-tpl.js",
      "./lazy.js",
      "./reexport-all.js",
      "./reexport-named.js",
      "./reexport-ns.js",
      "./reexport-type.js",
      "./side-effect.js",
    ]);
    assert.deepEqual(dynamicImports, []);
  });

  it("flags unresolvable dynamic imports and ignores comments, strings, and import.meta", () => {
    const src = `
      // import(commentedOut)
      /* export * from "./in-comment.js"; import(alsoCommented); */
      const str = "import(inString) from './fake.js'";
      const re = /'import(inRegex)'/;
      const meta = import.meta.url;
      obj.import(notDynamicImport);
      const a = await import(modPath);
      const b = await import(\`./plugins/\${name}.js\`);
    `;
    const { specifiers, dynamicImports } = extractImports(src);
    assert.deepEqual(specifiers, []);
    assert.equal(dynamicImports.length, 2);
    assert.ok(dynamicImports[0].includes("modPath"));
  });
});

describe("resolveSpecifier", () => {
  const existing = new Set([
    "src/a.ts",
    "src/b/index.ts",
    "kit/src/index.ts",
    "kit/src/folds/index.ts",
    "src/apps/views/src/index.ts",
    "src/apps/jamie/src/lib/time.ts",
    "web/src/api.ts",
  ]);

  it("resolves relative .js -> .ts, directory index, and repo aliases", () => {
    assert.equal(resolveSpecifier("src/c.ts", "./a.js", existing), "src/a.ts");
    assert.equal(resolveSpecifier("src/c.ts", "./b", existing), "src/b/index.ts");
    assert.equal(resolveSpecifier("src/c.ts", "@strut/kit", existing), "kit/src/index.ts");
    assert.equal(resolveSpecifier("src/c.ts", "@strut/kit/folds", existing), "kit/src/folds/index.ts");
    assert.equal(resolveSpecifier("src/apps/jamie/src/App.tsx", "strut/views", existing), "src/apps/views/src/index.ts");
    assert.equal(resolveSpecifier("src/apps/jamie/src/App.tsx", "@/lib/time", existing), "src/apps/jamie/src/lib/time.ts");
    assert.equal(resolveSpecifier("web/src/app.tsx", "@/api", existing), "web/src/api.ts");
    assert.equal(resolveSpecifier("src/c.ts", "node:fs", existing), null);
    assert.equal(resolveSpecifier("src/c.ts", "zod", existing), null);
  });
});

describe("core and doc-only classification", () => {
  it("classifies core/shared infrastructure files accurately without catching test files", () => {
    for (const f of [
      "package.json",
      "yarn.lock",
      "kit/yarn.lock",
      "tsconfig.json",
      "kit/tsconfig.jamie.json",
      ".github/workflows/tests.yml",
      "scripts/test.mjs",
      "scripts/test-graph.mjs",
      "scripts/test-shards.mjs",
      "src/engine/runner.ts",
      "src/graph/backend.ts",
      "src/server.ts",
    ]) {
      assert.equal(isCoreFile(f), true, `expected core: ${f}`);
    }

    for (const f of [
      "scripts/test-shards.test.mjs",
      "src/graph/backend.test.ts",
      "src/server.test.ts",
      "src/feature.ts",
      "web/src/test-banner.ts",
    ]) {
      assert.equal(isCoreFile(f), false, `expected non-core: ${f}`);
    }
  });

  it("classifies doc-only files", () => {
    assert.equal(isDocOnlyFile("README.md"), true);
    assert.equal(isDocOnlyFile("docs/running.md"), true);
    assert.equal(isDocOnlyFile("plans/foo.md"), true);
    assert.equal(isDocOnlyFile("src/concepts/Errors.md"), false);
    assert.equal(isDocOnlyFile("src/foo.ts"), false);
  });
});

describe("selectTests on fixture repo", () => {
  it("walks reverse dependencies transitively to unit and graph tests", () => {
    const dir = makeTempRepo({
      "src/leaf.ts": "export const x = 1;\n",
      "src/mid.ts": 'import { x } from "./leaf.js";\nexport const y = x + 1;\n',
      "src/mid.test.ts": 'import { y } from "./mid.js";\n',
      "src/unrelated.ts": "export const z = 2;\n",
      "src/unrelated.test.ts": 'import { z } from "./unrelated.js";\n',
      "src/other1.test.ts": "export {};\n",
      "src/other2.test.ts": "export {};\n",
      "src/other3.test.ts": "export {};\n",
      "src/graph/uses-leaf.test.ts": 'import { y } from "../mid.js";\n',
      "src/graph/unrelated.test.ts": "export {};\n",
      "src/graph/other1.test.ts": "export {};\n",
      "src/graph/other2.test.ts": "export {};\n",
    });
    try {
      const res = selectTests(["src/leaf.ts"], { root: dir });
      assert.equal(res.mode, "targeted");
      assert.deepEqual(res.unitTests, ["src/graph/uses-leaf.test.ts", "src/mid.test.ts"]);
      assert.deepEqual(res.graphTests, ["src/graph/uses-leaf.test.ts"]);
      assert.equal(res.runAieoBuild, false);
      assert.equal(res.runJamieTypecheck, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to full on core files, dynamic imports, safety threshold, and forceFull", () => {
    const dir = makeTempRepo({
      "src/a.ts": "export const a = 1;\n",
      "src/dyn.ts": "export const load = (p: string) => import(p);\n",
      "src/t1.test.ts": 'import { a } from "./a.js";\n',
      "src/t2.test.ts": 'import { a } from "./a.js";\n',
      "src/t3.test.ts": "export {};\n",
    });
    try {
      const coreRes = selectTests(["package.json"], { root: dir });
      assert.equal(coreRes.mode, "full");
      assert.match(coreRes.reason, /core\/shared/);
      assert.equal(coreRes.unitTests.length, 3);

      const dynRes = selectTests(["src/dyn.ts"], { root: dir });
      assert.equal(dynRes.mode, "full");
      assert.match(dynRes.reason, /unresolvable dynamic import/);

      // 2/3 > 0.5 threshold -> full
      const threshRes = selectTests(["src/a.ts"], { root: dir, threshold: 0.5 });
      assert.equal(threshRes.mode, "full");
      assert.match(threshRes.reason, /safety threshold/);

      // Higher threshold -> targeted
      const targetedRes = selectTests(["src/a.ts"], { root: dir, threshold: 0.9 });
      assert.equal(targetedRes.mode, "targeted");
      assert.deepEqual(targetedRes.unitTests, ["src/t1.test.ts", "src/t2.test.ts"]);

      // forceFull override
      const forcedRes = selectTests(["README.md"], { root: dir, forceFull: true });
      assert.equal(forcedRes.mode, "full");
      assert.match(forcedRes.reason, /forced/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns mode none for doc-only or empty changes, and sets build/typecheck flags", () => {
    const dir = makeTempRepo({
      "src/aieo/util.ts": "export const u = 1;\n",
      "src/aieo/util.test.ts": 'import { u } from "./util.js";\n',
      "src/apps/jamie/src/util.ts": "export const j = 1;\n",
      "src/other1.test.ts": "export {};\n",
      "src/other2.test.ts": "export {};\n",
      "src/other3.test.ts": "export {};\n",
    });
    try {
      assert.equal(selectTests([], { root: dir }).mode, "none");
      assert.equal(selectTests(["docs/engine.md", "README.md"], { root: dir }).mode, "none");

      const aieoRes = selectTests(["src/aieo/util.ts"], { root: dir });
      assert.equal(aieoRes.mode, "targeted");
      assert.equal(aieoRes.runAieoBuild, true);
      assert.equal(aieoRes.runJamieTypecheck, false);
      assert.deepEqual(aieoRes.unitTests, ["src/aieo/util.test.ts"]);

      const jamieRes = selectTests(["src/apps/jamie/src/util.ts"], { root: dir });
      assert.equal(jamieRes.mode, "targeted");
      assert.equal(jamieRes.runJamieTypecheck, true);
      assert.equal(jamieRes.runAieoBuild, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps src/concepts/* to seeded concept tests and falls back on deleted non-test source files", () => {
    const dir = makeTempRepo({
      "src/concepts/Foo.md": "# Foo\n",
      "src/concept-seed.test.ts": "export {};\n",
      "src/other1.test.ts": "export {};\n",
      "src/other2.test.ts": "export {};\n",
      "src/other3.test.ts": "export {};\n",
      "src/graph/g1.test.ts": "export {};\n",
      "src/graph/g2.test.ts": "export {};\n",
    });
    try {
      const conceptRes = selectTests(["src/concepts/Foo.md"], { root: dir });
      assert.equal(conceptRes.mode, "targeted");
      assert.deepEqual(conceptRes.unitTests, ["src/concept-seed.test.ts"]);
      assert.deepEqual(conceptRes.graphTests, ["src/concept-seed.test.ts"]);

      const deletedSrc = selectTests(["src/removed-helper.ts"], { root: dir });
      assert.equal(deletedSrc.mode, "full");

      const deletedTest = selectTests(["src/removed.test.ts"], { root: dir });
      assert.equal(deletedTest.mode, "none");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI, stdin, git diff, and STRUT_TEST_FILES support", () => {
  it("supports CLI args, stdin, --base git diff, and STRUT_FORCE_FULL_TESTS", () => {
    const dir = makeTempRepo({
      "src/x.ts": "export const x = 1;\n",
      "src/x.test.ts": 'import { x } from "./x.js";\n',
      "src/y1.test.ts": "export {};\n",
      "src/y2.test.ts": "export {};\n",
    });
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      execFileSync("git", ["add", "-A"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
      writeFileSync(path.join(dir, "src/x.ts"), "export const x = 2;\n", "utf8");

      const script = path.resolve("scripts/select-tests.mjs");
      const diffOut = JSON.parse(
        execFileSync(process.execPath, [script, "--root", dir, "--base", "HEAD"], { encoding: "utf8" }),
      );
      assert.equal(diffOut.mode, "targeted");
      assert.deepEqual(diffOut.unitTests, ["src/x.test.ts"]);

      const stdinOut = JSON.parse(
        execFileSync(process.execPath, [script, "--root", dir, "--stdin"], {
          input: "src/x.ts\n",
          encoding: "utf8",
        }),
      );
      assert.equal(stdinOut.mode, "targeted");
      assert.deepEqual(stdinOut.unitTests, ["src/x.test.ts"]);

      const envForced = JSON.parse(
        execFileSync(process.execPath, [script, "--root", dir, "README.md"], {
          env: { ...process.env, STRUT_FORCE_FULL_TESTS: "1" },
          encoding: "utf8",
        }),
      );
      assert.equal(envForced.mode, "full");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses STRUT_TEST_FILES and STRUT_TEST_SHARD cleanly", () => {
    assert.equal(parseTestFiles(undefined), null);
    assert.deepEqual(parseTestFiles(""), []);
    assert.deepEqual(parseTestFiles('["a.test.ts","b.test.ts","a.test.ts"]'), ["a.test.ts", "b.test.ts"]);
    assert.deepEqual(parseTestFiles("a.test.ts\nb.test.ts, c.test.ts"), ["a.test.ts", "b.test.ts", "c.test.ts"]);

    assert.deepEqual(parseShard("2/6"), { index: 2, total: 6 });
    assert.equal(parseShard("7/6"), null);
    assert.equal(parseShard("0/6"), null);
    assert.equal(parseShard("bad"), null);
  });

  it("scripts/test.mjs and scripts/test-graph.mjs honor STRUT_TEST_FILES and empty shards", () => {
    const { NODE_TEST_CONTEXT: _, ...cleanEnv } = process.env;

    // Explicit single file via STRUT_TEST_FILES
    const out1 = execFileSync("./node_modules/.bin/tsx", ["scripts/test.mjs"], {
      env: { ...cleanEnv, STRUT_TEST_FILES: '["scripts/test-shards.test.mjs"]', STRUT_TEST_SHARD: "1/2" },
      encoding: "utf8",
    });
    assert.match(out1, /pass 4/);

    // Shard 2/2 with only 1 file skips cleanly with exit 0
    const out2 = execFileSync("./node_modules/.bin/tsx", ["scripts/test.mjs"], {
      env: { ...cleanEnv, STRUT_TEST_FILES: "scripts/test-shards.test.mjs", STRUT_TEST_SHARD: "2/2" },
      encoding: "utf8",
    });
    assert.match(out2, /no test files selected for shard 2\/2; skipping/);

    // test-graph.mjs skips cleanly when STRUT_TEST_FILES is empty or shard is empty
    const out3 = execFileSync(process.execPath, ["scripts/test-graph.mjs"], {
      env: { ...cleanEnv, STRUT_TEST_FILES: "" },
      encoding: "utf8",
    });
    assert.match(out3, /no test files selected; skipping/);

    const out4 = execFileSync(process.execPath, ["scripts/test-graph.mjs"], {
      env: { ...cleanEnv, STRUT_TEST_FILES: "src/graph/count.test.ts", STRUT_TEST_SHARD: "2/2" },
      encoding: "utf8",
    });
    assert.match(out4, /no test files selected for shard 2\/2; skipping/);
  });
});
