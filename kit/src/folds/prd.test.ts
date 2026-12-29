import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { nextPrdOptionId, parsePrd, prdAnswers, prdHasTriage, prdSettled, prdStanding, type Prd } from "./prd.js";

/** The bakery's card (plans/requirements-card.md, the mock's). */
const CAKES = {
  v: 1,
  title: "Custom cake orders",
  why: "You take cake orders by phone and messages, and details get lost. Customers should order on your website, and you should hear about each order straight away.",
  requirements: [
    { id: "r1", text: "Customers order a cake on your website: size, flavour, the words on top, pickup day", status: "accepted", by: "person" },
    { id: "r2", text: "You get a text within a minute of each order", status: "accepted", by: "person" },
    { id: "r3", text: "Customers can't pick a day you can't make", status: "proposed", by: "agent" },
    { id: "r4", text: "Customers get an email confirming their order", status: "proposed", by: "agent" },
    { id: "r5", text: "You see every upcoming order in one place", status: "proposed", by: "agent", story: "Seeing the week" },
  ],
  decisions: [
    {
      id: "d1", question: "Do customers pay when they order?", reversible: true,
      options: [
        { id: "a", text: "They pay at pickup", short: "Pay at pickup", pros: ["Ready soonest"], cons: ["Some won't show up"], meets: ["r3"] },
        { id: "b", text: "A deposit when ordering", short: "A deposit", pros: ["Fewer no-shows"], cons: ["A payment account, small fees"] },
        { id: "c", text: "Full price up front", short: "Paid up front", pros: ["No chasing payment"], cons: ["Fees on every cake"] },
      ],
      suggested: "a", chosen: null,
    },
    {
      id: "d2", question: "Where do you see your orders?", reversible: false,
      options: [
        { id: "a", text: "Only in the texts", pros: ["Nothing new to learn"], cons: ["Hard to see the week"] },
        { id: "b", text: "Texts and a list page", short: "A list page", pros: ["The week at a glance"], cons: ["One more link"] },
      ],
      suggested: "b", chosen: null,
    },
  ],
  questions: [{ id: "q1", text: "How many days' notice do you need?", type: "number", default: "3", unit: "days", answer: null }],
  out: ["Delivery", "Changing an order once placed"],
};

const parsed = (v: unknown): Prd => {
  const r = parsePrd(v);
  assert.ok(r.ok, r.ok ? "" : r.problems.join("; "));
  return r.prd;
};
const problems = (v: unknown): string[] => {
  const r = parsePrd(v);
  assert.ok(!r.ok, "expected problems");
  return r.problems;
};
const with_ = (patch: (c: typeof CAKES & Record<string, unknown>) => void) => {
  const c = structuredClone(CAKES) as typeof CAKES & Record<string, unknown>;
  patch(c);
  return c;
};

