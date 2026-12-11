import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parsePrd, prdAnswers, prdStanding, type Prd } from "./prd.js";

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
  it("reads the contract's card, from its text or its value, defaults filled in", () => {
    const prd = parsed(JSON.stringify(CAKES));
    assert.equal(prd.title, "Custom cake orders");
    assert.deepEqual(prd.requirements.map((r) => [r.id, r.status, r.by]), [["r1", "accepted", "person"], ["r2", "accepted", "person"], ["r3", "proposed", "agent"], ["r4", "proposed", "agent"], ["r5", "proposed", "agent"]]);
    assert.equal(prd.requirements[4]!.story, "Seeing the week");
    assert.deepEqual(prd.decisions.map((d) => [d.id, d.reversible, d.suggested, d.chosen, d.options.length]), [["d1", true, "a", null, 3], ["d2", false, "b", null, 2]]);
    assert.deepEqual(prd.decisions[0]!.options[0], { id: "a", text: "They pay at pickup", short: "Pay at pickup", pros: ["Ready soonest"], cons: ["Some won't show up"], meets: ["r3"] });
    assert.deepEqual(prd.questions[0], { id: "q1", text: "How many days' notice do you need?", type: "number", default: "3", unit: "days", answer: null });
    assert.equal(prd.canvas, undefined);
    assert.deepEqual(parsed(CAKES), prd);
  });

  it("takes what may be left out: decisions, questions, out, pros and cons, reversible, a question's type; a number for a value", () => {
    const prd = parsed({ v: 1, title: "T", why: "W", requirements: [], questions: [{ id: "q1", text: "Name?", default: "Ada" }, { id: "q2", text: "How many?", type: "number", default: 4 }] });
    assert.deepEqual([prd.decisions, prd.out], [[], []]);
    assert.deepEqual(prd.questions.map((q) => [q.type, q.default]), [["text", "Ada"], ["number", "4"]]);
    const d = parsed(with_((c) => {
      const o = c.decisions[0]! as Record<string, unknown>;
      delete o["reversible"];
      delete (c.decisions[0]!.options[1] as Record<string, unknown>)["pros"];
    })).decisions[0]!;
    assert.deepEqual([d.reversible, d.options[1]!.pros], [true, []]);
  });

  it("keeps a canvas card's refs, and its link when it has one", () => {
    const prd = parsed({ ...CAKES, canvas: { initiative: "ref-i", refs: { r1: "ref-r1", "d1.a": "ref-o" } } });
    assert.deepEqual(prd.canvas, { initiative: "ref-i", refs: { r1: "ref-r1", "d1.a": "ref-o" } });
    const link = "?app=stadeum%2Fcanvas%2Fcanvas&input=focus%3Dref-i";
    assert.deepEqual(parsed({ ...CAKES, canvas: { initiative: "ref-i", refs: {}, link } }).canvas, { initiative: "ref-i", refs: {}, link });
  });

  it("refuses what is not a card", () => {
    assert.match(problems("{ not json")[0]!, /^not JSON/);
    assert.deepEqual(problems([1]), ["not an object"]);
    assert.deepEqual(problems({ ...CAKES, v: 2 }), ["v: 2, expected 1"]);
    assert.deepEqual(problems({ ...CAKES, title: " ", why: undefined }), ['title: " " is not text', "why: missing"]);
    assert.deepEqual(problems({ ...CAKES, requirements: undefined }), ["requirements: missing"]);
  });

  it("holds a requirement's status to proposed, accepted or dropped", () => {
    assert.deepEqual(problems(with_((c) => void ((c.requirements[2] as Record<string, unknown>)["status"] = "maybe"))), ['requirements[2].status: "maybe" is not proposed, accepted or dropped']);
  });

  it("holds each decision to 2–4 options, at most two pros and two cons each, and a suggestion (and a choice) among them", () => {
    assert.deepEqual(problems(with_((c) => void c.decisions[1]!.options.shift())), ["decisions[1].options: 1, expected 2 to 4"]);
    assert.deepEqual(
      problems(with_((c) => c.decisions[0]!.options.push({ id: "d", text: "D", short: "D", pros: [], cons: [] }, { id: "e", text: "E", short: "E", pros: [], cons: [] }))),
      ["decisions[0].options: 5, expected 2 to 4"],
    );
    assert.deepEqual(problems(with_((c) => void (c.decisions[0]!.options[0]!.pros = ["1", "2", "3"]))), ["decisions[0].options[0].pros: 3, at most 2"]);
    assert.deepEqual(problems(with_((c) => void (c.decisions[0]!.options[0]!.cons = ["1", "2", "3"]))), ["decisions[0].options[0].cons: 3, at most 2"]);
    assert.deepEqual(problems(with_((c) => void (c.decisions[0]!.suggested = "z"))), ['decisions[0].suggested: "z" names none of its options']);
    assert.deepEqual(problems(with_((c) => void ((c.decisions[0] as Record<string, unknown>)["chosen"] = "z"))), ['decisions[0].chosen: "z" names none of its options']);
    assert.deepEqual(problems(with_((c) => void delete (c.decisions[0] as Record<string, unknown>)["suggested"])), ["decisions[0].suggested: missing"]);
  });

  it("puts at most five open decisions to the person; one already settled does not count", () => {
    const decision = (i: number, chosen: string | null) => ({ ...CAKES.decisions[0]!, id: `d${i}`, chosen });
    const six = (chosen: string | null) => ({ ...CAKES, decisions: [1, 2, 3, 4, 5].map((i) => decision(i, null)).concat(decision(6, chosen)) });
    assert.deepEqual(problems(six(null)), ["decisions: 6 open, at most 5"]);
    assert.equal(parsed(six("b")).decisions[5]!.chosen, "b");
  });

  it("gives each question a default, of its type", () => {
    assert.deepEqual(problems(with_((c) => void delete (c.questions[0] as Record<string, unknown>)["default"])), ["questions[0].default: missing"]);
    assert.deepEqual(problems(with_((c) => void ((c.questions[0] as Record<string, unknown>)["default"] = "three"))), ['questions[0].default: "three" is not a number']);
    assert.deepEqual(problems(with_((c) => void ((c.questions[0] as Record<string, unknown>)["type"] = "date"))), ['questions[0].type: "date" is not number or text']);
  });

  it("holds every id unique: the card's across its parts, an option's within its decision", () => {
    assert.deepEqual(problems(with_((c) => void (c.questions[0]!.id = "r1"))), ['questions[0].id: "r1" is used twice']);
    assert.deepEqual(problems(with_((c) => void (c.decisions[1]!.id = "d1"))), ['decisions[1].id: "d1" is used twice']);
    assert.deepEqual(problems(with_((c) => void (c.decisions[0]!.options[1]!.id = "a"))), ['decisions[0].options[1].id: "a" is used twice']);
  });

  it("holds a canvas card to its initiative", () => {
    assert.deepEqual(problems({ ...CAKES, canvas: { refs: {} } }), ["canvas.initiative: missing"]);
    assert.deepEqual(problems({ ...CAKES, canvas: "ref" }), ["canvas: not an object"]);
    assert.deepEqual(problems({ ...CAKES, canvas: { initiative: "ref-i", link: 3 } }), ["canvas.link: 3 is not text"]);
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

  it("carries inline edits to the brief and requirements, ignoring blank or unchanged edits", () => {
    const prd = parsed(CAKES);
    const unchanged = prdStanding(prd, { why: `  ${prd.why}  `, edited: { r1: ` ${prd.requirements[0]!.text} `, r2: "   " } });
    assert.equal(unchanged.whyEdited, false);
    assert.equal(unchanged.why, prd.why);
    assert.deepEqual(unchanged.requirements.map((r) => r.edited), [false, false, false, false, false]);

    const changed = prdStanding(prd, { why: "  Online cake orders with instant alerts. ", edited: { r2: "You get a text or WhatsApp within a minute" } });
    assert.equal(changed.whyEdited, true);
    assert.equal(changed.why, "Online cake orders with instant alerts.");
    assert.equal(changed.requirements[1]!.text, "You get a text or WhatsApp within a minute");
    assert.equal(changed.requirements[1]!.edited, true);
    assert.equal(changed.requirements[0]!.edited, false);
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

  it("sends inline edits to the brief and kept requirements, omitting edits on dropped ones", () => {
    const message = prdAnswers(parsed(CAKES), {
      why: "Online cake orders with instant SMS alerts.",
      keep: { r5: false },
      edited: { r2: "You get an SMS or WhatsApp within a minute", r5: "Edited then dropped" },
    });
    assert.equal(
      message,
      [
        '[prd] Go on "Custom cake orders" (prd v1):',
        '- why: "Online cake orders with instant SMS alerts."',
        "- keep: r1, r2, r3, r4",
        '- edit r2: "You get an SMS or WhatsApp within a minute"',
        "- drop: r5",
        '- d1 "Do customers pay when they order?": a "They pay at pickup"',
        '- d2 "Where do you see your orders?": b "Texts and a list page"',
        '- q1 "How many days\' notice do you need?": "3" days',
      ].join("\n"),
    );
  });

  it("says when nothing is kept, and a question with no unit is its value alone", () => {
    const prd = parsed({ v: 1, title: "T", why: "W", requirements: [{ id: "r1", text: "x", status: "dropped" }], questions: [{ id: "q1", text: "Name?", default: "Ada" }] });
    assert.equal(prdAnswers(prd), ['[prd] Go on "T" (prd v1):', "- keep: none", "- drop: r1", '- q1 "Name?": "Ada"'].join("\n"));
  });
});
