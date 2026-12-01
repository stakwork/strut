import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { StepContext } from "../../../core.js";
import { handedOn } from "./_shared.js";

/** A ctx with the conversation's files and an artifacts store that serves
 *  each file's path as its bytes. */
function ctxWith(attachments: Array<{ name: string; path: string }>): StepContext {
  return {
    runId: "r1",
    attachments: attachments.map((a) => ({ ...a, mediaType: "image/png", size: 1 })),
    services: {
      artifacts: {
        dir: async () => "/runs/r1",
        read: async (_run: string, path: string) => Buffer.from(path),
      },
    },
  } as unknown as StepContext;
}

describe("handedOn", () => {
  // macOS names a screenshot with a narrow no-break space before "AM"; the
  // model writes the name back with a plain one (peel, 2026-12-01).
  const shot = "Screenshot 2026-12-01 at 10.59.07 AM.png";
  const ctx = ctxWith([{ name: shot, path: "attachments/Screenshot 2026-12-01 at 10.59.07_AM.png" }]);

  it("finds a file whose name the model retyped with plain spaces", async () => {
    const got = await handedOn(ctx, ["Screenshot 2026-12-01 at 10.59.07 AM.png"]);
    assert.deepEqual(got?.map((a) => [a.name, a.bytes.toString()]), [[shot, "attachments/Screenshot 2026-12-01 at 10.59.07_AM.png"]]);
  });

  it("still finds the exact name and the saved file's name", async () => {
    assert.equal((await handedOn(ctx, [shot]))?.[0]?.name, shot);
    assert.equal((await handedOn(ctx, ["Screenshot 2026-12-01 at 10.59.07_AM.png"]))?.[0]?.name, shot);
  });

  it("refuses a name no message had, listing the ones it has", async () => {
    await assert.rejects(handedOn(ctx, ["Screenshot 2026-12-01 at 10.59.08 AM.png"]), /no file named "Screenshot 2026-12-01 at 10\.59\.08 AM\.png"/);
  });
});