describe("parsePrd", () => {
  it("reads the contract's card as it is written, from its text or its value", () => {
    assert.deepEqual(parsed(JSON.stringify(CAKES)), CAKES);
    assert.deepEqual(parsed(CAKES), CAKES);
  });

  it("takes what may be left out: v, why, decisions, questions, out, pros and cons, reversible, a question's type; a number for a value", () => {
    const prd = parsed({ title: "T", requirements: [], questions: [{ id: "q1", text: "Name?", default: "Ada" }, { id: "q2", text: "How many?", type: "number", default: 4 }] });
    assert.deepEqual([prd.v, prd.why, prd.decisions, prd.out], [1, "", [], []]);
    assert.deepEqual(prd.questions.map((q) => [q.type, q.default]), [["text", "Ada"], ["number", "4"]]);
    const d = parsed(with_((c) => {
      const o = c.decisions[0]! as Record<string, unknown>;
      delete o["reversible"];
      delete (c.decisions[0]!.options[1] as Record<string, unknown>)["pros"];
    })).decisions[0]!;
    assert.deepEqual([d.reversible, d.options[1]!.pros], [true, []]);
    assert.equal(parsed({ why: "W" }).title, "Requirements");
  });

  it("keeps a canvas card's refs, and its link when it has one; a canvas naming no initiative is left off", () => {
    const prd = parsed({ ...CAKES, canvas: { initiative: "ref-i", refs: { r1: "ref-r1", "d1.a": "ref-o", bad: 3 } } });
    assert.deepEqual(prd.canvas, { initiative: "ref-i", refs: { r1: "ref-r1", "d1.a": "ref-o", bad: "3" } });
    const link = "?app=stadeum%2Fcanvas%2Fcanvas&input=focus%3Dref-i";
    assert.deepEqual(parsed({ ...CAKES, canvas: { initiative: "ref-i", refs: {}, link } }).canvas, { initiative: "ref-i", refs: {}, link });
    for (const canvas of [{ refs: {} }, "ref", { initiative: "ref-i", link: {} }]) {
      const read = parsed({ ...CAKES, canvas });
      assert.equal(read.canvas?.link, undefined);
      assert.equal(read.requirements.length, 5, "the card still reads");
    }
  });

  // Each of these was once a card Jamie would not draw at all.
  it("counts nothing: five options, three pros and six open decisions are the card (2026-12-17, a job's choice of names)", () => {
    const names = ["Pedigree", "Lineage", "Writ", "Deputy", "Keep the name"].map((text, i) => ({ id: "abcde"[i]!, text, pros: ["1", "2", "3"], cons: ["1", "2", "3"] }));
    const d = parsed({ ...CAKES, decisions: [{ id: "d1", question: "What should it be called?", options: names, suggested: "a", chosen: null }] }).decisions[0]!;
    assert.deepEqual([d.options.map((o) => o.id), d.options[0]!.pros, d.options[4]!.cons, d.suggested], [["a", "b", "c", "d", "e"], ["1", "2", "3"], ["1", "2", "3"], "a"]);
    assert.equal(parsed({ ...CAKES, decisions: [1, 2, 3, 4, 5, 6].map((i) => ({ ...CAKES.decisions[0]!, id: `d${i}` })) }).decisions.length, 6);
  });

  it("reads what jobs wrote with no example to go by: no v or ids, words alone, suggestion, values, leftOut (2026-12-17, 16 plan jobs of 16)", () => {
    const prd = parsed({
      title: "Borrowing board games",
      requirements: ["Members see which games are free", { text: "Members reserve a game", status: "Accepted" }, { requirement: "Staff see what is out", status: "maybe" }, { status: "proposed" }, 7],
      decisions: [{ question: "Who can reserve a game?", options: ["Any member", { label: "Members with nothing overdue", pros: "Fewer late returns", cons: [{ text: "One more rule" }, "", 3] }], suggestion: "Members with nothing overdue" }],
      values: [{ question: "How long can a member keep a game?", type: "number", default: 7, unit: "days" }, "Which desk?"],
      leftOut: "Late fees",
    });
    assert.deepEqual(prd.requirements, [
      { id: "r1", text: "Members see which games are free", status: "proposed" },
      { id: "r2", text: "Members reserve a game", status: "accepted" },
      { id: "r3", text: "Staff see what is out", status: "proposed" },
      { id: "r5", text: "7", status: "proposed" },
    ]);
    assert.deepEqual(prd.decisions, [
      {
        id: "d1", question: "Who can reserve a game?", reversible: true,
        options: [{ id: "a", text: "Any member", pros: [], cons: [] }, { id: "b", text: "Members with nothing overdue", pros: ["Fewer late returns"], cons: ["One more rule", "3"] }],
        suggested: "b", chosen: null,
      },
    ]);
    assert.deepEqual(prd.questions, [
      { id: "q1", text: "How long can a member keep a game?", type: "number", default: "7", unit: "days", answer: null },
      { id: "q2", text: "Which desk?", type: "text", default: "", answer: null },
    ]);
    assert.deepEqual(prd.out, ["Late fees"]);
    assert.equal(prdAnswers(prd).split("\n")[2], '- d1 "Who can reserve a game?": b "Members with nothing overdue"');
  });

  it("gives a part with no id, or an id already used, one of its own: the card's across its parts, an option's within its decision", () => {
    const prd = parsed(with_((c) => {
      c.requirements[1]!.id = "r1";
      delete (c.requirements[2] as Record<string, unknown>)["id"];
      c.decisions[1]!.id = "d1";
      c.decisions[0]!.options[1]!.id = "a";
      delete (c.decisions[0]!.options[2] as Record<string, unknown>)["id"];
      c.questions[0]!.id = "r1";
    }));
    assert.deepEqual(prd.requirements.map((r) => r.id), ["r1", "r2", "r3", "r4", "r5"]);
    assert.deepEqual(prd.decisions.map((d) => d.id), ["d1", "d2"]);
    assert.deepEqual(prd.decisions[0]!.options.map((o) => o.id), ["a", "b", "c"]);
    assert.deepEqual(prd.questions.map((q) => q.id), ["q1"]);
    // An id made up never takes one the file gives further on: what the job called r1 is still r1 in Go's message.
    const mixed = parsed({ requirements: [{ text: "x" }, { id: "r1", text: "y" }], decisions: [{ question: "Which?", options: ["One", { id: "a", text: "Two" }] }], questions: [{ text: "Name?" }, { id: "q1", text: "Day?" }] });
    assert.deepEqual(mixed.requirements.map((r) => [r.id, r.text]), [["r2", "x"], ["r1", "y"]]);
    assert.deepEqual(mixed.decisions[0]!.options.map((o) => [o.id, o.text]), [["b", "One"], ["a", "Two"]]);
    assert.deepEqual(mixed.questions.map((q) => [q.id, q.text]), [["q2", "Name?"], ["q1", "Day?"]]);
  });

  it("a suggestion or a choice names its option by id or by its words, or the option says so itself; a suggestion naming none is the first, a choice naming none is no choice", () => {
    const d1 = (patch: Record<string, unknown>, mark?: number) =>
      parsed(with_((c) => {
        Object.assign(c.decisions[0]!, patch);
        if (mark !== undefined) (c.decisions[0]!.options[mark] as Record<string, unknown>)["recommended"] = true;
      })).decisions[0]!;
    assert.equal(d1({ suggested: "B" }).suggested, "b");
    assert.equal(d1({ suggested: " a deposit WHEN ordering " }).suggested, "b");
    assert.equal(d1({ suggested: "Paid up front" }).suggested, "c", "its short words");
    assert.equal(d1({ suggested: { id: "c" } }).suggested, "c");
    assert.equal(d1({ suggested: undefined, recommended: "b" }).suggested, "b");
    assert.equal(d1({ suggested: undefined }, 2).suggested, "c");
    assert.equal(d1({ suggested: "z" }).suggested, "a");
    assert.equal(d1({ suggested: undefined }).suggested, "a");
    assert.equal(d1({ chosen: "Full price up front" }).chosen, "c");
    assert.equal(d1({ chosen: "z" }).chosen, null);
  });

  it("a decision with no options is a value to type, holding its suggestion; one option is still a decision", () => {
    const prd = parsed({ ...CAKES, decisions: [{ id: "d1", question: "What should it be called?", suggested: "Pedigree" }, { id: "d2", question: "Keep the old page?", options: ["Yes"] }, { options: [] }] });
    assert.deepEqual(prd.decisions.map((d) => [d.id, d.options.map((o) => o.text), d.suggested]), [["d2", ["Yes"], "a"]]);
    assert.deepEqual(prd.questions.map((q) => [q.id, q.text, q.type, q.default, q.answer]), [
      ["d1", "What should it be called?", "text", "Pedigree", null],
      ["q1", "How many days' notice do you need?", "number", "3", null],
    ]);
  });

  it("a value is a number only when it reads as one; with no default its box is empty", () => {
    const q1 = (patch: Record<string, unknown>) => parsed(with_((c) => void Object.assign(c.questions[0]!, patch))).questions[0]!;
    assert.deepEqual([q1({ default: "three" }).type, q1({ default: "three" }).default], ["text", "three"]);
    assert.deepEqual([q1({ default: undefined }).type, q1({ default: undefined }).default], ["number", ""]);
    assert.equal(q1({ type: "date" }).type, "text");
    assert.equal(q1({ answer: "soon" }).type, "text");
    assert.deepEqual([q1({ answer: 5 }).type, q1({ answer: 5 }).answer], ["number", "5"]);
  });

  it("reads JSON a model wrapped in a fence or words, or left comments and a last comma in", () => {
    const file = [
      "Here is the card:",
      "```json",
      "{",
      '  "title": "T", // the title',
      '  "why": "See https://example.test/a // not a comment, /* nor this */",',
      "  /* what it must do */",
      '  "requirements": [{ "id": "r1", "text": "x, ]", "status": "proposed" },],',
      '  "out": ["Late fees",],',
      "}",
      "```",
    ].join("\n");
    assert.deepEqual(parsed(file), { v: 1, title: "T", why: "See https://example.test/a // not a comment, /* nor this */", requirements: [{ id: "r1", text: "x, ]", status: "proposed" }], decisions: [], questions: [], out: ["Late fees"] });
  });

  it("refuses only what is no card: not JSON, not an object, none of a card's parts", () => {
    assert.match(problems("{ not json")[0]!, /^not JSON/);
    assert.match(problems("# Requirements\n\n- one")[0]!, /^not JSON/);
    assert.deepEqual(problems([1]), ["not an object"]);
    assert.deepEqual(problems({}), ["none of a card's parts"]);
    assert.deepEqual(problems({ v: 1, title: " ", requirements: [{ status: "proposed" }], decisions: [{ options: [] }], out: [""] }), ["none of a card's parts"]);
  });

  it("reads requirement pros, cons, and triage signals forgivingly, and detects triage cards with prdHasTriage", () => {
    assert.equal(prdHasTriage(parsed(CAKES)), false);
    const prd = parsed({
      title: "Triage test",
      requirements: [
        { id: "r1", text: "Core step", status: "proposed", pro: "Essential for v1.", con: "One-time setup.", signal: "obvious-keep" },
        { id: "r2", text: "Later step", status: "proposed", pros: ["Nice to have", "Compounds"], cons: ["Heavy scope"], signal: "likely cut" },
        { id: "r3", text: "Judgment call", status: "proposed", pro: "High upside.", con: "Risky.", triage: "Needs Decision" },
        { id: "r4", text: "Unknown signal", status: "proposed", signal: "bogus" },
      ],
    });
    assert.equal(prdHasTriage(prd), true);
    assert.deepEqual(prd.requirements, [
      { id: "r1", text: "Core step", status: "proposed", pro: "Essential for v1.", con: "One-time setup.", signal: "obvious-keep" },
      { id: "r2", text: "Later step", status: "proposed", pro: "Nice to have; Compounds", con: "Heavy scope", signal: "likely-defer" },
      { id: "r3", text: "Judgment call", status: "proposed", pro: "High upside.", con: "Risky.", signal: "decide" },
      { id: "r4", text: "Unknown signal", status: "proposed" },
    ]);
    const s = prdStanding(prd);
    assert.equal(s.requirements[0]!.pro, "Essential for v1.");
    assert.equal(s.requirements[0]!.con, "One-time setup.");
    assert.equal(s.requirements[0]!.signal, "obvious-keep");
  });
});

