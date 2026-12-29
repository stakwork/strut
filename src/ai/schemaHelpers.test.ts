import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { zodToFields } from "./schemaHelpers.js";

describe("zodToFields", () => {
  it("unwraps z.preprocess() around optional, default, nullable, enum, and primitive fields", () => {
    const emptyToUndef = (v: unknown) => (v === "" ? undefined : v);
    const schema = z.object({
      protocol: z.preprocess(emptyToUndef, z.enum(["L402", "x402", "MPP"]).optional().describe("payment rail")),
      limit: z.preprocess(emptyToUndef, z.number().int().min(1).max(50).default(10).describe("max results")),
      flag: z.preprocess(emptyToUndef, z.boolean().nullable()),
      query: z.preprocess(emptyToUndef, z.string().optional()).describe("search text"),
    });

    const by = Object.fromEntries(zodToFields(schema).map((f) => [f.name, f]));

    assert.deepEqual(by.protocol, {
      name: "protocol",
      kind: "enum",
      enumValues: ["L402", "x402", "MPP"],
      required: false,
      default: undefined,
      description: "payment rail",
    });
    assert.deepEqual(by.limit, {
      name: "limit",
      kind: "number",
      required: false,
      default: 10,
      description: "max results",
    });
    assert.deepEqual(by.flag, {
      name: "flag",
      kind: "boolean",
      required: false,
      default: undefined,
    });
    assert.deepEqual(by.query, {
      name: "query",
      kind: "string",
      required: false,
      default: undefined,
      description: "search text",
    });
  });

  it("unwraps .transform() and .pipe() using the input side of the pipe", () => {
    const schema = z.object({
      trimmed: z.string().transform((s) => s.trim()),
      optBefore: z.string().optional().transform((s) => s ?? ""),
      optAfter: z.string().transform((s) => Number(s)).optional(),
      withDefault: z.number().default(5).transform((n) => n * 2),
      piped: z.string().pipe(z.enum(["a", "b"])),
      nested: z.array(z.string()).transform((xs) => xs.length),
    });

    const by = Object.fromEntries(zodToFields(schema).map((f) => [f.name, f]));

    assert.equal(by.trimmed.kind, "string");
    assert.equal(by.trimmed.required, true);

    assert.equal(by.optBefore.kind, "string");
    assert.equal(by.optBefore.required, false);

    assert.equal(by.optAfter.kind, "string");
    assert.equal(by.optAfter.required, false);

    assert.equal(by.withDefault.kind, "number");
    assert.equal(by.withDefault.required, false);
    assert.equal(by.withDefault.default, 5);

    assert.equal(by.piped.kind, "string");
    assert.equal(by.piped.required, true);

    assert.equal(by.nested.kind, "json");
    assert.equal(by.nested.required, true);
  });

  it("preserves .describe() and .meta() hints across pipe and wrapper layers (outer wins)", () => {
    const schema = z.object({
      model: z
        .preprocess((v) => v, z.string().meta({ suggest: "llm-models" }).describe("inner").optional())
        .describe("outer"),
      node: z
        .string()
        .meta({ lookup: { typeField: "node_type" } })
        .optional()
        .transform((s) => s?.trim()),
    });

    const by = Object.fromEntries(zodToFields(schema).map((f) => [f.name, f]));

    assert.equal(by.model.kind, "string");
    assert.equal(by.model.required, false);
    assert.equal(by.model.description, "outer");
    assert.equal(by.model.suggest, "llm-models");

    assert.equal(by.node.kind, "string");
    assert.equal(by.node.required, false);
    assert.deepEqual(by.node.lookup, { typeField: "node_type" });
  });

  it("extracts object shapes wrapped in z.preprocess() as well as .transform()", () => {
    const preprocessed = z.preprocess((v) => v ?? {}, z.object({ a: z.string() }));
    const transformed = z.object({ b: z.number().optional() }).transform((o) => o);

    assert.deepEqual(zodToFields(preprocessed), [
      { name: "a", kind: "string", required: true, default: undefined },
    ]);
    assert.deepEqual(zodToFields(transformed), [
      { name: "b", kind: "number", required: false, default: undefined },
    ]);
  });
});
