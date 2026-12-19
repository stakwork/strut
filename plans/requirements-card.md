# Requirements card: a job's requirements and decisions, answered in the chat

> **Status (2026-12-09): item 2 built** (branch `jamie-requirements-card`).
> The plan is a job's on the box that made it ("Requirements first: a
> Requirements card in the Jamie chat"); this is its record in strut: the
> contract the card, Jamie and the canvas share, and what was built.

When a job needs the person's decisions, it hands back one **Requirements
card** instead of a wall of text: why, what it must do (most important
first), the few decisions that are the person's (each a few options, the
job's suggestion already picked), the values it needs (a box already holding
its default) and what is left out for now. The person changes only what is
wrong and presses **Go**; the job answers with the card's next version.

## The `prd` kind

A deliverable kind beside `sheet`, `table`, `timeline`, `docx` and `redline`
(plans/work-products.md), only ever DECLARED: never read off a file's name.

```
{ id: "prd", kind: "prd", title: "<title>", path: "prd.json", label: "Requirements" }
```

The same `id` each turn is a newer version of the same card.

## `prd.json`, version 1

```jsonc
{
  "v": 1,
  "title": "Custom cake orders",
  "why": "2–4 sentences: what is wrong today and what the person wants, saying who it's for. No design.",
  "requirements": [                      // most important first: the order is the priority
    { "id": "r1", "text": "Customers order a cake on your website…", "status": "accepted", "by": "person" },
    { "id": "r3", "text": "Customers can't pick a day you can't make", "status": "proposed", "by": "agent", "story": "optional: the story it belongs to" }
  ],
  "decisions": [
    { "id": "d1", "question": "Do customers pay when they order?",
      "reversible": true,                // false draws "hard to change later"
      "options": [
        { "id": "a", "text": "They pay at pickup", "short": "Pay at pickup", "pros": ["Ready soonest"], "cons": ["Some won't show up"], "meets": ["r3"] }
      ],
      "suggested": "a",                  // the option already picked
      "chosen": null }                   // what Go sent, once it has
  ],
  "questions": [
    { "id": "q1", "text": "How many days' notice do you need?", "type": "number", "default": "3", "unit": "days", "answer": null }
  ],                                     // `default` is what the box already holds; `answer` is what Go sent
  "out": ["Delivery", "Changing an order once placed"],
  "canvas": { "initiative": "<ref_id>", "refs": { "r1": "<ref_id>", "d1": "<ref_id>", "d1.a": "<ref_id>" },
              "link": "?app=<the canvas app>&input=focus%3D<ref_id>" }   // optional: where "Open on the canvas" goes
}
```