describe("prdStanding", () => {
  it("an untouched card stands as the file has it: kept unless dropped, the choice Go sent or the suggestion, the answer Go sent or the default", () => {
    const prd = parsed(with_((c) => {
      (c.requirements[4] as Record<string, unknown>)["status"] = "dropped";
      (c.decisions[1] as Record<string, unknown>)["chosen"] = "a";
      (c.questions[0] as Record<string, unknown>)["answer"] = "5";
    }));
    const s = prdStanding(prd);
    assert.deepEqual(s.requirements.map((r) => [r.id, r.keep]), [["r1", true], ["r2", true], ["r3", true], ["r4", true], ["r5", false]]);
    assert.deepEqual(s.decisions.map((d) => [d.decision.id, d.option.id]), [["d1", "a"], ["d2", "a"]]);
    assert.deepEqual(s.questions.map((q) => q.value), ["5"]);
    assert.deepEqual(s.added, []);
  });

  it("the person's changes over it; a blank added line is no line; an option that is not the decision's is ignored", () => {
    const s = prdStanding(parsed(CAKES), { keep: { r5: false, r1: true }, added: [{ text: "  Gluten-free cakes too ", keep: true }, { text: " ", keep: true }], chosen: { d1: "b", d2: "zz" }, values: { q1: " 7 " } });
    assert.deepEqual(s.requirements.map((r) => r.keep), [true, true, true, true, false]);
    assert.deepEqual(s.added, [{ text: "Gluten-free cakes too", keep: true }]);
    assert.deepEqual(s.decisions.map((d) => d.option.id), ["b", "b"]);
    assert.deepEqual(s.questions.map((q) => q.value), ["7"]);
  });
});

