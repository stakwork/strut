import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { answerOf, contentToSubmit, fieldsOf, formProblem, initialContent, missingRequired, type FormSchema } from "./answer-form.js";

/** A task type's answer, as an admin saved it (src/tasks/answer-schema.ts's subset). */
const MATCH: FormSchema = {
  type: "object",
  properties: {
    same: { type: "boolean", title: "Same pet?" },
    rating: { type: "integer", enum: [1, 2, 3] },
    score: { type: "number", minimum: 0 },
    count: { type: "integer" },
    marks: { type: "array", items: { type: "string", enum: ["coat", "ears"] } },
    note: { type: "string", default: "" },
  },
  required: ["same", "rating"],
};

describe("answer-form: a flat form over a JSON Schema", () => {
  it("formProblem: plain fields draw; a nested object or a list of numbers does not", () => {
    assert.equal(formProblem(MATCH), null);
    assert.equal(formProblem({ type: "object", properties: { box: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4 } } }), "box is a list of values a form cannot pick from (no enum)");
    assert.equal(formProblem({ type: "object", properties: { where: { type: "object", properties: {} } } }), "where is a nested object");
    assert.equal(formProblem({ type: "array", items: { type: "number" } }), "the answer is not an object of fields");
    assert.equal(formProblem({ type: "object", properties: {} }), "the answer has no fields");
    assert.equal(formProblem(null), "the answer is not an object of fields");
  });

  it("fieldsOf: an answer's selects take only their values; a question's take the person's own words too", () => {
    const f = Object.fromEntries(fieldsOf(MATCH, { other: false }).map((x) => [x.name, x]));
    assert.deepEqual(f.same, { name: "same", kind: "boolean", required: true, label: "Same pet?" });
    assert.deepEqual(f.rating, { name: "rating", kind: "enum", required: true, enumValues: ["1", "2", "3"] });
    assert.deepEqual(f.marks, { name: "marks", kind: "multi", required: false, enumValues: ["coat", "ears"] });
    assert.equal(f.count!.kind, "number");
    assert.equal(fieldsOf(MATCH)[1]!.other, true, "a question's select by default");
  });

  it("answerOf: numbers read, picks mapped back to the schema's values, empties left out, the required named", () => {
    assert.deepEqual(answerOf(MATCH, { same: true }), { problem: "rating is required", issue: { kind: "required", fields: ["rating"] } });
    assert.deepEqual(answerOf(MATCH, {}), { problem: "same, rating are required", issue: { kind: "required", fields: ["Same pet?", "rating"] } });
    assert.deepEqual(answerOf(MATCH, { same: false, rating: "2", score: "1.5", count: "3", marks: ["ears"], note: "" }), {
      answer: { same: false, rating: 2, score: 1.5, count: 3, marks: ["ears"] },
    });
    assert.deepEqual(answerOf(MATCH, { same: true, rating: "1", count: "2.5" }), { problem: "count is a whole number", issue: { kind: "integer", field: "count" } });
    assert.deepEqual(answerOf(MATCH, { same: true, rating: "1", score: "lots" }), { problem: "score is a number", issue: { kind: "number", field: "score" } });
  });

  it("initialContent, missingRequired and contentToSubmit: the defaults, what is left to fill, what is sent", () => {
    assert.deepEqual(initialContent(MATCH), { note: "" });
    assert.deepEqual(missingRequired(MATCH, { same: false }), ["rating"], "false is an answer");
    assert.deepEqual(contentToSubmit(MATCH, { same: true, note: "", marks: [], other: 1 }), { same: true });
  });

  it("localizes formProblem across all 5 languages while keeping English default", () => {
    const nested = { type: "object", properties: { where: { type: "object", properties: {} } } };
    assert.equal(formProblem(nested), "where is a nested object");
    assert.equal(formProblem(nested, "es-MX"), "where es un objeto anidado");
    assert.equal(formProblem(nested, "de-DE"), "where ist ein verschachteltes Objekt");
    assert.equal(formProblem(nested, "zh-CN"), "where 是嵌套对象");
    assert.equal(formProblem(nested, "zh-TW"), "where 是巢狀物件");
    assert.equal(formProblem(null, "de"), "die Antwort ist kein Objekt mit Feldern");
    assert.equal(formProblem({ type: "object", properties: {} }, "zh-Hans"), "回答没有任何字段");
  });

  it("fieldsOf and answerOf resolve localized title, description, and enumLabels via localText", () => {
    const localized: FormSchema = {
      type: "object",
      properties: {
        bird: {
          type: "boolean",
          title: { en: "Is this a bird?", de: "Ist das ein Vogel?", "zh-Hans": "这是鸟吗？" },
          description: { en: "Look closely.", de: "Schau genau hin." },
        },
        kind: {
          type: "string",
          enum: ["cat", "dog"],
          enumLabels: {
            cat: { en: "Cat", de: "Katze" },
            dog: "Dog",
          },
        },
        tags: {
          type: "array",
          items: {
            type: "string",
            enum: ["a", "b"],
            enumLabels: { a: { en: "Alpha", de: "Alfa" } },
          },
        },
      },
      required: ["bird"],
    };
    const deFields = Object.fromEntries(fieldsOf(localized, { other: false, locale: "de-AT" }).map((x) => [x.name, x]));
    assert.equal(deFields.bird!.label, "Ist das ein Vogel?");
    assert.equal(deFields.bird!.description, "Schau genau hin.");
    assert.deepEqual(deFields.kind!.enumLabels, { cat: "Katze", dog: "Dog" });
    assert.deepEqual(deFields.tags!.enumLabels, { a: "Alfa" });

    const zhFields = Object.fromEntries(fieldsOf(localized, { other: false, locale: "zh-CN" }).map((x) => [x.name, x]));
    assert.equal(zhFields.bird!.label, "这是鸟吗？");
    assert.equal(zhFields.bird!.description, "Look closely.", "falls back to English");

    assert.deepEqual(answerOf(localized, {}, "de"), {
      problem: "bird is required",
      issue: { kind: "required", fields: ["Ist das ein Vogel?"] },
    });
  });
});
