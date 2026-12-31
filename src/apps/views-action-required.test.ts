import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
  EPISTEMIC_SCHEDULE_ACTION_REQUIRED,
  MIXED_ACTION_REQUIRED,
} from "./views/src/fixtures/action-required.js";

let tempDir = "";
let renderCard: (props: Record<string, unknown>) => string;

describe("strut/views — ActionRequiredCard rendering", () => {
  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "action-required-render-"));
    const outFile = join(tempDir, "render.cjs");
    const root = resolve(process.cwd());
    const kitNodeModules = join(root, "kit/node_modules");
    await build({
      stdin: {
        contents: `
          import React from "react";
          import { renderToStaticMarkup } from "react-dom/server";
          import { ActionRequiredCard } from "./src/apps/views/src/components/ActionRequiredCard.tsx";
          export function renderCard(props) {
            return renderToStaticMarkup(React.createElement(ActionRequiredCard, props));
          }
        `,
        resolveDir: root,
        loader: "tsx",
      },
      bundle: true,
      format: "cjs",
      platform: "node",
      outfile: outFile,
      jsx: "automatic",
      nodePaths: [kitNodeModules],
      alias: {
        "@strut/kit": join(root, "kit/src/index.ts"),
        "@/lib/utils": join(root, "kit/src/lib/utils.ts"),
      },
    });
    const mod = await import(pathToFileURL(outFile).href);
    renderCard = mod.renderCard;
  });

  after(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it("renders the epistemic-continuous-checks schedule card compactly with details hidden by default", () => {
    const html = renderCard({
      data: EPISTEMIC_SCHEDULE_ACTION_REQUIRED,
      onComplete: () => {},
    });
    assert.match(html, /data-testid="action-required-card"/);
    assert.match(html, /Enable recurring epistemic checks/);
    assert.match(html, /Enable the recurring schedule for epistemic-continuous-checks in Automations/);
    assert.match(html, /Open Automations/);
    assert.match(html, /target="_blank"/);
    assert.match(html, /I completed this step/);
    assert.match(html, /Details/);
    assert.match(html, /Epistemic Continuous Checks/);
    // Details drawer is collapsed by default (minimal by default, never raw JSON).
    assert.doesNotMatch(html, /data-testid="action-required-details-enable-epistemic-continuous-checks"/);
    assert.doesNotMatch(html, /Every day at 08:00 UTC/);
    // Calm amber accent, no red/rose text for non-errors.
    assert.doesNotMatch(html, /text-red-|text-rose-/);
  });

  it("renders mixed pending and done actions without strikethrough on completed items", () => {
    const html = renderCard({
      data: MIXED_ACTION_REQUIRED,
      onComplete: () => {},
    });
    assert.match(html, /1 of 2 pending/);
    assert.match(html, /data-testid="action-required-item-merge-pr-1540"[^>]*data-status="done"/);
    assert.match(html, /data-testid="action-required-item-enable-epistemic-continuous-checks"[^>]*data-status="pending"/);
    assert.doesNotMatch(html, /line-through/);
    // Completed item does not show "I completed this step" button; pending item does.
    assert.doesNotMatch(html, /data-testid="action-required-complete-merge-pr-1540"/);
    assert.match(html, /data-testid="action-required-complete-enable-epistemic-continuous-checks"/);
  });

  it("clears pending badge to Done when all items are in completedIds", () => {
    const html = renderCard({
      data: EPISTEMIC_SCHEDULE_ACTION_REQUIRED,
      completedIds: ["enable-epistemic-continuous-checks"],
      defaultOpen: true,
    });
    assert.match(html, /data-pending="0"/);
    assert.match(html, />Done</);
    assert.match(html, /data-status="done"/);
    assert.doesNotMatch(html, /line-through/);
  });

  it("avoids repeating identical card title and single action title", () => {
    const html = renderCard({
      data: {
        title: "Approve the production deploy",
        actions: [{ id: "a1", title: "Approve the production deploy", status: "pending" }],
      },
    });
    const matches = html.match(/Approve the production deploy/g) ?? [];
    assert.equal(matches.length, 1);
  });

  it("renders a graceful fallback when payload is invalid", () => {
    const html = renderCard({ data: "not valid json" });
    assert.match(html, /data-testid="action-required-invalid"/);
  });
});