`parsePrd` (kit/src/folds/prd.ts) reads a file as the card it means, and
refuses only what is no card at all (not JSON, not an object, none of a
card's parts): then the card is the file's words as written. A job writes
the shape from the example on its page, so whatever it gets wrong is read,
never refused; a card that will not draw is a wall of text again.

- **Nothing is counted.** Any number of options, pros, cons and open
  decisions. How short a card is belongs to the page a job reads (Plan,
  Requirements First), never to the reader.
- **Ids.** A part with no `id`, or one already used, is given one: `r1`,
  `d1`, `q1` across the card's parts, an option's `a`, `b`, … within its
  decision.
- **Words alone.** A requirement, an option, a value or a left-out line may
  be its words alone. A requirement's `status` is `proposed` unless it says
  `accepted` or `dropped`.
- **The suggestion.** `suggested` and `chosen` name an option by its id or
  by its words, or the option says so itself (`recommended: true`). With no
  suggestion it is the first option; a `chosen` naming none is no choice. A
  decision with no options is a value to type, holding its suggestion.
- **Values.** `default` is empty when absent; `type` is `number` only when
  what the box holds reads as one, else `text`.
- **Other names** real jobs wrote are read: `suggestion`, `recommended`,
  `choices`, `label`, `values` for `questions`, `leftOut` for `out`.
- **The file's JSON** may sit in a code fence or among words, with comments
  or a comma before a closing bracket.
- `canvas` is kept when it names its initiative. Its `link` is an app deep
  link the card opens through its host as "Open on the canvas", drawn only
  when the canvas wrote one, so strut's card names no package's app.

A card written to the example comes back exactly as written. `short` is the
option's word or two on the closed card's line (its `text` when absent).
`meets` and `story` are the canvas's and are not drawn.

Until 2026-12-17 the reader held a file to hard rules (`v` 1, 2–4 options,
at most two pros and two cons, at most 5 open decisions, every id given and
unique, a `suggested` naming an option) and drew nothing but "This
requirements card could not be read" when one was broken. Jobs kept to them
only where they could open this file: 40 cards of 40 on the box where the
strut repository is at hand, 0 of 16 where it is not. Once Plan showed the
shape as an example in place of pointing here, nothing told a job the
counts, and the first card after it (five names to choose from, three pros
on one) was refused whole. Jamie's journey `go-loose` holds the reader to
it: a card of five options, no ids and other names for its fields draws,
and its Go sends the answers.

## The message Go sends

The job's next prompt, the card as it stands (`prdStanding`, `prdAnswers`):

```
[prd] Go on "<title>" (prd v<N>):
- keep: r1, r2, r3, r4
- drop: r5
- add: "<the person's words>"
- d1 "<question>": a "<option text>"
- d2 "<question>": b "<option text>"
- q1 "<question>": "3" days
```

Every answer is in it: a value the person left alone is their answer, the
same as one they typed, so nothing is marked "(default)" or "(suggested)",
and there is no second button: an untouched card IS the suggestions. A
requirement is kept unless dropped (on the card, or `status: dropped` in the
file); a decision's pick is the person's, else its `chosen`, else its
`suggested`; a box holds the person's value, else its `answer`, else its
`default`. `keep: none` when nothing is kept; `drop` only when something
is. Quoted words are JSON strings (a quote or a line break escaped). `N`
is the card's version: how many of the conversation's turns the job
delivered it in. A job lists its card on every turn, so a newer version is
not by itself a question: one with nothing open (no requirement
`proposed`, every decision `chosen`, every question `answer`ed,
`prdSettled`) draws closed, its Go "Sent", as a card the job has answered
since.

## What was built (item 2)

| Delivers | Where |
|---|---|
| `parsePrd`, `prdStanding`, `prdAnswers`, `prdSettled` | `kit/src/folds/prd.ts`, tests beside it |
| the kind in the vocabulary, declared only | `src/artifact-refs.ts`, `specs/CALLBACKS.md`, docs/jobs.md |
| `PrdCard`, with the bakery's card in the gallery | `src/apps/views/src/components/PrdCard.tsx`, `fixtures/prd.ts` |
| Jamie draws it in the chat, open, and Go launches the job's next turn naming the conversation (as a pull request's Fix does) | `placeArtifact`'s `show: "prd"`, `RequirementsCard.tsx` |
| one card per Requirements card in the thread, in the newest turn naming it, as for a pull request (`threadCards`, its count the version) | `src/apps/jamie/src/lib/artifacts.ts`, `Thread.tsx` |
| Plan delivers its requirements and open questions as the card | `src/concepts/Plan.md` |
| Jamie's first journeys: Go on an untouched card; ✕, another option and a changed value, then Go | `src/apps/jamie/journeys/` |
| a journey's copy seeds Jamie when the journey opens it | `src/journeys/copy.ts` |

The card draws exactly what the contract holds and nothing else: no counts,
badges, tags or help text. Closed, it is its title and a line of the
answers. Open, it is short whatever the job wrote (2026-12-17: the cards
real jobs wrote ran to about 600 words, half of it pros and cons): the why
is two lines until tapped; the first five requirements are drawn and the
rest are behind "Show all N" (Plan asks a job for around five); an option
tile is its name, and the pros and cons are drawn for the picked option
alone, in a line under the tiles, so picking another shows that one's.
Folding changes nothing Go sends (Jamie's journey `go-long`). Each requirement has ✓ Keep (on) and ✕, which strikes it through;
a last row adds one, kept. Each decision is option tiles, the suggestion
picked, "hard to change later" only when `reversible` is false. Each value
is a box holding its default, its `unit` after it.

The journeys stand in for the assistant and the job with two fixture
workflows (no model): the assistant starts a job, the job hands back the
bakery's card, and its next turn hands back the prompt it got as "What Go
sent", which the journey reads.

## The follow-up (item 2's step 7)

#1190 merged before it, so it is a pull request of its own
(`requirements-first-followup`):

| Delivers | Where |
|---|---|
| `Requirements First` under `Job`, worded as on the box that proposed it, plus one line: two or more decisions go back as the card, a single question stays one line. Its claims C1 (a less technical asker) and C2 (a technical one), each with its test prompts | `src/concepts/Requirements First.md` |
| `Asking About Needs` under `Orchestrator`, the assistant's pointer to it, with C3 and its prompts | `src/concepts/Asking About Needs.md` |
| Plan's claim on its questions in C1's tone-aware form | `src/concepts/Plan.md` |
| `canvas.link` kept by `parsePrd`, and "Open on the canvas" on the card when it is there | `kit/src/folds/prd.ts`, `PrdCard.tsx`, the gallery's canvas card (`fixtures/prd.ts`) |

The claims travel in the pages' front matter, so the trial is one Run on
each page's checks in the Knowledge app. A server that made these pages
itself (from proposals) hands each to strut's file by stamping it as
strut's, `unique_source_id = "strut/concepts/<Name>.md@000000000000"`
(`graph/edit-node`), before the deploy: the next boot updates the same node
in place (`planConceptSeed`: our path, another hash), and a boot on a strut
without the file leaves it as it is. Unstamped, the boot skips it as a
person's page and strut's never lands.

## Next

- **Item 3, the canvas** (package `stadeum/canvas`): a `prd` read mode on
  its workflow and answers recorded as the person's acts, reading and
  writing this same shape.
