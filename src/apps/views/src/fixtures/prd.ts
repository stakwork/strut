// The gallery's Requirements card: the bakery's, as a Plan job hands it back
// (plans/requirements-card.md, the mock's).
export const CAKE_CARD = {
  v: 1,
  title: "Custom cake orders",
  why: "You take cake orders by phone and messages, and details get lost. Customers should order on your website, and you should hear about each order straight away.",
  requirements: [
    {
      id: "r1",
      text: "Customers order a cake on your website: size, flavour, the words on top, pickup day",
      status: "proposed",
      by: "person",
      signal: "obvious-keep",
      pro: "Replaces phone/message back-and-forth with one structured order form.",
      con: "Needs form validation for dates and options before going live.",
    },
    {
      id: "r2",
      text: "You get a text within a minute of each order",
      status: "proposed",
      by: "person",
      signal: "obvious-keep",
      pro: "Ensures you never miss a new order during busy baking hours.",
      con: "Requires SMS wiring and a small per-message cost.",
    },
    {
      id: "r3",
      text: "Customers can't pick a day you can't make",
      status: "proposed",
      by: "agent",
      signal: "obvious-keep",
      pro: "Stops impossible rush orders before you have to call customers back.",
      con: "Requires maintaining your open days or daily lead-time rule.",
    },
    {
      id: "r4",
      text: "Customers get an email confirming their order",
      status: "proposed",
      by: "agent",
      signal: "decide",
      pro: "Gives customers peace of mind and cuts 'did you get my order?' texts.",
      con: "Adds email delivery setup and a confirmation template to maintain.",
    },
    {
      id: "r5",
      text: "You see every upcoming order in one place",
      status: "proposed",
      by: "agent",
      signal: "decide",
      pro: "Makes weekly prep planning far faster than scrolling through texts.",
      con: "Adds a separate staff page and login to protect customer details.",
    },
    {
      id: "r6",
      text: "Customers can upload an inspiration photo with their order",
      status: "proposed",
      by: "agent",
      signal: "likely-defer",
      pro: "Helps nail custom decorating styles without follow-up messages.",
      con: "Adds image upload, storage, and sizing work that can wait for v2.",
    },
  ],
  decisions: [
    {
      id: "d1",
      question: "Do customers pay when they order?",
      reversible: true,
      options: [
        { id: "a", text: "They pay at pickup", short: "Pay at pickup", pros: ["Ready soonest"], cons: ["Some won't show up"] },
        { id: "b", text: "A deposit when ordering", short: "A deposit", pros: ["Fewer no-shows"], cons: ["A payment account, small fees"] },
        { id: "c", text: "Full price up front", short: "Paid up front", pros: ["No chasing payment"], cons: ["Fees on every cake"] },
      ],
      suggested: "a",
      chosen: null,
    },
    {
      id: "d2",
      question: "How many cakes can you take a day?",
      reversible: true,
      options: [
        { id: "a", text: "No limit", short: "No daily limit", pros: ["Never turns anyone away"], cons: ["You call when it's too many"] },
        { id: "b", text: "A limit you set", short: "A daily limit", pros: ["Full days close on their own"], cons: ["One more setting"] },
      ],
      suggested: "b",
      chosen: null,
    },
    {
      id: "d3",
      question: "Where do you see your orders?",
      reversible: false,
      options: [
        { id: "a", text: "Only in the texts", short: "Texts only", pros: ["Nothing new to learn"], cons: ["Hard to see the week"] },
        { id: "b", text: "Texts and a list page", short: "A list page", pros: ["The week at a glance"], cons: ["One more link"] },
        { id: "c", text: "Texts and a Google Sheet", short: "A Google Sheet", pros: ["A tool you know"], cons: ["Anyone with the link sees it"] },
      ],
      suggested: "b",
      chosen: null,
    },
  ],
  questions: [{ id: "q1", text: "How many days' notice do you need?", type: "number", default: "3", unit: "days", answer: null }],
  out: ["Delivery", "Changing an order once placed", "Photos of the design"],
};

// The same card once it lives on the canvas, as the canvas's `prd` mode
// writes it: the ref of each part, and where "Open on the canvas" goes.
export const CANVAS_CAKE_CARD = {
  ...CAKE_CARD,
  canvas: {
    initiative: "initiative-cakes",
    refs: { r1: "requirement-r1", d1: "question-d1", "d1.a": "option-d1-a" },
    link: "?app=stadeum%2Fcanvas%2Fcanvas&input=focus%3Dinitiative-cakes",
  },
};

// Backwards-compatible card without pros, cons, or triage signals.
export const LEGACY_CAKE_CARD = {
  ...CAKE_CARD,
  requirements: CAKE_CARD.requirements.slice(0, 5).map(({ id, text, status, by }) => ({ id, text, status, by })),
};