describe("prdAnswers", () => {
  it("an untouched card sends the suggestions, each one marked as no different from an answer", () => {
    assert.equal(
      prdAnswers(parsed(CAKES)),
      [
        '[prd] Go on "Custom cake orders" (prd v1):',
        "- keep: r1, r2, r3, r4, r5",
        '- d1 "Do customers pay when they order?": a "They pay at pickup"',
        '- d2 "Where do you see your orders?": b "Texts and a list page"',
        '- q1 "How many days\' notice do you need?": "3" days',
      ].join("\n"),
    );
  });

  it("sends the card as it stands: what was dropped, added, picked and typed", () => {
    const message = prdAnswers(
      parsed(CAKES),
      { keep: { r5: false }, added: [{ text: 'Cakes say "Happy birthday"\nby default', keep: true }, { text: "Dropped again", keep: false }], chosen: { d1: "b" }, values: { q1: "5" } },
      2,
    );
    assert.equal(
      message,
      [
        '[prd] Go on "Custom cake orders" (prd v2):',
        "- keep: r1, r2, r3, r4",
        "- drop: r5",
        '- add: "Cakes say \\"Happy birthday\\"\\nby default"',
        '- d1 "Do customers pay when they order?": b "A deposit when ordering"',
        '- d2 "Where do you see your orders?": b "Texts and a list page"',
        '- q1 "How many days\' notice do you need?": "5" days',
      ].join("\n"),
    );
  });

  it("says when nothing is kept, and a question with no unit is its value alone", () => {
    const prd = parsed({ v: 1, title: "T", why: "W", requirements: [{ id: "r1", text: "x", status: "dropped" }], questions: [{ id: "q1", text: "Name?", default: "Ada" }] });
    assert.equal(prdAnswers(prd), ['[prd] Go on "T" (prd v1):', "- keep: none", "- drop: r1", '- q1 "Name?": "Ada"'].join("\n"));
  });
});

describe("prdSettled", () => {
  it("a card with a proposed requirement, an open decision or an unanswered question is not settled", () => {
    assert.equal(prdSettled(parsed(CAKES)), false);
    const answered = (c: typeof CAKES & Record<string, unknown>) => {
      for (const r of c.requirements) r.status = "accepted";
      for (const d of c.decisions) (d as { chosen: string | null }).chosen = d.suggested;
      for (const q of c.questions) (q as { answer: string | null }).answer = q.default;
    };
    assert.equal(prdSettled(parsed(with_(answered))), true, "the version written after Go asks nothing");
    assert.equal(prdSettled(parsed(with_((c) => { answered(c); c.requirements[4]!.status = "dropped"; }))), true, "a dropped requirement is answered");
    assert.equal(prdSettled(parsed(with_((c) => { answered(c); c.requirements[2]!.status = "proposed"; }))), false, "a new requirement is a question");
    assert.equal(prdSettled(parsed(with_((c) => { answered(c); (c.decisions[1] as { chosen: string | null }).chosen = null; }))), false, "an open decision");
    assert.equal(prdSettled(parsed(with_((c) => { answered(c); (c.questions[0] as { answer: string | null }).answer = null; }))), false, "an unanswered value");
  });
});
